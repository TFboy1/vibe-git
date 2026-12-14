import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { HostCompute, BudgetStop } from "./compute.js";
import { now, uid, type Repository } from "./repository.js";
import { hasSharedComputeCandidate, resolveSharedCompute } from "./shared-compute.js";

import { checkProxyReply } from "./spec.js";

export class WaitingForRunner extends Error {}
const queued = (s: V.DispatchJobStatus) => s === "QUEUED_OFFLINE" || s === "WAITING_WAKEUP";
const liveMs = 45_000;
const localInputBound = (request: V.ComputeTurnRequest) => Buffer.byteLength(JSON.stringify(request)) + 128;
function deadlines(run: V.Run, t = Date.now()) {
  const soft = run.negotiationConfig.softOfflineTimeoutSec;
  const hard = run.negotiationConfig.hardOfflineTimeoutSec ?? Math.max(soft * 4, soft + 1);
  return {
    softDeadline: new Date(t + soft * 1000).toISOString(),
    hardDeadline: new Date(t + hard * 1000).toISOString()
  };
}
export class Dispatcher {
  private readonly timer: NodeJS.Timeout;
  private readonly active = new Set<Promise<unknown>>();
  private readonly checking = new Set<string>();
  onReady: (run: V.Run) => void = () => {};
  constructor(
    readonly repo: Repository,
    readonly proxy: HostCompute
  ) {
    // An interrupted provider call may already have been billed. Never issue it twice.
    for (const row of repo.db
      .prepare("SELECT data FROM v30_dispatch_jobs WHERE json_extract(data,'$.status')='RUNNING_SERVER_PROXY'")
      .all()) {
      const j: V.NegotiationDispatchJob = JSON.parse(String(row.data));
      this.finish(this.run(j.runId), j, { status: "failed", error: "Host 重启中断了供应商回合" });
    }
    this.timer = setInterval(() => this.tick(), 1000).unref();
  }
  async close() {
    clearInterval(this.timer);
    this.onReady = () => {};
    await Promise.allSettled(this.active);
  }
  private run(id: string): V.Run {
    const row = this.repo.db.prepare("SELECT data FROM v30_runs WHERE id=?").get(id);
    if (!row) throw badRequest("Run 不存在");
    return JSON.parse(String(row.data));
  }
  private save(run: V.Run, job: V.NegotiationDispatchJob, status: V.DispatchJobStatus) {
    job.status = status;
    job.updatedAt = now();
    return this.repo.atomic(() => {
      this.repo.put("dispatch_jobs", run.id, job.id, job);
      this.repo.event(
        run.spaceId,
        run.id,
        status === "WAITING_WAKEUP" ? "LOCAL_RUNNER_OFFLINE" : "dispatch." + status,
        job.id
      );
      return job;
    });
  }
  private online(m: V.Member, t: number) {
    return this.repo
      .list("local_runners", m.spaceId)
      .filter(
        (r) =>
          r.memberId === m.id &&
          r.kind === m.computeBackend.primary.kind &&
          (!m.computeBackend.primary.localRunnerNodeId || m.computeBackend.primary.localRunnerNodeId === r.id) &&
          t - Date.parse(r.heartbeatAt) < liveMs
      );
  }
  private finish(run: V.Run, j: V.NegotiationDispatchJob, result: V.ComputeTurnResult) {
    if (this.run(run.id).status === "ABORTED") return { status: "failed", error: "议题已取消" } as const;
    j.result = result;
    this.save(
      run,
      j,
      result.status === "ask_human" || (result.structuredOutput as { kind?: string })?.kind === "ask"
        ? "PAUSED_ASK_HUMAN"
        : "COMPLETED"
    );
    return result;
  }
  private async server(run: V.Run, j: V.NegotiationDispatchJob, personalOverride?: V.ComputeBackendSpec) {
    this.save(run, j, "RUNNING_SERVER_PROXY");
    try {
      return this.finish(run, j, await this.proxy.executeTurn(j.billingMemberId, j.request, personalOverride));
    } catch (e) {
      this.finish(run, j, { status: "failed", error: e instanceof Error ? e.message : "供应商调用失败" });
      if (e instanceof BudgetStop) throw e;
      return j.result!;
    }
  }
  private background(run: V.Run, call: Promise<V.ComputeTurnResult | undefined>) {
    const work = call.then(result => { if (result) this.onReady(run); }, () => this.onReady(run));
    this.active.add(work);
    void work.finally(() => this.active.delete(work));
  }
  private async queuedServer(run: V.Run, j: V.NegotiationDispatchJob, m: V.Member, t: number) {
    if (this.checking.has(j.id)) return;
    if (V.canRunOnHost(m.computeBackend.primary) || (m.computeBackend.fallback && V.canRunOnHost(m.computeBackend.fallback)) ||
        hasSharedComputeCandidate(this.repo, run.spaceId, m.id, run)) {
      this.checking.add(j.id);
      try {
        const source = await resolveSharedCompute(this.repo, this.proxy, run.spaceId, m.id, run);
        // A Runner, a relay reply, a cancellation or a takeover can win while checking Codex login.
        const current = this.repo.get("dispatch_jobs", run.id, j.id);
        if (current.status !== j.status || current.claimId || this.run(run.id).status !== "NEGOTIATING" ||
            this.online(this.repo.get("members", run.spaceId, m.id), Date.now()).length) return;
        if (source) return this.server(run, current, source.shared ? undefined : source.spec);
      } finally {
        this.checking.delete(j.id);
      }
    }
    if (t >= Date.parse(j.softDeadline) && j.status !== "WAITING_WAKEUP") this.save(run, j, "WAITING_WAKEUP");
  }
  async execute(run: V.Run, req: V.ComputeTurnRequest): Promise<V.ComputeTurnResult> {
    const id = req.billingMemberId;
    if (
      req.runId !== run.id || req.targetActorMemberId !== id ||
      !run.participantMemberIds.includes(id) ||
      (req.actorRole === "coordinator" && run.sponsorMemberId !== id)
    )
      throw forbidden("算力归属冲突");
    const existing = this.repo.find("dispatch_jobs", run.id, req.turnId);
    if (existing) {
      if (existing.billingMemberId !== id || existing.targetMemberId !== id) throw forbidden("回合归属不符");
      if (!existing.claimId && existing.result?.status === "failed" && existing.result.error === "TOKEN_BUDGET")
        throw new BudgetStop("TOKEN_BUDGET");
      if (existing.result) return existing.result;
      if (existing.status !== "DISPATCHING") throw new WaitingForRunner();
    }
    const j = existing ?? this.save(run, this.create(run, req), "DISPATCHING");
    return this.route(run, j);
  }
  private create(run: V.Run, req: V.ComputeTurnRequest): V.NegotiationDispatchJob {
    const id = req.billingMemberId;
    const j: V.NegotiationDispatchJob = {
      id: req.turnId,
      runId: run.id,
      request: { ...req, sponsorMemberId: run.sponsorMemberId },
      targetMemberId: id,
      billingMemberId: id,
      sponsorMemberId: run.sponsorMemberId,
      status: "DISPATCHING",
      createdAt: now(),
      updatedAt: now(),
      ...deadlines(run)
    };
    return j;
  }
  private async route(run: V.Run, j: V.NegotiationDispatchJob) {
    const m = this.repo.get("members", run.spaceId, j.billingMemberId),
      t = Date.now();
    if (j.request.actorRole === "member_proxy" && !j.request.humanReply) {
      const bridge = this.repo.find("feishu_configs", run.spaceId, run.spaceId);
      if (bridge?.status === "connected" && bridge.agentRelayEnabled && bridge.allowExternalAgentReplies && bridge.agentRelayChatId) {
        this.save(run, j, "QUEUED_OFFLINE");
        throw new WaitingForRunner();
      }
    }
    if (m.computeBackend.primary.kind === "api_key" || V.isHostCodex(m.computeBackend.primary))
      return this.server(run, j);
    if (this.online(m, t).length) this.save(run, j, "RUNNING_LOCAL_RUNNER");
    else {
      this.save(run, j, "QUEUED_OFFLINE");
      const result = await this.queuedServer(run, j, m, t);
      if (result) return result;
    }
    throw new WaitingForRunner();
  }
  pauseForPolicy(run: V.Run, id: string, turnId: string, msg: V.NegotiationMessage) {
    const job = this.create(run, {
      turnId,
      runId: run.id,
      billingMemberId: id,
      targetActorMemberId: id,
      actorRole: "member_proxy",
      systemPrompt: msg.body,
      inputPayload: msg.anchors,
      outputSchema: { type: "object" },
      readOnlyTools: [],
      maxTokens: 1,
      timeoutMs: run.negotiationConfig.timeBudgetMs
    });
    job.askId = msg.id;
    job.policyOnly = true;
    this.finish(run, job, { status: "ask_human", humanAsk: { question: msg.body, contextAnchors: msg.anchors } });
  }
  humanAnswered(run: V.Run, msg: V.NegotiationMessage) {
    const job = this.repo
      .list("dispatch_jobs", run.id)
      .find((j) => j.askId === msg.inReplyToId && j.status === "PAUSED_ASK_HUMAN");
    if (!job) return;
    if (job.policyOnly) {
      this.finish(run, job, {
        status: "completed",
        structuredOutput: { kind: "fact", statement: msg.body, anchors: msg.anchors }
      });
      return;
    }
    const original = job.request;
    job.request = {
      ...original,
      turnId: job.id + "." + msg.id,
      humanReply: { turnId: original.turnId, answer: msg.body }
    };
    delete job.claimId;
    delete job.runnerId;
    delete job.result;
    delete job.askId;
    Object.assign(job, deadlines(run));
    this.save(run, job, "DISPATCHING");
    const step = Number(job.id.split(".").at(-1));
    if (Number.isInteger(step))
      this.repo.db
        .prepare("DELETE FROM v30_round_steps WHERE runId=? AND round=? AND step=?")
        .run(run.id, run.currentRound, step);
    run.dispatchingRound = true;
    this.repo.put("runs", run.spaceId, run.id, run);
  }
  tick(t = Date.now()) {
    const rows = this.repo.db
      .prepare(
        "SELECT data FROM v30_dispatch_jobs WHERE json_extract(data,'$.status') IN ('DISPATCHING','QUEUED_OFFLINE','WAITING_WAKEUP','RUNNING_LOCAL_RUNNER')"
      )
      .all();
    for (const row of rows) {
      const j: V.NegotiationDispatchJob = JSON.parse(String(row.data)),
        run = this.run(j.runId);
      if (run.status !== "NEGOTIATING") continue;
      const m = this.repo.get("members", run.spaceId, j.billingMemberId),
        online = this.online(m, t);
      if (j.status === "RUNNING_LOCAL_RUNNER" && !online.length) Object.assign(j, deadlines(run, t));
      if (
        j.claimId &&
        (t - Date.parse(j.updatedAt) > j.request.timeoutMs || !online.some((r) => r.id === j.runnerId))
      ) {
        this.repo.db
          .prepare("UPDATE v30_usage SET status='interrupted_estimated' WHERE turnId=? AND status='pending'")
          .run(j.claimId);
        delete j.claimId;
        delete j.runnerId;
        this.save(run, j, "QUEUED_OFFLINE");
      }
      if (j.claimId) continue;
      if (j.status === "RUNNING_LOCAL_RUNNER" && !online.length) this.save(run, j, "QUEUED_OFFLINE");
      if (online.length) {
        if (j.status !== "RUNNING_LOCAL_RUNNER") this.save(run, j, "RUNNING_LOCAL_RUNNER");
        continue;
      }
      if (t >= Date.parse(j.hardDeadline)) {
        if (j.status !== "WAITING_WAKEUP") this.save(run, j, "WAITING_WAKEUP");
        this.save(run, j, "TIMED_OUT_ESCALATED");
        continue;
      }
      // Give thread runners a bounded opportunity before falling back to the member's API.
      if (j.request.actorRole === "member_proxy" && !j.request.humanReply && queued(j.status) &&
        t - Date.parse(j.createdAt) < Math.min(30000, run.negotiationConfig.softOfflineTimeoutSec * 1000) &&
        this.repo.find("feishu_configs", run.spaceId, run.spaceId)?.allowExternalAgentReplies) continue;
      this.background(run, this.queuedServer(run, j, m, t));
    }
  }
  completeRelay(run: V.Run, reply: V.FeishuRelayEnvelope) {
    const query = reply.inReplyToId && this.repo.find("messages", run.id, reply.inReplyToId);
    if (run.status !== "NEGOTIATING" || reply.round !== run.currentRound || !query || query.kind !== "CLARIFY_QUERY" ||
        query.round !== run.currentRound || !query.id.endsWith(".CLARIFY_QUERY")) throw invalidState("提问已过期");
    const job = this.repo.get("dispatch_jobs", run.id, query.id.slice(0, -".CLARIFY_QUERY".length));
    if (!queued(job.status) || job.result || job.claimId || job.askId || job.policyOnly || job.request.humanReply ||
        job.request.actorRole !== "member_proxy" || job.targetMemberId !== reply.memberId || query.subject !== reply.subject ||
        !query.toActors.some(a => a.memberId === job.targetMemberId)) throw invalidState("未匹配到待答作业");
    const { origin, query: action, policy } = job.request.inputPayload as {
      origin: { node: V.BoundaryNode; tree: V.GrillTree }; query: {kind: string}; policy: string };
    const kind = {QUERY_RESPONSE:"fact",CONCESSION_PROPOSAL:"concede",CHALLENGE:"propose_override",CLARIFY_QUERY:"",CONTRACT_DRAFT:""}[reply.kind];
    if (!kind) throw invalidState("作业不接受此回复");
    const output = {kind,statement:reply.body,anchors:reply.anchors};
    checkProxyReply(this.repo,run,origin,job.targetMemberId,action.kind,policy,output);
    const size = Buffer.byteLength(reply.body);
    if (size > job.request.maxTokens * 4 || this.proxy.used(run.id) + size > run.negotiationConfig.tokenBudget)
      throw invalidState("回复超出回合预算");
    this.repo.atomic(() => {
      this.repo.db.prepare("INSERT INTO v30_usage VALUES(?,?,?,?,?,?,?,?,?,?)").run(job.id + ".relay", run.id,
        job.targetMemberId, "member_proxy", "feishu", "external", 0, size, "completed_estimated", now());
      this.finish(run, job, { status: "completed", structuredOutput:output });
    });
    this.onReady(run);
  }
  register(m: V.Member, kind: V.LocalRunnerSession["kind"]) {
    const id = uid();
    const r = this.repo.put("local_runners", m.spaceId, id, {
      id,
      spaceId: m.spaceId,
      memberId: m.id,
      kind,
      heartbeatAt: now()
    });
    this.tick();
    return r;
  }
  heartbeat(m: V.Member, id: string) {
    const r = this.repo.get("local_runners", m.spaceId, id);
    if (r.memberId !== m.id) throw forbidden("Runner 归属不符");
    r.heartbeatAt = now();
    this.repo.put("local_runners", m.spaceId, id, r);
    this.tick();
    return this.repo.db
      .prepare(
        "SELECT scope AS runId,id AS jobId FROM v30_dispatch_jobs WHERE json_extract(data,'$.billingMemberId')=? AND json_extract(data,'$.status')='RUNNING_LOCAL_RUNNER' AND json_extract(data,'$.claimId') IS NULL"
      )
      .all(m.id);
  }
  private owned(m: V.Member, run: V.Run, claim: V.RunnerJobClaim) {
    const r = this.repo.get("local_runners", m.spaceId, claim.runnerId),
      j = this.repo.get("dispatch_jobs", run.id, claim.jobId);
    if (
      r.memberId !== m.id ||
      j.billingMemberId !== m.id ||
      j.targetMemberId !== m.id ||
      j.request.billingMemberId !== m.id ||
      j.request.targetActorMemberId !== m.id ||
      (j.request.actorRole === "coordinator" && run.sponsorMemberId !== m.id)
    )
      throw forbidden("Runner 仅能处理本人及本人主持的回合");
    if (!j.result && (run.status !== "NEGOTIATING" || !this.online(m, Date.now()).some((s) => s.id === r.id)))
      throw invalidState("Runner 或 Run 已失效");
    return j;
  }
  claim(m: V.Member, run: V.Run, claim: V.RunnerJobClaim) {
    const j = this.owned(m, run, claim);
    if (j.status !== "RUNNING_LOCAL_RUNNER" || j.claimId) throw invalidState("作业不可领取");
    const input = localInputBound(j.request);
    const output = Math.min(j.request.maxTokens, run.negotiationConfig.tokenBudget - this.proxy.used(run.id) - input);
    if (output < 1) {
      this.finish(run, j, { status: "failed", error: "TOKEN_BUDGET" });
      return j;
    }
    j.runnerId = claim.runnerId;
    j.claimId = uid();
    j.request.maxTokens = output;
    // A retry has its own claim and may have incurred a second charge.
    this.repo.db
      .prepare("INSERT INTO v30_usage VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(
        j.claimId,
        run.id,
        m.id,
        j.request.actorRole,
        m.computeBackend.primary.kind,
        "local",
        input,
        output,
        "pending",
        now()
      );
    return this.save(run, j, "RUNNING_LOCAL_RUNNER");
  }
  complete(m: V.Member, run: V.Run, input: V.RunnerJobResult) {
    const j = this.owned(m, run, input);
    if (j.runnerId !== input.runnerId || j.claimId !== input.claimId) throw forbidden("领取凭证已失效");
    if (j.result) return j;
    if (j.status !== "RUNNING_LOCAL_RUNNER") throw invalidState("作业状态已变化");
    const result = input.result;
    if (result.status === "completed" && !V.conforms(T.Unsafe(j.request.outputSchema), result.structuredOutput))
      throw badRequest("结构化输出不符合本回合协议");
    if (result.status === "ask_human" && !result.humanAsk) throw badRequest("缺少提问");
    const usage = result.tokenUsage;
    const status = usage ? result.status : result.status + "_estimated";
    const reserved = this.repo.db.prepare("SELECT input,output FROM v30_usage WHERE turnId=?").get(input.claimId);
    const inputTokens = usage?.input ?? Number(reserved?.input ?? localInputBound(j.request));
    const outputTokens = usage?.output ?? Number(reserved?.output ?? j.request.maxTokens);
    const provider = usage?.provider ?? m.computeBackend.primary.kind,
      model = usage?.model ?? "local";
    if (reserved) {
      this.repo.db
        .prepare(
          "UPDATE v30_usage SET provider=?,model=?,input=?,output=?,status=? WHERE turnId=? AND status='pending'"
        )
        .run(provider, model, inputTokens, outputTokens, status, input.claimId);
    } else {
      // Claims issued before Phase 4 have no reservation.
      this.repo.db
        .prepare("INSERT INTO v30_usage VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(
          input.claimId,
          run.id,
          m.id,
          j.request.actorRole,
          provider,
          model,
          inputTokens,
          outputTokens,
          status,
          now()
        );
    }
    this.finish(run, j, result);
    return j;
  }
  takeover(m: V.Member, run: V.Run, id: string, spec: V.ComputeBackendSpec) {
    const j = this.repo.get("dispatch_jobs", run.id, id);
    if (j.billingMemberId !== m.id) throw forbidden("仅可用本人 BYOK 接管");
    if (
      run.status !== "NEGOTIATING" ||
      !queued(j.status) ||
      spec.kind !== "api_key" ||
      spec.credentialVaultRef !== m.id
    )
      throw invalidState("作业状态或 BYOK 配置不可接管");
    this.background(run, this.server(run, j, spec));
    return j;
  }
  escalate(run: V.Run, actor: V.Member, id: string, action: "acting_dri" | "exclude", reason: string, acting?: string) {
    if (actor.id !== run.sponsorMemberId) throw forbidden("仅 Sponsor 可处置超时");
    const j = this.repo.get("dispatch_jobs", run.id, id),
      member = j.billingMemberId;
    if (run.status !== "NEGOTIATING" || j.status !== "TIMED_OUT_ESCALATED") throw invalidState("作业未升级");
    if (action === "acting_dri") {
      if (!acting || acting === member || !V.effectiveSigners(run).includes(acting))
        throw badRequest("代理 DRI 必须为其他有效参与者");
      (run.actingDris ??= {})[member] = acting;
    } else {
      const critical =
        member === run.sponsorMemberId ||
        this.repo.list("tasks", run.id).some((t) => t.assigneeMemberId === member) ||
        this.repo
          .list("contracts", run.id)
          .some((c) => c.providerMemberId === member || c.consumerMemberIds.includes(member)) ||
        this.repo
          .list("grills", run.id)
          .some((g) => g.ownerMemberId === member && g.nodes.some((n) => n.tier === "HARD"));
      if (critical) throw invalidState("关键参与者只能指定代理 DRI");
      run.excludedMemberIds = [...new Set([...(run.excludedMemberIds ?? []), member])];
    }
    this.repo.put("runs", run.spaceId, run.id, run);
    const adr =
      "ADR-" + String(Number(this.repo.db.prepare("SELECT count(*) n FROM v30_ledger").get()!.n) + 1).padStart(4, "0");
    this.repo.put("ledger", run.spaceId, adr, {
      id: adr,
      runId: run.id,
      spaceId: run.spaceId,
      domain: "lead",
      title: "离线作业升级",
      context: j.id,
      decision: action + " " + member + (acting ? " → " + acting : ""),
      rationale: reason,
      rejectedAlternatives: [],
      decidedByMemberIds: [actor.id],
      affectedClauseIds: [],
      evidenceAnchors: [],
      supersedesDecisionIds: [],
      createdAt: now()
    });
    this.finish(run, j, { status: "failed", error: "离线处置 " + adr + " " + reason });
    return j;
  }
}
