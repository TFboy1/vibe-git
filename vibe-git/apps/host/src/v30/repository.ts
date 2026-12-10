import { isDeepStrictEqual } from "node:util";
import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { v30 as V } from "@vibe-git/protocol";
import type { Static, TSchema } from "@sinclair/typebox";
import { afterCommit, transaction } from "../db/database.js";
import { badRequest, forbidden, invalidState, notFound } from "../domain/errors.js";

export const uid = randomUUID;
export const now = () => new Date().toISOString();
export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");
export function check<S extends TSchema>(schema: S, value: unknown): Static<S> {
  if (!V.conforms(schema, value)) throw badRequest("字段缺失或格式不符合 v30 协议");
  return value;
}
const entities = {
  spaces: V.Space,
  repo_mirrors: V.RepositoryMirror,
  documents: V.IndexedDocument,
  git_exports: V.GitExportConfig,
  members: V.Member,
  runs: V.Run,
  grills: V.GrillTree,
  messages: V.NegotiationMessage,
  cards: V.DecisionCard,
  ledger: V.DecisionLedgerEntry,
  clauses: V.CanonicalClause,
  contracts: V.InterfaceContractV30,
  tasks: V.WorkstreamTask,
  byok_configs: V.ComputeBackendSpec,
  dispatch_jobs: V.NegotiationDispatchJob,
  local_runners: V.LocalRunnerSession,
  task_signals: V.TaskSignal,
  signoffs: V.SignoffRecord
};
type Entity = keyof typeof entities;
type Row<K extends Entity> = Static<(typeof entities)[K]>;
export interface SpaceEvent {
  cursor: number;
  spaceId: string;
  runId: string | null;
  kind: string;
  entityId: string;
  createdAt: string;
}

