import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import { DomainError } from "../src/domain/errors.js";
import { openDatabase } from "../src/db/database.js";
import { Repository, hash, uid } from "../src/v30/repository.js";
import { ImGateway } from "../src/v30/im-gateway.js";
import { freezeTree } from "../src/v30/grill.js";
import { routes } from "../src/v30/routes.js";
import { ensureV20Runtime } from "../src/v20/runtime-secrets.js";
import { V20Repository } from "../src/v20/repository.js";
const cliClientSource = new URL("../../cli/src/v30-client.ts", import.meta.url).href;
import { pgStatement, queryPostgres, V30_PG_SCHEMA, type PgClient } from "../src/v30/storage-driver.js";

const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0)) await fn();
});
const roles = ["pm", "design", "frontend", "backend", "qa"] as const;
const platforms = ["feishu", "wecom", "dingtalk", "slack", "slack"] as const;
const endpoints = {
  feishu: "https://open.feishu.cn/open-apis/im/v1/messages",
  wecom: "https://qyapi.weixin.qq.com/cgi-bin/message/send",
  dingtalk: "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
  slack: "https://slack.com/api/chat.postMessage"
};
const profile = (role: V.DomainRole) => ({
  displayName: role,
  kind: "code",
  roles: [role],
  ownedModuleIds: [],
  defaultDelegationMode: "tiered"
});
async function fixture(localRelayOrigin?: string) {
  const dir = mkdtempSync(join(tmpdir(), "vg30-govern-")),
    db = openDatabase(":memory:"),
    repo = new Repository(db, dir),
    app = Fastify();
  const legacy = new V20Repository(db),
    runtime = await ensureV20Runtime(legacy, dir);
  const http: { platform: V.ImPlatform; payload: any; signature: string | null }[] = [];
  let im!: ImGateway,
    clock = Date.now(),
    usage = [12],
    mode: "normal" | "ask" = "normal";
  let duringProxy: ((runId: string) => void) | undefined;
  app.setErrorHandler((e, _q, r) =>
    r.status(e instanceof DomainError ? e.statusCode : 500).send({ error: (e as Error).message })
  );
  await app.register(
    async (scope) => {
      await routes(
        scope,
        repo,
        dir,
        async (_url, init) => {
          const raw = JSON.parse(String(init?.body)).messages[1].content;
          const data = JSON.parse(
            raw.slice(16, -17).replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
          );
          let output;
          if (data.phase) {
            const target: V.GrillTree =
              data.trees.find((t: V.GrillTree) => t.nodes[0]!.domain === "backend") ?? data.trees[0];
            output = {
              actions:
                data.phase === "FACTS"
                  ? [
                      {
                        kind: "query",
                        grillTreeId: target.id,
                        nodeId: "n1",
                        targetMemberId: target.ownerMemberId,
                        question: "核实边界",
                        anchors: []
                      }
                    ]
                  : [],
              contracts: [],
              tasks: []
            };
          } else {
            const tree: V.GrillTree = data.ownTree;
            duringProxy?.(tree.runId);
            output = {
              kind: mode === "ask" ? "ask" : "fact",
              statement: tree.nodes[0]!.statement,
              anchors: [{ kind: "grill", grillTreeId: tree.id, nodeId: "n1" }]
            };
          }
          return Response.json({
            choices: [{ message: { content: JSON.stringify(output) } }],
            usage: { prompt_tokens: usage.length > 1 ? usage.shift() : usage[0], completion_tokens: 3 }
          });
        },
        undefined,
        {
          clock: () => clock,
          ttlMs: 60000,
          publicOrigin: "https://vibe.example",
          ...(localRelayOrigin ? { localRelayOrigin } : {}),
          transport: async (url, init) => {
            const platform = platforms.find((p) => String(url).startsWith(endpoints[p]))!;
            http.push({
              platform,
              payload: JSON.parse(String(init?.body)),
              signature: new Headers(init?.headers).get("x-vibe-signature")
            });
            return Response.json({ ok: true, code: 0, errcode: 0, processQueryKey: "offline-test" });
          }
        },
        db
      );
      im = scope.getDecorator<ImGateway>("imGateway");
    },
    { prefix: "/api/v30" }
  );
  clean.push(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  async function api(method: "GET" | "POST" | "PUT" | "PATCH", path: string, token = "", body?: object, status = 200) {
    const r = await app.inject({
      method,
      url: "/api/v30" + path,
      headers: token ? { authorization: "Bearer " + token } : {},
      ...(body ? { payload: body } : {})
    });
    expect(r.statusCode, r.body).toBe(status);
    return r.json();
  }
  const a = await api("POST", "/spaces", "", { name: "并行空间", profile: profile("pm") }),
    space: string = a.space.id,
    base = "/spaces/" + space;
  const users: { id: string; token: string; role: V.DomainRole; recipient: string }[] = [];
  for (const [i, role] of roles.entries()) {
    const member: V.Member =
      i === 0 ? a.member : (await api("POST", base + "/join", "", { invite: a.invite, profile: profile(role) })).member;
    const token = repo.issue(space, member.id),
      recipient = ["ou_team", "w02", "al003", "UFE4", "UQA5"][i]!;
    users.push({ id: member.id, token, role, recipient });
    await api("PUT", base + "/me/credential", token, {
      provider: "openai",
      model: "team-model",
      apiKey: "test-provider-key"
    });
    const platform = platforms[i]!;
    await api("PUT", base + "/im/webhooks/" + member.id, users[0]!.token, {
      platform,
      recipient,
      appId: "123",
      enabled: true,
      webhookUrl: endpoints[platform],
      accessToken: "test-access-token",
      signingSecret: "test-signature"
    });
  }
  const pm = users[0]!,
    be = users[3]!;
  async function run(budget = 100000, participants = users) {
    const run: V.Run = await api("POST", base + "/runs", pm.token, {
      title: "并发 Run",
      objective: "协商两个边界",
      participantMemberIds: participants.map((m) => m.id),
      negotiationConfig: { tokenBudget: budget, softOfflineTimeoutSec: 1, hardOfflineTimeoutSec: 60 }
    });
    for (const m of participants)
      freezeTree(
        repo,
        run,
        repo.get("members", space, m.id),
        ["n1", "n2"].map((id) => ({
          id,
          parentId: null,
          clauseId: id,
          moduleId: "product",
          domain: m.role,
          tier: "FLEXIBLE",
          statement: id + m.role,
          supportingAnchors: []
        })),
        "tiered",
        [],
        true
      );
    return run;
  }
  return {
    app,
    repo,
    db,
    api,
    users,
    space,
    base,
    pm,
    be,
    im,
    http,
    run,
    runtime,
    legacy,
    advance: (ms: number) => {
      clock += ms;
    },
    setMode: (v: typeof mode) => {
      mode = v;
    },
    setUsage: (...n: number[]) => {
      usage = n;
    },
    onProxy: (fn: (runId: string) => void) => {
      duringProxy = fn;
    }
  };
}
const links = (payload: unknown) =>
  JSON.stringify(payload).match(/https:\/\/vibe\.example\/vnext\?ticket=[A-Za-z0-9_-]+/g) ?? [];
it("回环中继绑定固定平台路径，跨地址配置需要独立凭证", async () => {
  const relay = "http://127.0.0.1:31881", f = await fixture(relay);
  const path = f.base + "/im/webhooks/" + f.pm.id;
  const input = { platform: "feishu", recipient: "ou_product", enabled: true,
    webhookUrl: relay + new URL(endpoints.feishu).pathname };
  await f.api("PUT", path, f.pm.token, input, 400);
  expect((await f.api("PUT", path, f.pm.token, { ...input, accessToken: "relay-test" })).webhookUrl).toBe(input.webhookUrl);
  await f.api("PUT", path, f.pm.token, input);
  await f.api("PUT", path, f.pm.token, { ...input, webhookUrl: relay + "/other", accessToken: "relay-test" }, 400);
});
it("六个并行 Run 中协商静默，四平台按收件人与 Run 聚合，票据单用且过期失效", async () => {
  const f = await fixture(),
    runs = await Promise.all(Array.from({ length: 6 }, () => f.run()));
  let proxy = 0,
    early = 0;
  f.onProxy((runId) => {
    proxy++;
    early += f.http.length;
    // Inspect the outbox before the human decision transition (a delayed broadcast would also fail).
    const intermediate = f.db.prepare("SELECT count(*) n FROM v30_pending WHERE runId=?").get(runId);
    early += Number(intermediate!.n);
  });
  await Promise.all(runs.map((r) => f.api("POST", f.base + "/runs/" + r.id + "/negotiate", f.pm.token, {})));
  expect(proxy).toBe(6);
  expect(early).toBe(0);
  expect(f.repo.list("im_deliveries", f.space)).toHaveLength(0);
  for (const run of runs) {
    const msgs = f.repo.list("messages", run.id);
    expect(msgs.map((m) => m.kind)).toEqual(["CLARIFY_QUERY", "QUERY_RESPONSE"]);
    expect(f.repo.list("cards", run.id)).toHaveLength(2);
  }
  f.advance(179999);
  await f.im.flush();
  expect(f.http).toHaveLength(0);
  f.advance(1);
  await Promise.all([f.im.flush(), f.im.flush()]);
  const records = f.repo.list("im_deliveries", f.space);
  expect(records).toHaveLength(30);
  expect(f.http).toHaveLength(30);
  expect(new Set(records.map((d) => d.memberId + "/" + d.runId)).size).toBe(30);
  for (const d of records) {
    expect(V.conforms(V.ImDeliveryRecord, d)).toBe(true);
    expect(d.status).toBe("sent");
    expect(d.items.map((i) => i.kind)).toEqual(["DECISION_CARD_ASSIGNED", "DECISION_CARD_ASSIGNED"]);
  }
  for (const { platform, payload, signature } of f.http) {
    expect(signature).toBe(createHmac("sha256", "test-signature").update(JSON.stringify(payload)).digest("hex"));
    if (platform === "slack") {
      expect(payload.channel).toMatch(/^U/);
      expect(payload.blocks).toHaveLength(2);
    }
    if (platform === "feishu") {
      expect(payload.receive_id).toBe("ou_team");
      expect(payload.msg_type).toBe("interactive");
      expect(JSON.parse(payload.content).elements).toHaveLength(4);
    }
    if (platform === "wecom") {
      expect(payload.touser).toBe("w02");
      expect(payload.markdown.content).toContain("2 项待办");
    }
    if (platform === "dingtalk") {
      expect(payload.userIds).toEqual(["al003"]);
      expect(payload.msgKey).toBe("sampleActionCard");
    }
  }
  const first = f.http[0]!,
    link = links(first.payload)[0]!,
    ticket = new URL(link).searchParams.get("ticket")!;
  const stored = f.db.prepare("SELECT * FROM v30_tickets WHERE digest=?").get(hash(ticket))!;
  expect(JSON.stringify(stored)).not.toContain(ticket);
  const owner = f.users.find((m) => m.id === stored.memberId)!;
  expect(await f.api("POST", "/tickets/redeem", "", { ticket, interactive: true })).toMatchObject({ status: "login_required" });
  await f.api("POST", "/tickets/redeem", "", { ticket }, 403);
  await f.api("POST", "/tickets/redeem", f.users.find((m) => m !== owner)!.token, { ticket }, 403);
  expect(await f.api("POST", "/tickets/redeem", owner.token, { ticket })).toEqual({
    spaceId: f.space,
    runId: stored.runId,
    targetKind: "decision",
    targetId: stored.targetId
  });
  await f.api("POST", "/tickets/redeem", owner.token, { ticket }, 410);
  expect(await f.api("POST", "/tickets/redeem", "", { ticket, interactive: true })).toMatchObject({ status: "gone" });
  f.advance(60000);
  await f.api(
    "POST",
    "/tickets/redeem",
    "",
    { ticket: new URL(links(f.http[1]!.payload)[0]!).searchParams.get("ticket") },
    410
  );
  const g = await f.api("GET", f.base + "/governance", f.pm.token);
  expect(V.conforms(V.TokenAuditReport, g.report)).toBe(true);
  expect(g.report.closure).toMatchObject({ activeRuns: 6, decisions: { open: 12, closed: 0 }, suppressedMessages: 12 });
  expect(g.report.members.find((m: any) => m.memberId === f.be.id).total).toBe(6 * 15);
  expect(g.report.providers[0].total).toBe(g.report.runs.reduce((n: number, r: any) => n + r.total, 0));
  expect(JSON.stringify(g)).not.toContain("test-access-token");
  expect(JSON.stringify(f.db.prepare("SELECT * FROM v30_vault").all())).not.toContain("test-signature");
});
it("人为提问、微对齐、签收摘要及闭环度量来自真实转移", async () => {
  const f = await fixture(),
    run = await f.run(),
    base = f.base + "/runs/" + run.id;
  f.setMode("ask");
  await f.api("POST", base + "/negotiate", f.pm.token, {});
  const ask = f.repo.list("messages", run.id).find((m) => m.kind === "ASK_HUMAN")!;
  expect((await f.api("GET", base + "/governance", f.pm.token)).closure.asks.open).toBe(1);
  f.advance(180000);
  await f.im.flush();
  expect(f.repo.list("im_deliveries", f.space)[0]).toMatchObject({
    memberId: f.be.id,
    items: [{ kind: "HUMAN_ASK_REQUIRED", targetId: ask.id }]
  });
  f.setMode("normal");
  await f.api("POST", base + "/reply", f.be.token, { askId: ask.id, answer: "共同边界" });
  const cards = f.repo.list("cards", run.id);
  const vote = (id: string, token: string, action: string, text?: string) =>
    f.api("POST", base + "/cards/" + id + "/decision", token, { action, text, rationale: "验收要求" });
  for (let i = 0; i < 2; i++) {
    await vote(cards[0]!.id, f.pm.token, "preset", "A");
    await vote(cards[0]!.id, f.be.token, "bounce");
  }
  f.advance(180000);
  await f.im.flush();
  expect(
    f.repo.list("im_deliveries", f.space).some((d) => d.items.some((i) => i.summary.includes("5分钟微对齐简报")))
  ).toBe(true);
  f.repo.put("contracts", run.id, "contract", {
    id: "contract",
    runId: run.id,
    title: "API",
    providerMemberId: f.be.id,
    consumerMemberIds: [f.pm.id],
    clauseIds: ["n1"],
    signature: "GET",
    errorCodes: [],
    examples: [],
    verificationCommands: [],
    evidenceAnchors: cards[0]!.evidenceAnchors.slice(0, 1)
  });
  for (const [i, c] of cards.entries()) {
    await vote(c.id, f.pm.token, i === 0 ? "micro_sync" : "preset", i === 0 ? "最终确认" : "A");
    for (const m of f.users.slice(1)) await vote(c.id, m.token, "agree");
  }
  f.advance(180000);
  await f.im.flush();
  const signed = f.repo.list("im_deliveries", f.space).filter((d) => d.items.some((i) => i.kind === "SIGNOFF_READY"));
  expect(signed).toHaveLength(5);
  for (const d of signed) {
    const m = f.users.find((u) => u.id === d.memberId)!,
      view = (await f.api("GET", base, m.token)).spec;
    expect(d.items).toEqual([
      {
        kind: "SIGNOFF_READY",
        targetId: view.specHash,
        summary:
          "等待签收，涉及你 " +
          view.concessions.length +
          " 处让步 / " +
          (view.give.length + view.get.length) +
          " 份契约"
      }
    ]);
    await f.api("POST", base + "/signoff", m.token, { specHash: view.specHash });
  }
  const report = await f.api("GET", base + "/governance", f.pm.token);
  expect(report.closure).toMatchObject({
    asks: { open: 0, closed: 1 },
    decisions: { open: 0, closed: 2 },
    signoffs: { open: 0, closed: 5 },
    closureRate: 1
  });
  expect(report.closure.averageClosureMs).toBeGreaterThan(0);
  await f.api("POST", base + "/freeze", f.pm.token, {});
  await f.api("POST", base + "/close", f.pm.token, { status: "COMPLETED" });
  expect((await f.api("GET", f.base + "/governance", f.pm.token)).report.closure).toMatchObject({
    activeRuns: 0,
    completedRuns: 1,
    closureRate: 1
  });
});
it("三分钟内处理的提问不发送过时提醒", async () => {
  const f = await fixture(),
    run = await f.run(),
    base = f.base + "/runs/" + run.id;
  f.setMode("ask");
  await f.api("POST", base + "/negotiate", f.pm.token, {});
  const ask = f.repo.list("messages", run.id).find((m) => m.kind === "ASK_HUMAN")!;
  expect(f.db.prepare("SELECT count(*) n FROM v30_pending WHERE targetId=?").get(ask.id)?.n).toBe(1);
  f.setMode("normal");
  await f.api("POST", base + "/reply", f.be.token, { askId: ask.id, answer: "已确认" });
  f.advance(180000);
  await f.im.flush();
  expect(
    f.repo
      .list("im_deliveries", f.space)
      .flatMap((d) => d.items)
      .every((i) => i.kind === "DECISION_CARD_ASSIGNED")
  ).toBe(true);
});
it("本机算力超过软超时仅提醒本人，重复调度不增加通知", async () => {
  const f = await fixture(),
    run = await f.run(),
    base = f.base + "/runs/" + run.id;
  await f.api("PUT", f.base + "/me/backend", f.be.token, { kind: "codex_local", fallback: false });
  await f.api("POST", base + "/negotiate", f.pm.token, {});
  expect(f.db.prepare("SELECT count(*) n FROM v30_pending").get()!.n).toBe(0);
  const job = f.repo.list("dispatch_jobs", run.id).find((j) => j.status === "QUEUED_OFFLINE")!;
  const { Dispatcher } = await import("../src/v30/dispatcher.js");
  const { ApiKeyAdapter } = await import("../src/v30/compute.js");
  const { Vault } = await import("../src/v30/vault.js");
  const dispatcher = new Dispatcher(f.repo, new ApiKeyAdapter(f.repo, new Vault(f.repo, f.repo.dataDir)));
  try {
    const t = Date.parse(job.softDeadline);
    dispatcher.tick(t - 1);
    expect(f.http).toHaveLength(0);
    dispatcher.tick(t);
    dispatcher.tick(t + 1);
    f.advance(180000);
    await f.im.flush();
  } finally {
    await dispatcher.close();
  }
  expect(f.repo.list("im_deliveries", f.space)).toMatchObject([
    { memberId: f.be.id, items: [{ kind: "LOCAL_RUNNER_OFFLINE", targetId: job.id }] }
  ]);
});
it("按人和 Run 记录实际计费，80% 与 100% 熔断审计不可篡改", async () => {
  const f = await fixture(),
    run = await f.run(100000, [f.pm]);
  f.setUsage(80997, 18997);
  await f.api("POST", f.base + "/runs/" + run.id + "/negotiate", f.pm.token, {});
  const report: V.TokenAuditReport = await f.api("GET", f.base + "/runs/" + run.id + "/governance", f.pm.token);
  expect(report.audit.map((a) => a.threshold)).toEqual([80, 100]);
  expect(report.members.find((m) => m.memberId === f.pm.id)!.total).toBe(100000);
  expect(report.runs[0]).toMatchObject({ runId: run.id, total: 100000, budgetedTokens: 100000, tokenBudget: 100000 });
  expect(report.turns).toHaveLength(2);
  expect(report.turns.reduce((n, t) => n + t.total, 0)).toBe(100000);
  expect(() => f.db.exec("UPDATE v30_usage SET output=0")).toThrow("immutable");
  expect(f.repo.get("runs", f.space, run.id).budget.stopReason).toBe("TOKEN_BUDGET");
  expect(f.repo.list("cards", run.id)).toHaveLength(2);
  expect(() => f.db.exec("DELETE FROM v30_budget_audit")).toThrow("immutable");
  expect(() => f.db.exec("UPDATE v30_budget_audit SET usedTokens=0")).toThrow("immutable");
});
it("本机领取预留预算，缺少用量回执保留估算，余额不足切换人工决策", async () => {
  const f = await fixture(),
    user = f.pm;
  await f.api("PUT", f.base + "/me/backend", user.token, { kind: "codex_local", fallback: false });
  const runner = await f.api("POST", f.base + "/runners/register", user.token, { kind: "codex_local" });
  for (const budget of [100000, 1]) {
    const run = await f.run(budget, [user]),
      path = f.base + "/runs/" + run.id;
    await f.api("POST", path + "/negotiate", user.token, {});
    const job = f.repo.list("dispatch_jobs", run.id)[0]!;
    const request = { runnerId: runner.id, jobId: job.id };
    const claim = await f.api("POST", path + "/jobs/claim", user.token, request, budget === 1 ? 409 : 200);
    if (budget === 1) {
      expect((await f.api("GET", path, user.token)).run.budget.stopReason).toBe("TOKEN_BUDGET");
      const report = await f.api("GET", path + "/governance", user.token);
      expect(report.runs[0].total).toBe(0);
      expect(report.audit.map((a: any) => a.threshold)).toEqual([100]);
    } else {
      const reserved = (await f.api("GET", path + "/governance", user.token)).runs[0].total;
      expect(reserved).toBeGreaterThan(0);
      expect(reserved).toBeLessThanOrEqual(budget);
      const receipt = {
        ...request,
        claimId: claim.claimId,
        result: { status: "completed", structuredOutput: { actions: [], tasks: [], contracts: [] } }
      };
      await f.api("POST", path + "/jobs/complete", user.token, receipt);
      await f.api("POST", path + "/jobs/complete", user.token, receipt);
      expect((await f.api("GET", path + "/governance", user.token)).turns).toMatchObject([
        { status: "completed_estimated", total: reserved }
      ]);
    }
  }
});
it("跨租户凭证不能访问读写入口，角色限制覆盖旧路由", async () => {
  const f = await fixture(),
    other = await f.api("POST", "/spaces", "", { name: "B", profile: profile("pm"), rbacEnabled: true });
  const b = "/spaces/" + other.space.id,
    token = f.repo.issue(other.space.id, other.member.id);
  const payload = { title: "B", objective: "B", participantMemberIds: [], negotiationConfig: { tokenBudget: 123 } };
  const run = await f.api("POST", b + "/runs", token, payload);
  for (const path of [b, b + "/runs/" + run.id, b + "/mirrors", b + "/migrations/v20-archive", b + "/governance"])
    await f.api("GET", path, f.pm.token, undefined, 403);
  for (const [method, path] of [
    ["PUT", "/me/credential"],
    ["POST", "/mirrors"],
    ["POST", "/migrations/v20-archive"],
    ["POST", "/runs/" + run.id + "/cards/copied/decision"]
  ] as const)
    await f.api(method, b + path, f.pm.token, {}, 403);
  await f.api("GET", f.base + "/runs/" + run.id, f.pm.token, undefined, 404);
  const before = await f.api("GET", f.base, f.be.token);
  expect(before.rbacRole).toBeUndefined();
  await f.api("PUT", f.base + "/rbac", f.pm.token, { rbacEnabled: true });
  await f.api("PUT", f.base + "/rbac/" + f.be.id, f.pm.token, { role: "viewer" });
  const viewer = await f.api("GET", f.base, f.be.token);
  expect(viewer).toMatchObject({ rbacRole: "viewer", canEditRoles: false });
  expect(viewer.defaultParticipantIds).not.toContain(f.be.id);
  expect(viewer.defaultParticipantIds).toContain(f.pm.id);
  await f.api("POST", f.base + "/runs", f.pm.token, { ...payload, participantMemberIds: [f.be.id] }, 400);
  expect(f.repo.events(before.space.id, before.eventCursor).map(e => e.kind)).toEqual(["rbac.updated", "rbac.updated"]);
  await f.api("GET", f.base + "/governance", f.be.token);
  await f.api("POST", f.base + "/runs", f.be.token, payload, 403);
  await f.api("PUT", f.base + "/me/credential", f.be.token, {}, 403);
  await f.api("PUT", f.base + "/rbac", f.be.token, { rbacEnabled: false }, 403);
  await f.api("PUT", f.base + "/rbac/" + f.pm.id, f.pm.token, { role: "member" }, 409);
  expect(await f.api("GET", f.base, f.pm.token)).toMatchObject({ rbacRole: "space_admin", isSpaceAdmin: true });
  await f.api("PUT", f.base + "/rbac/" + f.be.id, f.pm.token, { role: "dri" });
  expect((await f.api("GET", f.base, f.pm.token)).defaultParticipantIds).toContain(f.be.id);
  await f.api("POST", f.base + "/runs", f.be.token, payload, 403);
  await f.api("PUT", f.base + "/rbac/" + f.be.id, f.pm.token, { role: "sponsor" });
  await f.api("POST", f.base + "/runs", f.be.token, payload);
  expect(f.db.prepare("SELECT digest FROM v30_access WHERE digest=?").get(hash(f.be.token))?.digest).toBe(
    hash(f.be.token)
  );
  await f.api(
    "PUT",
    f.base + "/im/webhooks/" + f.be.id,
    f.pm.token,
    { platform: "slack", recipient: "CCHANNEL", webhookUrl: endpoints.slack, enabled: true, accessToken: "test" },
    400
  );
  await f.api("PUT", f.base + "/im/webhooks/" + f.be.id, f.pm.token, {
    platform: "slack", recipient: "UQA5", webhookUrl: "http://127.0.0.1:8080/api/chat.postMessage",
    enabled: true, accessToken: "test"
  }, 400);
});
it("只读归档覆盖历史实体，源快照不变，REST 与 CLI 共享幂等结果", async () => {
  const f = await fixture(),
    path = f.base + "/migrations/v20-archive";
  f.legacy.setRequirementMarkdown("需求");
  f.legacy.setRequirementRevision(1);
  for (const [table, sql] of Object.entries({
    versions: "INSERT INTO v20_requirement_versions VALUES(1,?)",
    documents: "INSERT INTO v20_documents VALUES('doc','prd','captain',NULL,1,?)",
    alignments: "INSERT INTO v20_alignments VALUES('a','t',?)",
    draftVersions: "INSERT INTO v20_alignment_draft_versions VALUES('a',1,?)",
    workstreams: "INSERT INTO v20_workstreams VALUES('w','a','s',?)",
    stages: "INSERT INTO v20_stages VALUES('s',1,?)",
    tasks: "INSERT INTO v20_stage_tasks VALUES('t','s','n',?)",
    contracts: "INSERT INTO v20_interface_contracts VALUES('c','a','s',?)",
    pullRequests: "INSERT INTO v20_pull_requests VALUES('p','s','t',?)",
    reviews: "INSERT INTO v20_impact_reviews VALUES('r','s','t',?)",
    changes: "INSERT INTO coordination_changes VALUES('c','s','open','t',?)"
  }))
    f.db.prepare(sql).run(JSON.stringify({ name: table }));
  const snapshot = () =>
    JSON.stringify(
      f.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'v20_%' OR name='meta' OR name='coordination_changes') ORDER BY name"
        )
        .all()
        .map((r) => f.db.prepare("SELECT * FROM " + r.name + " ORDER BY rowid").all())
    );
  const before = snapshot(),
    captainToken = f.runtime.captain.nodeToken;
  await f.api("POST", path, f.pm.token, { captainToken: "incorrect" }, 403);
  const result = await f.api("POST", path, f.pm.token, { captainToken });
  expect(V.conforms(V.LegacyV20MigrationResult, result)).toBe(true);
  expect(result.created).toBe(true);
  for (const [key, value] of Object.entries(result.archive.content))
    if (Array.isArray(value)) expect(value, key).toHaveLength(1);
  expect(result.archive.content.requirement).toBe("需求");
  expect(JSON.stringify(result)).not.toContain(captainToken);
  const address = await f.app.listen({ port: 0, host: "127.0.0.1" });
  const { V30Client } = await import(/* @vite-ignore */ cliClientSource);
  const duplicate = await new V30Client(address, f.space, f.pm.token).migrateV20(captainToken);
  expect(duplicate).toEqual({ archive: result.archive, created: false });
  expect((await f.api("GET", path, f.pm.token)).map((a: any) => a.id)).toEqual([result.archive.id]);
  expect(await f.api("GET", path + "/" + result.archive.id, f.pm.token)).toEqual(result.archive);
  expect(snapshot()).toBe(before);
  expect(() => f.db.exec("UPDATE v30_archives SET data='{}'")).toThrow("immutable");
  expect(() => f.db.exec("DELETE FROM v30_archives")).toThrow("immutable");
  f.legacy.setRequirementMarkdown("修订");
  expect((await f.api("POST", path, f.pm.token, { captainToken })).archive.sha256).not.toBe(result.archive.sha256);
});
it("PG 全量 DDL 与注入的查询客户端在无外部服务下执行参数化 CRUD", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const tables = new Set(
      new Repository(db).db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'v30_%'")
        .all()
        .map((r) => r.name)
    );
    for (const table of tables) expect(V30_PG_SCHEMA).toContain("CREATE TABLE IF NOT EXISTS " + table);
    expect(V30_PG_SCHEMA).not.toMatch(/AUTOINCREMENT|json_valid|PRAGMA|RAISE\(ABORT/);
    const seen: string[] = [];
    const client: PgClient = {
      async query(sql, values = []) {
        seen.push(sql);
        // Substitute PG placeholders only in the test executor. SQLite executes the actual CRUD.
        const stmt = db.prepare(sql.replace(/\$(\d+)/g, "?"));
        return { rows: stmt.all(...(values as string[])), rowCount: 1 };
      }
    };
    const id = uid(),
      data = JSON.stringify({ name: "O'Brien ?" });
    await queryPostgres(client, "INSERT INTO v30_spaces(scope,id,data) VALUES(?,?,?)", ["", id, data]);
    expect(
      (await queryPostgres(client, "SELECT data FROM v30_spaces WHERE scope=:scope AND id=:id", [{ scope: "", id }]))
        .rows[0]?.data
    ).toBe(data);
    await queryPostgres(client, "UPDATE v30_spaces SET data=? WHERE id=?", ["{}", id]);
    expect((await queryPostgres(client, "SELECT data FROM v30_spaces WHERE id=?", [id])).rows[0]?.data).toBe("{}");
    await queryPostgres(client, "DELETE FROM v30_spaces WHERE id=?", [id]);
    expect((await queryPostgres(client, "SELECT data FROM v30_spaces WHERE id=?", [id])).rows).toEqual([]);
    expect(seen[0]).toContain("VALUES($1,$2,$3)");
    expect(seen.join(" ")).not.toContain(data);
    expect(pgStatement("SELECT ':literal?',:x,:x", [{ x: "value" }])).toEqual({
      text: "SELECT ':literal?',$1,$1",
      values: ["value"]
    });
  } finally {
    db.close();
  }
});
