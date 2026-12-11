import { Type as T, type Static } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, DomainError, forbidden, invalidState } from "../domain/errors.js";
import { auditBudget } from "./governance.js";
import { afterCommit } from "../db/database.js";
import { managedRun } from "./create-run.js";
import { BudgetStop, readOnlyTools, type HostCompute } from "./compute.js";
import { Dispatcher, WaitingForRunner } from "./dispatcher.js";
import { checkBoundaries } from "./guardrails.js";
import { escalate } from "./decisions.js";
import { now, uid, type Repository } from "./repository.js";
import { checkEvidence, checkProxyReply, grillAnchor, keyOf, origins, statements, type Origin } from "./spec.js";

const instruction = V.object({
  kind: V.choice("query", "concede", "challenge"),
  grillTreeId: V.str,
  nodeId: V.str,
  targetMemberId: V.str,
  question: V.str,
  anchors: T.Array(V.FactAnchor)
});
export const roundOutput = V.object({
  actions: T.Array(instruction, { maxItems: 16 }),
  contracts: T.Array(T.Omit(V.InterfaceContractV30, ["runId"]), { maxItems: 12 }),
  tasks: T.Array(T.Omit(V.WorkstreamTask, ["runId"]), { maxItems: 24 })
});
const proxyOutput = V.object({
  kind: V.choice("fact", "concede", "ask", "propose_override"),
  statement: V.str,
  anchors: T.Array(V.FactAnchor)
});
function message(
  repo: Repository,
  run: V.Run,
  data: Omit<V.NegotiationMessage, "id" | "runId" | "round" | "createdAt">,
  stableId?: string
) {
  const previous = stableId ? repo.find("messages", run.id, stableId) : undefined;
  if (previous) return previous;
  checkEvidence(repo, run, data.anchors);
  const msg = { ...data, id: stableId ?? uid(), round: Math.max(1, run.currentRound), runId: run.id, createdAt: now() };
  repo.put("messages", run.id, msg.id, msg);
  repo.event(run.spaceId, run.id, msg.kind, msg.id);
  return msg;
}
function pending(repo: Repository, run: V.Run) {
  const all = repo.list("messages", run.id);
  return all.filter((m) => m.kind === "ASK_HUMAN" && !all.some((r) => r.inReplyToId === m.id));
}
function metrics(repo: Repository, run: V.Run) {
  const nodes = statements(repo, run),
    msgs = repo.list("messages", run.id);
  const questions = nodes.filter((o) => o.node.tier === "OPEN_Q" && !o.answered).length;
  const conflicts = [...new Set(nodes.map((o) => o.node.clauseId))].filter(
    (id) => new Set(nodes.filter((o) => o.node.clauseId === id).map((o) => o.text)).size > 1
  ).length;
  const facts = new Set(
    msgs
      .filter((m) => m.kind === "QUERY_RESPONSE" || m.kind === "HUMAN_REPLY")
      .flatMap((m) => m.anchors.slice(1).map(keyOf))
  );
  return { questions, conflicts, facts: facts.size };
}
export function humanReply(repo: Repository, run: V.Run, id: string, askId: string, answer: string) {
  if (run.status !== "NEGOTIATING") throw invalidState("协商已经结束");
  const ask = pending(repo, run).find((m) => m.id === askId);
  if (!ask || !ask.toActors.some((a) => a.memberId === id)) throw forbidden("此提问未指派给当前成员");
  return message(repo, run, {
    kind: "HUMAN_REPLY",
    fromActor: { type: "human", memberId: id },
    toActors: [{ type: "coordinator" }],
    subject: ask.subject,
    body: answer,
    anchors: ask.anchors,
    inReplyToId: ask.id
  });
}
class AwaitingHuman extends Error {}
const phases = ["FACTS", "CONVERGENCE", "RESIDUAL"] as const;
const goals = [
  "查证事实，向 OPEN_Q 的目标领域定向提问。",
  "收敛软假设，起草有依据的提供方与消费方接口契约及任务。",
  "量化残余冲突、工期与兼容影响。"
];
export class Negotiator {
  private readonly busy = new Set<string>();
  private readonly resumeRequested = new Set<string>();
  private closing = false;
  private readonly background = new Set<Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  constructor(
    readonly repo: Repository,
    readonly adapter: HostCompute,
    readonly dispatcher = new Dispatcher(repo, adapter)
  ) {
    dispatcher.onReady = (run) => this.resume(run);
    for (const space of repo.list("spaces", ""))
      for (const run of repo.list("runs", space.id)) {
        if (run.status === "NEGOTIATING") {
          this.scheduleDeadline(run);
          if (run.dispatchingRound) setImmediate(() => this.resume(run));
        }
      }
  }
  resume(run: V.Run) {
    if (this.closing) return;
    if (this.busy.has(run.id)) {
      this.resumeRequested.add(run.id);
      return;
    }
    const current = this.repo.get("runs", run.spaceId, run.id);
    if (current.status === "NEGOTIATING" && current.dispatchingRound) {
      const work = this.drive(run.spaceId, run.id, run.sponsorMemberId).then(
        () => {},
        (e) => this.rejectTurn(current, e)
      );
      this.background.add(work);
      void work.finally(() => this.background.delete(work));
    }
  }
  async close() {
    this.closing = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await this.dispatcher.close();
    await Promise.allSettled(this.background);
  }
  cancel(member: V.Member, id: string, reason?: string) {
    return this.repo.atomic(() => {
      const run = managedRun(this.repo, member, id, true);
      run.status = "ABORTED";
      run.completedAt = now();
      if (reason) run.abortReason = reason.trim();
      delete run.dispatchingRound;
      delete run.waitingSince;
      delete run.roundBaseline;
      for (const job of this.repo.list("dispatch_jobs", id)) {
        if (job.status === "COMPLETED") continue;
        this.repo.put("dispatch_jobs", id, job.id, { ...job, status: "COMPLETED", updatedAt: now(),
          result: { status: "failed", error: "议题已取消" } });
      }
      this.repo.db.prepare("UPDATE v30_usage SET status='stopped_estimated' WHERE runId=? AND status='pending'").run(id);
      run.budget.usedTokens = this.adapter.used(id);
      this.repo.put("runs", member.spaceId, id, run);
      this.repo.event(member.spaceId, id, "run.aborted", id);
      afterCommit(this.repo.db, () => {
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
        this.adapter.cancelRunTurns(id);
      });
      return run;
    });
  }
  // A sponsor may rename or cancel the run while an external turn is in flight.
  private currentRun(run: V.Run) {
    const current = this.repo.get("runs", run.spaceId, run.id);
    run.title = current.title;
    return current;
  }
  private scheduleDeadline(run: V.Run) {
    if (this.closing || run.waitingSince || this.timers.has(run.id)) return;
    const threshold = run.budget.warned ? 1 : 0.8;
    const remaining =
      Date.parse(run.budget.startedAt!) + Math.ceil(run.negotiationConfig.timeBudgetMs * threshold) - Date.now();
    const timer = setTimeout(
      () => {
        this.timers.delete(run.id);
        if (this.busy.has(run.id)) return;
        const current = this.repo.get("runs", run.spaceId, run.id);
        if (current.status !== "NEGOTIATING") return;
        const reason = this.budget(current);
        if (!reason) return this.scheduleDeadline(current);
        try {
          this.finish(current, reason);
        } catch (error) {
          // A mirror can disappear while the run is awaiting a human. Keep the run resumable.
          if (!(error instanceof DomainError) || !V.conforms(V.FactAnchorValidationResult, error.details)) throw error;
          this.rejectTurn(current, error);
        }
      },
      Math.max(1, Math.min(remaining, 2147483647))
    ).unref();
    this.timers.set(run.id, timer);
  }
  async drive(space: string, runId: string, actor: string) {
    const run = this.repo.get("runs", space, runId);
    if (!run.participantMemberIds.includes(actor)) throw forbidden("仅参与者可继续协商");
    if (!["GRILLING", "NEGOTIATING"].includes(run.status) || this.busy.has(runId))
      throw invalidState("Run 已在处理或已结束协商");
    if (run.status === "GRILLING" && actor !== run.sponsorMemberId) throw forbidden("仅发起人可开始主持回合");
    const trees = this.repo.list("grills", run.id);
    if (run.participantMemberIds.some((id) => !trees.some((t) => t.ownerMemberId === id)))
      throw invalidState("所有参与者必须先冻结 grill-me 边界");
    this.busy.add(run.id);
    try {
      run.status = "NEGOTIATING";
      if (run.waitingSince && run.budget.startedAt) {
        run.budget.startedAt = new Date(
          Date.parse(run.budget.startedAt) + Date.now() - Date.parse(run.waitingSince)
        ).toISOString();
        delete run.waitingSince;
      }
      run.budget.startedAt ??= now();
      this.persist(run, "negotiation.started");
      this.scheduleDeadline(run);
      for (;;) {
        let stop: V.CircuitBreaker | undefined = this.budget(run);
        if (stop) return this.finish(run, stop);
        if (!run.dispatchingRound && pending(this.repo, run).length) {
          this.scheduleDeadline(run);
          return run;
        }
        if (run.roundBaseline && !run.dispatchingRound) {
          const resumed = this.closeRound(run);
          if (resumed) return this.finish(run, resumed);
        }
        if (!run.dispatchingRound) {
          if (run.currentRound >= run.negotiationConfig.maxRounds) return this.finish(run, "MAX_ROUNDS");
          run.roundBaseline = metrics(this.repo, run);
          run.currentRound++;
          run.dispatchingRound = true;
          this.persist(run, "round.started");
        }
        const phase = phases[run.currentRound - 1]!;
        let challenged: Origin | undefined;
        try {
          const plan = await this.turn(
            run,
            run.sponsorMemberId,
            "coordinator",
            roundOutput,
            "你是中立主持，不能裁决取舍或改变 HARD 边界。" +
              goals[run.currentRound - 1] +
              " actions 引用冻结树和节点；concede 仅向节点本人请求试探性让步。无须询问时返回空数组。",
            {
              phase,
              objective: run.objective,
              members: this.repo
                .list("members", space)
                .filter((m) => run.participantMemberIds.includes(m.id))
                .map(({ id, roles, ownedModuleIds }) => ({ id, roles, ownedModuleIds })),
              trees,
              messages: this.repo.list("messages", run.id),
              clauses: this.repo.list("clauses", space).filter((c) => c.status === "ACTIVE"),
              adrs: this.repo.list("ledger", space).slice(-8)
            }
          );
          const nodes = origins(this.repo, run);
          const routed = plan.actions.map((a) => {
            const origin = nodes.find((o) => o.tree.id === a.grillTreeId && o.node.id === a.nodeId);
            challenged = origin;
            if (!origin || !run.participantMemberIds.includes(a.targetMemberId))
              throw badRequest("主持引用了不存在的成员或节点");
            if (a.kind === "concede" && origin.node.tier === "HARD") throw invalidState("HARD 节点禁止模型写入");
            const target = this.repo.get("members", space, a.targetMemberId);
            if (
              (origin.tree.ownerMemberId !== target.id && (a.kind !== "query" || origin.node.tier !== "OPEN_Q")) ||
              (a.kind === "query" &&
                origin.node.tier === "OPEN_Q" &&
                !target.roles.includes(origin.node.targetDomain ?? origin.node.domain))
            )
              throw forbidden("个人回合只能核实本域事实或审核本人的边界");
            checkEvidence(this.repo, run, a.anchors);
            return { a, origin };
          });
          const hasStep = (n: number) =>
            this.repo.db
              .prepare("SELECT 1 FROM v30_round_steps WHERE runId=? AND round=? AND step=?")
              .get(run.id, run.currentRound, n);
          const done = (n: number) =>
            this.repo.db.prepare("INSERT INTO v30_round_steps VALUES(?,?,?)").run(run.id, run.currentRound, n);
          if (!hasStep(-1))
            this.repo.atomic(() => {
              this.drafts(run, plan, nodes);
              done(-1);
            });
          const results = await Promise.allSettled(
            routed.map(async ({ a, origin }, i) => {
              if (hasStep(i)) return;
              try {
                await this.dispatch(run, a, origin, i);
                done(i);
              } catch (e) {
                if (this.currentRun(run).status === "ABORTED") return;
                if (e instanceof WaitingForRunner || e instanceof BudgetStop) throw e;
                this.rejectTurn(run, e, origin);
                done(i);
              }
            })
          );
          const current = this.currentRun(run);
          if (current.status === "ABORTED") return current;
          const failures = results.filter((r) => r.status === "rejected");
          if (failures.length) throw (failures.find((f) => f.reason instanceof BudgetStop) ?? failures[0]!).reason;
        } catch (e) {
          const current = this.currentRun(run);
          if (current.status === "ABORTED") return current;
          if (e instanceof AwaitingHuman) {
            this.persist(run, "round.awaiting_human");
            return run;
          }
          if (e instanceof WaitingForRunner) {
            run.waitingSince = now();
            clearTimeout(this.timers.get(run.id));
            this.timers.delete(run.id);
            this.persist(run, "round.waiting_runner");
            return run;
          }
          if (e instanceof BudgetStop) stop = e.reason;
          else {
            this.rejectTurn(run, e, challenged);
          }
        }
        delete run.dispatchingRound;
        this.repo.put("runs", run.spaceId, run.id, run);
        stop ??= this.budget(run);
        if (!stop && pending(this.repo, run).length) {
          this.persist(run, "round.awaiting_human");
          this.scheduleDeadline(run);
          return run;
        }
        stop = this.closeRound(run, stop);
        if (stop) return this.finish(run, stop);
      }
    } finally {
      this.busy.delete(run.id);
      if (this.resumeRequested.delete(run.id)) queueMicrotask(() => this.resume(run));
    }
  }
  private rejectTurn(run: V.Run, error: unknown, origin = origins(this.repo, run)[0]) {
    this.repo.atomic(() =>
      message(this.repo, run, {
        kind: "CHALLENGE",
        subject: "主持回合未采纳",
        body: error instanceof Error ? error.message : "模型回合无法完成",
        ...(error instanceof DomainError && V.conforms(V.FactAnchorValidationResult, error.details)
          ? { invalidEvidence: error.details }
          : {}),
        fromActor: { type: "coordinator" },
        toActors: [{ type: "human", memberId: run.sponsorMemberId }],
        anchors: origin ? [grillAnchor(origin)] : []
      })
    );
  }
  private persist(run: V.Run, kind: string) {
    this.repo.atomic(() => {
      this.repo.put("runs", run.spaceId, run.id, run);
      this.repo.event(run.spaceId, run.id, kind, run.id);
    });
  }
  private closeRound(run: V.Run, stop?: V.CircuitBreaker) {
    const before = run.roundBaseline!,
      after = metrics(this.repo, run);
    const record: V.NegotiationRoundRecord = {
      round: run.currentRound,
      phase: phases[run.currentRound - 1]!,
      addedFacts: Math.max(0, after.facts - before.facts),
      closedQuestions: Math.max(0, before.questions - after.questions),
      reducedConflicts: Math.max(0, before.conflicts - after.conflicts),
      finishedAt: now()
    };
    if (!record.addedFacts && !record.closedQuestions && !record.reducedConflicts) stop ??= "NO_PROGRESS";
    if (run.currentRound >= run.negotiationConfig.maxRounds) stop ??= "MAX_ROUNDS";
    if (stop) record.stopReason = stop;
    delete run.roundBaseline;
    run.rounds.push(record);
    this.persist(run, "round.finished");
    return stop;
  }
  private finish(run: V.Run, reason: V.CircuitBreaker) {
    clearTimeout(this.timers.get(run.id));
    this.timers.delete(run.id);
    if (run.roundBaseline) this.closeRound(run, reason);
    this.repo.atomic(() => {
      run.budget.usedTokens = this.adapter.used(run.id);
      if (run.budget.usedTokens >= 0.8 * run.negotiationConfig.tokenBudget) auditBudget(this.repo, run, 80);
      if (reason === "TOKEN_BUDGET") auditBudget(this.repo, run, 100);
      this.repo.db
        .prepare(
          `UPDATE v30_usage SET status='stopped_estimated' WHERE runId=? AND status='pending'
        AND provider IN ('codex_local','orca_orchestration')`
        )
        .run(run.id);
      run.budget.stopReason = reason;
      escalate(this.repo, run, reason);
      this.repo.event(run.spaceId, run.id, "negotiation." + reason, run.id);
    });
    return run;
  }
  private budget(run: V.Run): "TIME_BUDGET" | "TOKEN_BUDGET" | undefined {
    run.budget.usedTokens = this.adapter.used(run.id);
    if (run.budget.usedTokens >= 0.8 * run.negotiationConfig.tokenBudget) auditBudget(this.repo, run, 80);
    const elapsed = Date.now() - Date.parse(run.budget.startedAt!);
    if (
      !run.budget.warned &&
      (run.budget.usedTokens >= 0.8 * run.negotiationConfig.tokenBudget ||
        elapsed >= 0.8 * run.negotiationConfig.timeBudgetMs)
    ) {
      run.budget.warned = true;
      this.persist(run, "budget.warning");
    }
    if (elapsed >= run.negotiationConfig.timeBudgetMs) return "TIME_BUDGET";
    if (run.budget.usedTokens >= run.negotiationConfig.tokenBudget) return "TOKEN_BUDGET";
  }
  private async turn<S extends typeof roundOutput | typeof proxyOutput>(
    run: V.Run,
    id: string,
    actorRole: "coordinator" | "member_proxy",
    schema: S,
    systemPrompt: string,
    inputPayload: unknown,
    step = "plan"
  ): Promise<Static<S>> {
    const reason = this.budget(run);
    if (reason) throw new BudgetStop(reason);
    const result = await this.dispatcher.execute(run, {
      actorRole,
      turnId: run.id + "." + run.currentRound + "." + step,
      runId: run.id,
      billingMemberId: id,
      targetActorMemberId: id,
      systemPrompt,
      inputPayload,
      outputSchema: schema,
      readOnlyTools,
      maxTokens: 3000,
      timeoutMs: Math.min(run.negotiationConfig.timeBudgetMs, 60000)
    });
    if (this.currentRun(run).status === "ABORTED") throw invalidState("议题已取消");
    if (result.status === "ask_human" && result.humanAsk && actorRole === "coordinator") {
      const job = this.repo.get("dispatch_jobs", run.id, run.id + "." + run.currentRound + "." + step);
      if (!job.askId)
        this.repo.atomic(() => {
          const msg = message(this.repo, run, {
            kind: "ASK_HUMAN",
            fromActor: { type: "coordinator" },
            toActors: [{ type: "human", memberId: id }],
            subject: run.title,
            body: result.humanAsk!.question,
            anchors: result.humanAsk!.contextAnchors
          });
          this.repo.put("dispatch_jobs", run.id, job.id, { ...job, askId: msg.id });
        });
      throw new AwaitingHuman();
    }
    if (result.status === "ask_human" && result.humanAsk && actorRole === "member_proxy")
      return { kind: "ask", statement: result.humanAsk.question, anchors: result.humanAsk.contextAnchors } as Static<S>;
    if (!V.conforms(schema, result.structuredOutput)) throw invalidState(result.error ?? "协商输出无效");
    return result.structuredOutput;
  }
  private drafts(run: V.Run, plan: Static<typeof roundOutput>, nodes: Origin[]) {
    if (run.currentRound === 1 && (plan.contracts.length || plan.tasks.length)) throw badRequest("首轮仅核查事实");
    const clauses = new Set(nodes.map((o) => o.node.clauseId));
    this.repo.atomic(() => {
      for (const c of plan.contracts) {
        const parties = [c.providerMemberId, ...c.consumerMemberIds];
        if (
          parties.some((id) => !run.participantMemberIds.includes(id)) ||
          c.consumerMemberIds.includes(c.providerMemberId) ||
          !c.clauseIds.length ||
          c.clauseIds.some((id) => !clauses.has(id))
        )
          throw badRequest("接口参与方或条款无效");
        checkEvidence(this.repo, run, c.evidenceAnchors);
        this.repo.put("contracts", run.id, c.id, { ...c, runId: run.id });
        message(this.repo, run, {
          kind: "CONTRACT_DRAFT",
          fromActor: { type: "coordinator" },
          toActors: parties.map((memberId) => ({ type: "member_agent", memberId })),
          subject: c.title,
          body: c.signature,
          anchors: c.evidenceAnchors
        });
      }
      for (const t of plan.tasks) {
        if (
          !run.participantMemberIds.includes(t.assigneeMemberId) ||
          !t.clauseIds.length ||
          t.clauseIds.some((id) => !clauses.has(id)) ||
          t.contractIds.some((id) => !this.repo.find("contracts", run.id, id)) ||
          t.status !== "PENDING" ||
          t.followUpFlags.length ||
          t.baseSha ||
          t.completionEvidence
        )
          throw badRequest("任务归属、初始状态或条款无效");
        checkBoundaries(t);
        if (t.ownershipApprovals?.length || t.ownershipReview?.length) throw badRequest("草案不能预置越界确认");
        this.repo.put("tasks", run.id, t.id, { ...t, runId: run.id });
      }
      const tasks = this.repo.list("tasks", run.id),
        done = new Set<string>(),
        visiting = new Set<string>();
      const visit = (id: string) => {
        if (done.has(id)) return;
        const task = tasks.find((t) => t.id === id);
        if (!task || visiting.has(id)) throw badRequest("任务依赖缺失或存在环路");
        visiting.add(id);
        for (const dep of task.dependencies) visit(dep.upstreamTaskId);
        visiting.delete(id);
        done.add(id);
      };
      for (const task of tasks) visit(task.id);
    });
  }
  private async dispatch(run: V.Run, a: Static<typeof instruction>, origin: Origin, step: number) {
    const anchors = [grillAnchor(origin), ...a.anchors],
      id = a.targetMemberId,
      subject = origin.node.clauseId;
    const jobId = run.id + "." + run.currentRound + "." + step;
    if (run.excludedMemberIds?.includes(id)) return;
    const existing = this.repo.find("dispatch_jobs", run.id, jobId);
    const record = (data: Parameters<typeof message>[2]) =>
      message(this.repo, run, data, (existing?.request.turnId ?? jobId) + "." + data.kind);
    const ask = (body: string) => {
      const msg = record({
        kind: "ASK_HUMAN",
        fromActor: { type: "member_agent", memberId: id },
        toActors: [{ type: "human", memberId: run.actingDris?.[id] ?? id }],
        subject,
        body,
        anchors
      });
      const job = this.repo.find("dispatch_jobs", run.id, jobId);
      if (job) this.repo.put("dispatch_jobs", run.id, jobId, { ...job, askId: msg.id });
      return msg;
    };
    const policy = V.evaluateDelegationPolicy(origin.tree.delegationMode, origin.node.tier);
    if (run.actingDris?.[id] || (a.kind !== "query" && ["ASK_HUMAN", "FACT_ONLY"].includes(policy))) {
      const msg = ask(a.question);
      this.dispatcher.pauseForPolicy(run, id, jobId, msg);
      return;
    }
    if (!existing)
      record({
        kind: "CLARIFY_QUERY",
        fromActor: { type: "coordinator" },
        toActors: [{ type: "member_agent", memberId: id }],
        subject,
        body: a.question,
        anchors
      });
    const result = await this.turn(
      run,
      id,
      "member_proxy",
      proxyOutput,
      "仅按个人授权和已知实证回复。fact 引用已存在的证据，concede 只可针对本人的非 HARD 边界。PROPOSED_OVERRIDE 只能返回 propose_override 作为待签收备选。无法确认时 ask。",
      { policy, query: a, origin, ownTree: this.repo.get("grills", run.id, id) },
      String(step)
    );
    if (result.kind === "ask") {
      ask(result.statement);
      return;
    }
    checkProxyReply(this.repo,run,origin,id,a.kind,policy,result);
    const query = this.repo.find("messages",run.id,jobId+".CLARIFY_QUERY");
    const replyTo = query ? {inReplyToId:query.id} : {};
    if (result.kind === "propose_override") {
      record({
        kind: "CHALLENGE",
        ...replyTo,
        subject,
        body: result.statement,
        fromActor: { type: "member_agent", memberId: id },
        toActors: [{ type: "coordinator" }],
        anchors: [grillAnchor(origin), ...result.anchors]
      });
      return;
    }
    record({
      ...replyTo,
      kind: result.kind === "fact" ? "QUERY_RESPONSE" : "CONCESSION_PROPOSAL",
      fromActor: { type: "member_agent", memberId: id },
      toActors: [{ type: "coordinator" }],
      subject,
      body: result.statement,
      anchors: [grillAnchor(origin), ...result.anchors],
      ...(result.kind === "concede"
        ? {
            concessionRecord: {
              originalGrillNodeId: origin.node.id,
              originalTier: origin.node.tier,
              proposedChange: result.statement,
              requiresExplicitSignoff: true
            }
          }
        : {})
    });
  }
}
