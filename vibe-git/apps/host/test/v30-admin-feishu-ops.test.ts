import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { v30 as V } from "@vibe-git/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../src/domain/errors.js";
import { routes } from "../src/v30/routes.js";
import { hash, now, Repository, uid } from "../src/v30/repository.js";
import { freezeTree } from "../src/v30/grill.js";
import { Negotiator } from "../src/v30/negotiation.js";
import { publishSpec, sign, specView } from "../src/v30/spec.js";
import { runReport } from "../src/v30/progress.js";
import type { EventBody } from "../src/v30/feishu-client.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const end of cleanup.splice(0).reverse()) await end(); vi.restoreAllMocks(); });
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vg-admin-ops-")), db = new DatabaseSync(":memory:");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }), () => db.close());
  const app = Fastify(), repo = new Repository(db, dir);
  cleanup.push(() => app.close());
  const beforeAnswer = vi.fn(() => {});
  let output: object = {};
  app.setErrorHandler((e, _q, r) => r.status(e instanceof DomainError ? e.statusCode : 500).send({ error: (e as Error).message }));
  await app.register(async scope => routes(scope, repo, dir, async (_url, init) => {
    const raw = JSON.parse(String(init?.body)).messages.at(-1).content;
    const data = JSON.parse(raw.slice(16, -17));
    if (data.message) beforeAnswer();
    return Response.json({ choices: [{ message: { content: JSON.stringify(data.phase ? { actions: [], tasks: [], contracts: [] } : output) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } });
  }), { prefix: "/api/v30" });
  const profile = { displayName: "发起人", roles: ["pm"], kind: "stakeholder", ownedModuleIds: [], defaultDelegationMode: "tiered" };
  const created = (await app.inject({ url: "/api/v30/spaces", method: "POST", payload: { name: "工作空间", profile } })).json();
  const space: string = created.space.id, owner: V.Member = created.member, base = "/api/v30/spaces/" + space;
  const peer: V.Member = (await app.inject({ method: "POST", url: base + "/join", payload: { invite: created.invite, profile: { ...profile, displayName: "张三" } } })).json().member;
  const tokens = new Map([owner, peer].map(m => [m.id, repo.issue(space, m.id)]));
  async function api(path: string, method: "GET" | "POST" | "PUT", payload: object | undefined, who = owner, expected = 200) {
    const response = await app.inject({ method, url: base + path, headers: { authorization: "Bearer " + tokens.get(who.id) }, ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body).toBe(expected);
    return response.json();
  }
  for (const m of [owner, peer]) await api("/me/credential", "PUT", { provider: "openai", model: "fixture", apiKey: "fixture-" + m.id }, m);
  const ask = (message: string, runId?: string, who = owner, expected = 200) =>
    api("/assistant", "POST", { message, ...(runId ? { runId } : {}) }, who, expected);
  const act = (action: object, who = owner, expected = 200, message = "请处理指定的操作") => {
    output = action;
    return ask(message, undefined, who, expected);
  };
  const create = async (title: string, participants = [owner.id, peer.id]): Promise<V.Run> =>
    api("/runs", "POST", { title, objective: title, participantMemberIds: participants, negotiationConfig: { tokenBudget: 100000 } });
  const tree = (run: V.Run, m: V.Member) => freezeTree(repo, run, m, [{ id: "n", parentId: null, tier: "FLEXIBLE",
    domain: "pm", statement: "保留" + m.displayName + "的验收条件", moduleId: "支付", clauseId: run.id + m.id, supportingAnchors: [] }], "tiered", [], true);
  const stored = (run: V.Run) => repo.get("runs", space, run.id);
  const status = (run: V.Run, stage: V.Run["status"]) => repo.put("runs", space, run.id, { ...stored(run), status: stage });
  const task = (run: V.Run, member: V.Member, id: string): V.WorkstreamTask => repo.put("tasks", run.id, id, {
    id, runId: run.id, title: id, assigneeMemberId: member.id, ownedPaths: [id + "/**"], excludedPaths: [],
    clauseIds: [], contractIds: [], verificationCommands: ["npm test"], dependencies: [], status: "READY", followUpFlags: []
  });
  return { repo, db, space, api, ask, act, owner, peer, create, tree, stored, status, task, beforeAnswer };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
function job(f: Fixture, run: V.Run, id = uid()) {
  const date = now();
  return f.repo.put("dispatch_jobs", run.id, id, { id, runId: run.id, status: "TIMED_OUT_ESCALATED", targetMemberId: f.peer.id,
    billingMemberId: f.peer.id, sponsorMemberId: f.owner.id, createdAt: date, updatedAt: date, softDeadline: date, hardDeadline: date,
    request: { turnId: id, runId: run.id, actorRole: "member_proxy", targetActorMemberId: f.peer.id, billingMemberId: f.peer.id,
      systemPrompt: "查证", inputPayload: {}, outputSchema: {}, readOnlyTools: [], timeoutMs: 5000, maxTokens: 100 } });
}
async function connectFeishu(f: Fixture, connectionMode: "webhook" | "long_connection" = "webhook") {
  const url = new URL("../../../scripts/vnext-e2e-fixtures.mjs", import.meta.url);
  const fake: { messages: { id: string; recipient: string; content: EventBody; updates: { method: string }[] }[];
    send(type: string, event: object): void; close(): Promise<void>; origin: string; secret: string }
    = await (await import(url.href)).fakeFeishu();
  cleanup.unshift(() => fake.close());
  const appId = "cli_fe15800000000001", token = uid();
  await f.api("/feishu/config", "PUT", { appId, appSecret: fake.secret, verificationToken: token, connectionMode,
    apiBaseUrl: fake.origin, reportChatEnabled: true, reportChatId: "oc_report" });
  await f.api("/feishu/connect", "POST", {});
  for (const [open, m] of [["ou_owner", f.owner], ["ou_peer", f.peer]] as const)
    f.db.prepare("INSERT INTO v30_feishu_bindings VALUES(?,?,?,?)").run(f.space, appId, open, m.id);
  const find = (to: string, title: string) => fake.messages.find(m => m.recipient === to && m.content.header?.title.content.startsWith(title));
  const click = (open: string, messageId: string, value: object) => f.api("/feishu/card-action", "POST",
    { header: { event_type: "card.action.trigger", event_id: uid(), app_id: appId, token }, event: { operator: { open_id: open },
      context: { open_message_id: messageId }, action: { value } } });
  const group = (text: string) => f.api("/feishu/events", "POST", {
    header: { event_type: "im.message.receive_v1", event_id: uid(), app_id: appId, token }, event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } }, message: { message_id: uid(), chat_type: "group",
        chat_id: "oc_report", message_type: "text", content: JSON.stringify({ text: "@bot " + text }), mentions: [{ key: "@bot", id: { open_id: "ou_host" } }] } } });
  return { fake, find, click, group, appId, token };
}

