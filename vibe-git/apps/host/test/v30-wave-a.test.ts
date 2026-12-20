import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { v30 as V } from "@vibe-git/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { EventBody, WsFactory } from "../src/v30/feishu-client.js";
import type { Transport } from "../src/v30/compute.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const profile = { displayName: "管理员", roles: ["pm"], ownedModuleIds: [], kind: "stakeholder", defaultDelegationMode: "tiered" };
const credential = { provider: "openai", model: "fixture-model", apiKey: "sk-" + randomUUID() };
const completion = (output: object) => Response.json({ choices: [{ message: { content: JSON.stringify(output) } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
async function setup(transport: Transport = async () => completion({})) {
  const dir = mkdtempSync(join(tmpdir(), "vnext-wave-a-")), dbPath = join(dir, "test.db");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  let receive: Parameters<WsFactory>[0]["receive"];
  const app = await buildApp({ dataDir: dir, dbPath, backupDatabase: false, v30Transport: transport,
    v30FeishuWsFactory: o => { receive = o.receive; return { async start() {}, close() {} }; } });
  cleanup.push(() => app.close());
  const db = new DatabaseSync(dbPath);
  cleanup.push(() => db.close());
  const created = await app.inject({ method: "POST", url: "/api/v30/spaces", payload: { name: "验收空间", profile } });
  const { space, member, invite } = created.json(), base = "/api/v30/spaces/" + space.id;
  const cookie = (value: unknown) => String(value).split(";")[0]!;
  const admin = { id: member.id as string, cookie: cookie(created.headers["set-cookie"]) };
  async function joinMember(displayName: string) {
    const response = await app.inject({ method: "POST", url: base + "/join", payload: { invite, profile: { ...profile, displayName } } });
    return { id: response.json().member.id as string, cookie: cookie(response.headers["set-cookie"]) };
  }
  async function request(path: string, method: "GET" | "POST" | "PATCH" | "PUT" = "GET", body?: object, who = admin, status = 200) {
    const res = await app.inject({ method, url: base + path, headers: { cookie: who.cookie }, ...(body ? { payload: body } : {}) });
    expect(res.body.includes(credential.apiKey)).toBe(false);
    expect(res.statusCode, res.body).toBe(status);
    return res.json();
  }
  const run = (who = admin, ids: string[] = []): Promise<V.Run> => request("/runs", "POST", {
    title: "发布验收", objective: "约定边界", participantMemberIds: ids, negotiationConfig: { tokenBudget: 100000 }
  }, who);
  async function freeze(id: string, who = admin) {
    const preview: typeof V.GrillDraft.static = { delegationMode: "tiered", attachedDocIds: [],
      nodes: [{ id: "n", parentId: null, domain: "pm", tier: "HARD", statement: "保留旧版", moduleId: "发布", clauseId: "发布", supportingAnchors: [] }] };
    const sha256 = createHash("sha256").update(V.grillSubmissionBytes(id, who.id, preview)).digest("hex");
    return request("/runs/" + id + "/grill/submit", "POST", { submissionId: "grill-" + sha256, sha256, preview, confirmed: true }, who);
  }
  const push = (message_type: string, content: object, extra: object = {}, open = "ou_peer", eventId: string = randomUUID()) =>
    receive({ header: { app_id: "cli_fe15800000000001", event_id: eventId, event_type: "im.message.receive_v1" }, event: {
      sender: { sender_type: "user", sender_id: { open_id: open }, name: "飞书队友" },
      message: { message_type, content: JSON.stringify(content), message_id: "om_" + eventId, chat_id: "dm", chat_type: "p2p", ...extra }
    } });
  return { admin, joinMember, db, request, run, freeze, push, space };
}

describe("议题管理", () => {
  it("旧资料表单不能回滚已更新的角色和负责模块", async () => {
    const f = await setup(), { profileRevision: revision } = await f.request("");
    expect(revision).toBeTruthy();
    const next = { ...profile, roles: ["backend"], ownedModuleIds: ["api"] };
    await f.request("/me", "PATCH", { ...next, revision });
    await f.request("/me", "PATCH", { ...profile, displayName: "只改姓名", revision }, f.admin, 409);
    const current = await f.request("");
    expect(current.member).toMatchObject(next);
    expect(current.profileRevision).not.toBe(revision);
    expect(current.member).not.toHaveProperty("revision");
  });
  it("标题和参与人可分别编辑，但旧表单不能覆盖同一字段的新值", async () => {
    const f = await setup(), peer = await f.joinMember("评审"), run = await f.run(), path = "/runs/" + run.id;
    const title = { title: run.title }, people = { participantMemberIds: run.participantMemberIds };
    await f.request(path, "PATCH", { expected: title }, f.admin, 400);
    await f.request(path, "PATCH", { title: "支付验收", expected: title });
    await f.request(path, "PATCH", { participantMemberIds: [peer.id], expected: people });
    const stale = await f.request(path, "PATCH", { title: "旧版", expected: title }, f.admin, 409);
    expect(stale.code).toEqual("REVISION_CONFLICT");
    await f.request(path, "PATCH", { participantMemberIds: [], expected: people }, f.admin, 409);
    expect((await f.request(path)).run).toMatchObject({ title: "支付验收", participantMemberIds: [f.admin.id, peer.id] });
  });
  it("助手规划期间其他人已保存的标题不可覆盖", async () => {
    const model = vi.fn(async () => completion({}));
    const f = await setup(model), run = await f.run(), path = "/runs/" + run.id;
    await f.request("/me/credential", "PUT", credential);
    model.mockImplementationOnce(async () => {
      await f.request(path, "PATCH", { title: "评审结果" });
      return completion({ tool: "rename_run", runId: run.id, title: "稍早的建议" });
    });
    await f.request("/assistant", "POST", { runId: run.id, message: "请把议题改名为稍早的建议" }, f.admin, 409);
    expect((await f.request(path)).run.title).toBe("评审结果");
  });
  it("发起人和空间管理员可编辑；保留发起人及已提交成员，参与人与目标只在梳理阶段可改", async () => {
    const f = await setup(), owner = await f.joinMember("发起人"), peer = await f.joinMember("队友"), added = await f.joinMember("评审");
    const run = await f.run(owner, [peer.id]), path = "/runs/" + run.id;
    await f.request(path, "PATCH", { title: "勿改" }, peer, 403);
    await f.request(path, "PATCH", { title: "   " }, owner, 400);
    await f.request(path, "PATCH", { objective: "新目标", participantMemberIds: ["absent"] }, owner, 404);
    expect((await f.request(path, "GET", undefined, owner)).run.objective).toBe("约定边界");
    const edit = await f.request(path, "PATCH", { title: "验收清单", objective: "核对上线", participantMemberIds: [added.id] }, owner);
    expect(edit).toMatchObject({ title: "验收清单", objective: "核对上线", participantMemberIds: [owner.id, added.id] });
    await f.request(path, "GET", undefined, peer, 403);
    await f.freeze(run.id, added);
    expect((await f.request(path, "PATCH", { participantMemberIds: [] })).participantMemberIds).toEqual([owner.id, added.id]);
    for (const status of ["NEGOTIATING", "AWAITING_DECISIONS", "AWAITING_SIGNOFF", "OVERLAP_BLOCKED", "FROZEN_EXECUTING", "COMPLETED", "ABORTED"]) {
      f.db.prepare("UPDATE v30_runs SET data=json_set(data,'$.status',?) WHERE id=?").run(status, run.id);
      await f.request(path, "PATCH", { participantMemberIds: [] }, owner, 409);
      await f.request(path, "PATCH", { objective: "不可改" }, owner, 409);
      await f.request(path, "PATCH", { title: "新标题" }, f.admin, ["COMPLETED", "ABORTED"].includes(status) ? 409 : 200);
      const closed = ["COMPLETED", "ABORTED", "FROZEN_EXECUTING"].includes(status);
      await f.request(path + "/cancel", "POST", {}, owner, closed ? 409 : 200);
    }
  });
  it("助手按议题上下文改名、增减成员，并在本人确认后取消议题", async () => {
    let action: object = {};
    const model = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      expect(request.messages.at(-1).content).toContain("currentRunId");
      expect(request.messages.at(-1).content).toContain("participantMemberIds");
      return completion(action);
    });
    const f = await setup(model), owner = await f.joinMember("发起人"), peer = await f.joinMember("评审");
    const run = await f.run(owner), path = "/runs/" + run.id;
    await f.request("/me/credential", "PUT", credential);
    const ask = (message: string) => f.request("/assistant", "POST", { runId: run.id, message });
    action = { tool: "rename_run", runId: run.id, title: "支付验收" };
    expect((await ask("把当前议题改名为支付验收")).text).toContain("支付验收");
    action = { tool: "update_run_participants", runId: run.id, participantMemberIds: [peer.id] };
    expect((await ask("把评审加入当前议题")).text).toContain("评审");
    action = { ...action, participantMemberIds: [] };
    await ask("把评审移出当前议题");
    expect((await f.request(path, "GET", undefined, owner)).run.participantMemberIds).toEqual([owner.id]);
    action = { tool: "cancel_run", runId: run.id, reason: "需求已合并" };
    const first = (await ask("取消此议题")).pendingAction;
    expect(first.summary).toContain("支付验收");
    await f.request("/assistant/confirm", "POST", { pendingId: first.pendingId, approve: false });
    expect((await f.request(path, "GET", undefined, owner)).run.status).toBe("GRILLING");
    const pending = (await ask("取消此议题")).pendingAction;
    await f.request("/assistant/confirm", "POST", { pendingId: pending.pendingId, approve: true }, peer, 403);
    await f.request(path + "/cancel", "POST", {}, peer, 403);
    await f.request("/assistant/confirm", "POST", { pendingId: pending.pendingId, approve: true });
    await f.request("/assistant/confirm", "POST", { pendingId: pending.pendingId, approve: true }, f.admin, 403);
    expect((await f.request(path, "GET", undefined, owner)).run).toMatchObject({ status: "ABORTED", abortReason: "需求已合并" });
    expect((await f.request("/events")).filter((e: EventBody) => e.kind === "run.aborted")).toHaveLength(1);
  });
  it("取消正在运行的计算，迟到的模型结果不能恢复议题或生成新的行动", async () => {
    let notify!: (signal: AbortSignal) => void, release!: () => void;
    const entered = new Promise<AbortSignal>(resolve => { notify = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await setup(async (_url, init) => {
      notify(init!.signal!);
      await gate;
      return completion({ actions: [], contracts: [], tasks: [] });
    });
    await f.request("/me/credential", "PUT", credential);
    const run = await f.run(), path = "/runs/" + run.id;
    await f.freeze(run.id);
    const driving = f.request(path + "/negotiate", "POST");
    try {
      const signal = await entered;
      await f.request(path, "PATCH", { title: "联调改期" });
      expect((await f.request(path + "/cancel", "POST")).status).toBe("ABORTED");
      expect(signal.aborted).toBe(true);
    } finally { release(); }
    expect(await driving).toMatchObject({ title: "联调改期", status: "ABORTED" });
    const detail = await f.request(path);
    expect(detail.run.status).toBe("ABORTED");
    expect(detail.messages).toEqual([]);
    expect(await f.request("/inbox")).toEqual([]);
  });
});

describe("个人 AI 连接预检", () => {
  it("在保存前和保存后探测同一模型，失败不覆盖原密钥，兼容旧版跳过验证", async () => {
    const keys: string[] = [];
    const transport = vi.fn<Transport>(async (url, init) => {
      expect(String(url)).toBe("http://localhost:9010/v1/chat/completions");
      const key = new Headers(init?.headers).get("authorization")!;
      keys.push(key);
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "fixture-model", max_tokens: 1 });
      return key.endsWith("broken") ? new Response(key, { status: 403 }) : completion({});
    });
    const f = await setup(transport), path = "/me/credential", test = path + "/test";
    const config = { ...credential, provider: "openai_compatible", baseUrl: "http://localhost:9010/v1" };
    await f.request(test, "POST", {}, f.admin, 400);
    expect(await f.request(test, "POST", config)).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
    expect(f.db.prepare("SELECT count(*) n FROM v30_vault").get()?.n).toBe(0);
    await f.request(path, "PUT", config);
    expect(transport).toHaveBeenCalledTimes(1);
    await f.request(test, "POST", {});
    await f.request(path, "PUT", { ...config, apiKey: "broken", verify: true }, f.admin, 403);
    await f.request(test, "POST", {});
    expect(keys.at(-1) === "Bearer " + credential.apiKey).toBe(true);
    await f.request(path, "PUT", { ...config, verify: true });
    expect(transport).toHaveBeenCalledTimes(5);
    expect(f.db.prepare("SELECT count(*) n FROM v30_usage").get()?.n).toBe(0);
  });
  it("将供应商错误及网络超时映射为中文，不回显响应正文、异常或密钥", async () => {
    let code = 200;
    const f = await setup(async () => {
      if (code === 504) throw new DOMException(credential.apiKey, "TimeoutError");
      return new Response(credential.apiKey, { status: code });
    });
    for (const [status, message] of [
      [401, "API Key 无效或没有权限，请检查密钥是否完整复制"], [403, "API Key 无效或没有权限，请检查密钥是否完整复制"],
      [404, "接口地址或模型名不存在，请检查模型名及兼容接口是否包含 /v1"],
      [402, "账号额度不足或触发限流，请检查供应商余额"], [429, "账号额度不足或触发限流，请检查供应商余额"],
      [504, "连接超时或网络不可达，请检查 API 基址与本机网络"]
    ] as const) {
      code = status;
      expect((await f.request("/me/credential/test", "POST", credential, f.admin, status)).error).toBe(message);
    }
    expect(f.db.prepare("SELECT count(*) n FROM v30_vault").get()?.n).toBe(0);
    expect(await f.request("/events")).not.toContainEqual(expect.objectContaining({ kind: "credential.bound" }));
  });
  it("使用各供应商原生端点与鉴权头", async () => {
    const transport = vi.fn<Transport>(async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(String(url).includes(credential.apiKey)).toBe(false);
      if (String(url).endsWith("/messages")) {
        expect(headers.get("x-api-key") === credential.apiKey).toBe(true);
        return Response.json({ content: [{ type: "text", text: "好" }] });
      }
      expect(String(url)).toContain("/models/fixture-model:generateContent");
      expect(headers.get("x-goog-api-key") === credential.apiKey).toBe(true);
      return Response.json({ candidates: [{ content: { parts: [{ text: "好" }] } }] });
    });
    const f = await setup(transport);
    for (const provider of ["anthropic", "google"])
      expect((await f.request("/me/credential/test", "POST", { ...credential, provider })).ok).toBe(true);
  });
});

async function feishu() {
  const url = new URL("../../../scripts/vnext-e2e-fixtures.mjs", import.meta.url);
  const fake: { origin: string; secret: string; close(): Promise<void>; messages: { recipient: string; content: EventBody }[];
    resources: Map<string, Buffer>; cloudDocs: Map<string, string> } = await (await import(url.href)).fakeFeishu();
  cleanup.push(fake.close);
  const f = await setup();
  await f.request("/feishu/config", "PUT", { appId: "cli_fe15800000000001", appSecret: fake.secret, apiBaseUrl: fake.origin });
  await f.request("/feishu/connect", "POST");
  const messages = () => fake.messages.filter(m => m.recipient === "ou_peer").map(m => JSON.stringify(m.content));
  const state = () => {
    const rows = f.db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id LIKE 'onboard:%'").all(f.space.id);
    return rows.map(row => JSON.parse(String(row.data)).pendingTopic);
  };
  return { ...f, fake, messages, state };
}
describe("飞书消息与文档", () => {
  it("群聊仅处理 @ 机器人的富文本；合并标题、多个文字段落及超链接", async () => {
    const f = await feishu();
    const zh_cn = { title: "发布约定", content: [[{ tag: "text", text: "请参考 " }, { tag: "a", text: "规范", href: "https://example.org/prd" }],
      [{ tag: "text", text: "需要确认。" }]] };
    await f.push("post", { zh_cn }, { chat_type: "group" });
    expect(f.state()).toEqual([]);
    await f.push("post", { zh_cn }, { chat_type: "group", mentions: [{ key: "@_user_1", id: { open_id: "ou_host" } }] });
    expect(f.state()).toEqual(["发布约定\n请参考 规范 https://example.org/prd\n需要确认。"]);
    await f.push("post", { content: [[{ tag: "at", user_id: "ou_host" }, { tag: "text", text: "补充验收时限" }]] }, { chat_type: "group" });
    expect(f.state()).toEqual(["补充验收时限"]);
    await f.push("post", { content: [[{ tag: "text", text: "/help" }]] });
    expect(f.messages().some(text => text.includes("议题管理"))).toBe(true);
  });
  it("下载受限大小的 UTF-8 文件，建立可检索的版本章节，重复事件只导入一次", async () => {
    const f = await feishu(), key = "file_prd";
    f.fake.resources.set(key, Buffer.from("# 付款\n首段\n## 退款时限\n退款必须在三天内到账。"));
    const file = { file_key: key, file_name: "支付.MD" }, event = randomUUID();
    await f.push("file", file, {}, "ou_peer", event);
    await f.push("file", file, {}, "ou_peer", event);
    await f.push("file", file, { message_id: "om_" + event });
    expect(f.messages().filter(text => text.includes("已导入文档「支付.MD」，拆分为 2 个章节"))).toHaveLength(1);
    expect(await f.request("/docs")).toMatchObject([{ title: "支付.MD", revision: 1 }]);
    const hits = await f.request("/index/semantic", "POST", { query: "退款时限", docId: "feishu-file:" + key });
    expect(JSON.stringify(hits)).toContain("feishu-file:file_prd@1#sec1.1");
    f.fake.resources.set("file_txt", Buffer.from("上线前通知客户"));
    await f.push("file", { file_key: "file_txt", file_name: "通知.txt" });
    expect(f.messages().at(-1)).toContain("拆分为 1 个章节");
    for (const [id, name, content, diagnostic] of [
      ["file_pdf", "旧需求.pdf", Buffer.alloc(0), "目前支持 .md / .txt"],
      ["file_invalid", "坏编码.txt", Buffer.from([0xff, 0xff]), "UTF-8"],
      ["file_big", "大文件.md", Buffer.alloc(512 * 1024 + 1, 65), "512 KiB"]
    ] as const) {
      f.fake.resources.set(id, content);
      await f.push("file", { file_name: name, file_key: id });
      expect(f.messages().at(-1)).toContain(diagnostic);
    }
    expect(await f.request("/docs")).toHaveLength(2);
  });
  it("导入飞书和 Lark 云文档链接；遇到 403 仍继续处理原文，图片和音频私聊都有说明", async () => {
    const f = await feishu();
    f.fake.cloudDocs.set("release", "# 发布\n## 灰度\n仅向测试组开放。");
    await f.push("text", { text: "https://team.feishu.cn/docx/release" });
    expect(f.messages().at(-1)).toContain("拆分为 2 个章节");
    expect(f.state()).toEqual([]);
    const docs = await f.request("/docs/feishu-docx:release/sections");
    expect(docs[1].citation).toBe("feishu-docx:release@1#sec1.1");
    const link = "https://team.larksuite.com/docx/closed";
    await f.push("post", { title: "整理上线边界", content: [[{ tag: "a", href: link, text: "文档" }]] });
    expect(f.messages().some(text => text.includes("docx:document:readonly") && text.includes(".md"))).toBe(true);
    expect(f.state()[0]).toContain("整理上线边界\n文档 " + link);
    for (const type of ["image", "audio", "media", "sticker", "share_chat"]) {
      const n = f.messages().length;
      await f.push(type, {});
      expect(f.messages().slice(n)).toEqual([expect.stringContaining("暂时还看不懂图片/语音消息")]);
    }
    const n = f.messages().length;
    await f.push("image", {}, { chat_type: "group" });
    expect(f.messages()).toHaveLength(n);
  });
  it("只向新加入议题的绑定成员发送邀请卡", async () => {
    const f = await feishu(), peer = await f.joinMember("飞书队友");
    const link = await f.request("/feishu/link", "POST", {}, peer);
    await f.push("text", { text: link.command });
    const run = await f.run(), path = "/runs/" + run.id;
    await f.request(path, "PATCH", { participantMemberIds: [peer.id] });
    await vi.waitFor(() => expect(f.messages().some(text => text.includes(run.title))).toBe(true));
    const sent = f.messages().length;
    await f.request(path, "PATCH", { participantMemberIds: [peer.id] });
    expect((await f.request("/events")).filter((e: EventBody) => e.kind === "run.participant_added" && e.entityId === peer.id)).toHaveLength(1);
    expect(f.messages()).toHaveLength(sent);
  });
});
