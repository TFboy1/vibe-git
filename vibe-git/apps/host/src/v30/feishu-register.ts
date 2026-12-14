import { registerApp } from "@larksuiteoapi/node-sdk";
import { Type as T, type Static } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import QRCode from "qrcode";
import { badRequest, DomainError, notFound } from "../domain/errors.js";
import type { FeishuBridge } from "./feishu-bridge.js";
import { apiOrigin } from "./feishu-client.js";
import { admin } from "./rbac.js";
import { uid } from "./repository.js";

export type RegisterApp = typeof registerApp;
export const registerInput = V.object({
  domain: T.Optional(V.FeishuDomain), appId: T.Optional(V.str), createOnly: T.Optional(T.Boolean())
});
type Input = Static<typeof registerInput>;
type Session = V.FeishuRegisterSession;
type Terminal = "completed" | "cancelled" | "failed" | "expired";
interface Entry {
  state: Session;
  controller: AbortController;
  ready: () => void;
  timer?: NodeJS.Timeout;
  connecting?: boolean;
}
export class FeishuRegisterManager {
  private sessions = new Map<string, Entry>();
  private pending = new Map<string, Entry>();
  constructor(private bridge: FeishuBridge, private register: RegisterApp = registerApp) {}

  async start(member: V.Member, input: Input) {
    const space = member.spaceId;
    this.cancelPending(space);
    const state: Session = { sessionId: uid(), spaceId: space, domain: input.domain ?? "feishu", status: "starting" };
    let ready!: () => void;
    const firstUpdate = new Promise<void>(resolve => { ready = resolve; });
    const entry: Entry = { state, controller: new AbortController(), ready };
    this.sessions.set(state.sessionId, entry);
    this.pending.set(space, entry);
    entry.timer = setTimeout(() => this.finish(entry, "failed", "获取飞书授权码超时，请重新生成"), 30000).unref();
    const briefWait = setTimeout(ready, 1500);
    void this.run(entry, member, input);
    await firstUpdate;
    clearTimeout(briefWait);
    return state;
  }

  private async run(entry: Entry, member: V.Member, input: Input) {
    const { state, controller } = entry;
    const { spaceId, sessionId } = state;
    const repo = this.bridge.repo;
    let approved = false;
    try {
      const result = await this.register({
        domain: state.domain === "lark" ? "accounts.larksuite.com" : "accounts.feishu.cn",
        source: "vibe-git", signal: controller.signal,
        ...(input.appId ? { appId: input.appId } : {}),
        createOnly: input.createOnly ?? !input.appId,
        appPreset: { name: "Vibe-Git 协作助手", desc: "跨职能 AI 需求对齐与共识签收助手" },
        addons: {
          preset: false, scopes: { tenant: V.feishuTenantScopes },
          events: { items: { tenant: ["im.message.receive_v1"] } }, callbacks: { items: ["card.action.trigger"] }
        },
        onQRCodeReady: ({ url, expireIn }) => {
          if (controller.signal.aborted || approved) return;
          apiOrigin(new URL(url).origin);
          if (!Number.isSafeInteger(expireIn) || expireIn < 0) throw badRequest("飞书授权码无效");
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => this.finish(entry, "expired"), expireIn * 1000).unref();
          const expiresAt = new Date(Date.now() + expireIn * 1000).toISOString();
          QRCode.toString(url, { type: "svg", margin: 4 }, (error, qrSvg) => {
            if (controller.signal.aborted || approved) return;
            if (error) return this.finish(entry, "failed", "无法生成飞书二维码，请重新授权");
            Object.assign(state, { url, qrSvg, expireIn, expiresAt, status: "awaiting_scan" });
            entry.ready();
          });
        },
        onStatusChange: ({ status }) => {
          if (controller.signal.aborted || approved) return;
          if (status === "domain_switched") state.domain = "lark";
          else state.status = status;
        }
      });
      if (controller.signal.aborted) return;
      approved = true;
      clearTimeout(entry.timer);
      delete state.url;
      delete state.qrSvg;
      state.status = "polling";
      if (!result.client_id || !result.client_secret) throw badRequest("飞书未返回应用凭证");
      state.domain = result.user_info?.tenant_brand ?? state.domain;
      const open = result.user_info?.open_id;
      repo.atomic(() => {
        admin(repo, repo.get("members", spaceId, member.id));
        if (open) this.bridge.workflow.bindMember(spaceId, result.client_id, member.id, open);
        const previous = this.bridge.config(spaceId);
        this.bridge.configure(spaceId, {
          appId: result.client_id, appSecret: result.client_secret, connectionMode: "long_connection",
          enabled: true, apiBaseUrl: state.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn",
          ...(previous.appId !== result.client_id ? { agentRelayChatId: "" } : {})
        });
      });
      if (open) state.boundOpenId = open;
      entry.connecting = true;
      const config = await this.bridge.connect(spaceId, ({ chats }) => { state.chats = chats; });
      if (controller.signal.aborted) return;
      if (open) await this.bridge.workflow.welcome(config, repo.get("members", spaceId, member.id));
      if (controller.signal.aborted) return;
      Object.assign(state, { connected: true, botName: config.botName, botOpenId: config.botOpenId });
      repo.event(spaceId, null, "feishu.connected", sessionId);
      this.finish(entry, "completed");
    } catch (error) {
      if (controller.signal.aborted) return;
      // SDK/HTTP errors may contain credentials or device codes. Only expose known messages.
      const code = (error as { code?: string } | null)?.code;
      if (code === "expired_token") this.finish(entry, "expired");
      else if (code === "abort") this.finish(entry, "cancelled");
      else if (code === "access_denied") this.finish(entry, "failed", "飞书授权未获同意，请重新生成二维码");
      else if (approved) this.finish(entry, "failed", error instanceof DomainError ? error.message : "飞书已授权，连接未完成，请检查应用权限或重试连接");
      else this.finish(entry, "failed", "飞书授权失败，请检查网络并重新生成二维码");
    }
  }

  private finish(entry: Entry, status: Terminal, error?: string) {
    const { state } = entry;
    if (this.pending.get(state.spaceId) !== entry) return;
    this.pending.delete(state.spaceId);
    clearTimeout(entry.timer);
    state.status = status;
    if (error) state.error = error;
    delete state.qrSvg;
    delete state.url;
    if (status !== "completed") {
      entry.controller.abort();
      if (status === "cancelled" && entry.connecting) this.bridge.disconnect(state.spaceId);
    }
    entry.ready();
    entry.timer = setTimeout(() => this.sessions.delete(state.sessionId), 600000).unref();
  }
  private lookup(space: string, id: string) {
    const entry = this.sessions.get(id);
    if (!entry || entry.state.spaceId !== space) throw notFound("扫码接入会话不存在，请重新生成");
    return entry;
  }
  get(space: string, id: string) { return this.lookup(space, id).state; }
  cancel(space: string, id: string) {
    const entry = this.lookup(space, id);
    this.finish(entry, "cancelled");
    return entry.state;
  }
  cancelPending(space: string) {
    const entry = this.pending.get(space);
    if (entry) this.finish(entry, "cancelled");
  }
  close() {
    for (const entry of this.pending.values()) this.finish(entry, "cancelled");
    for (const entry of this.sessions.values()) clearTimeout(entry.timer);
    this.sessions.clear();
  }
}
