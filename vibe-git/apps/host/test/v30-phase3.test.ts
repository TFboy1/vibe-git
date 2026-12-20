import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import { Repository, now } from "../src/v30/repository.js";
import { routes } from "../src/v30/routes.js";
import { publishSpec, sign } from "../src/v30/spec.js";
import { DomainError } from "../src/domain/errors.js";

const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0)) await fn();
});
async function setup() {
  const db = new DatabaseSync(":memory:"),
    dir = mkdtempSync(join(tmpdir(), "vg30-")),
    repo = new Repository(db, dir),
    app = Fastify();
  const observed: string[] = [];
  app.setErrorHandler((e, q, res) =>
    res.status(e instanceof DomainError ? e.statusCode : 500).send({ error: (e as Error).message })
  );
  await app.register(
    async (s) =>
      routes(s, repo, dir, async (_url, init) => {
        const key = new Headers(init?.headers).get("authorization")!;
        observed.push(key);
        const body = JSON.parse(String(init?.body)),
          input = JSON.parse(body.messages[1].content.slice(16, -17));
        const output = input.phase
          ? {
              actions: ["local", "remote"].map((id) => ({
                kind: "query",
                grillTreeId: id,
                nodeId: id,
                targetMemberId: id,
                question: "核对",
                anchors: []
              })),
              tasks: [],
              contracts: []
            }
          : {
              kind: "fact",
              statement: "确定",
              anchors: [{ kind: "grill", grillTreeId: input.ownTree.id, nodeId: input.ownTree.id }]
            };
        return Response.json({
          choices: [{ message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 }
        });
      }),
    { prefix: "/api/v30" }
  );
  clean.push(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  repo.put("spaces", "", "space", { id: "space", name: "space", createdAt: now() });
  const cookies = new Map<string, string>();
  for (const id of ["sponsor", "local", "remote"]) {
    repo.put("members", "space", id, {
      id,
      spaceId: "space",
      displayName: id,
      roles: ["backend"],
      kind: "code",
      ownedModuleIds: [],
      defaultDelegationMode: "tiered",
      computeBackend: { primary: { kind: "api_key" } }
    });
    cookies.set(id, "vg30_space=" + repo.issue("space", id));
  }
  async function req(
    path: string,
    body: Record<string, unknown> = {},
    actor = "sponsor",
    status = 200,
    method: "POST" | "PUT" = "POST"
  ) {
    const res = await app.inject({
      method,
      url: "/api/v30/spaces/space" + path,
      headers: { cookie: cookies.get(actor)! },
      payload: body
    });
    expect(res.statusCode, res.body).toBe(status);
    return res.json();
  }
  for (const id of cookies.keys())
    await req("/me/credential", { provider: "openai", model: "test", apiKey: id }, id, 200, "PUT");
  function run(id: string): V.Run {
    return repo.put("runs", "space", id, {
      id,
      spaceId: "space",
      title: id,
      objective: "明确职责",
      participantMemberIds: [...cookies.keys()],
      sponsorMemberId: "sponsor",
      status: "GRILLING",
      createdAt: now(),
      specSnapshotRevision: 0,
      currentRound: 0,
      dependsOnRunIds: [],
      negotiationConfig: {
        maxRounds: 1,
        softOfflineTimeoutSec: 300,
        hardOfflineTimeoutSec: 600,
        timeBudgetMs: 60000,
        tokenBudget: 1e6
      },
      budget: { usedTokens: 0, warned: false },
      rounds: []
    });
  }
  function grill(r: V.Run, id: string) {
    repo.put("grills", r.id, id, {
      id,
      runId: r.id,
      ownerMemberId: id,
      revision: 1,
      delegationMode: "tiered",
      nodes: [
        {
          id,
          clauseId: id,
          moduleId: id,
          parentId: null,
          tier: "FLEXIBLE",
          domain: "backend",
          statement: "确定",
          supportingAnchors: []
        }
      ],
      attachedDocIds: [],
      frozenAt: now(),
      sha256: "a".repeat(64)
    });
  }
  function job(r: V.Run, id: string) {
    return repo.list("dispatch_jobs", r.id).find((j) => j.billingMemberId === id)!;
  }
  function due(r: V.Run, hard = false) {
    const j = job(r, "local");
    j.softDeadline = new Date(0).toISOString();
    if (hard) j.hardDeadline = j.softDeadline;
    repo.put("dispatch_jobs", r.id, j.id, j);
  }
  async function negotiate(fallback = false, online = false) {
    const r = run("round");
    r.participantMemberIds.forEach((id) => grill(r, id));
    await req("/me/backend", { kind: "codex_local", fallback }, "local", 200, "PUT");
    const runner = online ? await req("/runners/register", { kind: "codex_local" }, "local") : null;
    await req("/runs/round/negotiate");
    return { r, runner };
  }
  function task(r: V.Run, id: string, owner = "local", deps: string[] = [], path = "src/**") {
    return repo.put("tasks", r.id, id, {
      id,
      runId: r.id,
      title: id,
      assigneeMemberId: owner,
      clauseIds: [],
      contractIds: [],
      touchedModuleIds: ["api"],
      dependencies: deps.map((upstreamTaskId) => ({ upstreamTaskId, mode: "HARD" })),
      ownedPaths: [path],
      excludedPaths: [],
      verificationCommands: [],
      status: "PENDING",
      followUpFlags: []
    });
  }
  function signed(r: V.Run) {
    publishSpec(repo, r);
    const snapshot = JSON.parse(String(db.prepare("SELECT data FROM v30_snapshots WHERE runId=?").get(r.id)!.data));
    for (const id of r.participantMemberIds) sign(repo, r, repo.get("members", "space", id), snapshot.specHash);
    return snapshot.specHash;
  }
  return { req, repo, db, run, grill, job, due, negotiate, observed, task, signed };
}
it("独立扇出、在线 Runner、跨成员拒绝、重复完成幂等", async () => {
  const f = await setup(),
    { r, runner } = await f.negotiate(false, true);
  const job = f.job(r, "local");
  expect(job.status).toBe("RUNNING_LOCAL_RUNNER");
  expect(f.job(r, "remote").status).toBe("COMPLETED");
  expect(f.observed).toEqual(["Bearer sponsor", "Bearer remote"]);
  const base = "/runs/round/jobs";
  await f.req(base + "/claim", { runnerId: runner.id, jobId: job.id }, "remote", 403);
  await f.req(base + "/claim", { runnerId: runner.id, jobId: f.job(r, "remote").id }, "local", 403);
  const claim = await f.req(base + "/claim", { runnerId: runner.id, jobId: job.id }, "local");
  const result = {
    runnerId: runner.id,
    jobId: job.id,
    claimId: claim.claimId,
    result: {
      status: "completed",
      structuredOutput: {
        kind: "fact",
        statement: "确定",
        anchors: [{ kind: "grill", grillTreeId: "local", nodeId: "local" }]
      }
    }
  };
  await f.req(base + "/complete", { ...result, claimId: "stale" }, "local", 403);
  await f.req(base + "/complete", result, "local");
  await f.req(base + "/complete", result, "local");
  expect(f.job(r, "local").status).toBe("COMPLETED");
  expect(f.repo.list("messages", r.id).filter((m) => m.kind === "QUERY_RESPONSE")).toHaveLength(2);
});
it("离线 fallback 仅使用本人 BYOK", async () => {
  const f = await setup(),
    { r } = await f.negotiate(true);
  expect(f.job(r, "local").status).toBe("COMPLETED");
  expect(f.observed).toContain("Bearer local");
  const kinds = f.repo
    .events("space", 0)
    .filter((e) => e.entityId === f.job(r, "local").id)
    .map((e) => e.kind);
  expect(kinds).toEqual([
    "dispatch.DISPATCHING",
    "dispatch.QUEUED_OFFLINE",
    "dispatch.RUNNING_SERVER_PROXY",
    "dispatch.COMPLETED"
  ]);
});
it.each(["reconnect", "takeover"])("软超时后 %s", async (mode) => {
  const f = await setup(),
    { r } = await f.negotiate();
  expect(f.job(r, "local").status).toBe("QUEUED_OFFLINE");
  f.due(r);
  await f.req("/runners/register", { kind: "codex_local" }, "remote");
  expect(f.job(r, "local").status).toBe("WAITING_WAKEUP");
  expect(f.repo.events("space", 0).some((e) => e.kind === "LOCAL_RUNNER_OFFLINE")).toBe(true);
  if (mode === "reconnect") {
    const { id } = await f.req("/runners/register", { kind: "codex_local" }, "local");
    expect(f.job(r, "local").status).toBe("RUNNING_LOCAL_RUNNER");
    await f.req("/runners/disconnect", { runnerId: id }, "remote");
    expect(f.job(r, "local").status).toBe("RUNNING_LOCAL_RUNNER");
    await f.req("/runners/disconnect", { runnerId: id }, "local");
    expect(f.job(r, "local").status).toBe("QUEUED_OFFLINE");
  } else {
    const path = "/runs/round/jobs/" + f.job(r, "local").id + "/takeover";
    await f.req(path, {}, "remote", 403);
    await f.req(path, {}, "local");
    expect(f.job(r, "local").status).toBe("COMPLETED");
    expect(f.repo.get("members", "space", "local").computeBackend.primary.kind).toBe("codex_local");
  }
});
it.each(["acting_dri", "exclude"])("硬超时处置 %s 记入不可变 ADR", async (action) => {
  const f = await setup(),
    { r } = await f.negotiate();
  f.due(r, true);
  await f.req("/runners/register", { kind: "codex_local" }, "remote");
  const job = f.job(r, "local");
  expect(job.status).toBe("TIMED_OUT_ESCALATED");
  const path = "/runs/round/jobs/" + job.id + "/escalate",
    body = { action, reason: "已核实成员休假", ...(action === "acting_dri" ? { actingMemberId: "remote" } : {}) };
  await f.req(path, body, "remote", 403);
  await f.req(path, body);
  const ledger = f.repo.list("ledger", "space");
  expect(ledger).toHaveLength(1);
  expect(ledger[0]!.decision).toContain(action);
  expect(() => f.db.exec("DELETE FROM v30_ledger")).toThrow("immutable ADR");
  expect(V.effectiveSigners(f.repo.get("runs", "space", r.id))).toEqual(["sponsor", "remote"]);
});
it("本机回合询问真人后恢复原定向作业", async () => {
  const f = await setup(),
    { r, runner } = await f.negotiate(false, true);
  const path = "/runs/round/jobs",
    jobId = f.job(r, "local").id;
  const claim = () => f.req(path + "/claim", { jobId, runnerId: runner.id }, "local");
  const first = await claim();
  await f.req(
    path + "/complete",
    {
      runnerId: runner.id,
      jobId,
      claimId: first.claimId,
      result: { status: "ask_human", humanAsk: { question: "版本？", contextAnchors: [] } }
    },
    "local"
  );
  const ask = f.repo.list("messages", r.id).find((m) => m.kind === "ASK_HUMAN")!;
  expect(f.job(r, "local").status).toBe("PAUSED_ASK_HUMAN");
  await f.req("/runs/round/reply", { askId: ask.id, answer: "v2" }, "local");
  const resumed = await claim();
  expect(resumed.request.humanReply).toMatchObject({ turnId: first.request.turnId, answer: "v2" });
  expect(resumed.claimId).not.toBe(first.claimId);
  await f.req(
    path + "/complete",
    {
      runnerId: runner.id,
      jobId,
      claimId: resumed.claimId,
      result: {
        status: "completed",
        structuredOutput: {
          kind: "fact",
          statement: "确定",
          anchors: [{ kind: "grill", grillTreeId: "local", nodeId: "local" }]
        }
      }
    },
    "local"
  );
  expect(f.job(r, "local").status).toBe("COMPLETED");
});
it("修改重叠切片需要对新边界重新签收", async () => {
  const f = await setup(),
    a = f.run("a"),
    b = f.run("b");
  for (const r of [a, b]) {
    f.task(r, "t");
    f.signed(r);
  }
  await f.req("/runs/a/freeze");
  await f.req("/runs/b/freeze");
  const adjust = (path: string) => ({
    action: "adjust_boundaries",
    tasks: [{ taskId: "t", ownedPaths: [path], excludedPaths: [], touchedModuleIds: [], contractIds: [] }]
  });
  await f.req("/runs/b/overlap", adjust("../escape"), "sponsor", 400);
  await f.req("/runs/b/overlap", adjust("other/**"));
  await f.req("/runs/b/freeze", {}, "sponsor", 409);
  const snap = JSON.parse(String(f.db.prepare("SELECT data FROM v30_snapshots WHERE runId=?").get("b")!.data));
  for (const id of b.participantMemberIds) await f.req("/runs/b/signoff", { specHash: snap.specHash }, id);
  expect((await f.req("/runs/b/freeze")).status).toBe("FROZEN_EXECUTING");
});
const evidence = {
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  changedPaths: ["src/a.ts"],
  ownershipViolations: [],
  commandResults: [],
  verifiedAt: now()
};
it("已中止的上游不能新增为依赖，发起人显式解除后仍需满足其余冻结条件", async () => {
  const f = await setup(), a = f.run("cancelled"), b = f.run("active"), down = f.run("down");
  down.dependsOnRunIds = [a.id, b.id];
  const specHash = f.signed(down);
  expect((await f.req("/runs/down/freeze")).status).toBe("OVERLAP_BLOCKED");
  await f.req("/runs/cancelled/cancel");
  await f.req("/runs", { title: "new", objective: "goal", participantMemberIds: [], dependsOnRunIds: [a.id],
    negotiationConfig: { tokenBudget: 100000 } }, "sponsor", 400);
  const path = "/runs/down/overlap";
  await f.req(path, { action: "declare_dependency", dependsOnRunIds: [a.id] }, "sponsor", 400);
  const release = { action: "release_aborted_dependency", upstreamRunId: a.id, specHash };
  await f.req(path, release, "local", 403);
  await f.req(path, { ...release, upstreamRunId: b.id }, "sponsor", 409);
  await f.req(path, { ...release, specHash: "stale" }, "sponsor", 409);
  expect(f.repo.get("runs", "space", down.id).dependsOnRunIds).toEqual([a.id, b.id]);
  expect(await f.req(path, release)).toMatchObject({ status: "OVERLAP_BLOCKED", pendingDependencies: [b.id] });
  await f.req(path, release, "sponsor", 409);
  await f.req("/runs/active/cancel");
  expect((await f.req(path, { ...release, upstreamRunId: b.id })).status).toBe("FROZEN_EXECUTING");
});
it("交叉路径、契约、模块阻塞冻结；人工验收、任务与 Run DAG 顺序解锁", async () => {
  const f = await setup(),
    a = f.run("one"),
    b = f.run("two");
  for (const r of [a, b]) {
    const t = f.task(r, "first", "local", [], r === a ? "src\\api\\**" : "src/api/v2/**");
    f.repo.put("tasks", r.id, t.id, { ...t, contractIds: ["shared"] });
    f.repo.put("contracts", r.id, "shared", {
      id: "shared",
      runId: r.id,
      title: "shared",
      providerMemberId: "local",
      consumerMemberIds: ["remote"],
      clauseIds: [],
      signature: "v1",
      errorCodes: [],
      examples: [],
      verificationCommands: [],
      evidenceAnchors: [{ kind: "grill", grillTreeId: "g", nodeId: "n" }]
    });
    if (r === a) f.task(r, "next", "remote", ["first"], "docs/**");
    f.signed(r);
  }
  await f.req("/runs/one/freeze");
  const blocked = await f.req("/runs/two/freeze");
  expect(blocked.status).toBe("OVERLAP_BLOCKED");
  expect(blocked.warnings[0]).toMatchObject({
    conflictingRunId: "one",
    contractIds: ["shared"],
    touchedModuleIds: ["api"]
  });
  expect(blocked.warnings[0].ownedPaths.join()).toContain("src/api");
  await f.req("/runs/two/overlap", { action: "declare_dependency", dependsOnRunIds: ["two"] }, "sponsor", 400);
  await f.req("/runs/two/overlap", { action: "declare_dependency", dependsOnRunIds: ["one"] });
  expect(() =>
    f.repo.put("contracts", "one", "shared", { ...f.repo.get("contracts", "one", "shared"), signature: "v2" })
  ).toThrow("冻结");
  expect(() =>
    f.repo.put("tasks", "one", "first", { ...f.repo.get("tasks", "one", "first"), ownedPaths: ["**"] })
  ).toThrow("冻结");
  await f.req("/runs/one/close", { status: "COMPLETED" }, "sponsor", 409);
  expect(f.repo.get("tasks", a.id, "next").status).toBe("PENDING");
  for (const [id, path, owner] of [
    ["first", "src/api/f.ts", "local"],
    ["next", "docs/readme.md", "remote"]
  ] as const) {
    expect(f.repo.get("tasks", a.id, id).status).toBe("READY");
    const p = "/runs/one/tasks/" + id;
    expect((await f.req(p + "/evidence", { ...evidence, changedPaths: [path] }, owner)).status).toBe("AWAITING_VERIFY");
    await f.req(p + "/done", { confirmed: true, headSha: evidence.headSha }, owner);
  }
  expect(f.repo.get("runs", "space", a.id).status).toBe("COMPLETED");
  expect(f.repo.get("runs", "space", b.id).status).toBe("FROZEN_EXECUTING");
});
it("后续发现合并至子草案，致命阻塞通知与中止重对齐保留事实", async () => {
  const f = await setup(),
    r = f.run("parent");
  f.grill(r, "local");
  f.task(r, "a");
  f.signed(r);
  await f.req("/runs/parent/freeze");
  const locked = f.repo.get("clauses", "space", "local");
  expect(() => f.repo.put("clauses", "space", "local", { ...locked, canonicalText: "替换冻结正文" })).toThrow("执行中");
  const path = "/runs/parent/tasks/a/signals",
    flag = (summary: string) => f.req(path, { kind: "FLAG_FOLLOWUP", summary, anchors: [] }, "local");
  const one = await flag("需要暗色模式"),
    two = await flag("补键盘导航");
  expect(one.childRunId).toBe(two.childRunId);
  expect(f.repo.get("runs", "space", one.childRunId).objective).toContain("补键盘导航");
  expect(f.repo.get("runs", "space", r.id).status).toBe("FROZEN_EXECUTING");
  await f.req(path, { kind: "FATAL_BLOCKER", summary: "缺少依据", anchors: [] }, "local", 400);
  const fatal = await f.req(
    path,
    {
      kind: "FATAL_BLOCKER",
      summary: "v1 响应无退款标识",
      anchors: [{ kind: "grill", grillTreeId: "local", nodeId: "local" }]
    },
    "local"
  );
  expect(fatal.notifiedMemberIds).toEqual(["local", "sponsor"]);
  await f.req("/runs/parent/abort-and-realign", {}, "remote", 403);
  const replacement = await f.req("/runs/parent/abort-and-realign");
  expect(replacement.abortedRun.status).toBe("ABORTED");
  expect(replacement.replacementRun).toMatchObject({ parentRunId: r.id, status: "GRILLING" });
  expect(replacement.replacementRun.objective).toContain(fatal.summary);
});
it("越界需相应 Owner 针对指定提交确认，失败的命令不可覆盖", async () => {
  const f = await setup(),
    r = f.run("review");
  f.task(r, "a");
  f.task(r, "b", "remote", [], "shared/**");
  f.signed(r);
  await f.req("/runs/review/freeze");
  const p = "/runs/review/tasks/a";
  const e = { ...evidence, changedPaths: ["shared/a.ts"] };
  expect((await f.req(p + "/evidence", e, "local")).status).toBe("BLOCKED");
  const approval = { headSha: e.headSha, note: "已核对共享类型兼容性" };
  await f.req(p + "/approve-ownership", approval, "sponsor", 403);
  await f.req(p + "/done", { confirmed: true, headSha: e.headSha }, "local", 409);
  await f.req(p + "/approve-ownership", approval, "remote");
  expect((await f.req(p + "/done", { confirmed: true, headSha: e.headSha }, "local")).status).toBe("DONE");
});
