import type { FastifyInstance, FastifyRequest } from "fastify";
import type { VNextRun, VNextWorkspace } from "@vibe-git/protocol";
import { randomUUID } from "node:crypto";
import { badRequest, forbidden, invalidState, notFound } from "../domain/errors.js";
import type { V20Service } from "../v20/service.js";
import { registerComputeRoutes, createCompute } from "./compute.js";
import { FactIndex } from "./facts.js";
import { RunStore } from "./store.js";
import { RunKernel } from "./kernel.js";
import { authenticateVNext, requireBrowserAction } from "./auth.js";
import { integer, object, string, strings } from "./inputs.js";
import { terms } from "./fact-chunks.js";
export function registerVNextRoutes(app: FastifyInstance, service: V20Service, dataDir: string) {
  const db = service.repo.db;
  const store = new RunStore(db),
    kernel = new RunKernel(store, (id) => service.repo.getNode(id)?.revoked === false);
  const compute = createCompute(db),
    index = new FactIndex(db, dataDir);
  const auth = (req: FastifyRequest) => authenticateVNext(req, service);
  const search = async (query: string) => {
    const words = new Set(terms(query));
    const relevant = (text: string) => terms(text).some((t) => words.has(t));
    const clauses = store
      .clauses()
      .filter((c) => relevant(c.canonicalText + " " + c.clauseId))
      .slice(0, 4)
      .map((c) => ({
        anchor: "clause:" + c.clauseId + "@" + c.revision,
        text: c.canonicalText,
        source: "effective-spec"
      }));
    const ledger = store
      .ledger()
      .filter((a) => relevant(a.decision + " " + a.rationale))
      .slice(0, 4)
      .map((a) => ({ anchor: "adr:" + a.id, text: a.decision + "\n" + a.rationale, source: "decision-ledger" }));
    const facts = await index.searchSemantic(query);
    return [...clauses.slice(0, 2), ...ledger.slice(0, 2), ...facts, ...clauses.slice(2), ...ledger.slice(2)];
  };
  function resolveFact(a: string) {
    if (a.startsWith("clause:") || a.startsWith("adr:")) {
      const entry = store.ledger().find((e) => "clause:" + e.clauseId + "@" + e.revision === a || "adr:" + e.id === a);
      return entry ? { anchor: a, text: entry.decision, source: entry.clauseId } : undefined;
    }
    return index.resolve(a);
  }
  registerComputeRoutes(app, compute, auth, search);
  const prefix = "/api/vnext";
  app.get<{
    Querystring: {
      anchor?: string;
    };
  }>(prefix + "/reference", async (req) => {
    const who = auth(req).id,
      a = string(req.query.anchor, "事实锚点", 2000);
    if (a.startsWith("grill:")) {
      const [, runId, ownerId, nodeId, ...rest] = a.split(":");
      if (!runId || !ownerId || !nodeId || rest.length) throw badRequest("边界锚点格式无效");
      const run = kernel.get(who, runId),
        node = run.grills.find((g) => g.ownerMemberId === ownerId)?.nodes.find((n) => n.id === nodeId);
      if (node) return { anchor: a, text: node.statement, source: run.title };
    } else {
      const result = resolveFact(a);
      if (result) return result;
    }
    throw notFound("该事实锚点不存在");
  });
  app.post(prefix + "/join", async (req, reply) => {
    requireBrowserAction(req);
    const b = object(req.body),
      label = string(b.label, "成员名", 80),
      invite = string(b.invite, "邀请密钥", 500);
    const secure = req.protocol === "https" ? "; Secure" : "";
    const joined = store.tx(() => {
      const { node } = service.join(invite, "http://localhost");
      node.label = label;
      service.repo.putNode(node);
      const ticket = service.createBrowserTicket(node, "http://localhost");
      const { session } = service.exchangeBrowserTicket(new URL(ticket.url).pathname.split("/").at(-1)!);
      return { member: { id: node.id, label }, session };
    });
    reply.header(
      "Set-Cookie",
      "vibe_session=" +
        encodeURIComponent(joined.session) +
        "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000" +
        secure
    );
    return joined.member;
  });
  app.get(prefix + "/workspace", async (req) => {
    const { id, label, role } = auth(req);
    const members = service.repo
      .listNodes()
      .filter((n) => !n.revoked)
      .map((n) => ({ id: n.id, label: n.label }));
    return {
      me: { id, label, role },
      members,
      runs: store.list().filter((r) => r.participants.some((p) => p.memberId === id)),
      clauses: store.clauses(),
      ledger: store.ledger()
    } satisfies VNextWorkspace;
  });
  type RunParams = {
    id: string;
    cardId: string;
  };
  const runPath = prefix + "/runs/:id";
  app.post(prefix + "/runs", async (req) => kernel.create(auth(req).id, req.body));
  app.get<{
    Params: RunParams;
  }>(runPath, async (req) => kernel.get(auth(req).id, req.params.id));
  app.post<{
    Params: RunParams;
  }>(runPath + "/grill", async (req) =>
    kernel.grill(auth(req).id, req.params.id, req.body, (a) => Boolean(resolveFact(a)))
  );
  // The lease covers all outbound work. A restarted process can recover an expired reservation.
  db.exec(
    "CREATE TABLE IF NOT EXISTS vnext_round_leases(run_id TEXT PRIMARY KEY,token TEXT NOT NULL,expires_at INTEGER NOT NULL)"
  );
  app.post<{
    Params: RunParams;
  }>(runPath + "/negotiate", async (req) => {
    const who = auth(req).id,
      runId = req.params.id,
      token = randomUUID();
    let run = kernel.get(who, runId);
    if (run.sponsorMemberId !== who) throw forbidden("协调算力由发起人提供");
    if (!["GRILLING", "NEGOTIATING"].includes(run.status)) return run;
    if (
      !db
        .prepare(
          `INSERT INTO vnext_round_leases VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE
      SET token=excluded.token,expires_at=excluded.expires_at WHERE vnext_round_leases.expires_at<=?`
        )
        .run(runId, token, Date.now() + 180000, Date.now()).changes
    )
      throw invalidState("协调员正在处理该 Run");
    const fallback = (r: VNextRun) => ({
      tokens: 0,
      suggestions: [],
      facts: [],
      conflicts: r.grills.flatMap((g) =>
        g.nodes.map((n) => ({
          memberIds: [g.ownerMemberId],
          nodeIds: [n.id],
          question: "协商中断，请确认边界：" + n.statement,
          options: n.tier === "OPEN_Q" ? [] : [n.statement]
        }))
      )
    });
    try {
      if (run.status === "NEGOTIATING" && (run.currentRound >= run.maxRounds || run.tokensUsed >= run.tokenBudget))
        return kernel.finishRound(who, runId, fallback(run), true);
      const deadline = Date.now() + 90000;
      do {
        run = kernel.beginRound(who, runId);
        try {
          const query = [run.title, run.objective, ...run.grills.flatMap((g) => g.nodes.map((n) => n.statement))]
            .join(" ")
            .slice(0, 3000);
          const pinned = run.grills
            .flatMap((g) => g.nodes.flatMap((n) => n.anchors ?? []))
            .flatMap((a) => resolveFact(a) ?? []);
          const hits = [...pinned, ...(await search(query))];
          const facts = [...new Map(hits.map((h) => [h.anchor, h])).values()];
          const result = await compute.negotiate({
            ownerId: who,
            runId,
            round: run.currentRound,
            deadline,
            tokenBudget: run.tokenBudget - run.tokensUsed,
            totalTokenBudget: run.tokenBudget,
            objective: run.objective,
            facts,
            previous: [
              ...run.facts,
              ...run.rounds.flatMap((r) => [...r.replies, ...r.conflicts].map((item) => JSON.stringify(item)))
            ],
            participants: run.grills.map((g) => ({
              memberId: g.ownerMemberId,
              domain: run.participants.find((p) => p.memberId === g.ownerMemberId)!.domain,
              policy: g.delegationMode,
              nodes: g.nodes.map((n) => ({
                id: n.id,
                tag: n.tier,
                text: n.statement,
                ...(n.targetDomain ? { targetDomain: n.targetDomain } : {}),
                ...(n.clauseId ? { topic: n.clauseId } : {})
              }))
            }))
          });
          run = kernel.finishRound(who, runId, result, Date.now() >= deadline);
        } catch (e) {
          req.log.warn({ runId, errorType: e instanceof Error ? e.name : "Error" }, "vNext negotiation interrupted");
          run = kernel.finishRound(who, runId, fallback(run), true);
        }
      } while (run.status === "NEGOTIATING");
      return run;
    } finally {
      db.prepare("DELETE FROM vnext_round_leases WHERE run_id=? AND token=?").run(runId, token);
    }
  });
  app.post<{
    Params: RunParams;
  }>(runPath + "/cards/:cardId/decide", async (req) => {
    const ownerId = auth(req).id,
      runId = req.params.id;
    return kernel.decide(ownerId, runId, req.params.cardId, req.body, (statement, rationale, context) =>
      compute.checkOption({ ownerId, runId, statement, rationale, context })
    );
  });
  app.post<{
    Params: RunParams;
  }>(runPath + "/cards/:cardId/cosign", async (req) =>
    kernel.cosign(auth(req).id, req.params.id, req.params.cardId, req.body)
  );
  app.post<{
    Params: RunParams;
  }>(runPath + "/contracts", async (req) =>
    kernel.contract(auth(req).id, req.params.id, req.body, (a) => Boolean(resolveFact(a)))
  );
  app.post<{
    Params: RunParams;
  }>(runPath + "/contracts/draft", async (req) => {
    const who = auth(req).id,
      run = kernel.get(who, req.params.id),
      b = object(req.body);
    if (!["GRILLING", "AWAITING_SIGNOFF"].includes(run.status)) throw invalidState("此阶段不能起草接口契约");
    const consumerMemberIds = strings(b.consumerMemberIds, "消费方");
    if (
      !consumerMemberIds.length ||
      consumerMemberIds.some((m) => m === who || !run.participants.some((p) => p.memberId === m))
    )
      throw badRequest("消费方须为此 Run 的其他参与者");
    const explicit = strings(b.anchors ?? [], "锚点").map((a) => {
      const hit = resolveFact(a);
      if (!hit) throw badRequest("引用了无法解析的事实锚点");
      return hit;
    });
    const request = string(b.request, "契约目标");
    const hits = [...explicit, ...(await search(request))];
    return compute.draftContract({
      ownerId: who,
      runId: run.id,
      request,
      consumerMemberIds,
      facts: [...new Map(hits.map((h) => [h.anchor, h])).values()]
    });
  });
  app.post<{
    Params: RunParams;
  }>(runPath + "/sign", async (req) => kernel.sign(auth(req).id, req.params.id, req.body));
  app.post<{
    Params: RunParams;
  }>(runPath + "/reject", async (req) => {
    const who = auth(req).id,
      runId = req.params.id,
      body = object(req.body);
    if (body.proposedText) {
      const run = kernel.get(who, runId),
        clause = run.clauses.find((c) => c.clauseId === body.clauseId);
      if (run.status !== "AWAITING_SIGNOFF" || run.canonicalHash !== body.hash || !clause)
        throw invalidState("请重读本次签收版本");
      const result = await compute.checkOption({
        ownerId: who,
        runId,
        statement: string(body.proposedText, "建议条款"),
        rationale: string(body.reason, "异议理由"),
        context: clause.canonicalText
      });
      if (!result.passed) throw badRequest("建议条款需进一步澄清", result.notes);
    }
    return kernel.reject(who, runId, body);
  });
  app.post<{
    Params: RunParams;
  }>(runPath + "/retry-freeze", async (req) => kernel.retry(auth(req).id, req.params.id, false));
  app.post<{
    Params: RunParams;
  }>(runPath + "/rebase", async (req) => kernel.retry(auth(req).id, req.params.id, true));
  app.post<{
    Params: RunParams;
  }>(runPath + "/signal", async (req) => kernel.signal(auth(req).id, req.params.id, req.body));
  app.post<{
    Params: RunParams;
  }>(runPath + "/complete", async (req) => kernel.close(auth(req).id, req.params.id, null));
  app.post<{
    Params: RunParams;
  }>(runPath + "/abort", async (req) =>
    kernel.close(auth(req).id, req.params.id, string(object(req.body).reason, "中止原因"))
  );
  app.get<{
    Params: RunParams;
    Querystring: {
      since?: string;
    };
  }>(runPath + "/events", async (req) => {
    const who = auth(req).id;
    kernel.get(who, req.params.id);
    const since = integer(Number(req.query.since ?? 0), 0, Number.MAX_SAFE_INTEGER, 0);
    return db
      .prepare(
        "SELECT seq,kind,actor_id AS actorId,created_at AS createdAt FROM vnext_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 200"
      )
      .all(req.params.id, since);
  });
}
