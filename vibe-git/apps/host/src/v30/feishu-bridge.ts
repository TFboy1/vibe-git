import { Type as T, type Static } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import type { IncomingHttpHeaders } from "node:http";
import { afterCommit } from "../db/database.js";
import { badRequest, DomainError, forbidden, invalidState } from "../domain/errors.js";
import { check, hash, now, type Repository } from "./repository.js";
import {
  apiOrigin,
  authenticateEvent,
  FeishuApi,
  officialWs,
  vaultId,
  type EventBody,
  type WsFactory
} from "./feishu-client.js";
import { FeishuWorkflow } from "./feishu-workflow.js";
import type { Negotiator } from "./negotiation.js";
import type { GitExporter } from "./git-export.js";
import type { Vault } from "./vault.js";

const fields = ["appSecret", "verificationToken", "encryptKey"] as const;
export const configInput = T.Partial(
  V.object({
    appId: V.str,
    connectionMode: V.FeishuConnectionMode,
    enabled: T.Boolean(),
    apiBaseUrl: V.str,
    appSecret: T.String(),
    verificationToken: T.String(),
    encryptKey: T.String(),
    agentRelayEnabled: T.Boolean(),
    agentRelayChatId: T.String(),
    allowExternalAgentReplies: T.Boolean()
  }),
  { additionalProperties: false }
);
const watched = new Set([
  "run.created",
  "grill.frozen",
  "negotiation.started",
  "CLARIFY_QUERY",
  "QUERY_RESPONSE",
  "CHALLENGE",
  "CONCESSION_PROPOSAL",
  "CONTRACT_DRAFT",
  "ASK_HUMAN",
  "spec.published",
  "member.signed",
  "run.frozen"
]);
type Work =
  | { type: "out"; kind: string; runId: string; entity: string }
  | { type: "in"; kind: string; event: EventBody };
