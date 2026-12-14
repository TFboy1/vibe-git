import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { AESCipher, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { IncomingHttpHeaders } from "node:http";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, unavailable } from "../domain/errors.js";
import type { Vault } from "./vault.js";

export type EventBody = Record<string, any>;
export const maxFileBytes = 512 * 1024;
export function messageText(message: EventBody, botOpenId?: string) {
  const mention = botOpenId && message.mentions?.find((m: EventBody) => m.id?.open_id === botOpenId);
  let mentioned = !!mention, text = "";
  if (message.message_type === "text" || message.message_type === "post") {
    const body = JSON.parse(message.content);
    if (message.message_type === "text") text = typeof body?.text === "string" ? body.text : "";
    else {
      const post = body?.content ? body : body?.zh_cn ?? body?.en_us ?? Object.values(body ?? {})[0];
      const rows = Array.isArray(post?.content) ? post.content : [];
      text = [post?.title, ...rows.filter(Array.isArray).map((row: EventBody[]) => row.map(el => {
        if (el?.tag === "at" && botOpenId && el.user_id === botOpenId) mentioned = true;
        if (el?.tag === "text") return el.text;
        if (el?.tag === "a") return [el.text, el.href === el.text ? "" : el.href].filter(Boolean).join(" ") + " ";
        return "";
      }).join("").trim())].filter(Boolean).join("\n");
    }
  }
  if (mention?.key) text = text.replaceAll(mention.key, "");
  return { text: text.trim(), mentioned };
}
export type WsFactory = (options: {
  appId: string;
  appSecret: string;
  domain: string;
  receive: (body: EventBody) => Promise<unknown>;
  status: (state: V.FeishuBridgeStatus) => void;
}) => { start(): Promise<void>; close(): void };
export const officialWs: WsFactory = ({ appId, appSecret, domain, receive, status }) => {
  if (!/^cli_[0-9a-f]{16}$/i.test(appId)) throw badRequest("长连接 App ID 应为 cli_ 加 16 位十六进制字符");
  const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error });
  const handler = (type: string) => (data: EventBody) =>
    receive({
      header: { event_type: type, event_id: data.event_id, app_id: appId },
      event: data
    });
  dispatcher.register({
    "im.message.receive_v1": handler("im.message.receive_v1"),
    "card.action.trigger": handler("card.action.trigger")
  });
  let ready: () => void, fail: (error: Error) => void;
  const handshake = new Promise<void>((resolve, reject) => {
    ready = resolve;
    fail = reject;
  });
  const client = new WSClient({
    appId,
    appSecret,
    domain,
    loggerLevel: LoggerLevel.error,
    onReady: () => {
      status("connected");
      ready();
    },
    onError: () => {
      status("error");
      fail(unavailable("飞书长连接失败"));
    },
    onReconnecting: () => status("connecting"),
    onReconnected: () => status("connected")
  });
  return {
    async start() {
      const timer = setTimeout(() => fail(unavailable("飞书长连接握手超时")), 12000);
      try {
        await Promise.all([client.start({ eventDispatcher: dispatcher }), handshake]);
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      client.close({ force: true });
      fail(unavailable("飞书长连接已关闭"));
    }
  };
};

