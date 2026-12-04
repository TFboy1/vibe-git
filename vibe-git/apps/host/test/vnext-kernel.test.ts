import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { RunKernel } from "../src/vnext/kernel.js";
import { RunStore } from "../src/vnext/store.js";
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const participants = [
  { memberId: "pm", domain: "pm" },
  { memberId: "design", domain: "design" },
  { memberId: "fe", domain: "frontend" },
  { memberId: "be", domain: "backend" }
];
const consent = { passed: true, notes: "" };
function setup() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const store = new RunStore(db),
    kernel = new RunKernel(store, (m) => participants.some((p) => p.memberId === m));
  function create(title: string, shared = false) {
    const r = kernel.create("pm", { title, objective: "Keep a backwards-compatible session lifetime", participants });
    for (const p of participants) {
      const node = {
        id: "bound",
        tier: "HARD",
        statement: p.memberId + " must agree",
        ...(shared && p.memberId === "pm" ? { clauseId: "AUTH.TTL" } : {})
      };
      kernel.grill(p.memberId, r.id, { delegationMode: "tiered", nodes: [node] });
    }
    return r.id;
  }
  function stage(id: string) {
    kernel.beginRound("pm", id);
    return kernel.finishRound("pm", id, { facts: [], conflicts: [], suggestions: [], tokens: 0 });
  }
  function sign(id: string, digest: string) {
    for (const p of participants) kernel.sign(p.memberId, id, { hash: digest });
    return kernel.get("pm", id);
  }
  return { db, store, kernel, create, stage, sign };
}
describe("并发 Run、权责与不可变签收", () => {
  it("先冻边界；真冲突仅由领域 DRI 和影响方处理，两次异议生成简报", async () => {
    const { kernel, store } = setup();
    const run = kernel.create("pm", { title: "Review", objective: "Review session", participants });
    expect(() => kernel.beginRound("pm", run.id)).toThrow();
    for (const p of participants)
      kernel.grill(p.memberId, run.id, {
        delegationMode: "strict",
        nodes: [{ id: "bound", tier: "HARD", statement: p.memberId + " requires 30 days" }]
      });
    expect(() =>
      kernel.grill("fe", run.id, {
        delegationMode: "tiered",
        nodes: [{ id: "other", tier: "HARD", statement: "mutate" }]
      })
    ).toThrow();
    kernel.beginRound("pm", run.id);
    const pending = kernel.finishRound("pm", run.id, {
      tokens: 12,
      facts: [],
      suggestions: [],
      conflicts: [
        {
          memberIds: ["design", "be"],
          nodeIds: ["bound", "bound"],
          question: "Which lifetime should appear?",
          options: ["30 days", "60 days"]
        }
      ]
    });
    const card = pending.cards[0]!;
    expect(pending.currentRound).toBe(1);
    expect(card.approverMemberId).toBe("design");
    expect(card.cosignerMemberIds.sort()).toEqual(["be", "fe", "pm"]);
    await expect(
      kernel.decide("pm", run.id, card.id, { optionId: "OPT-1", rationale: "scope" }, async () => consent)
    ).rejects.toThrow();
    await expect(
      kernel.decide("design", run.id, card.id, { customText: "forever?", rationale: "old client" }, async () => ({
        passed: false,
        notes: "define duration"
      }))
    ).rejects.toThrow();
    for (let i = 0; i < 2; i++) {
      await kernel.decide("design", run.id, card.id, { optionId: "OPT-1", rationale: "review" }, async () => consent);
      kernel.cosign("be", run.id, card.id, { accept: false, reason: "need one migration window" });
    }
    const bounced = kernel.get("pm", run.id).cards[0]!;
    expect(bounced.status).toBe("MICRO_SYNC_RECOMMENDED");
    expect(bounced.brief).toContain("migration window");
    await kernel.decide(
      "pm",
      run.id,
      card.id,
      { customText: "retain for 45 days", rationale: "migration window" },
      async () => consent
    );
    for (const who of ["design", "fe", "be"]) kernel.cosign(who, run.id, card.id, { accept: true });
    const ready = kernel.get("fe", run.id);
    expect(ready.status).toBe("AWAITING_SIGNOFF");
    expect(kernel.get("design", run.id).clauses).toEqual(ready.clauses);
    expect(ready.clauses.find((c) => c.ownerMemberIds.includes("be"))?.canonicalText).toBe("retain for 45 days");
    expect(store.ledger()).toHaveLength(0);
  });
  it("记录相同哈希上的全部签收；冻结、ADR、后继 Run 和重叠条款基线在事务中推进", () => {
    const { kernel, create, stage, sign, store, db } = setup();
    const a = create("First", true),
      b = create("Second", true);
    const ra = stage(a),
      rb = stage(b);
    expect(() => kernel.sign("fe", a, { hash: "stale" })).toThrow();
    expect(sign(a, ra.canonicalHash!).status).toBe("FROZEN_EXECUTING");
    expect(store.ledger()).toHaveLength(4);
    expect(() => db.prepare("UPDATE vnext_ledger SET data='{}'").run()).toThrow();
    expect(() => db.prepare("DELETE FROM vnext_ledger").run()).toThrow();
    expect(sign(b, rb.canonicalHash!).status).toBe("OVERLAP_BLOCKED");
    const signaled = kernel.signal("be", a, { kind: "FLAG_FOLLOWUP", summary: "new edge case" });
    const childId = signaled.signals[0]!.childRunId!;
    expect(kernel.get("pm", childId).parentRunId).toBe(a);
    expect(signaled.status).toBe("FROZEN_EXECUTING");
    kernel.close("pm", a, null);
    expect(kernel.get("pm", b).blockers).toEqual(["revision:AUTH.TTL"]);
    const next = kernel.retry("pm", b, true);
    expect(next.signatures).toEqual([]);
    expect(next.canonicalHash).not.toBe(rb.canonicalHash);
    expect(sign(b, next.canonicalHash!).status).toBe("FROZEN_EXECUTING");
    const history = store.ledger().filter((e) => e.clauseId === "AUTH.TTL");
    expect(history[0]!.supersedes).toBe(history[1]!.id);
    expect(store.clauses().find((c) => c.clauseId === "AUTH.TTL")?.revision).toBe(2);
  });
  it("拒签使所有旧签名失效，异议方参加复核，即使确认原文也需重签", async () => {
    const { kernel, create, stage, db } = setup();
    const runId = create("Review signing");
    const ready = stage(runId);
    const clause = ready.clauses.find((c) => c.ownerMemberIds.includes("be"))!;
    const signed = kernel.sign("pm", runId, { hash: ready.canonicalHash });
    expect(kernel.sign("pm", runId, { hash: ready.canonicalHash }).revision).toBe(signed.revision);
    expect(db.prepare("SELECT count(*) AS n FROM vnext_events WHERE kind='spec.signed'").get()?.n).toBe(1);
    const rejected = kernel.reject("fe", runId, {
      hash: ready.canonicalHash,
      clauseId: clause.clauseId,
      reason: "Clarify expiry"
    });
    const card = rejected.cards[0]!;
    expect(card.approverMemberId).toBe("be");
    expect(card.cosignerMemberIds).toEqual(["fe"]);
    expect(rejected.signatures).toEqual([]);
    expect(rejected.objections[0]?.hash).toBe(ready.canonicalHash);
    await kernel.decide(
      "be",
      runId,
      card.id,
      { optionId: card.options[0]!.id, rationale: "Existing expiry is exact" },
      async () => consent
    );
    const reviewed = kernel.cosign("fe", runId, card.id, { accept: true });
    expect(reviewed.canonicalHash).not.toBe(ready.canonicalHash);
    expect(() => kernel.sign("pm", runId, { hash: ready.canonicalHash })).toThrow();
  });
  it("多轮不丢失真实冲突；同一条款上的不同代理让步升级，并保留各侧实证", () => {
    const { kernel } = setup();
    const people = [
      { memberId: "pm", domain: "pm" },
      { memberId: "be", domain: "backend" }
    ];
    const r = kernel.create("pm", { title: "TTL", objective: "Reconcile expiry", participants: people });
    for (const p of people)
      kernel.grill(p.memberId, r.id, {
        delegationMode: "tiered",
        nodes: [{ id: "ttl", tier: "FLEXIBLE", statement: "Agree a TTL", clauseId: "SESSION.TTL" }]
      });
    kernel.beginRound("pm", r.id);
    const suggestions = people.map((p, i) => ({
      memberId: p.memberId,
      nodeId: "ttl",
      text: i ? "60 days" : "30 days",
      needsHuman: false,
      anchors: ["code@sha:file:L" + (i + 1)]
    }));
    const first = kernel.finishRound("pm", r.id, {
      facts: suggestions.flatMap((s) => s.anchors),
      suggestions,
      conflicts: [],
      tokens: 30
    });
    expect(first.status).toBe("NEGOTIATING");
    kernel.beginRound("pm", r.id);
    const last = kernel.finishRound("pm", r.id, { facts: [], suggestions: [], conflicts: [], tokens: 12 });
    expect(last.status).toBe("AWAITING_DECISIONS");
    expect(last.currentRound).toBe(2);
    expect(last.cards).toHaveLength(1);
    expect(last.cards[0]!.anchors).toEqual(expect.arrayContaining(suggestions.flatMap((s) => s.anchors)));
    expect(last.rounds[0]!.replies).toEqual(suggestions);
    expect(last.tokensUsed).toBe(42);
  });
  it.each([
    ["strict", "HARD", true, "AWAITING_DECISIONS"],
    ["tiered", "HARD", true, "AWAITING_DECISIONS"],
    ["autonomous_ratify", "HARD", true, "AWAITING_SIGNOFF"],
    ["autonomous_ratify", "HARD", false, "AWAITING_DECISIONS"],
    ["strict", "FLEXIBLE", true, "AWAITING_DECISIONS"],
    ["tiered", "FLEXIBLE", true, "AWAITING_SIGNOFF"]
  ] as const)("策略 %s 的 %s 修改（有据 %s）流向 %s", (mode, tier, evidenced, expected) => {
    const { kernel, store } = setup();
    const people = [
      { memberId: "pm", domain: "pm" },
      { memberId: "be", domain: "backend" }
    ];
    const id = kernel.create("pm", { title: "Terms", objective: "Retain existing sessions", participants: people }).id;
    kernel.grill("pm", id, {
      delegationMode: "strict",
      nodes: [{ id: "scope", tier: "HARD", statement: "One release" }]
    });
    kernel.grill("be", id, { delegationMode: mode, nodes: [{ id: "ttl", tier, statement: "Keep 30 days" }] });
    kernel.beginRound("pm", id);
    const anchors = evidenced ? ["doc:compat@1#ttl"] : [];
    const run = kernel.finishRound(
      "pm",
      id,
      {
        facts: anchors,
        tokens: 10,
        conflicts: [],
        suggestions: [
          { memberId: "be", nodeId: "ttl", text: "Keep 45 days", needsHuman: false, proposedOverride: true, anchors }
        ]
      },
      true
    );
    expect(run.status).toBe(expected);
    expect(run.grills.find((g) => g.ownerMemberId === "be")?.nodes[0]?.statement).toBe("Keep 30 days");
    expect(store.clauses()).toHaveLength(0);
    if (expected === "AWAITING_SIGNOFF") {
      const draft = run.clauses.find((c) => c.ownerMemberIds.includes("be"))!;
      expect(draft.canonicalText).toBe("Keep 45 days");
      if (tier === "HARD")
        expect(draft.annotations).toContainEqual({
          memberId: "be",
          original: "Keep 30 days",
          proposed: "Keep 45 days",
          tier,
          kind: "PROPOSED_OVERRIDE",
          anchors
        });
      kernel.sign("pm", id, { hash: run.canonicalHash });
      expect(store.clauses()).toHaveLength(0);
      kernel.sign("be", id, { hash: run.canonicalHash });
      expect(store.clauses().find((c) => c.clauseId === draft.clauseId)?.canonicalText).toBe("Keep 45 days");
    }
  });
  it("签收过程中修改接口契约需要原有签署人再次确认", () => {
    const { kernel, create, stage, store } = setup();
    const id = create("Contract");
    const r = stage(id);
    kernel.sign("pm", id, { hash: r.canonicalHash });
    const contract = {
      id: "session",
      title: "Session API",
      providerMemberId: "be",
      consumerMemberIds: ["fe"],
      signature: "getSession():Session",
      errors: ["401"],
      examples: ["{}"],
      verificationCommands: ["npm test"],
      anchors: ["repo@sha:path:L1"]
    };
    expect(() => kernel.contract("fe", id, contract, () => true)).toThrow();
    expect(() => kernel.contract("be", id, contract, () => false)).toThrow();
    const updated = kernel.contract("be", id, contract, () => true);
    expect(updated.signatures).toEqual([]);
    expect(updated.canonicalHash).not.toBe(r.canonicalHash);
    for (const p of participants.slice(0, -1)) kernel.sign(p.memberId, id, { hash: updated.canonicalHash });
    store.db.exec(
      "CREATE TRIGGER fail_publish BEFORE INSERT ON vnext_ledger BEGIN SELECT RAISE(ABORT,'disk failure'); END"
    );
    expect(() => kernel.sign("be", id, { hash: updated.canonicalHash })).toThrow("disk failure");
    expect(store.ledger()).toEqual([]);
    expect(kernel.get("pm", id).signatures).not.toContain("be");
  });
});