const accepted = { toast: { type: "info", content: "正在处理，结果将更新到卡片" } };
export class FeishuBridge {
  readonly workflow: FeishuWorkflow;
  private clients = new Map<string, FeishuApi>();
  private sockets = new Map<string, ReturnType<WsFactory>>();
  private connections = new Map<string, Promise<V.FeishuBridgeConfig>>();
  private tasks = new Map<string, Promise<unknown>>();
  private active = new Map<string, Promise<any>>();
  private closing = false;
  private timer: NodeJS.Timeout;
  private wake: Promise<void> | undefined;
  constructor(
    readonly repo: Repository,
    private vault: Vault,
    engine: Negotiator,
    exporter: GitExporter,
    private factory: WsFactory = officialWs
  ) {
    this.workflow = new FeishuWorkflow(repo, engine, vault, exporter, (s) => this.api(s));
    repo.bus.on("workflow", this.observe);
    this.timer = setInterval(() => this.tick(), 10000).unref();
    for (const c of this.configs()) {
      if (c.enabled) void this.connect(c.spaceId).catch(() => {});
    }
  }
  configs() {
    return this.repo.db
      .prepare("SELECT data FROM v30_feishu_configs")
      .all()
      .map((r) => JSON.parse(String(r.data)) as V.FeishuBridgeConfig);
  }
  config(spaceId: string): V.FeishuBridgeConfig {
    return (
      this.repo.find("feishu_configs", spaceId, spaceId) ?? {
        spaceId,
        enabled: false,
        connectionMode: "long_connection",
        appId: "",
        hasAppSecret: false,
        hasVerificationToken: false,
        hasEncryptKey: false,
        agentRelayEnabled: false,
        allowExternalAgentReplies: false,
        status: "disconnected"
      }
    );
  }
  private store(c: V.FeishuBridgeConfig) {
    return this.repo.put("feishu_configs", c.spaceId, c.spaceId, c);
  }
  private api(space: string) {
    let api = this.clients.get(space);
    if (!api) {
      const c = this.config(space);
      if (!c.appId || !c.hasAppSecret) throw badRequest("请先填写 App ID 和 App Secret");
      api = new FeishuApi(c, this.vault.read(vaultId(space, "appSecret")));
      this.clients.set(space, api);
    }
    return api;
  }
  configure(space: string, input: Static<typeof configInput>) {
    const c = this.config(space);
    const { appSecret, verificationToken, encryptKey, enabled, ...publicFields } = input;
    if (input.apiBaseUrl) publicFields.apiBaseUrl = apiOrigin(input.apiBaseUrl);
    const identityChange =
      (input.appId && c.appId && input.appId !== c.appId) ||
      (publicFields.apiBaseUrl && publicFields.apiBaseUrl !== apiOrigin(c.apiBaseUrl));
    if (identityChange && c.hasAppSecret && !appSecret)
      throw badRequest("更改应用或服务地址时，请重新输入 App Secret");
    if (input.appId && this.configs().some((x) => x.spaceId !== space && x.appId === input.appId))
      throw invalidState("此应用已绑定其他空间");
    const restart =
      identityChange ||
      fields.some((k) => input[k] !== undefined) ||
      (input.connectionMode && input.connectionMode !== c.connectionMode);
    if (restart || enabled === false) {
      this.stopSocket(space);
      c.status = "disconnected";
      c.enabled = false;
    }
    this.clients.delete(space);
    return this.repo.atomic(() => {
      Object.assign(c, publicFields);
      if (!c.agentRelayChatId) {
        delete c.agentRelayChatId;
        c.agentRelayEnabled = false;
      }
      if (!c.agentRelayEnabled) c.allowExternalAgentReplies = false;
      if (identityChange) {
        delete c.botName;
        delete c.botOpenId;
        delete c.lastConnectedAt;
      }
      for (const field of fields) {
        if (input[field] === undefined && !identityChange) continue;
        const value = input[field],
          ref = vaultId(space, field);
        if (value) this.vault.bind(ref, value);
        else this.vault.remove(ref);
        const flag = {
          appSecret: "hasAppSecret",
          verificationToken: "hasVerificationToken",
          encryptKey: "hasEncryptKey"
        } as const;
        c[flag[field]] = !!value;
      }
      // Persist the requested long connection with its credentials so a restart can resume it.
      if (enabled && c.connectionMode === "long_connection") c.enabled = true;
      return this.store(c);
    });
  }
  async test(space: string) {
    const api = this.api(space),
      result = await api.test();
    if (this.clients.get(space) !== api) throw invalidState("配置已更新，请重新测试");
    this.store({ ...this.config(space), botOpenId: result.botOpenId, botName: result.botName });
    return result;
  }
  private stopSocket(space: string) {
    const socket = this.sockets.get(space);
    this.sockets.delete(space);
    this.connections.delete(space);
    socket?.close();
  }
  disconnect(space: string) {
    this.stopSocket(space);
    this.clients.delete(space);
    return this.store({ ...this.config(space), enabled: false, status: "disconnected" });
  }
  async connect(space: string, onTested?: (result: Awaited<ReturnType<FeishuApi["test"]>>) => void) {
    const old = this.connections.get(space);
    if (old) return old;
    const c = this.config(space);
    if (c.status === "connected" && c.enabled && (c.connectionMode === "webhook" || this.sockets.has(space)))
      return c;
    if (c.connectionMode === "webhook" && !c.hasVerificationToken && !c.hasEncryptKey)
      throw badRequest("HTTP 回调需要 Verification Token 或 Encrypt Key");
    this.stopSocket(space);
    delete c.lastError;
    this.store({ ...c, status: "connecting", enabled: true });
    const status = (state: V.FeishuBridgeStatus) => {
      const current = this.config(space);
      if (state === "connected") {
        current.lastConnectedAt = now();
        delete current.lastError;
      }
      if (state === "error") current.lastError = "飞书长连接已断开，请重试";
      return this.store({ ...current, status: state });
    };
    const pending: Promise<V.FeishuBridgeConfig> = Promise.resolve().then(async () => {
      const result = await this.test(space);
      if (this.connections.get(space) !== pending || this.closing) throw invalidState("连接已取消");
      onTested?.(result);
      if (c.connectionMode === "long_connection") {
        const ws = this.factory({
          appId: c.appId,
          appSecret: this.vault.read(vaultId(space, "appSecret")),
          domain: apiOrigin(c.apiBaseUrl),
          receive: (body) => {
            if (this.sockets.get(space) !== ws) throw forbidden("连接已失效");
            return this.receive(space, body);
          },
          status: (state) => {
            if (this.sockets.get(space) === ws) status(state);
          }
        });
        this.sockets.set(space, ws);
        await ws.start();
      }
      if (this.connections.get(space) !== pending || this.closing) throw invalidState("连接已取消");
      return status("connected");
    });
    this.connections.set(space, pending);
    try {
      return await pending;
    } catch (e) {
      if (this.connections.get(space) === pending) {
        this.stopSocket(space);
        this.store({
          ...this.config(space),
          status: "error",
          lastError: e instanceof DomainError ? e.message : "无法连接飞书服务，请检查网络和应用权限"
        });
      }
      throw e;
    } finally {
      if (this.connections.get(space) === pending) this.connections.delete(space);
    }
  }
  async webhook(space: string | undefined, raw: Buffer, headers: IncomingHttpHeaders) {
    const candidates = (space ? [this.config(space)] : this.configs()).filter(
      (c) => c.connectionMode === "webhook" && c.hasAppSecret
    );
    const verified = candidates.flatMap((c) => {
      try {
        return [{ c, body: authenticateEvent(c, this.vault, raw, headers) }];
      } catch {
        return [];
      }
    });
    if (verified.length !== 1) throw forbidden("飞书回调校验失败，请检查应用、令牌及签名");
    const { c, body } = verified[0]!;
    if (body.type === "url_verification") return { challenge: check(V.str, body.challenge) };
    return this.receive(c.spaceId, body);
  }
  private async receive(space: string, body: EventBody) {
    const config = this.config(space);
    if (!config.enabled || this.closing) throw forbidden("飞书接入已停用");
    const kind = body.header?.event_type;
    if (!["card.action.trigger", "im.message.receive_v1"].includes(kind)) return {};
    const event = body.event;
    if (
      !event ||
      typeof event !== "object" ||
      !(kind === "card.action.trigger" ? event.action && event.operator : event.message && event.sender)
    )
      throw badRequest("飞书事件缺少操作或发送者");
    const id = check(V.str, body.header?.event_id ?? event.message?.message_id);
    // Persist only dispatch data. SDK headers can contain verification credentials.
    const clean =
      kind === "card.action.trigger"
        ? { operator: event.operator, action: event.action, context: event.context }
        : { message: event.message, sender: event.sender };
    const work: Work = { type: "in", kind, event: clean };
    const sensitive =
      clean.action?.value?.action === "bind_ai" ||
      (typeof clean.message?.content === "string" && clean.message.content.includes("绑定"));
    const task = this.enqueue(space, "in:" + config.appId + ":" + id, work, sensitive);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        task,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(kind === "card.action.trigger" ? accepted : {}), 800);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private observe = (space: string, runId: string | null, kind: string, entity: string, cursor: number) => {
    if (!runId || this.closing || !(watched.has(kind) || kind.startsWith("card."))) return;
    const c = this.repo.find("feishu_configs", space, space);
    if (!c?.enabled) return;
    const id = "out:" + c.appId + ":" + cursor,
      work: Work = { type: "out", kind, entity, runId };
    this.repo.db.prepare("INSERT INTO v30_feishu_events VALUES(?,?,?)").run(space, id, JSON.stringify({ work }));
    afterCommit(this.repo.db, () => {
      void this.enqueue(space, id, work).catch(() => {});
    });
  };
  private enqueue(space: string, id: string, work: Work, sensitive = false) {
    const key = space + ":" + id,
      active = this.active.get(key);
    if (active) return active;
    const db = this.repo.db;
    const existing = db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?").get(space, id);
    if (existing) {
      const state = JSON.parse(String(existing.data));
      if (state.done) return Promise.resolve(state.result ?? {});
    } else
      db.prepare("INSERT INTO v30_feishu_events VALUES(?,?,?) ON CONFLICT(spaceId,id) DO NOTHING").run(
        space,
        id,
        JSON.stringify(sensitive ? { sensitive: true } : { work })
      );
    const store = (data: object) =>
      db
        .prepare("UPDATE v30_feishu_events SET data=? WHERE spaceId=? AND id=?")
        .run(JSON.stringify(data), space, id);
    // Serialize edits and projections of a decision together. Other conversations can show
    // feedback while a model runs, and each member's DM/onboarding inputs stay in order.
    const decisionId = work.type === "out" ? (work.kind.startsWith("card.") ? work.entity : undefined) : work.event.action?.value?.cardId;
    const lane = JSON.stringify(decisionId ? [space, "decision", decisionId] : [space, work.type,
      work.type === "out" ? work.runId : work.event.operator?.open_id ?? work.event.sender?.sender_id?.open_id]);
    const task = (this.tasks.get(lane) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const c = this.config(space);
        if (!c.enabled || !id.startsWith((work.type === "in" ? "in:" : "out:") + c.appId + ":")) return {};
        try {
          const result =
            work.type === "out"
              ? await this.workflow.workflow(c, work.runId, work.kind, work.entity)
              : await this.workflow.receive(c, work.kind, work.event);
          store({ done: true, result });
          return result ?? {};
        } catch (e) {
          if (work.type === "out") throw e;
          const message = e instanceof DomainError ? e.message : "飞书操作未完成，请重新提交";
          const result = { toast: { type: "error", content: message } };
          store({ done: true, result });
          const open =
            work.event.operator?.open_id ??
            (work.event.message?.chat_type === "p2p" ? work.event.sender?.sender_id?.open_id : undefined);
          if (open)
            await this.api(space)
              .send(open, "open_id", "text", { text: message })
              .catch(() => {});
          return result;
        }
      })
      .finally(() => {
        this.active.delete(key);
        if (this.tasks.get(lane) === task) this.tasks.delete(lane);
      });
    this.active.set(key, task);
    this.tasks.set(lane, task);
    return task;
  }
  private async scanThread(c: V.FeishuBridgeConfig, t: V.FeishuRunThread, from: number) {
    const params = new URLSearchParams({
      container_id_type: "thread",
      container_id: t.threadId!,
      sort_type: "ByCreateTimeAsc",
      page_size: "50",
      start_time: String(Math.floor(from / 1000))
    });
    const seen = new Set<string>();
    for (;;) {
      const { data } = await this.api(c.spaceId).call("im/v1/messages?" + params);
      for (const m of data.items ?? []) {
        if (
          m.sender?.sender_type !== "app" ||
          [c.appId, c.botOpenId].includes(m.sender.id) ||
          m.msg_type !== "text"
        )
          continue;
        await this.receive(c.spaceId, {
          header: { event_id: "history:" + m.message_id, event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "app", sender_id: { open_id: m.sender.id } },
            message: {
              ...m,
              chat_id: t.chatId,
              root_id: t.rootMessageId,
              message_type: "text",
              content: m.body.content
            }
          }
        });
      }
      if (this.closing || !data.has_more || !data.page_token || seen.has(data.page_token)) return;
      seen.add(data.page_token);
      params.set("page_token", data.page_token);
    }
  }
  private tick() {
    if (this.wake || this.closing) return;
    this.wake = (async () => {
      for (const row of this.repo.db
        .prepare(
          "SELECT spaceId,id,data FROM v30_feishu_events WHERE json_extract(data,'$.work.type') IS NOT NULL"
        )
        .all()) {
        const s = String(row.spaceId);
        if (this.config(s).enabled)
          void this.enqueue(s, String(row.id), JSON.parse(String(row.data)).work).catch(() => {});
      }
      for (const row of this.repo.db
        .prepare("SELECT spaceId,target,appId FROM v30_feishu_cards WHERE pending IS NOT NULL")
        .all()) {
        const c = this.config(String(row.spaceId));
        if (c.enabled && c.appId === row.appId)
          await this.workflow.flushCard(c, String(row.target)).catch(() => {});
      }
      // Feishu can omit bot-authored messages from subscriptions. Read only threads with open runner jobs.
      for (const c of this.configs().filter(
        (c) => c.enabled && c.status === "connected" && c.agentRelayEnabled && c.allowExternalAgentReplies
      )) {
        for (const t of this.repo.list("feishu_threads", c.spaceId)) {
          if (
            !t.threadId ||
            t.chatId !== c.agentRelayChatId ||
            this.repo.get("runs", c.spaceId, t.runId).status !== "NEGOTIATING"
          )
            continue;
          const waiting = this.repo
            .list("dispatch_jobs", t.runId)
            .filter(
              (j) =>
                ["QUEUED_OFFLINE", "WAITING_WAKEUP"].includes(j.status) && j.request.actorRole === "member_proxy"
            );
          if (waiting.length)
            await this.scanThread(c, t, Math.min(...waiting.map((j) => Date.parse(j.createdAt)))).catch(() => {
              this.store({ ...this.config(c.spaceId), lastError: "无法读取协商话题，请核对群聊历史消息权限" });
            });
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.wake = undefined;
      });
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    this.repo.bus.off("workflow", this.observe);
    const pending = [...this.connections.values()];
    for (const s of this.sockets.keys()) this.stopSocket(s);
    await Promise.allSettled([...pending, this.wake, ...this.tasks.values()]);
  }
}