export const apiOrigin = (url = "https://open.feishu.cn") => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw badRequest("飞书服务地址无效");
  }
  if (
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash ||
    (u.protocol !== "https:" &&
      !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
  )
    throw badRequest("飞书服务需要 HTTPS，本机测试可用 HTTP");
  return u.origin;
};
export const vaultId = (space: string, field: string) => "feishu:" + space + ":" + field;
const equal = (a: unknown, b: string) =>
  typeof a === "string" &&
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
export function authenticateEvent(
  config: V.FeishuBridgeConfig,
  vault: Vault,
  raw: Buffer,
  headers: IncomingHttpHeaders
) {
  let data: EventBody;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    throw badRequest("飞书 JSON 无效");
  }
  if (!config.hasVerificationToken && !config.hasEncryptKey) throw forbidden("需要飞书回调验证凭据");
  const key = config.hasEncryptKey && vault.read(vaultId(config.spaceId, "encryptKey"));
  if (key) {
    if (typeof data?.encrypt !== "string") throw forbidden("需要加密回调");
    try {
      data = JSON.parse(new AESCipher(key).decrypt(data.encrypt));
    } catch {
      throw forbidden("飞书密文无效");
    }
    // Feishu's initial encrypted URL challenge can be unsigned.
    if (data.type !== "url_verification" || headers["x-lark-signature"]) {
      const timestamp = headers["x-lark-request-timestamp"],
        nonce = headers["x-lark-request-nonce"];
      if (
        typeof timestamp !== "string" ||
        !/^\d+$/.test(timestamp) ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
        typeof nonce !== "string" ||
        !equal(
          headers["x-lark-signature"],
          createHash("sha256")
            .update(timestamp + nonce + key)
            .update(raw)
            .digest("hex")
        )
      )
        throw forbidden("飞书签名无效");
    }
  }
  if (
    config.hasVerificationToken &&
    !equal(data.header?.token ?? data.token, vault.read(vaultId(config.spaceId, "verificationToken")))
  )
    throw forbidden("飞书验证令牌无效");
  const appId = data.header?.app_id ?? data.app_id;
  if (appId && appId !== config.appId) throw forbidden("飞书应用不匹配");
  return data;
}
export class FeishuApi {
  private token?: { value: string; until: number };
  private loading: Promise<string> | undefined;
  readonly origin: string;
  constructor(
    private config: V.FeishuBridgeConfig,
    private secret: string
  ) {
    this.origin = apiOrigin(config.apiBaseUrl);
  }
  private async request(path: string, method: string, body?: unknown, token?: string) {
    let res: Response, data: EventBody;
    try {
      res = await fetch(this.origin + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      data = (await res.json()) as EventBody;
    } catch {
      throw unavailable("无法读取飞书响应，请检查服务地址和本机网络");
    }
    if (!res.ok || data.code !== 0)
      throw unavailable(
        "飞书接口调用失败（" + (Number(data.code) || res.status) + "），请核对凭证、权限和应用发布状态"
      );
    return data;
  }
  private async accessToken() {
    if (this.token && Date.now() < this.token.until) return this.token.value;
    this.loading ??= this.request("/open-apis/auth/v3/tenant_access_token/internal", "POST", {
      app_id: this.config.appId,
      app_secret: this.secret
    })
      .then((data) => {
        if (typeof data.tenant_access_token !== "string") throw unavailable("飞书未返回访问令牌");
        this.token = {
          value: data.tenant_access_token,
          until: Date.now() + Math.max(1, Number(data.expire) - 60) * 1000
        };
        return this.token.value;
      })
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }
  async call(path: string, method = "GET", body?: unknown) {
    return this.request("/open-apis/" + path, method, body, await this.accessToken());
  }
  async downloadResource(messageId: string, fileKey: string) {
    if (![messageId, fileKey].every(s => typeof s === "string" && /^[\w-]+$/.test(s))) throw badRequest("飞书文件标识无效");
    const token = await this.accessToken();
    const res = await fetch(this.origin + "/open-apis/im/v1/messages/" + messageId + "/resources/" + fileKey + "?type=file",
      { headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!res.ok || !res.body || res.headers.get("content-type")?.includes("application/json")) {
      await res.body?.cancel();
      throw unavailable("无法下载飞书文件，请检查机器人的 im:resource 权限后重试");
    }
    const reader = res.body.getReader(), chunks: Uint8Array[] = [];
    let total = 0;
    try {
      if (Number(res.headers.get("content-length")) > maxFileBytes) throw badRequest("文档超过 512 KiB，请拆分后发送");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxFileBytes) throw badRequest("文档超过 512 KiB，请拆分后发送");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)); }
    catch { throw badRequest("文件编码无效，请另存为 UTF-8 的 .md 或 .txt 文档"); }
  }
  async test() {
    const bot = (await this.call("bot/v3/info/")).bot;
    if (!bot?.open_id) throw unavailable("未找到飞书机器人，请检查机器人能力");
    const chats: V.FeishuChatSummary[] = [];
    const seen = new Set<string>();
    let next = "";
    do {
      const { data } = await this.call(
        "im/v1/chats?page_size=100" + (next ? "&page_token=" + encodeURIComponent(next) : "")
      );
      for (const c of data.items ?? [])
        chats.push({
          chatId: c.chat_id,
          name: c.name || c.chat_id,
          ...(c.description ? { description: c.description } : {})
        });
      next = data.has_more ? data.page_token : "";
      if (next && seen.has(next)) throw unavailable("飞书群列表分页异常");
      seen.add(next);
    } while (next);
    return { botOpenId: String(bot.open_id), botName: String(bot.app_name || bot.name || "协作机器人"), chats };
  }
  async createGroup(name: string, memberOpenIds: string[], uuid: string = randomUUID()) {
    const { data } = await this.call("im/v1/chats?user_id_type=open_id&set_bot_manager=true&uuid=" + encodeURIComponent(uuid), "POST", {
      name, chat_mode: "group", chat_type: "private", external: false, ...(memberOpenIds.length ? { user_id_list: memberOpenIds } : {})
    });
    if (!data?.chat_id) throw unavailable("飞书未返回新群 ID");
    return String(data.chat_id);
  }
  addBotToGroup(chatId: string, botAppId: string) {
    return this.addGroupMembers(chatId, "app_id", [botAppId]);
  }
  async addGroupMembers(chatId: string, idType: "app_id" | "open_id", ids: string[]) {
    const { data } = await this.call("im/v1/chats/" + encodeURIComponent(chatId) + "/members?member_id_type=" + idType, "POST", { id_list: ids });
    if (data?.invalid_id_list?.length || data?.not_existed_id_list?.length)
      throw badRequest("部分成员或机器人未加入，请检查 ID、租户和可用范围");
    if (data?.pending_approval_id_list?.length) throw unavailable("入群申请待审批，请在批准后重试");
  }
  async botOpenId(chatId: string, appId: string): Promise<string | undefined> {
    // Feishu uses app_id for invitations and open_bot_id for text mentions.
    const query = new URLSearchParams({ container_id_type: "chat", container_id: chatId, sort_type: "ByCreateTimeDesc", page_size: "50" });
    const { data } = await this.call("im/v1/messages?" + query);
    const sender = data?.items?.map((m: EventBody) => m.sender)
      .find((s: EventBody | undefined) => s?.sender_type === "app" && s.id === appId && /^ou_[\w]+$/.test(s.open_bot_id));
    return sender?.open_bot_id;
  }
  async send(
    id: string,
    target: "open_id" | "chat_id",
    type: "interactive" | "text",
    content: object,
    uuid?: string
  ) {
    const { data } = await this.call("im/v1/messages?receive_id_type=" + target, "POST", {
      receive_id: id,
      msg_type: type,
      content: JSON.stringify(content),
      uuid
    });
    if (!data?.message_id) throw unavailable("飞书未返回消息 ID");
    return data as { message_id: string; thread_id?: string };
  }
  reply(root: string, text: string, uuid: string) {
    return this.call("im/v1/messages/" + encodeURIComponent(root) + "/reply", "POST", {
      msg_type: "text",
      content: JSON.stringify({ text }),
      reply_in_thread: true,
      uuid
    });
  }
  patch(id: string, card: object) {
    return this.call("im/v1/messages/" + encodeURIComponent(id), "PATCH", { content: JSON.stringify(card) });
  }
}
