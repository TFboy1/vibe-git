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
  messageText,
  officialWs,
  vaultId,
  type EventBody,
  type WsFactory
} from "./feishu-client.js";
import { FeishuWorkflow } from "./feishu-workflow.js";
import type { Negotiator } from "./negotiation.js";
import type { GitExporter } from "./git-export.js";
import type { Vault } from "./vault.js";
import { FeishuRegisterManager, type RegisterApp } from "./feishu-register.js";
import { SpaceAssistant } from "./assistant.js";
import type { Mirrors } from "./mirror.js";
import type { ImGateway } from "./im-gateway.js";
import { admin } from "./rbac.js";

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
    reportChatEnabled: T.Boolean(),
    reportChatId: T.String({ pattern: "^oc_[A-Za-z0-9_-]+$" }),
    allowExternalAgentReplies: T.Boolean()
  }),
  { additionalProperties: false }
);
const watched = new Set([
  "run.created",
  "run.participant_added",
  "run.participants_updated",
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
  "run.frozen", "negotiation.failed", "run.dependency_blocked", "run.overlap_blocked",
  "LOCAL_RUNNER_OFFLINE", "dispatch.TIMED_OUT_ESCALATED", "FATAL_BLOCKER", "task.blocker", "run.closed", "run.completed"
]);
type Work =
  | { type: "out"; kind: string; runId: string; entity: string; notice?: V.SpaceNotice }
  | { type: "in"; kind: string; event: EventBody };
const accepted = { toast: { type: "info", content: "正在处理，结果将更新到卡片" } };
const localActions = new Set(["onboard_role", "onboard_goal", "onboard_delegation", "onboard_open", "onboard_list", "onboard_resume",
  "onboard_confirm", "tier", "preset", "agree", "bounce", "confirm_d", "withdraw_d", "micro_sync", "sign", "freeze", "grill_freeze",
  "assistant_confirm", "assistant_cancel"]);
