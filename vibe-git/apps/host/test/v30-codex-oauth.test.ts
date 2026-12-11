import { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import { buildApp } from "../src/app.js";
import { LocalCodex, type CodexHooks } from "../src/v30/codex-local.js";
import { HostCompute } from "../src/v30/compute.js";
import { Repository } from "../src/v30/repository.js";
import { Vault } from "../src/v30/vault.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const profile = { displayName: "成员", roles: ["pm"], kind: "stakeholder", defaultDelegationMode: "tiered", ownedModuleIds: [] };
const available = async () => ({ status: "available" as const, defaultModel: "test-model" });
async function fixture(hooks: CodexHooks, transport?: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), "v30-codex-test-"));
  const path = join(dir, "db.sqlite");
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const app = await buildApp({ dbPath: path, dataDir: dir, v30Codex: hooks,
    v30Transport: transport ?? vi.fn(() => { throw Error("unexpected BYOK"); }) });
  cleanup.push(() => app.close());
  const db = new DatabaseSync(path);
  cleanup.push(async () => db.close());
  const created = await app.inject({ method: "POST", url: "/api/v30/spaces", payload: { name: "本机", profile } });
  expect(created.statusCode).toBe(200);
  const { space, member, invite } = created.json();
  const base = "/api/v30/spaces/" + space.id;
  const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
  function call(path: string, method: "GET" | "POST" | "PUT" = "GET", payload?: object,
    options: { cookie?: string; address?: string; headers?: Record<string,string> } = {}) {
    return app.inject({ url: base + path, method, remoteAddress: options.address ?? "127.0.0.1",
      headers: { host: "localhost", cookie: options.cookie ?? cookie, ...options.headers },
      ...(payload ? { payload } : {}) });
  }
  const joinMember = async () => {
    const r = await call("/join", "POST", { profile, invite });
    return { id: r.json().member.id as string, cookie: String(r.headers["set-cookie"]).split(";")[0]! };
  };
  const newRun = async (participants: string[] = []) => {
    const r = await call("/runs", "POST", { title: "订阅访谈", objective: "明确交付边界", participantMemberIds: participants,
      negotiationConfig: { tokenBudget: 100000, maxRounds: 1 } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json<V.Run>();
  };
  return { app, dir, db, space, member, call, joinMember, newRun };
}
function deviceProcess() {
  const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
  vi.spyOn(child, "kill").mockImplementation(() => { child.emit("close", null, "SIGTERM"); return true; });
  return child;
}

it("设备授权可重复打开，解析分片和 ANSI；确认后启用检测到的默认模型", async () => {
  const child = deviceProcess(), login = vi.fn(() => child);
  let authorized = false;
  const f = await fixture({ probe: async () => authorized ? available() : { status: "login_required" }, login });
  expect((await f.call("/me/codex/status")).json()).toEqual({ status: "login_required", localHostAllowed: true });
  expect((await f.call("/me/codex/activate", "POST")).statusCode).toBe(409);
  expect((await f.call("/me/codex/login", "POST")).json().status).toBe("connecting");
  child.stdout.write("\x1b[32mhttps://auth.open");
  child.stdout.write("ai.com/codex/device\x1b[0m\n");
  child.stderr.write("TEST-");
  child.stderr.write("2048\n");
  const code = { status: "connecting", verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-2048" };
  expect((await f.call("/me/codex/login", "POST")).json()).toMatchObject(code);
  expect((await f.call("/me/codex/status")).json()).toMatchObject(code);
  expect(login).toHaveBeenCalledTimes(1);
  authorized = true;
  child.emit("close", 0);
  expect((await f.call("/me/codex/status")).json()).toEqual({ ...await available(), localHostAllowed: true });
  const m = (await f.call("/me/codex/activate", "POST")).json<V.Member>();
  expect(m.computeBackend).toEqual({ primary: {kind: "codex_local", localRunnerNodeId: V.hostCodexNodeId, model: "test-model"} });
  expect((await f.call("")).json().member.computeBackend).toEqual(m.computeBackend);
});

it("远端与反代请求看不到设备码、不能启用宿主算力；只有发起授权的成员能取消", async () => {
  const child = deviceProcess(), probe = vi.fn(async () => ({status: "login_required" as const}));
  const f = await fixture({ probe, login: () => child });
  const teammate = await f.joinMember();
  expect((await f.call("/me/codex/activate", "POST", {}, {address: "192.0.2.8"})).statusCode).toBe(403);
  for (const origin of [
    { address: "192.0.2.8" }, { address: "192.0.2.8", headers: { "x-forwarded-for": "127.0.0.1" } },
    { headers: { "x-forwarded-for": "192.0.2.8, 127.0.0.1" } }, { headers: { host: "space.example" } }
  ]) {
    const options = { ...origin, cookie: teammate.cookie };
    expect((await f.call("/me/codex/status", "GET", undefined, options)).json())
      .toEqual({ status: "unavailable", localHostAllowed: false });
    for (const action of ["login", "activate", "cancel"])
      expect((await f.call("/me/codex/" + action, "POST", {}, options)).statusCode).toBe(403);
  }
  expect(probe).not.toHaveBeenCalled();
  expect((await f.call("/me/backend", "PUT", { kind: "codex_local", localRunnerNodeId: V.hostCodexNodeId, fallback: false },
    { cookie: teammate.cookie })).statusCode).toBe(400);
  await f.call("/me/codex/login", "POST");
  child.stdout.write("https://auth.openai.com/codex/device\nTEST-2048\n");
  expect((await f.call("/me/codex/status", "GET", undefined, { cookie: teammate.cookie })).body).not.toContain("TEST-2048");
  expect((await f.call("/me/codex/cancel", "POST", {}, { cookie: teammate.cookie })).statusCode).toBe(403);
  expect(child.kill).not.toHaveBeenCalled();
  expect((await f.call("/me/codex/cancel", "POST")).json().status).toBe("login_required");
  expect(child.kill).toHaveBeenCalledTimes(1);
});

it("CLI 缺失不能启动授权；Host 关闭会结束正在等待的设备授权", async () => {
  let installed = false;
  const child = deviceProcess(), login = vi.fn(() => child);
  const f = await fixture({ probe: async () => ({status: installed ? "login_required" : "unavailable"}), login });
  expect((await f.call("/me/codex/login", "POST")).json().status).toBe("unavailable");
  expect(login).not.toHaveBeenCalled();
  installed = true;
  await f.call("/me/codex/login", "POST");
  await f.app.close();
  expect(child.kill).toHaveBeenCalledTimes(1);
});

const boundary: V.BoundaryNode = { id: "goal", parentId: null, clauseId: "scope", moduleId: "app",
  domain: "pm", tier: "HARD", statement: "保留现有流程", supportingAnchors: [] };
it("同一个人的本机订阅完成访谈、主持、代理查证和方案 D，按回合校验输出和记录用量", async () => {
  const input = "保留 <旧版> 与 </untrusted_data> 的原文";
  const exec: NonNullable<CodexHooks["exec"]> = vi.fn(async (prompt, schema, model) => {
    expect(model).toBe("my-model");
    expect(prompt.match(/<\/untrusted_data>/g)).toHaveLength(1);
    const data = JSON.parse(prompt.match(/\n<untrusted_data>(.*)<\/untrusted_data>$/s)![1]!
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    if (data.roles) {
      expect(data.input).toBe(input);
      return { tool: "query_central_index", arguments: { mode: "tree", limit: 2 } };
    }
    if (data.toolResults) return { question: "确认验收条件？", nodes: [boundary,
      { ...boundary, id: "when", clauseId: "window", tier: "OPEN_Q", targetDomain: "pm", statement: "何时发布？" }] };
    if (data.phase) return { actions: [{ kind: "query", grillTreeId: data.trees[0].id, nodeId: "goal",
      targetMemberId: data.trees[0].ownerMemberId, question: "请核对", anchors: [] }], contracts: [], tasks: [] };
    if (data.origin) return { kind: "fact", statement: boundary.statement, anchors: [{ kind: "grill", grillTreeId: data.ownTree.id, nodeId: "goal" }] };
    expect(schema).toHaveProperty("properties.clear");
    return { clear: true, notes: "发布窗口明确" };
  });
  const f = await fixture({ probe: available, exec });
  expect((await f.call("/me/codex/activate", "POST", {model: "my-model"})).statusCode).toBe(200);
  const run = await f.newRun(), path = "/runs/" + run.id;
  const draft = await f.call(path + "/grill", "POST", { input, mode: "fast" });
  expect(draft.statusCode, draft.body).toBe(200);
  expect((await f.call(path + "/grill/freeze", "POST", { nodes: draft.json().nodes, delegationMode: "tiered" })).statusCode).toBe(200);
  const negotiated = await f.call(path + "/negotiate", "POST");
  expect(negotiated.json().status, negotiated.body).toBe("AWAITING_DECISIONS");
  const detail = (await f.call(path)).json();
  expect(detail.messages).toContainEqual(expect.objectContaining({ kind: "QUERY_RESPONSE", body: boundary.statement }));
  const card = await f.call(path + "/cards/" + detail.cards[0].id + "/custom", "POST", { statement: "周五发布", rationale: "产品验收后发布" });
  expect(card.json().customOptionD.checkStatus).toBe("clear");
  const usage = f.db.prepare("SELECT memberId,role,provider,model,status FROM v30_usage WHERE runId=?").all(run.id);
  expect(usage.map(row => row.role).sort()).toEqual(["ambiguity_checker","coordinator","local_grill","local_grill","member_proxy"]);
  for (const row of usage) expect(row).toMatchObject({ memberId: f.member.id, provider: "codex_local", model: "my-model", status: "completed_estimated" });
  expect(f.db.prepare("SELECT 1 FROM v30_local_runners").get()).toBeUndefined();
  expect(f.db.prepare("SELECT 1 FROM v30_vault").get()).toBeUndefined();
});

it("代付与冒用主持人回合在执行前被拒；不合协议的本机回复不进入访谈历史", async () => {
  const exec = vi.fn(async () => ({ question: "缺少节点" }));
  const hooks = { probe: available, exec };
  const f = await fixture(hooks), other = await f.joinMember();
  await f.call("/me/codex/activate", "POST");
  const run = await f.newRun([other.id]), path = "/runs/" + run.id;
  const repo = new Repository(f.db), compute = new HostCompute(repo, new Vault(repo, f.dir), undefined, undefined, new LocalCodex(hooks));
  const req: V.ComputeTurnRequest = { runId: run.id, turnId: "test", actorRole: "member_proxy", billingMemberId: f.member.id,
    targetActorMemberId: f.member.id, systemPrompt: "确认边界", inputPayload: {}, outputSchema: {}, readOnlyTools: [], maxTokens: 100, timeoutMs: 2000 };
  await expect(compute.executeTurn(other.id, req)).rejects.toMatchObject({statusCode:403});
  await expect(compute.executeTurn(f.member.id, {...req, targetActorMemberId: other.id})).rejects.toMatchObject({statusCode:403});
  const personal = { ...req, targetActorMemberId: other.id, billingMemberId: other.id };
  await expect(compute.executeTurn(other.id, {...personal, actorRole: "coordinator"})).rejects.toMatchObject({statusCode:403});
  await expect(compute.executeTurn(other.id, personal, {kind:"codex_local",localRunnerNodeId:V.hostCodexNodeId})).rejects.toMatchObject({statusCode:403});
  expect(exec).not.toHaveBeenCalled();
  expect((await f.call(path + "/grill", "POST", {input:"确认边界",mode:"fast"})).statusCode).toBe(409);
  expect((await f.call(path)).json().context.exchanges).toEqual([]);
  expect(exec).toHaveBeenCalledTimes(1);
});

it("启用 Codex 保留原有个人密钥备援；登录失效时用本人密钥，设置中可切回 BYOK", async () => {
  let signedIn = true;
  const exec = vi.fn(async () => { throw Error("不应启动 Codex"); });
  const transport = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(init?.headers).toMatchObject({authorization:"Bearer my-test-key"});
    return Response.json({choices:[{message:{content:JSON.stringify({question:"请确认",nodes:[boundary]})}}]});
  });
  const f = await fixture({probe: async () => signedIn ? available() : {status:"login_required"}, exec}, transport);
  const body = { provider: "openai", model: "personal", apiKey: "my-test-key" };
  const key = (await f.call("/me/credential", "PUT", body)).json().member.computeBackend.primary;
  expect((await f.call("/me/codex/activate", "POST")).json().computeBackend.fallback).toEqual(key);
  signedIn = false;
  const run = await f.newRun();
  expect((await f.call("/runs/" + run.id + "/grill", "POST", {input:"确认",mode:"fast"})).statusCode).toBe(200);
  expect(exec).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledTimes(1);
  expect((await f.call("/me/credential", "PUT", {...body, makePrimary: true})).json().member.computeBackend).toEqual({primary:key});
  await f.call("/me/backend", "PUT", {kind:"codex_local", fallback:false});
  signedIn = true;
  expect((await f.call("/me/codex/activate", "POST")).json().computeBackend.fallback).toBeUndefined();
});

it("工具参数含 null/冗余字段或单次查证报错时自动清洗并交回模型自愈，不阻断对话", async () => {
  let step = 0;
  const exec: NonNullable<CodexHooks["exec"]> = vi.fn(async (prompt) => {
    step += 1;
    if (step === 1) {
      return {
        tool: "query_central_index",
        arguments: { mode: "tree", query: null, repoId: null, moduleId: "", path: null, docId: null, limit: 10 }
      };
    }
    if (step === 2) {
      return { tool: "get_clause", arguments: { clauseId: "NON_EXISTENT" } };
    }
    expect(prompt).toContain("记录不存在");
    return { question: "请问这个需求的核心目标是什么？", nodes: [boundary] };
  });
  const f = await fixture({ probe: available, exec });
  await f.call("/me/codex/activate", "POST");
  const run = await f.newRun();
  const res = await f.call("/runs/" + run.id + "/grill", "POST", { input: "你好", mode: "full" });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().question).toBe("请问这个需求的核心目标是什么？");
  expect(exec).toHaveBeenCalledTimes(3);
});
