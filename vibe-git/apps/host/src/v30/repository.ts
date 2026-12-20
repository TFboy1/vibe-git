import { isDeepStrictEqual } from "node:util";
import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { StoreConnection } from "./storage-driver.js";
import { storageSchema } from "./storage-schema.js";
import { eventNotice } from "./progress.js";
import { v30 as V } from "@vibe-git/protocol";
import type { Static, TSchema } from "@sinclair/typebox";
import { afterCommit, transaction } from "../db/database.js";
import { badRequest, forbidden, invalidState, notFound } from "../domain/errors.js";

export const uid = randomUUID;
export const now = () => new Date().toISOString();
export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const fingerprint = (value: unknown) => hash(JSON.stringify(value));
export const secret = () => randomBytes(32).toString("base64url");
export function check<S extends TSchema>(schema: S, value: unknown): Static<S> {
  if (!V.conforms(schema, value)) throw badRequest("字段缺失或格式不符合 v30 协议");
  return value;
}
const entities = {
  spaces: V.Space,
  feishu_configs: V.FeishuBridgeConfig,
  feishu_threads: V.FeishuRunThread,
  im_configs: V.ImWebhookConfig,
  im_deliveries: V.ImDeliveryRecord,
  rbac: V.SpaceRbacPolicy,
  archives: V.LegacyV20Archive,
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
  notice?: V.SpaceNotice;
}

export class Repository {
  onWorkflowEvent: ((space:string,run:string|null,kind:string,id:string)=>void) | undefined;
  readonly bus = new EventEmitter();
  constructor(
    readonly db: StoreConnection,
    readonly dataDir = "",
    readonly driverKind: V.StorageDriverKind = "sqlite"
  ) {
    this.bus.setMaxListeners(0);
    db.exec(storageSchema(driverKind === "postgres"));
  }
  atomic<T>(work: () => T) {
    return transaction(this.db, work);
  }
  activeMembers(space: string) {
    return this.list("members", space).filter(m => !m.removedAt);
  }
  activeMember(space: string, id: string) {
    const m = this.get("members", space, id);
    if (m.removedAt) throw forbidden("成员已移出空间");
    return m;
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
    const row = this.db
      .prepare("INSERT INTO v30_events(spaceId,runId,kind,entityId,createdAt) VALUES(?,?,?,?,?) RETURNING cursor")
      .get(spaceId, runId, kind, entityId, now());
    const notice = eventNotice(this, spaceId, runId, kind, entityId);
    if (notice) this.db.prepare("INSERT INTO v30_event_notices VALUES(?,?)").run(row!.cursor!, JSON.stringify(notice));
    this.onWorkflowEvent?.(spaceId,runId,kind,entityId);
    this.bus.emit("workflow", spaceId, runId, kind, entityId, row!.cursor, notice);
    afterCommit(this.db, () => this.bus.emit(spaceId));
  }
  events(spaceId: string, cursor: number, memberId?: string): SpaceEvent[] {
    return this.db
      .prepare("SELECT e.*, n.data FROM v30_events e LEFT JOIN v30_event_notices n ON e.cursor=n.cursor WHERE e.spaceId=? AND e.cursor>? ORDER BY e.cursor LIMIT 128")
      .all(spaceId, cursor).map(({ data, ...event }) => {
        const notice: V.SpaceNotice | undefined = data ? JSON.parse(String(data)) : undefined;
        return { ...event, ...(notice && (!memberId || !notice.audience || notice.audience.includes(memberId)) ? { notice } : {}) };
      }) as unknown as SpaceEvent[];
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