describe("管理员通过空间助手推进议题", () => {
  it("飞书官方长连接 SDK 把原卡响应带回 WebSocket 回执", async () => {
    const f = await setup(), fs = await connectFeishu(f, "long_connection");
    fs.fake.send("im.message.receive_v1", { sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: { message_id: uid(), chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "菜单" }) } });
    await vi.waitFor(() => expect(fs.find("ou_owner", "开始协作前")).toBeTruthy());
    const wire = fs.find("ou_owner", "开始协作前")!;
    const role = () => wire.content.elements.flatMap((e: EventBody) => e.actions ?? []).find((b: EventBody) => b.value?.role === "design");
    fs.fake.send("card.action.trigger", { operator: { open_id: "ou_owner" }, action: { value: role().value } });
    await vi.waitFor(() => expect(role().type).toBe("primary"));
    expect(wire.updates.map(u => u.method)).toEqual(["POST", "CALLBACK"]);
  });
  it("识别操作口语，同时保留产品需求进入访谈", () => {
    for (const text of ["催一下队友", "催队友", "催张三", "提醒还没提交的人", "催一下签收", "在群里催一下", "汇报一下进度",
      "汇报当前状态", "总结一下进度", "发到群里汇报", "把进度发到群里", "看看卡在哪", "谁还没签收", "查看阻塞", "查看任务",
      "查看议题列表", "把这个群设为汇报群", "设为汇报群", "开启群聊汇报", "关闭群聊汇报", "开启共享算力", "让队友用我的 AI",
      "开始协商", "继续协商", "重试协商", "新建一个议题叫支付", "发起新议题 结算", "把议题冻结", "指定张三为代理", "排除离线成员李四",
      "声明依赖上游议题", "中止并重新对齐", "审批越界路径", "确认任务完成"]) expect(V.isSettingsMessage(text), text).toBe(true);
    for (const text of ["系统需要支持提醒还没提交的人", "付款成功后发到群里汇报", "删除成员时必须保留历史订单", "在列表展示待审批越界路径"])
      expect(V.isSettingsMessage(text), text).toBe(false);
  });
  it("默认全员建题，列出与查看详情，通过对话协商、冻结，并按权限切换算力与汇报群", async () => {
    const f = await setup();
    await f.act({ tool: "create_run", title: "支付验收" }, f.owner, 200, "新建一个议题叫支付验收");
    const [run] = f.repo.list("runs", f.space);
    expect(run!.participantMemberIds).toEqual([f.owner.id, f.peer.id]);
    expect((await f.act({ tool: "list_runs" })).text).toContain(run!.id);
    await f.ask("开始协商", run!.id, f.owner, 409);
    f.tree(run!, f.owner); f.tree(run!, f.peer);
    const detail = await f.act({ tool: "get_run_detail", runId: run!.id });
    expect(detail.text).toContain("保留张三的验收条件");
    expect((await f.act({ tool: "report_progress", runId: run!.id })).text).toContain("已提交 2 / 2");
    await f.act({ tool: "start_negotiation", runId: run!.id }, f.peer, 403);
    await f.act({ tool: "start_negotiation", runId: run!.id });
    expect(f.stored(run!).status).toBe("AWAITING_SIGNOFF");
    const spec = specView(f.repo, f.stored(run!), f.owner);
    for (const member of [f.owner, f.peer]) await f.api("/runs/" + run!.id + "/signoff", "POST", { specHash: spec.specHash }, member);
    await f.ask("把议题冻结", run!.id);
    expect(f.stored(run!).status).toBe("FROZEN_EXECUTING");
    await f.api("/runs/" + run!.id + "/close", "POST", { status: "COMPLETED" });
    expect((await f.ask("查看议题列表")).text).not.toContain(run!.id);
    expect((await f.act({ tool: "list_runs", includeFinished: true })).text).toContain(run!.id);
    await f.act({ tool: "configure_shared_compute", enabled: false }, f.peer, 403);
    await f.act({ tool: "configure_shared_compute", enabled: false });
    expect(f.repo.get("spaces", "", f.space)).toHaveProperty("sharedComputeEnabled", false);
    await f.ask("让队友用我的 AI");
    expect(f.repo.get("spaces", "", f.space)).toHaveProperty("sharedComputeEnabled", true);
    await f.act({ tool: "configure_report_chat", enabled: true, chatId: "oc_pay" }, f.peer, 403);
    await f.ask("开启群聊汇报", undefined, f.owner, 400);
    await f.act({ tool: "configure_report_chat", enabled: true, chatId: "oc_pay" });
    expect(await f.api("/feishu/config", "GET", undefined)).toMatchObject({ reportChatEnabled: true, reportChatId: "oc_pay" });
    await f.ask("关闭群聊汇报");
    expect((await f.api("/feishu/config", "GET", undefined)).reportChatEnabled).toBe(false);
  });
  it("处置超时作业须由发起人选择唯一个案，支持代理 DRI 及排除非关键成员", async () => {
    const f = await setup(), run = await f.create("离线作业");
    const fs = await connectFeishu(f);
    f.status(run, "NEGOTIATING");
    const first = job(f, run), second = job(f, run);
    f.repo.event(f.space, run.id, "LOCAL_RUNNER_OFFLINE", first.id);
    await vi.waitFor(() => expect(JSON.stringify(fs.find("ou_owner", "离线作业")?.content)).toContain("等待重新上线"));
    f.repo.event(f.space, run.id, "dispatch.TIMED_OUT_ESCALATED", first.id);
    await vi.waitFor(() => expect(JSON.stringify(fs.find("ou_owner", "离线作业")?.content)).toContain("指定代理"));
    expect(fs.find("oc_report", "离线作业")).toBeUndefined();
    const exclude = { tool: "escalate_offline_job", runId: run.id, action: "exclude", memberId: f.peer.id, reason: "已联系，今天离线" };
    await f.act(exclude, f.owner, 400);
    await f.act({ ...exclude, jobId: first.id }, f.peer, 403);
    await f.act({ ...exclude, jobId: first.id, action: "acting_dri", actingMemberId: f.owner.id });
    expect(f.stored(run).actingDris).toMatchObject({ [f.peer.id]: f.owner.id });
    await f.act({ ...exclude, jobId: second.id });
    expect(f.stored(run).excludedMemberIds).toContain(f.peer.id);
    expect(f.repo.list("ledger", f.space)).toHaveLength(2);
  });
  it("声明上游依赖后仍遵守冻结门禁，上游完成自动解阻", async () => {
    const f = await setup(), upstream = await f.create("上游", []), down = await f.create("下游", []);
    f.tree(upstream, f.owner); f.status(upstream, "FROZEN_EXECUTING"); f.tree(down, f.owner);
    publishSpec(f.repo, down);
    sign(f.repo, down, f.owner, specView(f.repo, down, f.owner).specHash);
    const fs = await connectFeishu(f);
    await f.ask("把议题冻结", down.id);
    expect(f.stored(down).status).toBe("OVERLAP_BLOCKED");
    await vi.waitFor(() => expect(fs.find("ou_owner", "议题等待上游")).toBeTruthy());
    const alert = fs.find("ou_owner", "议题等待上游")!;
    const wait = alert.content.elements.flatMap((e: EventBody) => e.actions ?? [])[0];
    expect(wait.text.content).toBe("等上游完成后自动开始");
    expect((await fs.click("ou_peer", alert.id, wait.value)).toast.type).toBe("error");
    await f.act({ tool: "resolve_overlap", runId: down.id, dependsOnRunIds: [down.id] }, f.owner, 400);
    expect((await fs.click("ou_owner", alert.id, wait.value)).card.type).toBe("raw");
    await f.act({ tool: "resolve_overlap", runId: down.id, dependsOnRunIds: [upstream.id] });
    expect(f.stored(down)).toMatchObject({ status: "OVERLAP_BLOCKED", dependsOnRunIds: [upstream.id] });
    await f.api("/runs/" + upstream.id + "/close", "POST", { status: "COMPLETED" });
    expect(f.stored(down).status).toBe("FROZEN_EXECUTING");
  });
  it("中止重对齐仅在本人二次确认后创建一个替换议题，保留阻塞证据", async () => {
    const f = await setup(), run = await f.create("交付"), tree = f.tree(run, f.owner);
    f.task(run, f.peer, "impl"); f.status(run, "FROZEN_EXECUTING");
    const fs = await connectFeishu(f);
    await f.ask("中止并重新对齐", run.id, f.owner, 409);
    await f.api("/runs/" + run.id + "/tasks/impl/signals", "POST", { kind: "FATAL_BLOCKER", summary: "依赖接口下线",
      anchors: [{ kind: "grill", grillTreeId: tree.id, nodeId: "n" }] }, f.peer);
    await vi.waitFor(() => {
      for (const who of ["ou_owner", "ou_peer"]) expect(JSON.stringify(fs.find(who, "任务出现致命阻塞")?.content)).toContain("依赖接口下线");
      expect(JSON.stringify(fs.find("oc_report", "团队汇报")?.content)).toContain("依赖接口下线");
    });
    const action = { tool: "abort_and_realign", runId: run.id };
    const prompt = await f.act(action);
    expect(prompt.text).toContain("交付");
    expect(f.stored(run).status).toBe("FROZEN_EXECUTING");
    const confirm = (pendingId: string, approve: boolean, who = f.owner, expected = 200) =>
      f.api("/assistant/confirm", "POST", { pendingId, approve }, who, expected);
    await confirm(prompt.pendingAction.pendingId, true, f.peer, 403);
    await confirm(prompt.pendingAction.pendingId, false);
    await fs.group("中止并重新对齐");
    const groupConfirm = fs.find("oc_report", "请确认空间操作")!;
    const value = groupConfirm.content.elements.flatMap((e: EventBody) => e.actions ?? [])[0].value, pending = value.pendingId;
    const approved = await f.api("/feishu/card-action", "POST", {
      header: { event_type: "card.action.trigger", event_id: uid(), app_id: fs.appId, token: fs.token }, event: { operator: { open_id: "ou_owner" },
        context: { open_message_id: groupConfirm.id, open_chat_id: "oc_report" }, action: { value } } });
    expect(approved.card.data.elements[0].text.content).toContain("替换议题");
    await confirm(pending, true, f.owner, 403);
    expect(f.stored(run).status).toBe("ABORTED");
    expect(f.repo.list("runs", f.space).filter(r => r.parentRunId === run.id)).toMatchObject([{ status: "GRILLING", objective: expect.stringContaining("依赖接口下线") }]);
  });
  it("重试卡从异常恢复协商；已答复或已表决的成员不会再收到对应催办", async () => {
    const f = await setup(), run = await f.create("设计协商");
    f.tree(run, f.owner); f.tree(run, f.peer);
    const fs = await connectFeishu(f);
    vi.spyOn(Negotiator.prototype, "drive").mockRejectedValueOnce(new Error("协商中断"));
    await f.ask("开始协商", run.id, f.owner, 500);
    await vi.waitFor(() => expect(fs.find("ou_owner", "协商未完成")).toBeTruthy());
    const retry = fs.find("ou_owner", "协商未完成")!;
    const button = retry.content.elements.flatMap((e: EventBody) => e.actions ?? [])[0];
    expect(button.value.action).toBe("retry_negotiate");
    await fs.click("ou_owner", retry.id, button.value);
    expect(f.stored(run).status).toBe("AWAITING_SIGNOFF");
    const nudge = { tool: "nudge_members", runId: run.id, note: "请核对本轮验收", memberIds: [f.peer.id] };
    expect((await f.act(nudge)).text).toContain("待签收共识");
    const signing = f.stored(run);
    sign(f.repo, signing, f.peer, specView(f.repo, signing, f.peer).specHash);
    expect((await f.act(nudge)).text).toContain("没有相应待办");

    const next = await f.create("人工答复与决策");
    f.status(next, "NEGOTIATING");
    const ask = { id: uid(), runId: next.id, kind: "ASK_HUMAN" as const, round: 1, subject: "付款窗口", body: "几天到账？",
      fromActor: { type: "coordinator" as const }, toActors: [{ type: "human" as const, memberId: f.peer.id }], anchors: [], createdAt: now() };
    f.repo.put("messages", next.id, ask.id, ask);
    const remind = { ...nudge, runId: next.id };
    expect((await f.act(remind)).text).toContain("待答复 · 付款窗口");
    const replyId = uid();
    f.repo.put("messages", next.id, replyId, { ...ask, id: replyId, kind: "HUMAN_REPLY", inReplyToId: ask.id, body: "三天" });
    expect((await f.act(remind)).text).toContain("没有相应待办");
    f.status(next, "AWAITING_DECISIONS");
    const decision: V.DecisionCard = { id: uid(), runId: next.id, domain: "pm", category: "scope", clauseId: "c", moduleId: "付款", title: "到账范围",
      summary: "选择范围", evidenceAnchors: [], approverMemberIds: [f.owner.id], cosignerMemberIds: [f.peer.id], tieBreakerMemberId: f.owner.id,
      impactScope: { memberIds: [f.peer.id], moduleIds: [], contractIds: [] }, recommendedOptionId: "A", asyncBounceCount: 0,
      options: ["A", "B"].map(id => ({ id, label: id, tradeOffs: "需核对" })), status: "AWAITING_COSIGN",
      selectedOutcome: { choice: "preset", optionId: "A", finalStatement: "A", rationale: "快", decidedByMemberIds: [f.owner.id], decidedAt: now() } };
    f.repo.put("cards", next.id, decision.id, decision);
    f.repo.event(f.space, next.id, "card.opened", decision.id);
    expect((await f.act({ ...remind, memberIds: [f.owner.id] })).text).toContain("没有相应待办");
    expect((await f.act(remind)).text).toContain("待决策 · 到账范围");
    await vi.waitFor(() => expect(JSON.stringify(fs.find("oc_report", "团队汇报 · 人工答复与决策")?.content)).toContain("到账范围"));
    const report = fs.find("oc_report", "团队汇报 · 人工答复与决策")!, updates = report.updates.length;
    f.repo.event(f.space, next.id, "QUERY_RESPONSE", replyId);
    await vi.waitFor(() => expect(f.db.prepare("SELECT 1 FROM v30_feishu_events WHERE data LIKE '%QUERY_RESPONSE%' AND data LIKE '%work%'").get()).toBeUndefined());
    expect(report.updates).toHaveLength(updates);
  });
  it("审批越界仅接受受影响 Owner，确认 DONE 要求负责人、通过的证据及同一提交", async () => {
    const f = await setup(), run = await f.create("验收"), t = f.task(run, f.owner, "code");
    f.task(run, f.peer, "peer"); f.status(run, "FROZEN_EXECUTING");
    const done = { tool: "confirm_task_done", runId: run.id, taskId: t.id };
    await f.act(done, f.owner, 409);
    const e = { baseSha: "a".repeat(40), headSha: "b".repeat(40), changedPaths: ["peer/api.ts"], ownershipViolations: [],
      commandResults: [{ command: "npm test", exitCode: 0, summary: "通过", sha256: hash("npm test") }], verifiedAt: now() };
    await f.api("/runs/" + run.id + "/tasks/code/evidence", "POST", e);
    const approve = { tool: "approve_ownership", runId: run.id, taskId: t.id, note: "已核对路径及接口变更" };
    await f.act(approve, f.owner, 403);
    await f.act(done, f.owner, 409);
    await f.act(approve, f.peer);
    await f.act(done, f.peer, 403);
    f.beforeAnswer.mockImplementationOnce(() => {
      const current = f.repo.get("tasks", run.id, t.id);
      current.completionEvidence!.headSha = "c".repeat(40);
      f.repo.put("tasks", run.id, t.id, current);
    });
    expect((await f.act(done, f.owner, 409)).error).toContain("已变化");
    await f.act(approve, f.peer);
    expect(runReport(f.repo, f.stored(run)).todos).toContainEqual({ memberId: f.owner.id, id: t.id, kind: "task", label: "待确认任务 · code" });
    await f.act(done);
    expect(f.repo.get("tasks", run.id, t.id).status).toBe("DONE");
  });
});
