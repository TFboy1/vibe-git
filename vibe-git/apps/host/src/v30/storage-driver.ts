import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { v30 as V } from "@vibe-git/protocol";
import { V30_PG_SCHEMA } from "./storage-schema.js";
export { V30_PG_SCHEMA };

type Row = Record<string, SQLOutputValue>;
type Args = SQLInputValue[] | [Record<string, SQLInputValue>];
interface Statement {
  all(...values: Args): Row[];
  get(...values: Args): Row | undefined;
  iterate(...values: Args): Iterable<Row>;
  run(...values: Args): { changes: number | bigint };
}
export interface StoreConnection {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}
export interface V30StorageDriver {
  kind: V.StorageDriverKind;
  db: StoreConnection;
  close(): Promise<void>;
}
export interface PgClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

// V30 owns the SQL templates. Bind every runtime value separately, including repeated named parameters.
export function pgStatement(sql: string, args: Args = []) {
  const values: SQLInputValue[] = [];
  const named =
    args.length === 1 && args[0] != null && typeof args[0] === "object" && !ArrayBuffer.isView(args[0])
      ? (args[0] as Record<string, SQLInputValue>)
      : undefined;
  const names = new Map<string, number>();
  const text = sql
    .replace(/'(?:''|[^'])*'|\?|(?<!:):([a-zA-Z]\w*)/g, (match, name: string | undefined) => {
      if (match.startsWith("'")) return match;
      if (name && names.has(name)) return "$" + names.get(name);
      const value = name ? named?.[name] : args[values.length];
      if (value === undefined) throw Error("SQL 参数缺失");
      values.push(value as SQLInputValue);
      if (name) names.set(name, values.length);
      return "$" + values.length;
    })
    .replace(/BEGIN IMMEDIATE/g, "BEGIN")
    .replace(/\bjson_(extract|each|set)\(/g, "v30_json_$1(")
    .replace(/\binstr\(/g, "strpos(")
    .replace(/(\$\d+) IS NULL/g, "$1::text IS NULL");
  return { text, values };
}
const names = new Map([...V30_PG_SCHEMA.matchAll(/\b[a-z]+[A-Z]\w*/g)].map(([n]) => [n.toLowerCase(), n]));
names.set("jobid", "jobId");
export async function queryPostgres(client: PgClient, sql: string, args: Args = []) {
  const query = pgStatement(sql, args);
  const response = await client.query(query.text, query.values);
  return {
    rows: (response.rows ?? []).map(
      (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [names.get(k) ?? k, v])) as Row
    ),
    changes: response.rowCount ?? 0
  };
}

// Existing domain transactions are synchronous, including nested savepoints. Keep one PostgreSQL
// session on a worker so each transaction has the same commit/rollback boundary as SQLite.
export function openStorage(sqlite: DatabaseSync, env = process.env): V30StorageDriver {
  const kind = env.VIBE_GIT_DB_DRIVER || "sqlite";
  if (kind === "sqlite") return { kind, db: sqlite, close: async () => {} };
  if (kind !== "postgres" || !env.VIBE_GIT_PG_URL)
    throw Error("PostgreSQL 驱动需要 VIBE_GIT_DB_DRIVER=postgres 和 VIBE_GIT_PG_URL");
  const { port1, port2 } = new MessageChannel();
  const suffix = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL("./pg-worker." + suffix, import.meta.url), {
    execArgv: suffix === "ts" ? ["--import", "tsx"] : [],
    workerData: { port: port2, url: env.VIBE_GIT_PG_URL },
    transferList: [port2]
  });
  let available = true;
  worker.on("error", () => {
    available = false;
  });
  worker.on("exit", () => {
    available = false;
  });
  const request = (sql: string, args: Args = []) => {
    if (!available) throw Error("PostgreSQL 工作线程已关闭");
    const signal = new Int32Array(new SharedArrayBuffer(4));
    port1.postMessage({ sql, args, signal });
    if (Atomics.wait(signal, 0, 0, 45_000) === "timed-out") {
      available = false;
      void worker.terminate();
      throw Error("PostgreSQL 工作线程超时");
    }
    const reply = receiveMessageOnPort(port1)?.message;
    if (!reply || reply.error) throw Error(reply?.error ?? "PostgreSQL 连接已断开");
    return reply as { rows: Row[]; changes: number };
  };
  return {
    kind,
    db: {
      exec(sql) {
        request(sql);
      },
      prepare(sql) {
        return {
          all: (...a) => request(sql, a).rows,
          iterate: (...a) => request(sql, a).rows,
          get: (...a) => request(sql, a).rows[0],
          run: (...a) => request(sql, a)
        };
      }
    },
    close: async () => {
      port1.close();
      await worker.terminate();
    }
  };
}
