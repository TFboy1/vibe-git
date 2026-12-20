import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import QRCode from "qrcode";
import type { EventBody, WsFactory } from "../src/v30/feishu-client.js";
import type { RegisterApp } from "../src/v30/feishu-register.js";
import { buildApp } from "../src/app.js";
import { signCards } from "../src/v30/feishu-cards.js";
import { Negotiator } from "../src/v30/negotiation.js";
import { HostCompute } from "../src/v30/compute.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
type Wire = { id: string; recipient?: string; receiveIdType?: string | null; root?: string; content: EventBody; updates: { method: string; content: EventBody }[] };
interface Fake {
  historyMessages: EventBody[];
  groups: EventBody[];
  invitedBots: EventBody[];
  invitedUsers: EventBody[];
  blockOpenIds: Set<string>;
  origin: string;
  secret: string;
  messages: Wire[];
  requests: string[];
  actionMessage(value: EventBody, recipient: string): Wire | undefined;
  applyCard(msg: Wire | undefined, result: EventBody): void;
  close(): Promise<void>;
}
const fixtureUrl = new URL("../../../scripts/vnext-e2e-fixtures.mjs", import.meta.url).href;
const profile = {
  displayName: "空间发起人",
  roles: ["pm"],
  ownedModuleIds: [],
  kind: "stakeholder",
  defaultDelegationMode: "tiered"
};
const dm = (open: string, text: string) => ({
  sender: { sender_type: "user", sender_id: { open_id: open } },
  message: {
    message_id: randomUUID(),
    chat_type: "p2p",
    chat_id: "dm",
    message_type: "text",
    content: JSON.stringify({ text })
  }
});
const msgType = "im.message.receive_v1",
  actType = "card.action.trigger";
