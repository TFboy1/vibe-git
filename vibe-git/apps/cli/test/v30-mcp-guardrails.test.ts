import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import { routes } from "../../host/dist/v30/routes.js";
import { Repository, now } from "../../host/dist/v30/repository.js";
import { publishSpec } from "../../host/dist/v30/spec.js";
import { V30Client } from "../src/v30-client.js";
import { mcp, serveMcp } from "../src/v30-mcp.js";
import { CodexLocalAdapter } from "../src/v30-runner.js";
import { OrcaAdapter } from "../src/v30-orca.js";
import { argv } from "../src/v30-verify.js";

it("真实 Git + HTTP 内存 Host + stdio JSON-RPC 九工具闭环", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vg-mcp-")),
    workspace = join(dir, "checkout");
  mkdirSync(workspace);
  const db = new DatabaseSync(":memory:"),
    repo = new Repository(db, dir),
    app = Fastify();
  await app.register(async (s) => routes(s, repo, dir), { prefix: "/api/v30" });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, encoding: "utf8", windowsHide: true }).trim();
  const file = (path: string, s: string) => writeFileSync(join(workspace, path), s, "utf8");
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "change");
  };
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@localhost");
  git("config", "core.autocrlf", "false");
  git("config", "core.symlinks", "false");
  mkdirSync(join(workspace, "src"));
  file("src/a.txt", "old\n");
  commit();
  const baseSha = git("rev-parse", "HEAD");
  const m: V.Member = {
    id: "dev",
    spaceId: "s",
    displayName: "dev",
    kind: "code",
    roles: ["backend"],
    ownedModuleIds: ["core"],
    defaultDelegationMode: "tiered",
    computeBackend: { primary: { kind: "api_key" } }
  };
  repo.put("spaces", "", "s", { id: "s", name: "s", createdAt: now() });
  repo.put("members", "s", "dev", m);
  const run: V.Run = {
    id: "r",
    spaceId: "s",
    title: "更新接口",
    objective: "明确接口契约",
    participantMemberIds: ["dev"],
    sponsorMemberId: "dev",
    createdAt: now(),
    rounds: [],
    budget: { usedTokens: 0, warned: false },
    currentRound: 0,
    specSnapshotRevision: 0,
    dependsOnRunIds: [],
    status: "GRILLING",
    negotiationConfig: { maxRounds: 1, softOfflineTimeoutSec: 5, timeBudgetMs: 60000, tokenBudget: 10000 }
  };
  repo.put("runs", "s", "r", run);
  const client = new V30Client(url, "s", repo.issue("s", "dev"));
  const input = new PassThrough(),
    output = new PassThrough(),
    lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const serving = serveMcp(input, output, mcp(client, workspace, join(dir, "drafts")));
  let seq = 0;
  async function rpc(method: string, params: unknown = {}) {
    const id = ++seq;
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const reply = JSON.parse((await lines.next()).value!);
    expect(reply.id).toBe(id);
    return reply;
  }
  async function call(name: string, args: Record<string, unknown> = {}, error = false) {
    const { result } = await rpc("tools/call", { name, arguments: args });
    expect(Boolean(result.isError), result.content[0].text).toBe(error);
    try {
      return JSON.parse(result.content[0].text);
    } catch {
      return result.content[0].text;
    }
  }
  try {
    input.write("invalid json\n");
    expect(JSON.parse((await lines.next()).value!).error.code).toBe(-32700);
    expect((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.capabilities.tools).toBeDefined();
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    expect((await rpc("tools/list")).result.tools).toHaveLength(9);
    expect((await call("vibe_run_context", { runId: "r" })).run.objective).toBe(run.objective);
    const draft = {
      runId: "r",
      nodes: [
        {
          id: "n",
          clauseId: "api.v1",
          moduleId: "core",
          parentId: null,
          domain: "backend",
          tier: "HARD",
          statement: "返回版本号",
          supportingAnchors: []
        }
      ],
      attachedDocIds: [],
      delegationMode: "strict"
    };
    const receipt = await call("vibe_grill_prepare", draft);
    expect(await call("vibe_grill_prepare", draft)).toEqual(receipt);
    const submit = { runId: "r", submission_id: receipt.submission_id, sha256: receipt.sha256, confirmed: true };
    await call("vibe_grill_submit", { ...submit, sha256: "0".repeat(64) }, true);
    await call("vibe_grill_submit", { ...submit, confirmed: false }, true);
    const tree = await call("vibe_grill_submit", submit);
    expect(await call("vibe_grill_submit", submit)).toEqual(tree);
    expect(tree.delegationMode).toBe("strict");
    const anchor = { kind: "grill" as const, grillTreeId: tree.id, nodeId: "n" };
    const command = JSON.stringify([
      process.execPath,
      "-e",
      "process.exit(require('fs').existsSync('src/fail') ? 7 : 0)"
    ]);
    repo.put("contracts", "r", "api", {
      id: "api",
      runId: "r",
      title: "api",
      providerMemberId: "dev",
      consumerMemberIds: ["pm"],
      clauseIds: ["api.v1"],
      signature: "getVersion()",
      errorCodes: [],
      examples: [],
      verificationCommands: [command],
      evidenceAnchors: [anchor]
    });
    repo.put("tasks", "r", "t", {
      id: "t",
      runId: "r",
      assigneeMemberId: "dev",
      title: "实现",
      clauseIds: ["api.v1"],
      contractIds: ["api"],
      status: "PENDING",
      followUpFlags: [],
      dependencies: [],
      verificationCommands: ["git diff --check HEAD"],
      ownedPaths: ["src/**"],
      excludedPaths: ["src/private/**"]
    });
    publishSpec(repo, run);
    const spec = await call("vibe_spec_read", { runId: "r" });
    expect(spec.clauses[0].canonicalText).toBe(draft.nodes[0]!.statement);
    expect(spec.give[0].id).toBe("api");
    expect(spec.relevantClauseIds).toContain("api.v1");
    expect((await call("vibe_inbox_list"))[0].signoff).toBe(spec.specHash);
    await client.call("/runs/r/signoff", { specHash: spec.specHash });
    await client.call("/runs/r/freeze", {});
    const a = { runId: "r", taskId: "t" },
      task = await call("vibe_task_pull", a);
    expect(task.task.baseSha).toBe(baseSha);
    expect(task.verificationCommands).toContain(command);
    expect(
      (await call("vibe_task_flag_followup", { ...a, summary: "补充样例", anchors: [anchor] })).childRunId
    ).toBeTruthy();
    expect(
      (await call("vibe_task_report_blocker", { ...a, summary: "需核对上游", anchors: [anchor] })).notifiedMemberIds
    ).toContain("dev");
    const verify = (blocked = false) => call("vibe_task_verify_and_done", a, blocked);
    file("outside.txt", "out");
    commit();
    expect((await verify(true)).completionEvidence.ownershipViolations).toEqual(["outside.txt"]);
    git("rm", "-q", "outside.txt");
    git("commit", "-qm", "restore");
    // Materialize a committed symlink exactly as a Windows core.symlinks=false checkout does.
    file("src/link", "../../external");
    const oid = git("hash-object", "-w", "src/link");
    git("update-index", "--add", "--cacheinfo", "120000," + oid + ",src/link");
    git("commit", "-qm", "link");
    expect((await verify(true)).completionEvidence.ownershipViolations).toContain("src/link");
    git("rm", "-q", "src/link");
    git("commit", "-qm", "restore link");
    file("src/fail", "fail");
    commit();
    expect((await verify(true)).completionEvidence.commandResults.at(-1).exitCode).toBe(7);
    git("rm", "-q", "src/fail");
    file("src/a.txt", "new\n");
    commit();
    const verified = await verify();
    expect(verified.status).toBe("AWAITING_VERIFY");
    expect(verified.completionEvidence).toMatchObject({
      baseSha,
      headSha: git("rev-parse", "HEAD"),
      changedPaths: ["src/a.txt"],
      ownershipViolations: []
    });
    expect(verified.completionEvidence.commandResults.every((r: { exitCode: number }) => r.exitCode === 0)).toBe(true);
    await client.call("/runs/r/tasks/t/done", { headSha: verified.completionEvidence.headSha, confirmed: true });
    expect(repo.get("runs", "s", "r").status).toBe("COMPLETED");
  } finally {
    input.end();
    await serving;
    output.end();
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60000);

it("规范化分隔符、排除路径、绝对路径、遍历与真实的符号链接目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "vg-path-"));
  try {
    const root = join(dir, "repo"),
      external = join(dir, "outside");
    mkdirSync(root);
    mkdirSync(join(root, "src"));
    mkdirSync(external);
    symlinkSync(external, join(root, "src", "junction"), process.platform === "win32" ? "junction" : "dir");
    const paths = [
      "src/ok",
      "src\\ok",
      "src/../outside",
      "../escape",
      "C:\\outside",
      "/outside",
      "src/private/x",
      "src/junction/file"
    ];
    expect(V.checkPathOwnership(root, paths, ["src/**"], ["src/private/**"])).toEqual(paths.slice(2));
    expect(() => V.checkPathOwnership(root, ["src/ok"], ["src/../*"], [])).toThrow();
    expect(argv('"C:\\Program Files\\go.exe" test ./...')).toEqual(["C:\\Program Files\\go.exe", "test", "./..."]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("Codex 与 Orca 均只接受本人回合，Orca 原样传递 agent 和 new-child 工作树", async () => {
  const req: V.ComputeTurnRequest = {
    turnId: "turn",
    runId: "r",
    billingMemberId: "me",
    targetActorMemberId: "me",
    sponsorMemberId: "me",
    actorRole: "coordinator",
    systemPrompt: "核对返回值",
    inputPayload: {},
    outputSchema: { type: "object", properties: { v: { type: "number" } }, required: ["v"] },
    readOnlyTools: [],
    maxTokens: 200,
    timeoutMs: 10000
  };
  let executions = 0;
  const codex = new CodexLocalAdapter("me", process.cwd(), async () => {
    executions++;
    return { v: 1 };
  });
  for (const mistaken of [
    { ...req, billingMemberId: "them" },
    { ...req, targetActorMemberId: "them" },
    { ...req, sponsorMemberId: "them" }
  ]) {
    await expect(codex.executeTurn("me", mistaken)).rejects.toThrow();
  }
  expect(executions).toBe(0);
  expect((await codex.executeTurn("me", req)).structuredOutput).toEqual({ v: 1 });
  for (const agent of ["claude", "codex", "gemini", "antigravity"]) {
    const calls: string[][] = [];
    const orca = new OrcaAdapter("me", agent, "local", async (args) => {
      calls.push(args);
      if (args[0] === "run-create") return { runId: "run" };
      if (args[0] === "worker-start") {
        expect(readFileSync(args[args.indexOf("--spec-file") + 1]!, "utf8")).toContain("核对返回值");
        return { dispatchId: "dispatch" };
      }
      if (args[0] === "check") return { messages: [{ type: "worker_done", body: '{"v":2}' }] };
      return {};
    });
    await expect(orca.executeTurn("them", req)).rejects.toThrow();
    expect((await orca.executeTurn("me", req)).structuredOutput).toEqual({ v: 2 });
    expect(calls[1]!.slice(3, 7)).toEqual(["--agent", agent, "--worktree", "new-child"]);
    await orca.ask("run", "目标？");
    await orca.reply("message", "v2");
    await orca.send("dispatch", "事实");
    expect(calls.map((c) => c[0])).toEqual([
      "run-create",
      "worker-start",
      "check",
      "worker-read",
      "ask",
      "reply",
      "send"
    ]);
  }
});
