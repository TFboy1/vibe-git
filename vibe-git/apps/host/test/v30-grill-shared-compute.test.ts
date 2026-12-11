import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import { LocalCodex } from "../src/v30/codex-local.js";
import { HostCompute } from "../src/v30/compute.js";
import { createRun, defaultRunParticipants } from "../src/v30/create-run.js";
import { WaitingForRunner } from "../src/v30/dispatcher.js";
import { formatFrontierAcceptance, freezeTree, history, interview, type Exchange } from "../src/v30/grill.js";
import { Negotiator } from "../src/v30/negotiation.js";
import { Repository, now } from "../src/v30/repository.js";
import { routes } from "../src/v30/routes.js";
import { hasSharedComputeCandidate, isSharedComputeEnabled, resolveSharedCompute, setSharedComputeEnabled } from "../src/v30/shared-compute.js";
import { freeze, sign, specView } from "../src/v30/spec.js";
import { Vault } from "../src/v30/vault.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const space = "space";
const node: V.BoundaryNode = { id: "goal", parentId: null, clauseId: "scope", moduleId: "app",
  domain: "pm", tier: "HARD", statement: "保留已有账户", supportingAnchors: [] };
type Payload = { input?: string; facts?: { exchanges: Exchange[] }; phase?: string; trees: V.GrillTree[]; ownTree: V.GrillTree };
function model(payload: Payload) {
  if (payload.facts) return { question: "请确认边界。", nodes: [node], questions: [], frontierEmpty: true };
  if (payload.phase) {
    const peer = payload.trees.find(tree => tree.ownerMemberId === "peer")!;
    return { actions: [{ kind: "query", grillTreeId: peer.id, nodeId: node.id, targetMemberId: "peer",
      question: "请核实账户边界", anchors: [] }], contracts: [], tasks: [] };
  }
  return { kind: "fact", statement: node.statement, anchors: [{ kind: "grill", grillTreeId: payload.ownTree.id, nodeId: node.id }] };
}
function fixture(respond: (data: Payload) => unknown = model) {
  const dir = mkdtempSync(join(tmpdir(), "vg-frontier-")), db = new DatabaseSync(":memory:"), repo = new Repository(db, dir);
  const answer = (prompt: string) => respond(JSON.parse(prompt.match(/(?:^|\n)<untrusted_data>(.*?)<\/untrusted_data>$/s)![1]!
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")));
  const apiKeys: (string | null)[] = [];
  const probe = vi.fn(async (): Promise<{ status: "available" | "login_required" }> => ({ status: "available" }));
  const exec = vi.fn(async (prompt: string) => answer(prompt));
  const codex = new LocalCodex({ probe, exec }), vault = new Vault(repo, dir);
  const adapter = new HostCompute(repo, vault, async (_url, init) => {
    apiKeys.push(new Headers(init?.headers).get("authorization"));
    const output = answer(JSON.parse(String(init?.body)).messages.at(-1).content);
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }], usage: { prompt_tokens: 40, completion_tokens: 20 } });
  }, undefined, codex);
  const engine = new Negotiator(repo, adapter);
  cleanup.push(async () => { await engine.close(); await codex.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  repo.put("spaces", "", space, { id: space, name: "团队", createdAt: now() });
  function member(id: string, primary: V.ComputeBackendSpec = { kind: "api_key" }) {
    return repo.put("members", space, id, { id, spaceId: space, displayName: id, roles: ["pm"], kind: "stakeholder",
      ownedModuleIds: [], defaultDelegationMode: "tiered", computeBackend: { primary } });
  }
  const captain = member("captain"), peer = member("peer");
  const run = createRun(repo, captain, { title: "账户", objective: "确认首批用户", participantMemberIds: defaultRunParticipants(repo, space),
    negotiationConfig: { maxRounds: 1, tokenBudget: 1000000 } });
  const bind = (m: V.Member) => adapter.bindCredential(m, { provider: "openai", model: m.id + "-model", apiKey: m.id + "-test-key", makePrimary: true });
  const ask = (m: V.Member, input = "开始") => interview(repo, adapter, run, m, "fast", input);
  return { repo, db, run, captain, peer, member, bind, ask, adapter, engine, apiKeys, vault, probe, exec };
}

it("整轮展示已就绪问题，采纳或单题回答后重算前沿，快速模式第四轮收束并等待本人冻结", async () => {
  const question = (id: string, title: string, recommendedAnswer: string) => ({ id, title, body: "按此方案执行吗？", recommendedAnswer });
  const f = fixture(data => {
    const round = data.facts!.exchanges.length;
    if (round === 3) return { nodes: [node], question: "边界已厘清，请确认。", frontierEmpty: true, questions: [] };
    const questions = round === 0 ? [
      { ...question("Q1", "首批用户", "➡️ 已有账户"), options: ["已有账户", "全部访客"] },
      question("Q2", "上线范围", "单个模块")
    ] : [question("Q1", round === 1 ? "数据字段" : "验收条件", round === 1 ? "账户 ID" : "完成一次提交")];
    return { question: "请回答", nodes: [node], questions, frontierEmpty: false, pendingBranches: round < 2 ? ["验收条件"] : [] };
  });
  await f.bind(f.captain);
  const first = await f.ask(f.peer);
  expect(first.question).toBe("❓ **Q1** - **首批用户**: 按此方案执行吗？\n\n➡️ 推荐：已有账户\n\n---\n\n❓ **Q2** - **上线范围**: 按此方案执行吗？\n\n➡️ 推荐：单个模块");
  expect(first.questions?.[0]?.options).toEqual(["已有账户", "全部访客"]);
  expect(first.frontierEmpty).toBe(false);
  expect(first.pendingBranches).toEqual(["验收条件"]);
  const accept = formatFrontierAcceptance(first);
  expect(accept).toBe(first.acceptanceText);
  expect(accept).toContain("Q1=已有账户\nQ2=单个模块");
  const second = await f.ask(f.peer, accept);
  const third = await f.ask(f.peer, second.questions![0]!.id + "=账户 ID");
  const fourth = await f.ask(f.peer, formatFrontierAcceptance(third));
  expect(fourth).toMatchObject({ mode: "fast", questions: [], frontierEmpty: true });
  expect(history(f.repo, f.run, f.peer)).toEqual([first, second, third, fourth]);
  expect(f.repo.list("grills", f.run.id)).toHaveLength(0);
  freezeTree(f.repo, f.run, f.peer, fourth.nodes, "tiered", []);
  await expect(f.ask(f.peer)).rejects.toThrow("冻结");
});

it.each(["api_key", "codex_local"] as const)("共享 %s 支撑两人访谈、代理查证和显式签收", async kind => {
  const f = fixture();
  if (kind === "api_key") await f.bind(f.captain);
  else {
    f.member(f.captain.id, { kind, localRunnerNodeId: V.hostCodexNodeId, model: "captain-model" });
    f.member(f.peer.id, { kind: "codex_local" }); // An offline personal Runner without a key.
  }
  const status = vi.spyOn(f.adapter.codex, "status");
  for (const m of [f.captain, f.peer]) {
    const draft = await f.ask(m);
    freezeTree(f.repo, f.run, m, draft.nodes, "tiered", []);
  }
  const run = await f.engine.drive(space, f.run.id, f.captain.id);
  expect(run.status).toBe("AWAITING_SIGNOFF");
  expect(f.repo.list("messages", run.id)).toContainEqual(expect.objectContaining({ kind: "QUERY_RESPONSE",
    fromActor: { type: "member_agent", memberId: f.peer.id } }));
  expect(f.repo.list("dispatch_jobs", run.id)).toContainEqual(expect.objectContaining({ status: "COMPLETED",
    billingMemberId: f.peer.id, targetMemberId: f.peer.id }));
  const usage = f.db.prepare("SELECT memberId,role,provider,status FROM v30_usage WHERE runId=?").all(run.id);
  expect(usage.map(turn => turn.role).sort()).toEqual(["coordinator", "local_grill", "local_grill", "member_proxy"]);
  for (const turn of usage) expect(turn).toMatchObject({ memberId: f.captain.id, provider: kind === "api_key" ? "openai" : kind,
    status: kind === "api_key" ? "completed" : "completed_estimated" });
  if (kind === "api_key") expect(f.apiKeys).toEqual(Array(4).fill("Bearer captain-test-key"));
  else {
    expect(f.apiKeys).toEqual([]);
    expect(f.exec).toHaveBeenCalledTimes(4);
    expect(status.mock.calls.every(([id]) => id === f.captain.id)).toBe(true);
  }
  const digest = specView(f.repo, run, f.peer).specHash;
  for (const m of [f.peer, f.captain]) sign(f.repo, run, m, digest);
  expect(freeze(f.repo, run, f.captain).status).toBe("FROZEN_EXECUTING");
});

it("关闭共享后拒绝无算力回合，本人主密钥与本人备用密钥优先于队长", async () => {
  const f = fixture();
  await f.bind(f.captain);
  expect(isSharedComputeEnabled(f.repo, space)).toBe(true);
  expect(hasSharedComputeCandidate(f.repo, space, f.peer.id, f.run)).toBe(true);
  setSharedComputeEnabled(f.repo, space, false);
  expect(f.repo.events(space, 0).at(-1)?.kind).toBe("space.updated");
  expect(hasSharedComputeCandidate(f.repo, space, f.peer.id, f.run)).toBe(false);
  await expect(f.ask(f.peer)).rejects.toThrow("没有可用算力");
  expect(f.apiKeys).toEqual([]);
  setSharedComputeEnabled(f.repo, space, true);
  const { member } = await f.bind(f.peer);
  await f.ask(member);
  f.repo.put("members", space, member.id, { ...member, computeBackend: {
    primary: { kind: "codex_local", localRunnerNodeId: V.hostCodexNodeId }, fallback: member.computeBackend.primary
  } });
  f.probe.mockResolvedValue({ status: "login_required" });
  await f.ask(member, "继续");
  expect(f.apiKeys).toEqual(["Bearer peer-test-key", "Bearer peer-test-key"]);
  expect(f.exec).not.toHaveBeenCalled();
});

it("发起人优先于管理员；跳过缺少密钥、已退出及其他空间的候选", async () => {
  const f = fixture(), sponsor = f.member("sponsor");
  await f.bind(f.captain);
  await f.bind(sponsor);
  const run = createRun(f.repo, sponsor, { title: "议题", objective: "验收", participantMemberIds: [f.peer.id], negotiationConfig: { tokenBudget: 100000 } });
  const resolve = () => resolveSharedCompute(f.repo, f.adapter, space, f.peer.id, run);
  expect(await resolve()).toMatchObject({ ownerId: sponsor.id, shared: true });
  f.vault.remove(sponsor.id);
  expect(await resolve()).toMatchObject({ ownerId: f.captain.id, shared: true });
  f.repo.put("rbac", space, space, { spaceId: space, rbacEnabled: true, roles: { captain: "space_admin", peer: "member", sponsor: "member" } });
  f.repo.put("members", space, f.captain.id, { ...f.repo.get("members", space, f.captain.id), removedAt: now() });
  expect(defaultRunParticipants(f.repo, space)).toEqual([f.peer.id, sponsor.id]);
  expect(await resolve()).toBeUndefined();
  expect(hasSharedComputeCandidate(f.repo, space, f.peer.id, { ...run, spaceId: "other" })).toBe(false);
});

it("离线队列开启共享后由 tick 接管，同一回合只结算一次", async () => {
  const f = fixture(() => ({ ok: true }));
  await f.bind(f.captain);
  f.member(f.peer.id, { kind: "orca_orchestration", orcaAgentId: "local" });
  setSharedComputeEnabled(f.repo, space, false);
  const run = f.repo.put("runs", space, f.run.id, { ...f.run, status: "NEGOTIATING", budget: { ...f.run.budget, startedAt: now() } });
  const d = f.engine.dispatcher, req: V.ComputeTurnRequest = { runId: run.id, turnId: "queued", actorRole: "member_proxy",
    billingMemberId: f.peer.id, targetActorMemberId: f.peer.id, inputPayload: {}, outputSchema: { type: "object" },
    systemPrompt: "请核实", readOnlyTools: [], maxTokens: 100, timeoutMs: 10000 };
  await expect(d.execute(run, req)).rejects.toBeInstanceOf(WaitingForRunner);
  expect(f.repo.get("dispatch_jobs", run.id, req.turnId).status).toBe("QUEUED_OFFLINE");
  setSharedComputeEnabled(f.repo, space, true);
  const ready = new Promise<void>(resolve => { d.onReady = () => resolve(); });
  d.tick();
  d.tick();
  await ready;
  expect((await d.execute(run, req)).status).toBe("completed");
  expect(f.apiKeys).toEqual(["Bearer captain-test-key"]);
});

it("管理员可以开关共享，工作台可见候选状态，个人配置保持独立", async () => {
  const f = fixture(), app = Fastify();
  await f.bind(f.captain);
  await app.register(async scope => routes(scope, f.repo, f.repo.dataDir), { prefix: "/api/v30" });
  const path = "/api/v30/spaces/" + space;
  const headers = (m: V.Member) => ({ authorization: "Bearer " + f.repo.issue(space, m.id) });
  try {
    const view = (await app.inject({ method: "GET", url: path, headers: headers(f.peer) })).json();
    expect(view.sharedComputeCandidate).toBe(true);
    expect(view.member.computeBackend.primary).toEqual({ kind: "api_key" });
    expect(JSON.stringify(view)).not.toContain("captain-test-key");
    const patch = (m: V.Member) => app.inject({ method: "PATCH", url: path, headers: headers(m), payload: { sharedComputeEnabled: false } });
    expect((await patch(f.peer)).statusCode).toBe(403);
    expect((await patch(f.captain)).json().sharedComputeEnabled).toBe(false);
    const detail = (await app.inject({ method: "GET", url: path + "/runs/" + f.run.id, headers: headers(f.peer) })).json();
    expect(detail.sharedComputeCandidate).toBe(false);
  } finally { await app.close(); }
});

it("检查队长 Codex 登录期间关闭共享，迟到的可用结果不会启动回合", async () => {
  const f = fixture();
  f.member(f.captain.id, { kind: "codex_local", localRunnerNodeId: V.hostCodexNodeId });
  f.probe.mockImplementationOnce(async () => {
    setSharedComputeEnabled(f.repo, space, false);
    return { status: "available" };
  });
  await expect(f.ask(f.peer)).rejects.toThrow("没有可用算力");
  expect(f.exec).not.toHaveBeenCalled();
  expect(f.db.prepare("SELECT 1 FROM v30_usage").get()).toBeUndefined();
});