const body = (type: string, event: object, id: string = randomUUID()) => ({
  schema: "2.0",
  header: { app_id: "cli_fe15800000000001", event_type: type, event_id: id },
  event
});
const buttons = (content: EventBody): EventBody[] => [
  ...(content.elements ?? []).flatMap((e: EventBody) => [...(e.actions ?? []), ...buttons(e)]),
  ...(content.tag === "button" ? [content] : [])
];
const titles = (wire: Wire) => wire.updates.map(u => [u.method, u.content.header?.title.content]);
async function setup(scenario: "human" | "relay" = "human", register?: RegisterApp) {
  const fake: Fake = await (await import(fixtureUrl)).fakeFeishu();
  cleanup.push(fake.close);
  const dir = mkdtempSync(join(tmpdir(), "vg-feishu-")),
    dbPath = join(dir, "store.db");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  let receiver: Parameters<WsFactory>[0]["receive"] | undefined;
  const close = vi.fn(),
    start = vi.fn(async () => {});
  const beforeTurn = vi.fn(async (_data: EventBody) => {});
  const app = await buildApp({
    dataDir: dir,
    dbPath,
    backupDatabase: false,
    ...(register ? { v30FeishuRegisterApp: register } : {}),
    v30FeishuWsFactory: (options) => {
      receiver = options.receive;
      return { close, start };
    },
    v30Transport: async (_url, init) => {
      const input = JSON.parse(String(init?.body)),
        raw = input.messages.at(-1).content;
      const data = JSON.parse(raw.slice(16, -17));
      await beforeTurn(data);
      const user = new Headers(init?.headers).get("authorization")!.endsWith("alpha-key") ? "甲" : "乙";
      let output: unknown;
      if (data.currentMemberId) output = { tool: "unbind_feishu_app" };
      else if (data.roles) {
        const red = {
          id: "red",
          domain: data.roles[0],
          parentId: null,
          tier: "HARD",
          statement: "保留" + user + "的旧版接口",
          moduleId: "接口",
          clauseId: "red-" + user,
          supportingAnchors: []
        };
        const ux = { ...red, id: "ux", tier: "FLEXIBLE", statement: user + "的显示方式", clauseId: "shared-ui" };
        output = {
          question: "你希望怎样验收？",
          nodes: [red, ux, ...(scenario === "human" ? [{ ...ux, id: "accept", clauseId: "shared-accept" }] : [])]
        };
      } else if (data.phase) {
        const t = data.trees[0];
        output = {
          actions:
            data.phase === "FACTS"
              ? [
                  {
                    kind: scenario === "relay" ? "query" : "challenge",
                    grillTreeId: t.id,
                    nodeId: "red",
                    targetMemberId: t.ownerMemberId,
                    question: "能否确认兼容约定？",
                    anchors: []
                  }
                ]
              : [],
          contracts: [],
          tasks: []
        };
      } else if (data.conflict) output = { clear: true, notes: "范围、影响和验收条件已明确" };
      else throw Error("unexpected model call");
      return Response.json({
        choices: [{ message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 8, completion_tokens: 6 }
      });
    }
  });
  cleanup.push(() => app.close());
  const made = await app.inject({ method: "POST", url: "/api/v30/spaces", payload: { name: "团队", profile } });
  const { space, member } = made.json(),
    cookie = made.headers["set-cookie"]!.toString().split(";")[0]!;
  const base = "/api/v30/spaces/" + space.id;
  async function call(path: string, method: "POST" | "GET" | "PUT" = "GET", payload?: EventBody) {
    const res = await app.inject({
      url: base + path,
      method,
      headers: { cookie },
      ...(payload ? { payload } : {})
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }
  const db = new DatabaseSync(dbPath);
  cleanup.push(() => db.close());
  const config = async (extra: EventBody = {}) =>
    call("/feishu/config", "PUT", {
      appId: "cli_fe15800000000001",
      appSecret: fake.secret,
      apiBaseUrl: fake.origin,
      ...extra
    });
  const push = async (type: string, event: object, id?: string) =>
    (await receiver!(body(type, event, id))) as EventBody;
  const card = async (open: string, action: string, filter: (v: EventBody) => boolean = () => true) => {
    let match: EventBody | undefined;
    await vi.waitFor(
      () => {
        match = fake.messages
          .filter((m) => m.recipient === open)
          .flatMap((m) => buttons(m.content))
          .map((b) => b.value)
          .find((v) => v?.action === action && filter(v));
        expect(match, "missing " + open + " " + action).toBeTruthy();
      },
      { timeout: 3500, interval: 20 }
    );
    return match!;
  };
  const click = async (open: string, value: EventBody, fields: object = {}, chatId?: string) => {
    const msg = fake.actionMessage(value, chatId ?? open);
    const result = await push(actType, { operator: { open_id: open }, action: { value, form_value: fields },
      context: { open_message_id: msg?.id, open_chat_id: chatId } });
    fake.applyCard(msg, result);
    return result;
  };
  const run = (id: string): V.Run =>
    JSON.parse(String(db.prepare("SELECT data FROM v30_runs WHERE id=?").get(id)?.data));
  const runs = () => db.prepare("SELECT id FROM v30_runs WHERE scope=? ORDER BY rowid").all(space.id).map(row => run(String(row.id)));
  const state = (memberId = member.id) => JSON.parse(String(db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?")
    .get(space.id, "onboard:cli_fe15800000000001:" + memberId)?.data));
  const wire = (open: string, action: string) => fake.messages.find(m => m.recipient === open &&
    buttons(m.content).some(b => b.value?.action === action))!;
  async function connectMember(open: string) {
    await config();
    await call("/feishu/connect", "POST");
    await push(msgType, dm(open, (await call("/feishu/link", "POST")).command));
    await call("/me/credential", "PUT", { provider: "openai", model: "gpt-4o-mini", apiKey: "alpha-key" });
  }
  return { fake, app, space, member, cookie, call, db, config, push, card, click, run, runs, state, wire, connectMember, beforeTurn, close, start };
}
const qrUrl = "https://accounts.feishu.cn/activate?user_code=test";
function redirectOpenApi(fake: Fake, origin = "https://open.feishu.cn") {
  const native = fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
    const u = new URL(String(url));
    expect(u.origin).toBe(origin);
    return native(fake.origin + u.pathname + u.search, init);
  });
}
function deviceFlow(expireIn = 600) {
  const scans: {
    options: Parameters<RegisterApp>[0];
    resolve: (result: Awaited<ReturnType<RegisterApp>>) => void;
    reject: (reason: unknown) => void;
  }[] = [];
  const register: RegisterApp = options => new Promise((resolve, reject) => {
    scans.push({ options, resolve, reject });
    options.onQRCodeReady({ url: qrUrl, expireIn });
  });
  return { scans, register };
}
describe("飞书扫码接入", () => {
  it("生成真实二维码，按租户域名连接，保留成员资料，数据库和 API 仅含加密凭证", async () => {
    const { register, scans } = deviceFlow();
    const f = await setup("human", register);
    // A previously configured custom origin must never receive a newly issued app secret.
    await f.config({ apiBaseUrl: "https://previous.example" });
    redirectOpenApi(f.fake, "https://open.larksuite.com");
    const appId = "cli_fe15800000000002";
    const started = await f.call("/feishu/register/start", "POST", { appId, createOnly: false });
    expect(V.conforms(V.FeishuRegisterSession, started)).toBe(true);
    expect(started).toMatchObject({ spaceId: f.space.id, status: "awaiting_scan", domain: "feishu", url: qrUrl, expireIn: 600 });
    expect(Date.parse(started.expiresAt)).toBeGreaterThan(Date.now() + 590000);
    expect(started.qrSvg).toBe(await QRCode.toString(qrUrl, { type: "svg", margin: 4 }));
    const scan = scans[0]!, path = "/feishu/register/" + started.sessionId;
    expect(scan.options).toMatchObject({
      appId, createOnly: false, domain: "accounts.feishu.cn",
      appPreset: { name: "Vibe-Git 协作助手", desc: "跨职能 AI 需求对齐与共识签收助手" },
      addons: { preset: false, scopes: { tenant: ["im:message", "im:message:send_as_bot", "im:message.p2p_msg:readonly",
        "im:message.group_at_msg:readonly", "im:chat:readonly", "im:chat", "contact:user.base:readonly", "im:resource", "docx:document:readonly"] },
        events: { items: { tenant: ["im.message.receive_v1"] } }, callbacks: { items: ["card.action.trigger"] } }
    });
    for (const status of ["slow_down", "polling"] as const) {
      scan.options.onStatusChange!({ status });
      expect((await f.call(path)).status).toBe(status);
    }
    scan.options.onStatusChange!({ status: "domain_switched" });
    expect((await f.call(path)).domain).toBe("lark");
    const updated = await f.app.inject({ url: "/api/v30/spaces/" + f.space.id + "/me", method: "PATCH",
      headers: { cookie: f.cookie }, payload: { ...profile, displayName: "新名字", imHandles: { slack: "U123" } } });
    expect(updated.statusCode).toBe(200);
    scan.resolve({ client_id: appId, client_secret: f.fake.secret, user_info: { open_id: "ou_scanner", tenant_brand: "lark" } });
    const done = await vi.waitFor(async () => {
      const session = await f.call(path);
      expect(session.status).toBe("completed");
      return session;
    });
    expect(done).toMatchObject({ botName: "共识助手", botOpenId: "ou_host", boundOpenId: "ou_scanner", connected: true,
      chats: [{ chatId: "oc_relay" }, { chatId: "oc_project" }] });
    expect(done).not.toHaveProperty("url");
    const welcome = f.wire("ou_scanner", "onboard_confirm");
    expect(titles(welcome)).toEqual([["POST", "开始协作前，先点选 3 个问题"]]);
    expect(welcome.content.elements.filter((e: EventBody) => e.text?.content?.startsWith("问题 "))).toHaveLength(3);
    expect(f.runs()).toHaveLength(0);
    const config = await f.call("/feishu/config");
    expect(config).toMatchObject({ appId, hasAppSecret: true, enabled: true, status: "connected",
      connectionMode: "long_connection", apiBaseUrl: "https://open.larksuite.com" });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.fake.requests.filter(p => p.endsWith("/bot/v3/info/"))).toHaveLength(1);
    expect(f.fake.requests.filter(p => p.endsWith("/chats"))).toHaveLength(2);
    expect((await f.call("")).member).toEqual({ ...f.member, displayName: "新名字", imHandles: { slack: "U123", feishu: "ou_scanner" } });
    expect(f.db.prepare("SELECT memberId FROM v30_feishu_bindings WHERE appId=? AND openId=?").get(appId, "ou_scanner")?.memberId).toBe(f.member.id);
    expect(await f.call("/events")).toContainEqual(expect.objectContaining({ kind: "feishu.connected", entityId: done.sessionId }));
    expect(f.db.prepare("SELECT ciphertext FROM v30_vault WHERE memberId=?").get("feishu:" + f.space.id + ":appSecret")?.ciphertext).toBeTruthy();
    for (const { name } of f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'v30_*'").all())
      expect(JSON.stringify(f.db.prepare("SELECT * FROM " + name).all())).not.toContain(f.fake.secret);
    expect(JSON.stringify([started, done, config])).not.toContain(f.fake.secret);
  });
  it("取消、替换和 Host 关闭都中止设备授权，忽略迟到的成功和状态回调", async () => {
    const { scans, register } = deviceFlow(), f = await setup("human", register);
    const start = () => f.call("/feishu/register/start", "POST", { domain: "lark", createOnly: true });
    const first = await start(), second = await start();
    expect(scans[0]!.options.signal!.aborted).toBe(true);
    expect(scans[1]!.options).toMatchObject({ domain: "accounts.larksuite.com", createOnly: true });
    const cancelled = "/feishu/register/" + second.sessionId;
    expect((await f.call(cancelled + "/cancel", "POST")).status).toBe("cancelled");
    for (const scan of scans) {
      expect(scan.options.signal!.aborted).toBe(true);
      scan.options.onStatusChange!({ status: "polling" });
      scan.resolve({ client_id: "late", client_secret: "late-secret" });
    }
    expect((await f.call("/feishu/register/" + first.sessionId)).status).toBe("cancelled");
    expect((await f.call(cancelled)).status).toBe("cancelled");
    expect((await f.call("/feishu/config")).hasAppSecret).toBe(false);
    expect(f.start).not.toHaveBeenCalled();
    await start();
    await f.app.close();
    expect(scans[2]!.options.signal!.aborted).toBe(true);
    scans[2]!.resolve({ client_id: "closed", client_secret: "closed-secret" });
  });
  it.each([["access_denied", "failed"], ["expired_token", "expired"], ["unknown", "failed"]])(
    "将 SDK %s 转成安全的终态", async (code, status) => {
      const { scans, register } = deviceFlow(), f = await setup("human", register);
      const started = await f.call("/feishu/register/start", "POST");
      scans[0]!.reject({ code, description: f.fake.secret });
      const result = await f.call("/feishu/register/" + started.sessionId);
      expect(result.status).toBe(status);
      expect(JSON.stringify(result)).not.toContain(f.fake.secret);
      expect(result).not.toHaveProperty("qrSvg");
      expect(f.start).not.toHaveBeenCalled();
    });
  it("二维码到期主动中止仍在等待的 SDK", async () => {
    const { scans, register } = deviceFlow(0), f = await setup("human", register);
    const started = await f.call("/feishu/register/start", "POST");
    await vi.waitFor(async () => expect((await f.call("/feishu/register/" + started.sessionId)).status).toBe("expired"));
    expect(scans[0]!.options.signal!.aborted).toBe(true);
  });
  it("长连接失败时保留已加密的凭据以便重试，没有 open_id 时保持成员原样", async () => {
    const { scans, register } = deviceFlow(), f = await setup("human", register);
    redirectOpenApi(f.fake);
    f.start.mockRejectedValueOnce(Error(f.fake.secret));
    const started = await f.call("/feishu/register/start", "POST");
    scans[0]!.resolve({ client_id: "cli_fe15800000000001", client_secret: f.fake.secret });
    await vi.waitFor(async () => {
      const result = await f.call("/feishu/register/" + started.sessionId);
      expect(result.status).toBe("failed");
      expect(JSON.stringify(result)).not.toContain(f.fake.secret);
      expect(result).not.toHaveProperty("boundOpenId");
    });
    const config = await f.call("/feishu/config");
    expect(config).toMatchObject({ enabled: true, hasAppSecret: true, status: "error" });
    expect(JSON.stringify(config)).not.toContain(f.fake.secret);
    expect((await f.call("")).member).toEqual(f.member);
    expect((await f.call("/feishu/connect", "POST")).status).toBe("connected");
    expect(scans).toHaveLength(1);
  });
  it("握手期间取消会关闭套接字，迟到握手不会发布连接成功", async () => {
    const { scans, register } = deviceFlow(), f = await setup("human", register);
    redirectOpenApi(f.fake);
    let handshake!: () => void;
    f.start.mockImplementationOnce(() => new Promise<void>(resolve => { handshake = resolve; }));
    const started = await f.call("/feishu/register/start", "POST"), path = "/feishu/register/" + started.sessionId;
    scans[0]!.resolve({ client_id: "cli_fe15800000000001", client_secret: f.fake.secret });
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
    await f.call(path + "/cancel", "POST");
    expect(f.close).toHaveBeenCalledOnce();
    handshake();
    expect((await f.call(path)).status).toBe("cancelled");
    expect(await f.call("/feishu/config")).toMatchObject({ enabled: false, status: "disconnected" });
    expect((await f.call("/events")).some((e: EventBody) => e.kind === "feishu.connected")).toBe(false);
  });
  it("二维码准备较慢时先返回 starting，仍可获取并取消", async () => {
    let notify!: Parameters<RegisterApp>[0]["onQRCodeReady"];
    const f = await setup("human", options => new Promise((_resolve, reject) => {
      notify = options.onQRCodeReady;
      options.signal!.addEventListener("abort", () => reject({ code: "abort" }), { once: true });
    }));
    const started = await f.call("/feishu/register/start", "POST");
    expect(started.status).toBe("starting");
    notify({ url: qrUrl, expireIn: 60 });
    const path = "/feishu/register/" + started.sessionId;
    expect((await f.call(path)).status).toBe("awaiting_scan");
    expect((await f.call(path + "/cancel", "POST")).status).toBe("cancelled");
  });
  it("拦截未认证、非管理员、跨空间访问和无效域名", async () => {
    const { scans, register } = deviceFlow(), f = await setup("human", register);
    await f.call("/rbac", "PUT", { rbacEnabled: true });
    const base = "/api/v30/spaces/" + f.space.id;
    const { invite } = await f.call("/invites", "POST");
    const join = await f.app.inject({ method: "POST", url: base + "/join", payload: { invite, profile } });
    const bad = await f.app.inject({ method: "POST", url: base + "/feishu/register/start", headers: { cookie: f.cookie }, payload: { domain: "https://other.example" } });
    expect(bad.statusCode).toBe(400);
    const started = await f.call("/feishu/register/start", "POST");
    for (const headers of [{}, { cookie: String(join.headers["set-cookie"]).split(";")[0]! }]) {
      for (const [suffix, method] of [["start", "POST"], [started.sessionId, "GET"], [started.sessionId + "/cancel", "POST"]] as const) {
        expect((await f.app.inject({ url: base + "/feishu/register/" + suffix, method, headers })).statusCode).toBe(403);
      }
    }
    const other = await f.app.inject({ url: "/api/v30/spaces", method: "POST", payload: { name: "另一个空间", profile } });
    for (const method of ["GET", "POST"] as const) {
      const url = "/api/v30/spaces/" + other.json().space.id + "/feishu/register/" + started.sessionId + (method === "POST" ? "/cancel" : "");
      expect((await f.app.inject({ url, method, headers: { cookie: String(other.headers["set-cookie"]).split(";")[0]! } })).statusCode).toBe(404);
    }
    expect(scans).toHaveLength(1);
    expect(scans[0]!.options.signal!.aborted).toBe(false);
    await f.call("/rbac/" + join.json().member.id, "PUT", { role: "space_admin" });
    await f.call("/rbac/" + f.member.id, "PUT", { role: "member" });
    scans[0]!.resolve({ client_id: "cli_demoted", client_secret: f.fake.secret, user_info: { open_id: "ou_demoted" } });
    const result = await f.app.inject({ url: base + "/feishu/register/" + started.sessionId,
      headers: { cookie: String(join.headers["set-cookie"]).split(";")[0]! } });
    expect(result.json()).toMatchObject({ status: "failed", error: "需要空间管理员权限" });
    expect(f.db.prepare("SELECT * FROM v30_vault").all()).toHaveLength(0);
    expect(f.db.prepare("SELECT * FROM v30_feishu_bindings").all()).toHaveLength(0);
    const hidden = await f.app.inject({ url: "/api/v30/spaces", method: "POST", payload: { ifEmpty: true, name: "默认空间", profile } });
    expect(hidden.statusCode).toBe(409);
  });
});
describe("飞书双向协作", () => {
  it("旧 PATCH 在途时，点选仍立即返回新卡，迟到的旧画面会被修正", async () => {
    const f = await setup(), open = "ou_a";
    await f.connectMember(open);
    const welcome = f.wire(open, "onboard_goal"), native = fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let delayed = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method === "PATCH" && !delayed) {
        delayed = true;
        await gate;
      }
      return native(url, init);
    });
    const menu = f.push(msgType, dm(open, "菜单"));
    try {
      await vi.waitFor(() => expect(delayed).toBe(true));
      const pick = await f.card(open, "onboard_goal", v => v.goalKind === "change_align");
      expect(await f.click(open, pick)).toMatchObject({ toast: { type: "success" }, card: { type: "raw" } });
      expect(welcome.updates.at(-1)?.method).toBe("CALLBACK");
    } finally { release(); await menu; }
    await vi.waitFor(() => expect(buttons(welcome.content).find(b => b.value?.goalKind === "change_align")?.type).toBe("primary"));
    expect(welcome.updates.slice(-2).map(u => u.method)).toEqual(["PATCH", "PATCH"]);
  });

  it("展示多题前沿并采纳逐题推荐，点选和表单推进第三轮；全员包含纯网页成员", async () => {
    const f = await setup(), open = "ou_admin";
    await f.connectMember(open);
    const { invite } = await f.call("/invites", "POST");
    const web = await f.app.inject({ method: "POST", url: "/api/v30/spaces/" + f.space.id + "/join",
      payload: { invite, profile: { ...profile, displayName: "网页成员" } } });
    expect(web.statusCode).toBe(200);
    await f.push(msgType, dm(open, "讨论结算规则"));
    await f.click(open, await f.card(open, "onboard_confirm"));
    const initial = await f.card(open, "grill_freeze"), run = f.run(initial.runId);
    expect(run.participantMemberIds).toEqual([f.member.id, web.json().member.id]);
    const wire = f.wire(open, "grill_freeze"), read = () => JSON.parse(String(f.db.prepare("SELECT data FROM v30_interviews WHERE runId=? AND memberId=?").get(run.id, f.member.id)?.data));
    const q1 = { id: "q1", title: "结算时间", body: "何时结算？", options: ["今日", "明日"], recommendedAnswer: "今日" };
    const q2 = { ...q1, id: "q2", title: "到账方式", body: "采用何种到账方式？", recommendedAnswer: "原路退回" };
    async function frontier(questions: typeof q1[], empty = false) {
      // A web/skill turn can have written the extended exchange, even when this host still produces legacy exchanges.
      const turns = read();
      Object.assign(turns.at(-1), { questions, pendingBranches: ["清算"], frontierEmpty: empty });
      f.db.prepare("UPDATE v30_interviews SET data=? WHERE runId=? AND memberId=?").run(JSON.stringify(turns), run.id, f.member.id);
      const result = await f.push(actType, { operator: { open_id: open }, context: { open_message_id: wire.id },
        action: { value: { action: "onboard_resume", memberId: f.member.id, runId: run.id } } });
      f.fake.applyCard(wire, result);
      return result.card.data;
    }
    const plain = await frontier([]);
    expect(buttons(plain).some(b => b.value?.action === "grill_accept_recommended")).toBe(false);
    expect(buttons(plain).find(b => b.value?.action === "grill_freeze")?.type).toBe("primary");
    const page = await frontier([q1, q2]);
    expect(JSON.stringify(page)).toContain("Q2 - 到账方式");
    expect(JSON.stringify(page)).toContain("待展开分支：清算");
    expect(buttons(page).find(b => b.value?.action === "grill_freeze")?.type).toBe("default");
    const accept = buttons(page).find(b => b.value?.action === "grill_accept_recommended")!;
    expect(accept.type).toBe("primary");
    await f.click(open, accept.value);
    expect(read()[1]).toMatchObject({ mode: "fast", input: "结算时间：今日\n到账方式：原路退回" });
    const only = await frontier([q1]);
    await f.click(open, buttons(only).find(b => b.value?.option === "明日")!.value);
    expect(read()[2]).toMatchObject({ mode: "full", input: "结算时间：明日" });
    await f.click(open, await f.card(open, "grill_reply"), { answer: "节假日顺延" });
    expect(read()[3]).toMatchObject({ mode: "full", input: "节假日顺延" });
    const done = await frontier([], true);
    expect(buttons(done).find(b => b.value?.action === "grill_freeze")).toMatchObject({ type: "primary", text: { content: "设计树已厘清 · 确认我的想法" } });
    expect(buttons(done).some(b => b.value?.action === "grill_reply")).toBe(false);
    expect((await f.click(open, accept.value)).toast.type).toBe("error");
  });

  it("队友没有本机算力时，按共享开关决定是否进入真实访谈入口", async () => {
    const f = await setup();
    await f.connectMember("ou_owner");
    await f.push(msgType, dm("ou_peer", "讨论支付验收"));
    const turn = vi.spyOn(HostCompute.prototype, "executeTurn").mockResolvedValueOnce({ status: "completed",
      structuredOutput: { question: "如何验收？", nodes: [{ id: "p", parentId: null, tier: "FLEXIBLE", domain: "pm",
        clauseId: "p", moduleId: "支付", statement: "保留付款记录", supportingAnchors: [] }] } });
    const confirm = await f.card("ou_peer", "onboard_confirm");
    await f.click("ou_peer", confirm);
    expect(turn.mock.calls.map(([, request]) => request)).toContainEqual(expect.objectContaining({ actorRole: "local_grill", runId: f.runs()[0]!.id }));
    await f.call("/assistant", "POST", { message: "关闭共享算力" });
    await f.push(msgType, dm("ou_peer", "补充日志"));
    expect(turn).toHaveBeenCalledTimes(1);
    expect(f.wire("ou_peer", "bind_ai").content.header.title.content).toContain("访谈需要 AI");
    expect(JSON.stringify(f.wire("ou_peer", "bind_ai").content)).toContain("开启共享算力");
  });

  it("群内 @ 就地设群、查进度与催办，里程碑复用汇报卡，2 分钟内不会重复提醒", async () => {
    const f = await setup(), owner = "ou_owner", peer = "ou_peer", chat = "oc_project";
    await f.connectMember(owner);
    await f.push(msgType, dm(peer, "你好"));
    const group = (open: string, text: string, mention = true) => {
      const incoming = dm(open, (mention ? "@_user_1 " : "") + text);
      return f.push(msgType, { ...incoming, message: { ...incoming.message, chat_type: "group", chat_id: chat,
        mentions: mention ? [{ key: "@_user_1", id: { open_id: "ou_host" } }] : [] } });
    };
    const inGroup = () => f.fake.messages.filter(m => m.recipient === chat);
    await group(owner, "把这个群设为汇报群", false);
    expect(inGroup()).toHaveLength(0);
    await group(owner, "你好");
    expect(JSON.stringify(inGroup().at(-1)?.content)).toContain("群内空间助手");
    await group(peer, "把这个群设为汇报群");
    expect(JSON.stringify(inGroup().at(-1)?.content)).toContain("管理员");
    await group(owner, "把这个群设为汇报群");
    expect(await f.call("/feishu/config")).toMatchObject({ reportChatEnabled: true, reportChatId: chat });
    const peerId = (await f.card(peer, "onboard_confirm")).memberId;
    const run = await f.call("/runs", "POST", { title: "群聊验收", objective: "完成验收", participantMemberIds: [peerId], negotiationConfig: { tokenBudget: 10000 } });
    await vi.waitFor(() => expect(inGroup().filter(m => m.content.header.title.content.startsWith("团队汇报"))).toHaveLength(1));
    const report = inGroup().at(-1)!;
    await group(owner, "汇报一下进度");
    expect(inGroup().at(-1)?.receiveIdType).toBe("chat_id");
    expect(JSON.stringify(inGroup().at(-1)?.content)).toContain("待提交");
    await group(owner, "把进度发到群里");
    expect(report.updates.map(u => u.method)).toEqual(["POST", "PATCH"]);
    expect(inGroup().filter(m => m.content.header.title.content.startsWith("团队汇报"))).toEqual([report]);
    await group(peer, "催队友");
    expect(JSON.stringify(inGroup().at(-1)?.content)).toContain("发起人或空间管理员");
    const frozenNow = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(frozenNow);
    await group(owner, "在群里催一下");
    const nudges = () => inGroup().filter(m => m.content.header.title.content.startsWith("团队待办提醒"));
    expect(JSON.stringify(nudges()[0]?.content)).toContain("<at id=ou_peer></at>");
    const reminder = f.wire(peer, "open_todo");
    expect(reminder.receiveIdType).toBe("open_id");
    expect((await f.click(peer, await f.card(peer, "open_todo"))).card.type).toBe("raw");
    clock.mockReturnValue(frozenNow + 119999);
    await group(owner, "催队友");
    expect(JSON.stringify(inGroup().at(-1)?.content)).toContain("2 分钟冷却");
    expect(nudges()).toHaveLength(1);
    clock.mockReturnValue(frozenNow + 120000);
    await group(owner, "催队友");
    expect(nudges()).toHaveLength(2);
    clock.mockRestore();
    f.db.prepare("UPDATE v30_runs SET data=? WHERE id=?").run(JSON.stringify({ ...run, status: "FROZEN_EXECUTING" }), run.id);
    await f.call("/runs/" + run.id + "/close", "POST", { status: "COMPLETED" });
    await vi.waitFor(() => expect(report.content.header.title.content).toContain("议题已完成"));
    expect(f.fake.messages.some(m => m.recipient === peer && m.content.header.title.content.includes("议题已完成"))).toBe(true);
    expect(f.runs()).toHaveLength(1);
    await group(owner, "关闭群聊汇报");
    expect((await f.call("/feishu/config")).reportChatEnabled).toBe(false);
    expect(f.db.prepare("SELECT 1 FROM v30_feishu_events WHERE id LIKE 'dmchat:%' AND data LIKE ?").get("%" + chat + "%")).toBeUndefined();
  });
  it("问候和菜单反复打开同一张三问卡，不创建议题", async () => {
    const f = await setup();
    await f.config();
    await f.call("/feishu/connect", "POST");
    for (const text of ["你好", "菜单", "Hello！", "/help", "？"]) await f.push(msgType, dm("ou_guest", text));
    const welcome = f.wire("ou_guest", "onboard_confirm");
    expect(titles(welcome).map(([method]) => method)).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
    expect(buttons(welcome.content).filter(b => b.type === "primary").map(b => b.text.content)).toEqual([
      "产品 / 业务", "快速梳理（推荐 · 1–2 轮）", "智能协商（推荐）", "选好了，下一步输入需求 →"
    ]);
    expect(f.fake.messages).toHaveLength(2);
    const help = f.fake.messages.find(m => m.content.header.title.content.includes("/help"));
    expect(JSON.stringify(help?.content)).toContain("规范导出");
    expect(JSON.stringify(help?.content)).toContain("试试");
    expect(f.runs()).toEqual([]);
    expect(f.beforeTurn).not.toHaveBeenCalled();
  });
  it("保留需求、逐题原位高亮，确认后才新建议题；慢模型返回前其他成员仍能收到反馈", async () => {
    const f = await setup(), open = "ou_a";
    await f.connectMember(open);
    const welcome = f.wire(open, "onboard_confirm");
    expect(welcome.content.header.title.content).toBe("开始协作前，先点选 3 个问题");
    const stale = await f.call("/runs", "POST", {
      title: "旧空议题", objective: "之前未开始的需求", participantMemberIds: [f.member.id], negotiationConfig: { tokenBudget: 100000 }
    });
    await f.push(msgType, dm(open, "讨论新接口"));
    expect(f.state()).toMatchObject({ completed: false, pendingTopic: "讨论新接口", goalKind: "new_feature" });
    expect(welcome.content.elements[0].text.content).toContain("已记住你刚发的内容：「讨论新接口」");
    for (const [action, key, selected] of [
      ["onboard_role", "role", "backend"], ["onboard_goal", "goalKind", "change_align"],
      ["onboard_delegation", "delegation", "strict"]
    ] as const) {
      const before = welcome.updates.length;
      const result = await f.click(open, await f.card(open, action, v => v[key] === selected));
      expect(result).toMatchObject({ toast: { type: "success", content: "已记录" }, card: { type: "raw", data: welcome.content } });
      expect(buttons(welcome.content).filter(b => b.value.action === action && b.type === "primary").map(b => b.value[key])).toEqual([selected]);
      expect(welcome.updates.slice(before).map(u => u.method)).toEqual(["CALLBACK"]);
      expect(f.db.prepare("SELECT messageId,pending FROM v30_feishu_cards WHERE spaceId=? AND recipient=? AND target LIKE '%:onboard'")
        .get(f.space.id, open)).toEqual({ messageId: welcome.id, pending: null });
    }
    expect(f.runs().map(r => r.id)).toEqual([stale.id]);
    expect(f.beforeTurn).not.toHaveBeenCalled();
    let release!: () => void;
    f.beforeTurn.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const confirm = await f.card(open, "onboard_confirm");
    const submitted = f.click(open, confirm);
    let grill: Wire;
    try {
      await vi.waitFor(() => expect(f.beforeTurn).toHaveBeenCalledOnce());
      grill = f.fake.messages.find(m => m.recipient === open && m.id !== welcome.id)!;
      expect(titles(grill)).toEqual([["POST", "正在思考 · 讨论新接口"]]);
      await f.push(msgType, dm("ou_other", "你好"));
      expect(f.wire("ou_other", "onboard_confirm")).toBeTruthy();
    } finally { release?.(); }
    await submitted;
    const id = (await f.card(open, "grill_freeze")).runId;
    expect(id).not.toBe(stale.id);
    expect(f.wire(open, "grill_freeze").id).toBe(grill!.id);
    expect(titles(grill!)).toEqual([["POST", "正在思考 · 讨论新接口"], ["PATCH", "整理我的想法 · 讨论新接口"]]);
    expect(f.state()).toMatchObject({ completed: true, role: "backend", mode: "full", goalKind: "change_align", delegation: "strict" });
    expect(f.state()).not.toHaveProperty("pendingTopic");
    expect((await f.call("")).member).toMatchObject({ roles: ["backend"], kind: "code", defaultDelegationMode: "strict" });
    expect(JSON.parse(String(f.db.prepare("SELECT data FROM v30_interviews WHERE runId=?").get(id)?.data))[0]).toMatchObject({ mode: "full", input: "讨论新接口" });
    await f.click(open, confirm);
    expect(f.runs()).toHaveLength(2);
    expect(f.fake.messages.filter(m => m.recipient === open)).toHaveLength(2);
  });
  it.each(["场景按钮", "表单", "私聊"])("无暂存需求时展示三种场景，%s 从准备卡启动快速访谈", async source => {
    const f = await setup(), open = "ou_pm";
    await f.connectMember(open);
    const welcome = f.wire(open, "onboard_confirm");
    await f.click(open, await f.card(open, "onboard_confirm"));
    expect(welcome.content.header.title.content).toBe("已就绪：产品 / 业务 · 快速梳理 · 智能协商（推荐）");
    const starters = buttons(welcome.content).filter(b => b.value?.topic);
    expect(starters.map(b => b.text.content)).toEqual(["给登录加刷新令牌，老用户不掉线", "对齐前后端新接口字段与错误码", "梳理新功能核心交互与异常态"]);
    expect(f.runs()).toHaveLength(0);
    const topic = source === "场景按钮" ? starters[0]!.value.topic : "保留旧版接口";
    if (source === "私聊") await f.push(msgType, dm(open, topic));
    else if (source === "表单") await f.click(open, await f.card(open, "onboard_topic", v => !v.topic), { topic });
    else await f.click(open, starters[0]!.value);
    await f.card(open, "grill_freeze");
    expect(titles(f.wire(open, "grill_freeze"))).toEqual([["POST", "正在思考 · " + topic], ["PATCH", "整理我的想法 · " + topic]]);
    expect(f.runs().map(r => r.objective)).toEqual([topic]);
    expect(f.beforeTurn).toHaveBeenCalledOnce();
  });
  it("模型失败将占位卡改为可重试的错误，再发私聊复用原议题和消息", async () => {
    const f = await setup(), open = "ou_retry";
    await f.connectMember(open);
    await f.push(msgType, dm(open, "兼容旧接口"));
    f.beforeTurn.mockRejectedValueOnce(Error("模拟模型离线"));
    expect((await f.click(open, await f.card(open, "onboard_confirm"))).toast.type).toBe("error");
    const failed = f.fake.messages.find(m => m.content.header?.title.content === "处理未完成 · 兼容旧接口")!;
    expect(titles(failed)).toEqual([["POST", "正在思考 · 兼容旧接口"], ["PATCH", "处理未完成 · 兼容旧接口"]]);
    expect(JSON.stringify(failed.content)).toContain("重新发一句话重试");
    await f.push(msgType, dm(open, "不能让老用户掉线"));
    expect(f.wire(open, "grill_freeze").id).toBe(failed.id);
    expect(titles(failed).slice(-2)).toEqual([["PATCH", "正在思考 · 兼容旧接口"], ["PATCH", "整理我的想法 · 兼容旧接口"]]);
    expect(f.runs()).toHaveLength(1);
    expect(f.fake.messages.filter(m => m.recipient === open)).toHaveLength(2);
  });
  it("飞书拒收最终卡片时，以简短错误替换同一张等待卡并保留结果", async () => {
    const f = await setup(), open = "ou_patch";
    await f.connectMember(open);
    await f.push(msgType, dm(open, "梳理异常情况"));
    const native = fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
      if (init?.method === "PATCH" && String(init.body).includes("整理我的想法 · 梳理异常情况"))
        return Promise.resolve(Response.json({ code: 230099, msg: "卡片格式错误" }));
      return native(url, init);
    });
    expect((await f.click(open, await f.card(open, "onboard_confirm"))).toast.type).toBe("error");
    const terminal = f.fake.messages.find(m => m.content.header?.title.content === "卡片更新未完成")!;
    expect(titles(terminal)).toEqual([["POST", "正在思考 · 梳理异常情况"], ["PATCH", "卡片更新未完成"]]);
    expect((await f.call("/runs/" + f.runs()[0]!.id)).context.exchanges).toHaveLength(1);
  });
  it("引导校验卡片收件人、角色编辑与建题权限，失败确认保留未消费的需求", async () => {
    const f = await setup(), open = "ou_member";
    await f.connectMember("ou_admin");
    await f.call("/rbac", "PUT", { rbacEnabled: true });
    await f.push(msgType, dm(open, "审核验收标准"));
    const role = await f.card(open, "onboard_role", v => v.role === "qa");
    expect(JSON.stringify(f.wire(open, "onboard_role").content)).toContain("受空间权限策略保护");
    expect((await f.click("ou_admin", role)).toast.type).toBe("error");
    expect((await f.click(open, role)).toast.content).toContain("管理员");
    await f.click(open, await f.card(open, "onboard_delegation", v => v.delegation === "strict"));
    const confirm = await f.card(open, "onboard_confirm");
    expect((await f.click(open, confirm)).toast.content).toContain("Sponsor");
    expect(f.state(role.memberId)).toMatchObject({ completed: false, role: "pm", pendingTopic: "审核验收标准" });
    const savedMember = () => JSON.parse(String(f.db.prepare("SELECT data FROM v30_members WHERE id=?").get(role.memberId)?.data));
    expect(savedMember()).toMatchObject({ roles: ["pm"], defaultDelegationMode: "tiered" });
    expect(f.runs()).toHaveLength(0);
    await f.call("/rbac/" + role.memberId, "PUT", { role: "sponsor" });
    await f.click(open, confirm);
    expect(savedMember()).toMatchObject({ roles: ["pm"], defaultDelegationMode: "strict" });
    expect(f.runs()).toHaveLength(1);
  });
  it("未完成引导也可继续旧的完整访谈，从菜单发起新需求后单独建题", async () => {
    const f = await setup(), open = "ou_legacy";
    await f.connectMember(open);
    const old = await f.call("/runs", "POST", {
      title: "旧访谈", objective: "整理现有接口", participantMemberIds: [f.member.id], negotiationConfig: { tokenBudget: 100000 }
    });
    await f.call("/runs/" + old.id + "/grill", "POST", { mode: "full", input: "接口向后兼容" });
    await f.push(msgType, dm(open, "保留两端的旧字段"));
    expect(f.state().completed).toBe(false);
    const exchanges = (await f.call("/runs/" + old.id)).context.exchanges;
    expect(exchanges).toHaveLength(2);
    expect(exchanges[1]).toMatchObject({ mode: "full", input: "保留两端的旧字段" });
    await f.push(msgType, dm(open, "新需求"));
    await f.push(msgType, dm(open, "对齐新的验收规则"));
    expect(f.state().pendingTopic).toBe("对齐新的验收规则");
    await f.click(open, await f.card(open, "onboard_confirm"));
    expect(f.runs().map(r => r.title)).toEqual(["旧访谈", "对齐新的验收规则"]);
  });
  it("分页群清单、缓存租户令牌、加密保存凭证；HTTP 验签解密和重复事件", async () => {
    const f = await setup(),
      verify = randomUUID(),
      key = randomUUID();
    const cfg = await f.config({ connectionMode: "webhook", verificationToken: verify, encryptKey: key });
    expect(V.conforms(V.FeishuBridgeConfig, cfg)).toBe(true);
    expect(cfg).toMatchObject({ hasAppSecret: true, hasVerificationToken: true, hasEncryptKey: true });
    const result = await f.call("/feishu/test", "POST");
    expect(result).toMatchObject({
      botName: "共识助手",
      botOpenId: "ou_host",
      chats: [
        { chatId: "oc_relay", name: "Agent 协商专用群" },
        { chatId: "oc_project", name: "项目讨论群" }
      ]
    });
    await f.call("/feishu/connect", "POST");
    expect(f.fake.requests.filter((p) => p.includes("tenant_access_token"))).toHaveLength(1);
    const stored = JSON.stringify([
      f.db.prepare("SELECT * FROM v30_feishu_configs").all(),
      f.db.prepare("SELECT * FROM v30_vault").all(),
      cfg,
      result
    ]);
    for (const secret of [verify, key, f.fake.secret]) expect(stored).not.toContain(secret);
    async function post(payload: object, bad = false, scoped = false, old = false) {
      const iv = randomBytes(16),
        cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
      const raw = JSON.stringify({
        encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]).toString(
          "base64"
        )
      });
      const timestamp = String(Math.floor(Date.now() / 1000) - (old ? 500 : 0)),
        nonce = "abc";
      const sig = createHash("sha256")
        .update(timestamp + nonce + key + raw)
        .digest("hex");
      return f.app.inject({
        method: "POST",
        url: (scoped ? "/api/v30/spaces/" + f.space.id : "/api/v30") + "/feishu/events",
        payload: raw,
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": timestamp,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": bad ? "incorrect" : sig
        }
      });
    }
    expect((await post({ type: "url_verification", challenge: "hello", token: verify })).json()).toEqual({
      challenge: "hello"
    });
    const e = body(msgType, dm("ou_new", "确认上线"));
    Object.assign(e.header, { token: verify });
    expect((await post(e, true)).statusCode).toBe(403);
    expect((await post(e, false, false, true)).statusCode).toBe(403);
    expect((await post({ ...e, header: { ...e.header, token: "wrong" } })).statusCode).toBe(403);
    const twice = await Promise.all([post(e), post(e, false, true)]);
    expect(twice.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(f.db.prepare("SELECT count(*) AS n FROM v30_interviews").get()?.n).toBe(0);
    expect(f.fake.messages.filter((m) => m.recipient === "ou_new")).toHaveLength(1);
    const welcome = f.wire("ou_new", "onboard_confirm");
    expect(titles(welcome)).toEqual([["POST", "开始协作前，先点选 3 个问题"]]);
    expect(welcome.content.elements[0].text.content).toContain("确认上线");
    await f.call("/feishu/disconnect", "POST");
    expect((await post(e)).statusCode).toBe(403);
  });
  it("令牌模式支持全局和空间卡片回调；绑定口令只能使用一次", async () => {
    const f = await setup(),
      token = randomUUID();
    await f.config({ connectionMode: "webhook", verificationToken: token });
    await f.call("/feishu/connect", "POST");
    const callback = (suffix: string, payload: EventBody) =>
      f.app.inject({ method: "POST", url: "/api/v30/" + suffix, payload });
    const incoming = body(msgType, dm("ou_new", "支持扫码登录"));
    Object.assign(incoming.header, { token });
    expect((await callback("feishu/events", incoming)).statusCode).toBe(200);
    const action = body(actType, {
      operator: { open_id: "ou_new" },
      action: { value: await f.card("ou_new", "onboard_confirm") }
    });
    Object.assign(action.header, { token });
    const first = (await callback("spaces/" + f.space.id + "/feishu/card-action", action)).json();
    expect(first.toast.type).toBe("success");
    expect((await callback("feishu/card-action", action)).json()).toEqual(first);
    expect(f.wire("ou_new", "bind_ai").content.header.title.content).toContain("访谈需要 AI");
    expect(f.db.prepare("SELECT count(*) AS n FROM v30_interviews").get()?.n).toBe(0);
    expect(f.runs()).toHaveLength(1);
    const updated = await f.app.inject({
      method: "PUT",
      url: "/api/v30/spaces/" + f.space.id + "/feishu/config",
      headers: { cookie: f.cookie },
      payload: { apiBaseUrl: "https://example.org" }
    });
    expect(updated.statusCode).toBe(400);
    const invite = (await f.call("/invites", "POST")).invite;
    const joined = await f.app.inject({
      method: "POST",
      url: "/api/v30/spaces/" + f.space.id + "/join",
      payload: { invite, profile }
    });
    const denied = await f.app.inject({
      method: "GET",
      url: "/api/v30/spaces/" + f.space.id + "/feishu/config",
      headers: { cookie: String(joined.headers["set-cookie"]).split(";")[0]! }
    });
    expect(denied.statusCode).toBe(403);
    const { command } = await f.call("/feishu/link", "POST");
    for (const open of ["ou_first", "ou_second"]) {
      const e = body(msgType, dm(open, command));
      Object.assign(e.header, { token });
      const res = (await callback("feishu/events", e)).json();
      if (open === "ou_second") expect(res.toast.type).toBe("error");
    }
    expect(f.db.prepare("SELECT openId FROM v30_feishu_bindings WHERE memberId=?").get(f.member.id)?.openId).toBe(
      "ou_first"
    );
  });
  it.each(["私聊", "卡片", "协商中断"])("飞书追问与团队决策（%s）", async replyBy => {
    const f = await setup();
    await f.config();
    await f.call("/feishu/connect", "POST");
    expect(f.start).toHaveBeenCalledOnce();
    const link = await f.call("/feishu/link", "POST");
    await f.push(msgType, dm("ou_a", link.command));
    await f.call("/me/credential", "PUT", { provider: "openai", model: "gpt-4o-mini", apiKey: "alpha-key" });
    await f.push(msgType, dm("ou_b", "讨论新接口"));
    await f.click("ou_b", await f.card("ou_b", "onboard_confirm"));
    const bind = await f.card("ou_b", "bind_ai"), id = bind.runId;
    await f.click("ou_b", bind, { key: "beta-secret" });
    expect(JSON.stringify(f.db.prepare("SELECT data FROM v30_feishu_events").all())).not.toContain("beta-secret");
    await f.push(msgType, dm("ou_b", "旧版要兼容"));
    await f.click("ou_a", await f.card("ou_a", "onboard_list"));
    await f.click("ou_a", await f.card("ou_a", "onboard_resume", v => v.runId === id));
    await f.click("ou_a", await f.card("ou_a", "onboard_confirm"));
    await f.push(msgType, dm("ou_a", "兼容甲端"));
    const tier = await f.card("ou_b", "tier", (v) => v.nodeId === "ux" && v.tier === "DELEGATED");
    await f.click("ou_b", tier);
    const confirm = await f.card("ou_b", "grill_freeze");
    expect((await f.click("ou_a", confirm)).toast.type).toBe("error");
    await f.click("ou_b", confirm);
    const progress = () => f.fake.messages.filter(m => m.content.header?.title.content.startsWith("团队进度"));
    await vi.waitFor(() => expect(progress()).toHaveLength(2));
    expect(progress().map(m => m.recipient).sort()).toEqual(["ou_a", "ou_b"]);
    expect(progress().every(m => JSON.stringify(m.content).includes("已提交 1 / 2"))).toBe(true);
    const ids = progress().map(m => m.id);
    const lastGrill = f.wire("ou_a", "grill_freeze");
    await f.click("ou_a", await f.card("ou_a", "grill_freeze"));
    const ask = await vi.waitFor(() => {
      const wire = f.fake.messages.find((m) => m.content.header?.title?.content?.includes("请你确认"));
      expect(wire).toBeTruthy();
      return wire!;
    });
    expect(lastGrill.updates.some(u => u.method === "PATCH" && JSON.stringify(u.content).includes("全员已齐"))).toBe(true);
    expect(progress().map(m => m.id)).toEqual(ids);
    expect(progress().every(m => m.updates.at(-1)?.method === "PATCH" && JSON.stringify(m.content).includes("已提交 2 / 2"))).toBe(true);
    const freezeEvents = (await f.call("/events")).filter((e: EventBody) => e.kind === "grill.frozen");
    expect(freezeEvents.map((e: EventBody) => e.notice.text)).toEqual([expect.stringContaining("已提交 1 / 2"), expect.stringContaining("已提交 2 / 2")]);
    expect(JSON.stringify(lastGrill.content)).not.toContain("全员已齐");
    await f.push(msgType, dm(ask.recipient!, "菜单"));
    if (replyBy === "协商中断") vi.spyOn(Negotiator.prototype, "drive").mockRejectedValueOnce(Error("模拟协商中断"));
    if (replyBy === "私聊") await f.push(msgType, dm(ask.recipient!, "旧版接口继续可用"));
    else await f.click(ask.recipient!, await f.card(ask.recipient!, "answer"), { answer: "旧版接口继续可用" });
    if (replyBy === "协商中断") {
      expect(titles(ask).slice(-2)).toEqual([["PATCH", "已收到回答，正在继续协商..."], ["PATCH", "回答已保存，协商未完成 · 讨论新接口"]]);
      expect((await f.call("/runs/" + id)).messages.filter((m: EventBody) => m.kind === "HUMAN_REPLY")).toHaveLength(1);
      return;
    }
    await vi.waitFor(() => expect(f.run(id).status).toBe("AWAITING_DECISIONS"));
    expect(titles(ask).slice(-2)).toEqual([["PATCH", "已收到回答，正在继续协商..."], ["PATCH", "已提交回答"]]);
    expect(
      f.db
        .prepare("SELECT 1 FROM v30_messages WHERE scope=? AND json_extract(data,'$.kind')='HUMAN_REPLY'")
        .get(id)
    ).toBeTruthy();
    const preset = await f.card("ou_a", "preset", (v) => v.option === "A");
    const decision = f.fake.messages.find(m => m.recipient === "ou_a" && buttons(m.content).some(b => b.value?.cardId === preset.cardId))!;
    await f.click("ou_a", preset);
    await f.click("ou_b", await f.card("ou_b", "bounce"), { rationale: "补充验收方式" });
    const custom = () => f.card("ou_a", "custom", (v) => v.cardId === preset.cardId);
    if (replyBy === "卡片") {
      f.beforeTurn.mockRejectedValueOnce(Error("模拟核对失败"));
      const result = await f.click("ou_a", await custom(), { statement: "两端保留旧版", rationale: "都能通过验收" });
      expect(result.toast.type).toBe("error");
      expect(JSON.stringify(decision.content)).toContain("核对未完成");
      expect(buttons(decision.content).some(b => b.value.action === "custom")).toBe(true);
    }
    const before = decision.updates.length;
    await f.click("ou_a", await custom(), {
      statement: "保留旧版，灰度期间双读",
      rationale: "按两端兼容用例验收"
    });
    const after = titles(decision).slice(before);
    expect(after).toContainEqual(["PATCH", expect.stringContaining("正在核对方案 D")]);
    expect(after.at(-1)).toEqual(["PATCH", expect.stringContaining("团队决策")]);
    expect(buttons(decision.content).some(b => b.value.action === "confirm_d")).toBe(true);
    await f.click("ou_a", await f.card("ou_a", "confirm_d"));
    await f.click("ou_b", await f.card("ou_b", "agree"));
    const other = (v: EventBody) => v.cardId !== preset.cardId;
    for (let i = 0; i < 2; i++) {
      await f.click("ou_a", await f.card("ou_a", "preset", (v) => other(v) && v.option === "B"));
      const bounce = await f.card("ou_b", "bounce", other);
      expect((await f.click("ou_b", bounce, { rationale: "需要共同核对" })).toast.type).toBe("success");
    }
    await f.click("ou_a", await f.card("ou_a", "micro_sync", other), {
      statement: "现场确认验收步骤",
      rationale: "两端共同复核"
    });
    await f.click("ou_b", await f.card("ou_b", "agree", other));
    const spec = await f.card("ou_a", "sign");
    const canonical = f.fake.messages.find((m) =>
      buttons(m.content).some((b) => b.value?.specHash === spec.specHash)
    );
    expect(canonical?.content.elements).toContainEqual({
      tag: "div",
      text: { tag: "plain_text", content: "保留旧版，灰度期间双读" }
    });
    await f.click("ou_a", spec);
    await f.click("ou_b", await f.card("ou_b", "sign"));
    await vi.waitFor(() => expect(progress().every(m => JSON.stringify(m.content).includes("已签收 2 / 2"))).toBe(true));
    expect(progress().map(m => m.id)).toEqual(ids);
    expect(progress().every(m => m.updates.some(u => JSON.stringify(u.content).includes("已签收 1 / 2")))).toBe(true);
    await f.click("ou_b", await f.card("ou_b", "freeze"));
    expect(f.run(id).status).toBe("FROZEN_EXECUTING");
    await f.call("/feishu/disconnect", "POST");
    expect(f.close).toHaveBeenCalledOnce();
  });
  it.each(["实时事件", "话题历史"])(
    "%s 仅能完成当前话题的作业，保护 HARD、证据和私聊",
    async (transport) => {
      const f = await setup("relay");
      await f.config();
      await f.call("/feishu/connect", "POST");
      const link = await f.call("/feishu/link", "POST");
      await f.push(msgType, dm("ou_a", link.command));
      const group = await f.call("/feishu/relay-group", "POST", { name: "伙伴协商" });
      expect(group.agentRelayEnabled).toBe(true);
      expect(f.fake.groups).toMatchObject([{name:"伙伴协商",user_id_list:["ou_a"]}]);
      expect((await f.call("/feishu/relay-group", "POST")).agentRelayChatId).toBe(group.agentRelayChatId);
      expect(f.fake.groups).toHaveLength(1);
      const identity = { sender: { sender_type: "app", id: "cli_external", open_bot_id: "ou_external" } };
      if (transport === "实时事件") f.fake.historyMessages.push(identity);
      const bot = await f.call("/feishu/external-bots", "POST", { memberId: f.member.id, appId: "cli_external" });
      expect(bot.openId).toBe(transport === "实时事件" ? "ou_external" : undefined);
      expect(f.fake.invitedBots).toEqual([{chatId:group.agentRelayChatId,ids:["cli_external"]}]);
      f.fake.historyMessages.length = 0;
      if (transport === "话题历史") f.fake.historyMessages.push(identity);
      await f.call("/me/credential", "PUT", { provider: "openai", model: "gpt-4o-mini", apiKey: "alpha-key" });
      await f.push(msgType, dm("ou_a", "确认兼容性"));
      await f.click("ou_a", await f.card("ou_a", "onboard_confirm"));
      const confirm = await f.card("ou_a", "grill_freeze");
      await f.click("ou_a", confirm);
      let q: Wire | undefined;
      await vi.waitFor(() => {
        q = f.fake.messages.find((m) => m.root && m.content.text.includes('"kind":"CLARIFY_QUERY"'));
        expect(q).toBeTruthy();
      });
      const query = JSON.parse(q!.content.text.match(/\[VG-AGENT (.*)\]$/s)[1]);
      expect(q!.content.text).toContain('<at user_id="ou_external">队友助手</at>');
      expect((await f.call("/feishu/config")).externalBots[0].openId).toBe("ou_external");
      f.fake.historyMessages.length = 0;
      const [thread] = await f.call("/feishu/threads");
      expect(thread).toMatchObject({ runId: confirm.runId, chatId: group.agentRelayChatId, rootMessageId: q!.root });
      const reply = (change: object = {}, root = q!.root, sender = "ou_external") =>
        f.push(msgType, {
          sender: { sender_type: "app", sender_id: { open_id: sender } },
          message: {
            chat_type: "group",
            chat_id: group.agentRelayChatId,
            root_id: root,
            message_type: "text",
            content: JSON.stringify({
              text:
                "[VG-AGENT " +
                JSON.stringify({
                  ...query,
                  kind: "QUERY_RESPONSE",
                  inReplyToId: query.messageId,
                  body: "保留甲的旧版接口",
                  ...change
                }) +
                "]"
            })
          }
        });
      await reply({}, "other");
      await reply({}, q!.root, "ou_host");
      expect((await reply({ kind: "CONCESSION_PROPOSAL", body: "删除旧版" })).toast.type).toBe("error");
      expect((await reply({ body: "修改红线" })).toast.type).toBe("error");
      expect((await reply({ anchors: [{ kind: "clause", clauseId: "missing", revision: 9 }] })).toast.type).toBe(
        "error"
      );
      expect(f.run(confirm.runId).status).toBe("NEGOTIATING");
      if (transport === "实时事件") await reply();
      else
        f.fake.historyMessages.push({
          message_id: "om_history",
          msg_type: "text",
          sender: { sender_type: "app", id: "cli_external" },
          body: {
            content: JSON.stringify({
              text:
                "[VG-AGENT " +
                JSON.stringify({
                  ...query,
                  kind: "QUERY_RESPONSE",
                  inReplyToId: query.messageId,
                  body: "保留甲的旧版接口"
                }) +
                "]"
            })
          }
        });
      await vi.waitFor(() => expect(f.run(confirm.runId).status).not.toBe("NEGOTIATING"), {
        timeout: 15000,
        interval: 75
      });
      const run = f.run(confirm.runId);
      expect(run.currentRound).toBeLessThanOrEqual(run.negotiationConfig.maxRounds);
      expect(run.budget.stopReason).toBe("NO_PROGRESS");
      expect(
        f.db
          .prepare(
            "SELECT count(*) AS n FROM v30_messages WHERE scope=? AND json_extract(data,'$.kind')='QUERY_RESPONSE'"
          )
          .get(run.id)?.n
      ).toBe(1);
      expect(
        f.fake.messages
          .filter((m) => m.recipient?.startsWith("ou_"))
          .every((m) => !JSON.stringify(m.content).includes("[VG-AGENT"))
      ).toBe(true);
      expect(f.fake.messages.filter((m) => m.recipient === group.agentRelayChatId)).toHaveLength(1);
      await f.app.close();
      expect(f.close).toHaveBeenCalledOnce();
    },
    20000
  );
  it("建群时按飞书上限分批邀请所有已绑定成员，重试复用同一个群", async () => {
    const f = await setup();
    await f.config();
    const bind = f.db.prepare("INSERT INTO v30_feishu_bindings VALUES(?,?,?,?)");
    for (let i=0; i<53; i++) bind.run(f.space.id,"cli_fe15800000000001","ou_"+i,"member-"+i);
    const group = await f.call("/feishu/relay-group","POST");
    expect(f.fake.groups[0]!.user_id_list).toHaveLength(50);
    expect(f.fake.invitedUsers[0]!.ids).toHaveLength(3);
    expect(new Set([...f.fake.groups[0]!.user_id_list,...f.fake.invitedUsers[0]!.ids]).size).toBe(53);
    expect((await f.call("/feishu/relay-group","POST")).agentRelayChatId).toBe(group.agentRelayChatId);
    expect(f.fake.groups).toHaveLength(1);
  });
  it("私聊设置原位确认、取消与释放，其他成员不能确认，第二个空间可以认领", async () => {
    const f = await setup();
    await f.connectMember("ou_admin");
    await f.config({ verificationToken: "fixture-verify", encryptKey: "fixture-encrypt" });
    await f.call("/feishu/connect", "POST");
    await f.push(msgType, dm("ou_admin", "解绑飞书机器人"));
    const cancel = await f.card("ou_admin", "assistant_cancel"), first = f.wire("ou_admin", "assistant_cancel");
    expect(first.updates.map(u => u.method)).toEqual(["POST", "PATCH"]);
    expect(first.updates[0]!.content.header.title.content).toContain("正在思考");
    expect((await f.click("ou_other", cancel)).toast.type).toBe("error");
    await f.click("ou_admin", cancel);
    expect((await f.call("/feishu/config")).appId).toBeTruthy();
    await f.push(msgType, dm("ou_admin", "/config 解绑飞书机器人"));
    const approve = await f.card("ou_admin", "assistant_confirm");
    await f.click("ou_admin", approve);
    const config = await f.call("/feishu/config");
    expect(config).toMatchObject({status:"disconnected",hasAppSecret:false,hasEncryptKey:false,hasVerificationToken:false});
    expect(config.appId).toBe("");
    expect(f.db.prepare("SELECT 1 FROM v30_feishu_bindings WHERE spaceId=?").get(f.space.id)).toBeUndefined();
    expect(f.db.prepare("SELECT 1 FROM v30_vault WHERE memberId LIKE ?").get("feishu:" + f.space.id + ":%")).toBeUndefined();
    const other = await f.app.inject({ method:"POST", url:"/api/v30/spaces", payload:{name:"新的团队",profile} });
    const rebound = await f.app.inject({ method:"PUT", url:"/api/v30/spaces/"+other.json().space.id+"/feishu/config",
      headers:{cookie:String(other.headers["set-cookie"]).split(";")[0]!}, payload:{appId:"cli_fe15800000000001",appSecret:f.fake.secret,apiBaseUrl:f.fake.origin} });
    expect(rebound.statusCode, rebound.body).toBe(200);
  });
  it("长规范按字节分页，逐字保留条款并在最后一页签收", () => {
    const canonicalText = "保留 🚀 与换行。\n".repeat(4700);
    const spec: V.ZeroTranslationSpecView = {
      runId: "r",
      specHash: "snapshot",
      clauses: [
        {
          clauseId: "a",
          moduleId: "m",
          title: "验收",
          canonicalText,
          baseRevision: 0,
          ownerMemberIds: ["p"],
          evidenceAnchors: []
        }
      ],
      deltaClauseIds: ["a"],
      relevantClauseIds: ["a"],
      concessions: [],
      give: [],
      get: [],
      tasks: [],
      requiredMemberIds: ["p"],
      signoffs: []
    };
    const pages = signCards(
      { id: "r", title: "发布", sponsorMemberId: "p", status: "AWAITING_SIGNOFF" } as V.Run,
      "p",
      spec
    );
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((p) => Buffer.byteLength(JSON.stringify(p)) < 30000)).toBe(true);
    expect(pages.slice(0, -1).every((p) => !buttons(p).length)).toBe(true);
    expect(buttons(pages.at(-1)!)[0]?.value.action).toBe("sign");
    const text = pages
      .flatMap((p) => p.elements as EventBody[])
      .filter((e) => e.tag === "div")
      .slice(1)
      .map((e) => e.text.content)
      .join("");
    expect(text).toBe(canonicalText);
  });
  it("飞书 open_id 触发 230101 限制时改走私聊 P2P chat_id 发送卡片与文本，并自动补发待发卡片", async () => {
    const f = await setup();
    await f.config();
    await f.call("/feishu/connect", "POST");
    f.fake.blockOpenIds.add("ou_teammate");

    // 1. 首次收到带真实 P2P chat_id (oc_...) 的私聊消息，即使 open_id 返回 230101，仍能通过 chat_id 成功发出三问引导卡
    await f.push(msgType, {
      sender: { sender_type: "user", sender_id: { open_id: "ou_teammate" } },
      message: {
        message_id: randomUUID(),
        chat_type: "p2p",
        chat_id: "oc_p2p_teammate",
        message_type: "text",
        content: JSON.stringify({ text: "拆分这份初版方案给两个人协作" })
      }
    });
    const onboardWire = f.fake.messages.find(m => m.recipient === "oc_p2p_teammate");
    expect(onboardWire?.receiveIdType).toBe("chat_id");
    expect(buttons(onboardWire!.content).some(b => b.value?.action === "onboard_confirm")).toBe(true);
    const pendingRows = f.db
      .prepare("SELECT messageId, pending FROM v30_feishu_cards WHERE spaceId=? AND recipient=?")
      .all(f.space.id, "ou_teammate");
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.messageId).toBe(onboardWire!.id);
    expect(pendingRows[0]?.pending).toBeNull();

    // 2. 不支持的消息类型（如图片）走文本提示也应路由到 P2P chat_id
    await f.push(msgType, {
      sender: { sender_type: "user", sender_id: { open_id: "ou_teammate" } },
      message: {
        message_id: randomUUID(),
        chat_type: "p2p",
        chat_id: "oc_p2p_teammate",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_1" })
      }
    });
    expect(
      f.fake.messages.some(
        m => m.recipient === "oc_p2p_teammate" && m.receiveIdType === "chat_id" && typeof m.content?.text === "string"
      )
    ).toBe(true);

    // 3. 模拟升级前遗留的一张未发出卡片（无 chat_id 映射时因 230101 滞留在 pending）
    f.fake.blockOpenIds.add("ou_legacy");
    await f.push(msgType, dm("ou_legacy", "老消息暂存"));
    const stuck = f.db
      .prepare("SELECT target, messageId, pending FROM v30_feishu_cards WHERE spaceId=? AND recipient=?")
      .get(f.space.id, "ou_legacy");
    expect(stuck?.messageId).toBeNull();
    expect(stuck?.pending).toBeTruthy();

    // 队友再次发私聊带回真实 P2P chat_id，滞留卡片自动用 chat_id 补发成功
    await f.push(msgType, {
      sender: { sender_type: "user", sender_id: { open_id: "ou_legacy" } },
      message: {
        message_id: randomUUID(),
        chat_type: "p2p",
        chat_id: "oc_p2p_legacy",
        message_type: "text",
        content: JSON.stringify({ text: "你好" })
      }
    });
    const recoveredWire = f.fake.messages.find(m => m.recipient === "oc_p2p_legacy");
    expect(recoveredWire?.receiveIdType).toBe("chat_id");
    const cleared = f.db
      .prepare("SELECT messageId, pending FROM v30_feishu_cards WHERE spaceId=? AND recipient=?")
      .get(f.space.id, "ou_legacy");
    expect(cleared?.messageId).toBe(recoveredWire!.id);
    expect(cleared?.pending).toBeNull();
  });
});
