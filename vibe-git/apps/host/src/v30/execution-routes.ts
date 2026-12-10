import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import {
  approveOwnership,
  commands,
  confirmDone,
  completionIssue,
  realign,
  recordEvidence,
  resolveOverlap,
  signal
} from "./guardrails.js";
import { freezeTree } from "./grill.js";
import type { GitExporter } from "./git-export.js";
import type { Negotiator } from "./negotiation.js";
import { check, hash, type Repository } from "./repository.js";
import { specView } from "./spec.js";

export type Path = {
  Params: {
    spaceId: string;
    runId: string;
    cardId: string;
    repoId: string;
    docId: string;
    deliveryId: string;
    memberId: string;
    archiveId: string;
    taskId: string;
    jobId: string;
    sessionId: string;
  };
  Querystring: { presence?: string; cursor?: string; revision?: string };
};
export function executionRoutes(
  app: FastifyInstance,
  repo: Repository,
  engine: Negotiator,
  exporter: GitExporter,
  me: (q: FastifyRequest<Path>) => V.Member,
  session: (q: FastifyRequest<Path>) => { member: V.Member; run: V.Run }
) {
  const space = "/spaces/:spaceId",
    base = space + "/runs/:runId",
    tasks = base + "/tasks/:taskId",
    jobs = base + "/jobs/:jobId",
    d = engine.dispatcher;
  app.post<Path>(space + "/me/cli-token", async (q) => {
    const m = me(q);
    return { memberId: m.id, spaceId: m.spaceId, token: repo.issue(m.spaceId, m.id) };
  });
  app.put<Path>(space + "/me/backend", async (q) => {
    const m = me(q),
      b = check(
        V.object({
          kind: V.ComputeBackendSpec.properties.kind,
          orcaAgentId: T.Optional(V.str),
          orcaEnvironment: T.Optional(V.str),
          fallback: T.Boolean()
        }),
        q.body
      );
    const byok =
      repo.find("byok_configs", m.spaceId, m.id) ??
      (m.computeBackend.primary.kind === "api_key" ? m.computeBackend.primary : undefined);
    if ((b.fallback || b.kind === "api_key") && !byok?.credentialVaultRef) throw badRequest("请先绑定本人 BYOK");
    const { fallback, ...local } = b;
    if (local.kind === "orca_orchestration" && !local.orcaAgentId) throw badRequest("缺少 Orca agent ID");
    if (byok?.credentialVaultRef) repo.put("byok_configs", m.spaceId, m.id, byok);
    m.computeBackend = {
      primary: b.kind === "api_key" ? byok! : local,
      ...(fallback && b.kind !== "api_key" ? { fallback: byok! } : {})
    };
    repo.put("members", m.spaceId, m.id, m);
    repo.event(m.spaceId, null, "member.updated", m.id);
    d.tick();
    return m;
  });
  app.post<Path>(space + "/runners/register", async (q) =>
    d.register(me(q), check(V.object({ kind: V.RunnerKind }), q.body).kind)
  );
  app.post<Path>(space + "/runners/heartbeat", async (q) =>
    d.heartbeat(me(q), check(V.object({ runnerId: V.str }), q.body).runnerId)
  );
  app.post<Path>(space + "/runners/disconnect", async (q) => {
    const member = me(q);
    const { runnerId } = check(V.object({ runnerId: V.str }), q.body);
    // Member-scoped, idempotent release. A disconnected session cannot receive new claims.
    repo.db.prepare("DELETE FROM v30_local_runners WHERE scope=? AND id=? AND json_extract(data,'$.memberId')=?")
      .run(member.spaceId, runnerId, member.id);
    d.tick();
    return { ok: true };
  });
  app.post<Path>(base + "/jobs/claim", async (q) => {
    const { member, run } = session(q);
    const job = repo.atomic(() => d.claim(member, run, check(V.RunnerJobClaim, q.body)));
    if (!job.claimId) {
      engine.resume(run);
      throw invalidState("协商预算不足以领取本回合");
    }
    return job;
  });
  app.post<Path>(base + "/jobs/complete", async (q) => {
    const { member, run } = session(q);
    const job = repo.atomic(() => d.complete(member, run, check(V.RunnerJobResult, q.body)));
    engine.resume(run);
    return { status: job.status };
  });
  app.post<Path>(jobs + "/takeover", async (q) => {
    const { member, run } = session(q);
    const spec = repo.find("byok_configs", run.spaceId, member.id) ?? member.computeBackend.fallback;
    if (!spec) throw invalidState("请在个人算力面板绑定本人 BYOK");
    return { status: d.takeover(member, run, q.params.jobId, spec).status };
  });
  app.post<Path>(jobs + "/escalate", async (q) => {
    const { member, run } = session(q),
      b = check(
        V.object({ action: V.choice("acting_dri", "exclude"), reason: V.str, actingMemberId: T.Optional(V.str) }),
        q.body
      );
    const job = repo.atomic(() => d.escalate(run, member, q.params.jobId, b.action, b.reason, b.actingMemberId));
    engine.resume(run);
    return { status: job.status };
  });
  app.post<Path>(base + "/grill/submit", async (q) => {
    const { run, member } = session(q),
      b = check(
        V.object({
          submissionId: V.str,
          sha256: V.GrillTree.properties.sha256,
          preview: V.GrillDraft,
          confirmed: T.Literal(true)
        }),
        q.body
      );
    const digest = hash(V.grillSubmissionBytes(run.id, member.id, b.preview));
    if (digest !== b.sha256 || b.submissionId !== "grill-" + digest) throw badRequest("冻结提交内容与回执不一致");
    return repo.atomic(() => {
      const old = repo.db.prepare("SELECT * FROM v30_submissions WHERE runId=? AND memberId=?").get(run.id, member.id);
      if (old?.submissionId === b.submissionId && old.digest === digest) return repo.get("grills", run.id, member.id);
      const tree = freezeTree(
        repo,
        run,
        member,
        b.preview.nodes,
        b.preview.delegationMode,
        b.preview.attachedDocIds,
        true
      );
      repo.db.prepare("INSERT INTO v30_submissions VALUES(?,?,?,?)").run(run.id, member.id, b.submissionId, digest);
      return tree;
    });
  });
  app.get<Path>(space + "/inbox", async (q) => {
    const m = me(q);
    return repo
      .list("runs", m.spaceId)
      .filter((r) => r.participantMemberIds.includes(m.id))
      .flatMap((run) => {
        const msgs = repo.list("messages", run.id),
          spec = ["AWAITING_SIGNOFF", "OVERLAP_BLOCKED"].includes(run.status) ? specView(repo, run, m) : null;
        const asks =
          run.status === "NEGOTIATING"
            ? msgs.filter(
                (x) =>
                  x.kind === "ASK_HUMAN" &&
                  x.toActors.some((a) => a.memberId === m.id) &&
                  !msgs.some((r) => r.inReplyToId === x.id)
              )
            : [];
        const cards = repo
          .list("cards", run.id)
          .filter(
            (c) =>
              !["RESOLVED", "DISMISSED"].includes(c.status) &&
              ([...c.approverMemberIds, ...c.cosignerMemberIds].includes(m.id) || (c.status === "MICRO_SYNC_RECOMMENDED" && c.tieBreakerMemberId === m.id))
          );
        const signoff =
          spec?.requiredMemberIds.includes(m.id) && !spec.signoffs.some((s) => s.memberId === m.id)
            ? spec.specHash
            : null;
        const blockers =
          run.status === "FROZEN_EXECUTING"
            ? repo
                .list("task_signals", run.id)
                .filter((s) => s.kind === "FATAL_BLOCKER" && s.notifiedMemberIds.includes(m.id))
            : [];
        const confirmableTaskIds = run.status === "FROZEN_EXECUTING"
          ? repo.list("tasks", run.id).filter(t => t.assigneeMemberId === m.id && !completionIssue(repo, t, t.completionEvidence?.headSha)).map(t => t.id)
          : [];
        return asks.length || cards.length || signoff || blockers.length || confirmableTaskIds.length
          ? [{ runId: run.id, asks, cards, signoff, blockers, confirmableTaskIds }]
          : [];
      });
  });
  app.post<Path>(base + "/overlap", async (q) => {
    const { member, run } = session(q);
    const result = repo.atomic(() => resolveOverlap(repo, run, member, check(V.OverlapResolution, q.body)));
    return exporter.afterFreeze(run.spaceId, result, result.status === "FROZEN_EXECUTING");
  });
  app.post<Path>(base + "/abort-and-realign", async (q) => {
    const { member, run } = session(q);
    return repo.atomic(() => realign(repo, run, member));
  });
  app.post<Path>(tasks + "/pull", async (q) => {
    const { member, run } = session(q),
      t = repo.get("tasks", run.id, q.params.taskId),
      b = check(V.object({ baseSha: T.Optional(T.String({ pattern: "^([0-9a-f]{40}|[0-9a-f]{64})$" })) }), q.body);
    if (t.assigneeMemberId !== member.id) throw forbidden("只能领取本人任务");
    if (run.status !== "FROZEN_EXECUTING" || !["READY", "IN_PROGRESS", "BLOCKED", "AWAITING_VERIFY"].includes(t.status))
      throw invalidState("任务尚未就绪或已经结束");
    const baseSha = t.baseSha || (t.repoId && repo.find("repo_mirrors", run.spaceId, t.repoId)?.commitSha) || b.baseSha;
    if (!baseSha) throw badRequest("任务需要工作区 Git 基线");
    t.baseSha = baseSha;
    if (t.status === "READY") t.status = "IN_PROGRESS";
    repo.put("tasks", run.id, t.id, t);
    const spec = specView(repo, run, member);
    return {
      task: t,
      clauses: spec.clauses.filter((c) => t.clauseIds.includes(c.clauseId)),
      contracts: t.contractIds.map((id) => repo.get("contracts", run.id, id)),
      verificationCommands: commands(repo, t)
    };
  });
  app.post<Path>(tasks + "/signals", async (q) => {
    const { member, run } = session(q),
      b = check(
        V.object({ kind: V.TaskSignal.properties.kind, summary: V.str, anchors: T.Array(V.FactAnchor) }),
        q.body
      );
    return repo.atomic(() =>
      signal(repo, run, member, repo.get("tasks", run.id, q.params.taskId), b.kind, b.summary, b.anchors)
    );
  });
  app.post<Path>(tasks + "/evidence", async (q) => {
    const { member, run } = session(q);
    return repo.atomic(() =>
      recordEvidence(repo, run, member, repo.get("tasks", run.id, q.params.taskId), check(V.CompletionEvidence, q.body))
    );
  });
  app.post<Path>(tasks + "/approve-ownership", async (q) => {
    const member = me(q),
      run = repo.get("runs", member.spaceId, q.params.runId),
      b = check(V.object({ note: V.str, headSha: V.str }), q.body);
    repo.atomic(() =>
      approveOwnership(repo, run, member, repo.get("tasks", run.id, q.params.taskId), b.note, b.headSha)
    );
    return { ok: true };
  });
  app.post<Path>(tasks + "/done", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ headSha: V.str, confirmed: T.Literal(true) }), q.body);
    const frozen: string[] = [];
    const task = repo.atomic(() =>
      confirmDone(repo, run, member, repo.get("tasks", run.id, q.params.taskId), b.headSha, frozen)
    );
    return exporter.afterFreeze(run.spaceId, task, frozen.length > 0);
  });
}