export class FeishuBridge {
  readonly workflow: FeishuWorkflow;
  readonly registration: FeishuRegisterManager;
  readonly assistant: SpaceAssistant;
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
    mirrors: Mirrors, gateway: ImGateway,
    private factory: WsFactory = officialWs, registerApp?: RegisterApp
  ) {
    this.registration = new FeishuRegisterManager(this, registerApp);
    this.assistant = new SpaceAssistant(repo, engine, mirrors, exporter, this, gateway);
    this.workflow = new FeishuWorkflow(repo, engine, vault, exporter, (s) => this.api(s), this.assistant);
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
    if (input.reportChatEnabled && !(input.reportChatId || (!identityChange && c.reportChatId)))
      throw badRequest("请指定汇报群 ID，或在群内 @机器人 设置当前群");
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
      if (identityChange || (input.agentRelayChatId !== undefined && input.agentRelayChatId !== c.agentRelayChatId)) {
        delete c.externalBots;
        this.repo.db.prepare("DELETE FROM v30_feishu_threads WHERE scope=?").run(space);
        this.repo.db.prepare("DELETE FROM v30_feishu_events WHERE spaceId=? AND id LIKE 'relay-create:%'").run(space);
      }
      if (identityChange || input.reportChatEnabled === false || (input.reportChatId && input.reportChatId !== c.reportChatId)) {
        if (c.reportChatId) this.repo.db.prepare("UPDATE v30_feishu_cards SET pending=NULL WHERE spaceId=? AND recipient=? AND target LIKE ?")
          .run(space, c.reportChatId, "%:report:%");
        if (identityChange) { delete c.reportChatId; delete c.reportChatEnabled; }
      }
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
  unbind(actor: V.Member) {
    admin(this.repo, actor);
    const space = actor.spaceId, db = this.repo.db;
    this.registration.cancelPending(space);
    this.stopSocket(space);
    this.clients.delete(space);
    return this.repo.atomic(() => {
      for (const member of this.repo.activeMembers(space)) {
        if (!member.imHandles?.feishu) continue;
        delete member.imHandles.feishu;
        this.repo.put("members", space, member.id, member);
      }
      for (const field of fields) this.vault.remove(vaultId(space, field));
      for (const table of ["bindings", "events", "cards"])
        db.prepare("DELETE FROM v30_feishu_" + table + " WHERE spaceId=?").run(space);
      db.prepare("DELETE FROM v30_feishu_threads WHERE scope=?").run(space);
      db.prepare("DELETE FROM v30_feishu_configs WHERE scope=?").run(space);
      db.prepare("DELETE FROM v30_assistant_pending WHERE spaceId=? AND json_extract(action,'$.action.tool')='unbind_feishu_app'").run(space);
      this.repo.event(space, null, "feishu.unbound", space);
      return this.config(space);
    });
  }
  async createRelayGroup(actor: V.Member, input: Static<typeof V.relayInput>) {
    admin(this.repo, actor);
    const space = actor.spaceId, config = this.config(space);
    if (config.agentRelayEnabled && config.agentRelayChatId) return config;
    const api = this.api(space);
    const db = this.repo.db, checkpoint = "relay-create:" + config.appId;
    const members = db.prepare("SELECT openId FROM v30_feishu_bindings WHERE spaceId=? AND appId=? ORDER BY openId").all(space, config.appId).map(r => String(r.openId));
    const name = input.name ?? (this.repo.get("spaces", "", space).name.slice(0, 40) + " · Agent 协商群");
    const saved = db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?").get(space, checkpoint);
    const chatId: string = saved ? JSON.parse(String(saved.data)).chatId
      : await api.createGroup(name, members.slice(0,50), hash(space + ":" + config.appId + ":relay").slice(0, 32));
    if (this.clients.get(space) !== api) throw invalidState("机器人配置已变更，请刷新协商群");
    if (saved || members.length > 50) {
      db.prepare("INSERT INTO v30_feishu_events VALUES(?,?,?) ON CONFLICT(spaceId,id) DO NOTHING").run(space, checkpoint, JSON.stringify({chatId}));
      // Feishu caps creation at 50 invitees. On a retry, membership additions are idempotent.
      for (let i=saved ? 0 : 50; i<members.length; i+=50) await api.addGroupMembers(chatId, "open_id", members.slice(i,i+50));
    }
    admin(this.repo, actor);
    if (this.clients.get(space) !== api) throw invalidState("机器人配置已变更，请刷新协商群");
    return this.repo.atomic(() => {
      db.prepare("DELETE FROM v30_feishu_events WHERE spaceId=? AND id=?").run(space, checkpoint);
      return this.store({ ...this.config(space), agentRelayEnabled: true, agentRelayChatId: chatId });
    });
  }
  async inviteBot(actor: V.Member, input: Static<typeof V.botInput>) {
    admin(this.repo, actor);
    const space = actor.spaceId, c = this.config(space);
    this.repo.activeMember(space, input.memberId);
    if (!c.agentRelayEnabled || !c.agentRelayChatId) throw invalidState("请先创建或选择协商群");
    if (input.appId === c.appId) throw badRequest("请输入队友的机器人应用 ID");
    const api = this.api(space);
    await api.addBotToGroup(c.agentRelayChatId, input.appId);
    const known = this.configs().find(config => config.appId === input.appId && apiOrigin(config.apiBaseUrl) === api.origin);
    const openId = input.openId ?? known?.botOpenId ?? await api.botOpenId(c.agentRelayChatId, input.appId).catch(() => undefined);
    admin(this.repo, actor);
    this.repo.activeMember(space, input.memberId);
    const current = this.config(space);
    if (this.clients.get(space) !== api || c.agentRelayChatId !== current.agentRelayChatId) throw invalidState("协商群已切换，请重新邀请");
    const bots = current.externalBots ?? [];
    const existing = bots.find(b => b.appId === input.appId);
    if (existing && existing.memberId !== input.memberId) throw invalidState("该机器人已经关联其他队友");
    const bot = { ...existing, ...input, ...(openId ? { openId } : {}) };
    this.store({ ...current, allowExternalAgentReplies: true, externalBots: [...bots.filter(b => b.memberId !== input.memberId), bot] });
    return bot;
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
    let assistantText = "";
    if (clean.message) {
      try {
        const parsed = messageText(clean.message, config.botOpenId);
        if (parsed.mentioned || clean.message.chat_type === "p2p") assistantText = parsed.text;
      } catch { /* The workflow validates malformed messages. */ }
    }
    const sensitive = ["bind_ai", "assistant_form"].includes(clean.action?.value?.action)
      || /^绑定\s/.test(assistantText) || V.isSettingsMessage(assistantText);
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
  private observe = (space: string, runId: string | null, kind: string, entity: string, cursor: number, notice?: V.SpaceNotice) => {
    if (!runId || this.closing || !(watched.has(kind) || kind.startsWith("card."))) return;
    const c = this.repo.find("feishu_configs", space, space);
    if (!c?.enabled) return;
    const id = "out:" + c.appId + ":" + cursor,
      work: Work = { type: "out", kind, entity, runId, ...(notice ? { notice } : {}) };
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
    // Instant callbacks validate live revisions. A slow model or an outgoing PATCH must not hold their response lane.
    const instant = work.type === "in" && localActions.has(work.event.action?.value?.action);
    const lane = instant ? key : JSON.stringify(decisionId ? [space, "decision", decisionId] : [space, work.type,
      work.type === "out" ? work.runId : work.event.operator?.open_id ?? work.event.sender?.sender_id?.open_id]);
    const task = (this.tasks.get(lane) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const c = this.config(space);
        if (!c.enabled || !id.startsWith((work.type === "in" ? "in:" : "out:") + c.appId + ":")) return {};
        try {
          const result =
            work.type === "out"
              ? await this.workflow.workflow(c, work.runId, work.kind, work.entity, work.notice)
              : await this.workflow.receive(c, work.kind, work.event);
          store({ done: true, result });
          return result ?? {};
        } catch (e) {
          if (work.type === "out") throw e;
          const message = e instanceof DomainError ? e.message : "飞书操作未完成，请重新提交";
          const result = { toast: { type: "error", content: message } };
          store({ done: true, result });
          const open = work.event.message?.chat_type === "p2p" ? work.event.sender?.sender_id?.open_id : undefined;
          if (open) {
            this.workflow.rememberDmChat(c, open, work.event.message?.chat_id, true);
            await this.workflow.sendDmText(c, open, message).catch((err) => {
              console.warn("[feishu] dm text failed:", err instanceof Error ? err.message : String(err));
            });
          }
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
            sender: { sender_type: "app", sender_id: { app_id: m.sender.id, open_id: m.sender.open_bot_id } },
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
          await this.workflow.flushCard(c, String(row.target)).catch((e) => {
            console.warn("[feishu] card retry failed:", row.target, e instanceof Error ? e.message : String(e));
          });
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
    this.registration.close();
    clearInterval(this.timer);
    this.repo.bus.off("workflow", this.observe);
    const pending = [...this.connections.values()];
    for (const s of this.sockets.keys()) this.stopSocket(s);
    await Promise.allSettled([...pending, this.wake, ...this.tasks.values()]);
  }
}