export class Repository {
  readonly bus = new EventEmitter();
  constructor(
    readonly db: DatabaseSync,
    readonly dataDir = ""
  ) {
    this.bus.setMaxListeners(0);
    for (const table of Object.keys(entities))
      db.exec(`CREATE TABLE IF NOT EXISTS v30_${table} (
      scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(scope,id))`);
    db.exec(`CREATE VIEW IF NOT EXISTS v30_canonical_clauses AS SELECT * FROM v30_clauses;
      CREATE VIEW IF NOT EXISTS v30_grill_trees AS SELECT * FROM v30_grills;
      CREATE TABLE IF NOT EXISTS v30_document_sections(spaceId TEXT,docId TEXT,revision INTEGER,sectionId TEXT,data TEXT NOT NULL,
        PRIMARY KEY(spaceId,docId,revision,sectionId));
      CREATE TABLE IF NOT EXISTS v30_index_files(spaceId TEXT,repoId TEXT,path TEXT,parent TEXT,kind TEXT,oid TEXT,
        lineCount INTEGER, declarations TEXT NOT NULL, body TEXT, PRIMARY KEY(spaceId,repoId,path));
      CREATE INDEX IF NOT EXISTS v30_index_children ON v30_index_files(spaceId,repoId,parent,path);
      CREATE TABLE IF NOT EXISTS v30_index_chunks(spaceId TEXT,kind TEXT,sourceId TEXT,citation TEXT,anchor TEXT,body TEXT,terms TEXT,
        embedding TEXT, externalEmbedding TEXT, part INTEGER, PRIMARY KEY(spaceId,kind,sourceId,citation,part));
      CREATE TABLE IF NOT EXISTS v30_index_models(spaceId TEXT PRIMARY KEY, chunkCount INTEGER, df TEXT);
      CREATE TABLE IF NOT EXISTS v30_access (digest TEXT PRIMARY KEY, spaceId TEXT NOT NULL, memberId TEXT);
      CREATE TABLE IF NOT EXISTS v30_vault(memberId TEXT PRIMARY KEY, wrapped TEXT NOT NULL, ciphertext TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, spaceId TEXT NOT NULL,runId TEXT,kind TEXT NOT NULL,entityId TEXT NOT NULL,createdAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS v30_events_space ON v30_events(spaceId,cursor);
      CREATE TABLE IF NOT EXISTS v30_usage(turnId TEXT PRIMARY KEY,runId TEXT NOT NULL,memberId TEXT NOT NULL,role TEXT NOT NULL,
        provider TEXT NOT NULL,model TEXT NOT NULL,input INTEGER NOT NULL,output INTEGER NOT NULL,status TEXT NOT NULL,createdAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS v30_usage_run ON v30_usage(runId,role);
      CREATE TABLE IF NOT EXISTS v30_snapshots(runId TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_submissions(runId TEXT,memberId TEXT,submissionId TEXT,digest TEXT, PRIMARY KEY(runId,memberId));
      CREATE TABLE IF NOT EXISTS v30_round_steps(runId TEXT, round INTEGER, step INTEGER, PRIMARY KEY(runId,round,step));
      CREATE TABLE IF NOT EXISTS v30_interviews(runId TEXT,memberId TEXT,data TEXT NOT NULL,PRIMARY KEY(runId,memberId));
      CREATE TRIGGER IF NOT EXISTS v30_ledger_no_update BEFORE UPDATE ON v30_ledger BEGIN SELECT RAISE(ABORT,'immutable ADR'); END;
      CREATE TRIGGER IF NOT EXISTS v30_ledger_no_replace BEFORE INSERT ON v30_ledger WHEN EXISTS
        (SELECT 1 FROM v30_ledger WHERE scope=NEW.scope AND id=NEW.id) BEGIN SELECT RAISE(ABORT,'immutable ADR'); END;
      CREATE TRIGGER IF NOT EXISTS v30_ledger_no_delete BEFORE DELETE ON v30_ledger BEGIN SELECT RAISE(ABORT,'immutable ADR'); END;`);
  }
  atomic<T>(work: () => T) {
    return transaction(this.db, work);
  }
  list<K extends Entity>(table: K, scope: string): Row<K>[] {
    return this.db
      .prepare(`SELECT data FROM v30_${table} WHERE scope=? ORDER BY rowid`)
      .all(scope)
      .map((row) => JSON.parse(String(row.data)));
  }
  find<K extends Entity>(table: K, scope: string, id: string): Row<K> | undefined {
    const row = this.db.prepare(`SELECT data FROM v30_${table} WHERE scope=? AND id=?`).get(scope, id);
    return row && JSON.parse(String(row.data));
  }
  get<K extends Entity>(table: K, scope: string, id: string): Row<K> {
    const row = this.find(table, scope, id);
    if (!row) throw notFound("记录不存在");
    return row;
  }
  put<K extends Entity>(table: K, scope: string, id: string, row: Row<K>) {
    if (
      table === "tasks" &&
      this.db.prepare("SELECT 1 FROM v30_runs WHERE id=? AND json_extract(data,'$.frozenAt') IS NOT NULL").get(scope)
    ) {
      const previous = this.find("tasks", scope, id),
        next = row as V.WorkstreamTask;
      const boundary = ({
        status,
        followUpFlags,
        completionEvidence,
        ownershipApprovals,
        ownershipReview,
        baseSha,
        ...rest
      }: V.WorkstreamTask) => rest;
      if (
        !previous ||
        !isDeepStrictEqual(boundary(previous), boundary(next)) ||
        (previous.baseSha && previous.baseSha !== next.baseSha)
      )
        throw invalidState("冻结的任务边界与已领取基线不可修改");
    }
    if (
      table === "contracts" &&
      this.db.prepare("SELECT 1 FROM v30_runs WHERE id=? AND json_extract(data,'$.frozenAt') IS NOT NULL").get(scope)
    )
      throw invalidState("冻结的接口契约不可修改");
    if (
      table === "clauses" &&
      this.db
        .prepare(
          `SELECT 1 FROM v30_runs r JOIN v30_snapshots s ON r.id=s.runId,
      json_each(s.data,'$.deltaClauseIds') c WHERE r.scope=? AND json_extract(r.data,'$.status')='FROZEN_EXECUTING' AND c.value=?`
        )
        .get(scope, id)
    )
      throw invalidState("执行中的条款不可修改");
    check(entities[table], row);
    const update =
      table === "ledger" || table === "grills" ? "" : " ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data";
    this.db
      .prepare(`INSERT INTO v30_${table}(scope,id,data) VALUES (?,?,?)` + update)
      .run(scope, id, JSON.stringify(row));
    return row;
  }
  event(spaceId: string, runId: string | null, kind: string, entityId: string) {
    this.db
      .prepare("INSERT INTO v30_events(spaceId,runId,kind,entityId,createdAt) VALUES(?,?,?,?,?)")
      .run(spaceId, runId, kind, entityId, now());
    afterCommit(this.db, () => this.bus.emit(spaceId));
  }
  events(spaceId: string, cursor: number): SpaceEvent[] {
    return this.db
      .prepare("SELECT * FROM v30_events WHERE spaceId=? AND cursor>? ORDER BY cursor LIMIT 128")
      .all(spaceId, cursor) as unknown as SpaceEvent[];
  }
  issue(space: string, member: string | null) {
    const token = secret();
    this.db.prepare("INSERT INTO v30_access VALUES(?,?,?)").run(hash(token), space, member);
    return token;
  }
  authenticate(space: string, token: string, invite = false) {
    const row = this.db.prepare("SELECT memberId FROM v30_access WHERE spaceId=? AND digest=?").get(space, hash(token));
    if (!row || (invite ? row.memberId !== null : !row.memberId)) throw forbidden("需要本空间有效的成员凭证或邀请");
    return String(row.memberId);
  }
}
