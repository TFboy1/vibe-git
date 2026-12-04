import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { createCompute, registerComputeRoutes } from "../src/vnext/compute.js";
import { FactIndex } from "../src/vnext/facts.js";
import { codeChunks } from "../src/vnext/fact-chunks.js";

let db: DatabaseSync;
const local = {
  provider: "compatible",
  endpoint: "http://127.0.0.1:8000/v1",
  model: "test-only",
  apiKey: "member-secret"
};
const fact = { anchor: "doc:spec@1:retention", source: "spec", text: "Retention is 30 days." };
const run = {
  runId: "run",
  ownerId: "pm",
  round: 1,
  participants: [
    {
      memberId: "pm",
      domain: "pm",
      policy: "tiered",
      nodes: [{ id: "q", tag: "OPEN_Q", text: "How long to retain?", targetDomain: "be" }]
    },
    { memberId: "be", domain: "be", policy: "tiered", nodes: [{ id: "b", tag: "HARD", text: "Retain for 30 days" }] }
  ],
  facts: [fact]
};
function response(output: unknown, tokens = 40) {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(output) } }],
    usage: { total_tokens: tokens }
  });
}
const routing = {
  facts: [],
  conflicts: [],
  queries: [{ memberId: "pm", nodeId: "q", targetMemberId: "be", question: "What is retention?" }]
};
describe("member-owned compute", () => {
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    vi.stubEnv("VIBE_GIT_VAULT_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("VIBE_GIT_ALLOW_CLOUD_BYOK", "false");
    vi.stubEnv("VIBE_GIT_BYOK_ENDPOINTS", local.endpoint);
  });
  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
  });
  it("binds envelope encryption to both identity and destination, hides keys on routes", async () => {
    const c = createCompute(db),
      app = Fastify();
    registerComputeRoutes(app, c, (req) => ({ id: String(req.headers.actor) }));
    try {
      const put = await app.inject({
        method: "PUT",
        url: "/api/vnext/compute/me",
        headers: { actor: "alice" },
        payload: { ...local, memberId: "bob" }
      });
      expect(put.statusCode).toBe(200);
      expect(put.body).not.toContain(local.apiKey);
      expect(
        (await app.inject({ method: "GET", url: "/api/vnext/compute/me", headers: { actor: "bob" } })).json()
      ).toMatchObject({ configured: false });
      expect(JSON.stringify(db.prepare("SELECT * FROM vnext_member_credentials").all())).not.toContain(local.apiKey);
      expect(c.provider.vault.open("alice").key).toBe(local.apiKey);
      db.prepare("UPDATE vnext_member_credentials SET member_id='bob'").run();
      expect(() => c.provider.vault.open("bob")).toThrow(/解密/);
    } finally {
      await app.close();
    }
  });
  it("requires both host and member opt-in to cloud and rechecks before each dispatch", async () => {
    const transport = vi.fn<typeof fetch>();
    const c = createCompute(db, transport);
    const cloud = { provider: "openai", model: "sample", apiKey: "fake" };
    expect(() => c.provider.vault.bind("a", cloud)).toThrow(/云端/);
    vi.stubEnv("VIBE_GIT_ALLOW_CLOUD_BYOK", "true");
    expect(() => c.provider.vault.bind("a", cloud)).toThrow(/同意/);
    c.provider.vault.bind("a", { ...cloud, consentCloud: true });
    vi.stubEnv("VIBE_GIT_ALLOW_CLOUD_BYOK", "false");
    await expect(c.grill("a", "pm", "retention", [], [fact])).rejects.toThrow(/云端/);
    expect(transport).not.toHaveBeenCalled();
  });
  it("charges the sponsor and targeted proxy separately and resolves with a supplied anchor", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(routing))
      .mockResolvedValueOnce(
        response({
          answers: [{ memberId: "pm", nodeId: "q", text: "Retain for 30 days", facts: [fact.anchor], askHuman: false }]
        })
      );
    const c = createCompute(db, transport);
    c.provider.vault.bind("pm", { ...local, apiKey: "pm-only" });
    c.provider.vault.bind("be", { ...local, apiKey: "be-only" });
    const result = await c.negotiate(run);
    expect(result).toMatchObject({
      facts: [fact.anchor],
      tokens: 80,
      conflicts: [],
      suggestions: [{ needsHuman: false }]
    });
    expect(transport.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
      "Bearer pm-only",
      "Bearer be-only"
    ]);
    expect(transport.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(c.provider.usage("pm")[0]).toMatchObject({ role: "coordinator", tokens: 40 });
  });
  it("escalates forged anchors, missing credentials and exhausted budgets", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response({ ...routing, facts: ["invented@42"] }));
    const c = createCompute(db, transport);
    expect((await c.negotiate(run)).conflicts).toHaveLength(2);
    c.provider.vault.bind("pm", local);
    expect((await c.negotiate({ ...run, tokenBudget: 20 })).tokens).toBe(0);
    expect(transport).not.toHaveBeenCalled();
    const result = await c.negotiate(run);
    expect(result.facts).toEqual([]);
    expect(result.conflicts).toHaveLength(2);
    expect(result.tokens).toBe(40);
    transport.mockResolvedValueOnce(response(routing));
    expect((await c.negotiate(run)).conflicts[0]?.nodeIds).toEqual(["q"]);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("forces human review of a proposed HARD override even if the agent returns askHuman=false", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(routing))
      .mockResolvedValueOnce(
        response({ answers: [{ memberId: "pm", nodeId: "q", text: "90 days", facts: [fact.anchor], askHuman: false }] })
      );
    const c = createCompute(db, transport);
    c.provider.vault.bind("pm", local);
    c.provider.vault.bind("be", local);
    const request = structuredClone(run);
    request.participants[0]!.nodes[0]!.tag = "HARD";
    expect((await c.negotiate(request)).suggestions[0]?.needsHuman).toBe(true);
  });
  it("keeps a reservation when the provider receives a request but no usage is available", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("could contain sensitive information"));
    const c = createCompute(db, transport);
    c.provider.vault.bind("pm", local);
    const r = await c.negotiate(run);
    expect(r.tokens).toBeGreaterThan(0);
    expect(c.provider.usage("pm")[0]).toMatchObject({ tokens: r.tokens, status: "unconfirmed" });
    expect(JSON.stringify(r)).not.toContain("sensitive");
  });
  it("only bundles evidence-backed HARD proposals under autonomous_ratify", async () => {
    const transport = vi.fn<typeof fetch>();
    const c = createCompute(db, transport);
    c.provider.vault.bind("pm", local);
    c.provider.vault.bind("be", local);
    const request = structuredClone(run);
    request.participants[0]!.nodes[0]!.tag = "HARD";
    request.participants[0]!.policy = "autonomous_ratify";
    for (const anchors of [[fact.anchor], []]) {
      transport.mockResolvedValueOnce(response(routing)).mockResolvedValueOnce(
        response({
          answers: [{ memberId: "pm", nodeId: "q", text: "Proposed 90 days", facts: anchors, askHuman: false }]
        })
      );
      const proposal = (await c.negotiate(request)).suggestions[0];
      expect(proposal?.proposedOverride === true).toBe(Boolean(anchors.length));
      expect(proposal?.needsHuman).toBe(!anchors.length);
    }
  });
  it("counts in-flight SQLite reservations toward a run budget across concurrent coordinator instances", async () => {
    let finish!: (value: Response) => void;
    const transport = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const a = createCompute(db, transport),
      b = createCompute(db, transport);
    a.provider.vault.bind("pm", local);
    const request = { ...run, totalTokenBudget: 4500 };
    const first = a.negotiate(request);
    expect(transport).toHaveBeenCalledTimes(1);
    const competing = await b.negotiate(request);
    expect(competing.tokens).toBe(0);
    expect(transport).toHaveBeenCalledTimes(1);
    finish(response({ facts: [], conflicts: [], queries: [] }));
    await expect(first).resolves.toMatchObject({ tokens: 40 });
    expect(a.provider.usage("pm")[0]).toMatchObject({ tokens: 40, status: "completed" });
  });
  it("uses provider-native formats for option D and validates output (mock transport only)", async () => {
    vi.stubEnv("VIBE_GIT_ALLOW_CLOUD_BYOK", "true");
    const content = JSON.stringify({ clear: false, questions: ["What duration?"] });
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ content: [{ type: "text", text: content }], usage: { input_tokens: 50, output_tokens: 8 } })
      )
      .mockResolvedValueOnce(
        Response.json({
          candidates: [{ content: { parts: [{ text: content }] } }],
          usageMetadata: { totalTokenCount: 44 }
        })
      );
    const c = createCompute(db, transport);
    for (const provider of ["anthropic", "gemini"]) {
      c.provider.vault.bind("member", { provider, model: "example", apiKey: "fake", consentCloud: true });
      expect(
        await c.checkOption({
          ownerId: "member",
          runId: "r",
          statement: "Retain temporarily",
          rationale: "General policy"
        })
      ).toMatchObject({ passed: false, notes: "What duration?" });
    }
    expect(
      c.provider
        .usage("member")
        .map((x) => x.tokens)
        .sort()
    ).toEqual([44, 58]);
  });
  it("drafts an editable contract from two indexed repository excerpts and rejects invented anchor IDs", async () => {
    vi.stubEnv("VIBE_GIT_LOCAL_EMBEDDINGS", "");
    const facts = new FactIndex(db, ".");
    const sources = [
      { name: "frontend", sha: "1".repeat(40), file: "src/orders.ts", code: "export type Order = { orderId: string }" },
      { name: "backend", sha: "2".repeat(40), file: "src/orders.ts", code: "export type Order = { orderId: number }" }
    ];
    for (const src of sources) {
      await facts.replace(
        src.name,
        src.sha,
        undefined,
        "mirror",
        src.name,
        codeChunks(src.name, src.sha, src.file, src.code)
      );
    }
    const hits = await facts.searchSemantic("Order orderId");
    expect(new Set(hits.map((h) => h.source))).toEqual(new Set(["frontend", "backend"]));
    const draft = {
      title: "Order identity",
      signature: "GET /orders returns {orderId: string}",
      examples: ['{"orderId":"42"}'],
      errors: ["404 for missing order"],
      verificationCommands: ["npm test"],
      anchors: hits.map((h) => h.anchor),
      providerMemberId: "impersonated"
    };
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(draft))
      .mockResolvedValueOnce(response({ ...draft, anchors: ["invented@revision"] }));
    const c = createCompute(db, transport);
    c.provider.vault.bind("backend-dev", local);
    const input = {
      ownerId: "backend-dev",
      runId: "run",
      consumerMemberIds: ["frontend-dev"],
      request: "Reconcile Order identity",
      facts: hits
    };
    expect(await c.draftContract(input)).toMatchObject({
      providerMemberId: "backend-dev",
      consumerMemberIds: ["frontend-dev"],
      anchors: draft.anchors
    });
    await expect(c.draftContract(input)).rejects.toThrow(/事实/);
    expect(c.provider.usage("backend-dev")[0]).toMatchObject({ role: "contract_drafter", turns: 2 });
  });
});
