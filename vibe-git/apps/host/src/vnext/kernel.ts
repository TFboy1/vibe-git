import { createHash, randomUUID } from "node:crypto";
import type {
  VNextADR,
  VNextBoundary,
  VNextCard,
  VNextClause,
  VNextContract,
  VNextGrill,
  VNextMode,
  VNextRun,
  VNextStatus,
  VNextTier
} from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState, notFound, revisionConflict } from "../domain/errors.js";
import type { RunStore } from "./store.js";
import { array, domain, id, integer, object, string, strings } from "./inputs.js";
const now = () => new Date().toISOString();
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const unique = <T>(items: T[]) => [...new Set(items)];
const memberIds = (run: VNextRun) => run.participants.map((p) => p.memberId);
function status(run: VNextRun, ...allowed: VNextStatus[]) {
  if (!allowed.includes(run.status)) throw invalidState("Run 当前状态不支持此操作：" + run.status);
}
function sponsor(run: VNextRun, who: string) {
  if (who !== run.sponsorMemberId) throw forbidden("仅本 Run 发起人可执行此操作");
}
interface ModelRound {
  facts: string[];
  suggestions: Array<{
    memberId: string;
    nodeId: string;
    text: string;
    needsHuman: boolean;
    proposedOverride?: boolean;
    anchors?: string[];
  }>;
  conflicts: Array<{
    memberIds: string[];
    nodeIds: string[];
    question: string;
    options: string[];
    optionTradeOffs?: string[];
  }>;
  tokens: number;
}
type Suggestion = ModelRound["suggestions"][number];

function permitsDraft(grill: VNextGrill, node: VNextBoundary, reply: Suggestion): boolean {
  if (reply.needsHuman) return false;
  if (reply.text === node.statement) return true;
  if (grill.delegationMode === "strict") return false;
  if (node.tier === "HARD") {
    return (
      grill.delegationMode === "autonomous_ratify" && reply.proposedOverride === true && Boolean(reply.anchors?.length)
    );
  }
  return node.tier === "DELEGATED" || Boolean(reply.anchors?.length);
}

function sourceNodes(run: VNextRun) {
  return run.grills.flatMap((grill) =>
    grill.nodes.map((node) => ({ grill, node, ref: ["grill", run.id, grill.ownerMemberId, node.id].join(":") }))
  );
}
const rulingFor = (run: VNextRun, clause: VNextClause) =>
  run.cards.find((c) => c.anchors.some((a) => a.startsWith("grill:") && clause.anchors.includes(a)));
function cardFor(run: VNextRun, refs: string[], question: string, options: string[]): VNextCard {
  const sources = sourceNodes(run).filter((src) => refs.includes(src.ref));
  const first = sources[0]!;
  const role =
    first.node.targetDomain ?? run.participants.find((p) => p.memberId === first.grill.ownerMemberId)!.domain;
  const dri = run.participants.find((p) => p.domain === role)?.memberId ?? run.sponsorMemberId;
  const impacted = sources.map((src) => src.grill.ownerMemberId);
  if (role === "design")
    impacted.push(
      ...run.participants.filter((p) => p.domain === "pm" || p.domain === "frontend").map((p) => p.memberId)
    );
  return {
    id: randomUUID(),
    domain: role,
    approverMemberId: dri,
    cosignerMemberIds: unique(impacted.filter((m) => m !== dri)),
    question,
    anchors: refs,
    options: unique(options)
      .filter(Boolean)
      .slice(0, 3)
      .map((text, i) => ({ id: "OPT-" + (i + 1), text })),
    status: "OPEN",
    selectedText: null,
    rationale: "",
    confirmations: [],
    bounceCount: 0,
    brief: null
  };
}
function setHash(run: VNextRun) {
  // Store an immutable digest of exactly the ordered text, evidence, roles and execution boundaries displayed for review.
  run.canonicalHash = hash({
    id: run.id,
    clauses: run.clauses.map(({ lastDecisionId, ...clause }) => clause),
    objections: run.objections,
    contracts: run.contracts,
    resourceKeys: run.resourceKeys,
    dependsOnRunIds: run.dependsOnRunIds
  });
  run.signatures = [];
  run.status = "AWAITING_SIGNOFF";
}
function snapshotClauses(run: VNextRun, effective: VNextClause[], proposals: ModelRound["suggestions"]) {
  run.clauses = [];
  for (const { grill, node, ref } of sourceNodes(run)) {
    const role = run.participants.find((p) => p.memberId === grill.ownerMemberId)!.domain;
    const clauseId = node.clauseId ?? run.id + "." + grill.ownerMemberId + "." + node.id;
    const current = effective.find((c) => c.clauseId === clauseId);
    const card = run.cards.find((c) => c.anchors.includes(ref));
    const suggestion = proposals.find((s) => s.memberId === grill.ownerMemberId && s.nodeId === node.id);
    const proposed = suggestion && permitsDraft(grill, node, suggestion) ? suggestion.text : node.statement;
    const canonicalText = card?.selectedText ?? proposed;
    const existing = run.clauses.find((c) => c.clauseId === clauseId);
    const clause: VNextClause = existing ?? {
      clauseId,
      domain: role,
      canonicalText,
      ownerMemberIds: [],
      anchors: [],
      annotations: [],
      baseRevision: current?.revision ?? 0,
      revision: (current?.revision ?? 0) + 1,
      lastDecisionId: current?.lastDecisionId ?? null
    };
    clause.ownerMemberIds = unique([...clause.ownerMemberIds, grill.ownerMemberId]);
    clause.anchors = unique([...clause.anchors, ref, ...(node.anchors ?? []), ...(suggestion?.anchors ?? [])]);
    if (canonicalText !== node.statement)
      clause.annotations.push({
        memberId: grill.ownerMemberId,
        original: node.statement,
        proposed: canonicalText,
        tier: node.tier,
        ...(node.tier === "HARD" && suggestion?.proposedOverride && !card
          ? { kind: "PROPOSED_OVERRIDE" as const, anchors: suggestion.anchors ?? [] }
          : {})
      });
    if (!existing) run.clauses.push(clause);
  }
}
function applyDecisions(run: VNextRun) {
  for (const clause of run.clauses) {
    const card = rulingFor(run, clause);
    if (!card?.selectedText) continue;
    clause.canonicalText = card.selectedText;
    clause.anchors = unique([...clause.anchors, ...card.anchors.filter((a) => !a.startsWith("grill:"))]);
    clause.annotations = sourceNodes(run)
      .filter((s) => clause.anchors.includes(s.ref) && s.node.statement !== card.selectedText)
      .map((s) => ({
        memberId: s.grill.ownerMemberId,
        original: s.node.statement,
        proposed: card.selectedText!,
        tier: s.node.tier
      }));
  }
  setHash(run);
}
export class RunKernel {
  constructor(
    readonly store: RunStore,
    private readonly memberExists: (id: string) => boolean
  ) {}
  get(who: string, id: string) {
    const run = this.store.get(id);
    if (!memberIds(run).includes(who)) throw notFound("Run 不存在");
    return run;
  }
  change(who: string, id: string, event: string, update: (r: VNextRun) => void): VNextRun {
    return this.store.tx(() => {
      const run = this.get(who, id);
      update(run);
      return this.store.save(run, who, event);
    });
  }
  create(who: string, input: unknown): VNextRun {
    const b = object(input);
    const participants = array(b.participants, 32).map((raw) => {
      const p = object(raw);
      return { memberId: id(p.memberId), domain: domain(p.domain) };
    });
    const ids = participants.map((p) => p.memberId);
    if (!ids.includes(who) || unique(ids).length !== ids.length || ids.some((i) => !this.memberExists(i)))
      throw badRequest("参与人须有效且唯一，且包含发起人");
    const dependsOnRunIds = strings(b.dependsOnRunIds ?? [], "依赖 Run");
    for (const dep of dependsOnRunIds) this.get(who, dep);
    const run: VNextRun = {
      id: "RUN-" + randomUUID(),
      title: string(b.title, "议题", 160),
      objective: string(b.objective, "目标"),
      sponsorMemberId: who,
      participants,
      parentRunId: null,
      dependsOnRunIds,
      status: "GRILLING",
      createdAt: now(),
      grills: [],
      cards: [],
      clauses: [],
      contracts: [],
      rounds: [],
      objections: [],
      canonicalHash: null,
      signatures: [],
      currentRound: 0,
      maxRounds: integer(b.maxRounds, 1, 3, 3),
      tokenBudget: integer(b.tokenBudget, 1, 100000, 16000),
      tokensUsed: 0,
      facts: [],
      signals: [],
      resourceKeys: strings(b.resourceKeys ?? [], "路径或契约"),
      blockers: [],
      revision: 0,
      frozenAt: null,
      completedAt: null
    };
    return this.store.tx(() => this.store.save(run, who, "created"));
  }
  grill(who: string, runId: string, input: unknown, validAnchor: (a: string) => boolean = () => false) {
    const b = object(input),
      mode = string(b.delegationMode, "授权模式") as VNextMode;
    if (!["strict", "tiered", "autonomous_ratify"].includes(mode)) throw badRequest("授权模式无效");
    const nodes: VNextBoundary[] = array(b.nodes).map((raw) => {
      const n = object(raw),
        tier = string(n.tier, "边界类别") as VNextTier;
      if (!["HARD", "FLEXIBLE", "DELEGATED", "OPEN_Q"].includes(tier)) throw badRequest("边界类别无效");
      const anchors = strings(n.anchors ?? [], "事实锚点");
      if (!anchors.every(validAnchor)) throw badRequest("边界引用了未知的事实");
      return {
        id: id(n.id),
        tier,
        statement: string(n.statement, "边界"),
        ...(anchors.length ? { anchors } : {}),
        ...(n.targetDomain === undefined ? {} : { targetDomain: domain(n.targetDomain) }),
        ...(n.clauseId === undefined ? {} : { clauseId: id(n.clauseId) })
      };
    });
    if (
      !nodes.length ||
      unique(nodes.map((n) => n.id)).length !== nodes.length ||
      nodes.some((n) => n.tier === "OPEN_Q" && !n.targetDomain)
    )
      throw badRequest("边界须有唯一 ID，开放问题须指定目标领域");
    return this.change(who, runId, "grill.frozen", (run) => {
      status(run, "GRILLING");
      if (run.grills.some((g) => g.ownerMemberId === who)) throw invalidState("已冻结本人的边界");
      run.grills.push({ ownerMemberId: who, nodes, delegationMode: mode, hash: hash([mode, nodes]), frozenAt: now() });
    });
  }
  beginRound(who: string, runId: string) {
    return this.change(who, runId, "negotiation.round", (run) => {
      sponsor(run, who);
      status(run, "GRILLING", "NEGOTIATING");
      if (run.grills.length !== run.participants.length) throw invalidState("等候所有参与人冻结边界");
      if (run.currentRound >= run.maxRounds || run.tokensUsed >= run.tokenBudget) throw invalidState("协商预算已用尽");
      run.currentRound++;
      run.status = "NEGOTIATING";
    });
  }
  finishRound(who: string, runId: string, out: ModelRound, stop = false) {
    return this.change(who, runId, "negotiation.result", (run) => {
      sponsor(run, who);
      status(run, "NEGOTIATING");
      const oldFacts = run.facts.length;
      run.tokensUsed += Math.max(0, out.tokens);
      run.facts = unique([...run.facts, ...out.facts]).slice(0, 128);
      const sources = sourceNodes(run);
      const proposals = new Map<string, ModelRound["suggestions"][number]>();
      for (const reply of [...run.rounds.flatMap((round) => round.replies), ...out.suggestions])
        proposals.set(JSON.stringify([reply.memberId, reply.nodeId]), reply);
      const proposedFor = (g: VNextGrill, n: VNextBoundary) => proposals.get(JSON.stringify([g.ownerMemberId, n.id]));
      const cards: VNextCard[] = [];
      const addCard = (refs: string[], question: string, options: string[]) => {
        if (!refs.length) return;
        // A boundary has one final ruling. Merge overlapping challenges before routing to its owners.
        const existing = cards.filter((c) => c.anchors.some((a) => refs.includes(a)));
        const allRefs = unique([...refs, ...existing.flatMap((c) => c.anchors)]);
        const combined = cardFor(
          run,
          allRefs,
          unique([question, ...existing.map((c) => c.question)]).join("\n"),
          unique([...options, ...existing.flatMap((c) => c.options.map((o) => o.text))])
        );
        for (const prev of existing) cards.splice(cards.indexOf(prev), 1);
        cards.push(combined);
      };
      for (const c of out.conflicts) {
        const refs = c.memberIds.flatMap((member, i) =>
          sources.filter((s) => s.grill.ownerMemberId === member && s.node.id === c.nodeIds[i]).map((s) => s.ref)
        );
        addCard(refs, c.question, c.options);
      }
      // Disappearing from a later model response is not evidence that a dispute was resolved.
      for (const previous of run.cards) {
        const refs = previous.anchors.filter((a) => a.startsWith("grill:"));
        if (cards.some((c) => refs.every((a) => c.anchors.includes(a)))) continue;
        const relevant = sources.filter((s) => refs.includes(s.ref));
        const replies = relevant.map((s) => proposedFor(s.grill, s.node));
        const agreed =
          replies.every(
            (s, i) => s && !s.needsHuman && s.anchors?.length && permitsDraft(relevant[i]!.grill, relevant[i]!.node, s)
          ) && unique(replies.map((s) => s?.text)).length === 1;
        if (!agreed)
          addCard(
            refs,
            previous.question,
            previous.options.map((o) => o.text)
          );
      }
      for (const { grill, node, ref } of sources) {
        const proposed = proposedFor(grill, node);
        const suggestionNeedsReview = proposed && !permitsDraft(grill, node, proposed);
        if (
          !cards.some((c) => c.anchors.includes(ref)) &&
          (suggestionNeedsReview || (node.tier === "OPEN_Q" && !proposed))
        )
          addCard([ref], node.statement, [
            ...(proposed ? [proposed.text] : []),
            ...(node.tier === "OPEN_Q" ? [] : [node.statement])
          ]);
        if (node.clauseId) {
          const shared = sources.filter((s) => s.node.clauseId === node.clauseId);
          const texts = unique(shared.map((s) => proposedFor(s.grill, s.node)?.text ?? s.node.statement));
          if (shared[0]?.ref === ref && (texts.length > 1 || unique(shared.map((s) => s.node.statement)).length > 1))
            addCard(
              shared.map((s) => s.ref),
              "同一生效条款有多份提议：" + node.clauseId,
              texts
            );
        }
      }
      for (const card of cards) {
        for (const option of card.options) {
          const fresh = out.conflicts.find(
            (c) =>
              c.memberIds.some((m, i) => card.anchors.includes(["grill", run.id, m, c.nodeIds[i]].join(":"))) &&
              c.options.includes(option.text)
          );
          const tradeOffs =
            fresh?.optionTradeOffs?.[fresh.options.indexOf(option.text)] ??
            run.cards
              .filter((c) => c.anchors.some((a) => card.anchors.includes(a)))
              .flatMap((c) => c.options)
              .find((o) => o.text === option.text)?.tradeOffs;
          if (tradeOffs) option.tradeOffs = tradeOffs;
        }
        const relevant = sources.filter((s) => card.anchors.includes(s.ref));
        card.anchors = unique([
          ...card.anchors,
          ...relevant.flatMap((s) => [...(s.node.anchors ?? []), ...(proposedFor(s.grill, s.node)?.anchors ?? [])])
        ]);
      }
      run.rounds.push({
        number: run.currentRound,
        facts: out.facts,
        replies: out.suggestions,
        conflicts: cards.map((c) => ({ question: c.question, anchors: c.anchors })),
        tokens: out.tokens
      });
      const reduced = run.currentRound > 1 && cards.length < run.cards.length;
      run.cards = cards;
      if (
        !stop &&
        cards.length &&
        (run.facts.length > oldFacts || reduced) &&
        run.currentRound < run.maxRounds &&
        run.tokensUsed < run.tokenBudget
      )
        return;
      snapshotClauses(run, this.store.clauses(), [...proposals.values()]);
      if (cards.length) run.status = "AWAITING_DECISIONS";
      else setHash(run);
    });
  }
  async decide(
    who: string,
    runId: string,
    cardId: string,
    input: unknown,
    check: (
      statement: string,
      rationale: string,
      context: string
    ) => Promise<{
      passed: boolean;
      notes: string;
    }>
  ) {
    const b = object(input),
      rationale = string(b.rationale, "决策依据");
    const before = this.get(who, runId);
    status(before, "AWAITING_DECISIONS");
    const card = before.cards.find((c) => c.id === cardId);
    if (!card) throw notFound("决策卡不存在");
    const isTiebreaker = card.status === "MICRO_SYNC_RECOMMENDED" && who === before.sponsorMemberId;
    if (card.approverMemberId !== who && !isTiebreaker) throw forbidden("此卡需由本领域 DRI 裁决");
    if (card.status !== "OPEN" && card.status !== "MICRO_SYNC_RECOMMENDED")
      throw invalidState("此卡已进入共签或已解决");
    if (Boolean(b.optionId) === Boolean(b.customText)) throw badRequest("选择一个预设方案或提交方案 D");
    const choice = b.customText ? string(b.customText, "方案 D") : card.options.find((o) => o.id === b.optionId)?.text;
    if (!choice) throw badRequest("选项无效");
    if (b.customText) {
      const context = JSON.stringify({
        question: card.question,
        options: card.options,
        boundaries: sourceNodes(before)
          .filter((s) => card.anchors.includes(s.ref))
          .map((s) => ({ ref: s.ref, tier: s.node.tier, statement: s.node.statement })),
        facts: card.anchors
      });
      const result = await check(choice, rationale, context);
      if (!result.passed) throw badRequest("方案 D 需进一步澄清", result.notes);
    }
    return this.change(who, runId, "decision.selected", (run) => {
      if (run.revision !== before.revision) throw revisionConflict("决策已有更新，请重新审阅");
      const c = run.cards.find((v) => v.id === cardId)!;
      c.selectedText = choice;
      c.rationale = rationale;
      c.confirmations = [who];
      c.status = [c.approverMemberId, ...c.cosignerMemberIds].every((m) => c.confirmations.includes(m))
        ? "RESOLVED"
        : "AWAITING_COSIGN";
      if (run.cards.every((v) => v.status === "RESOLVED")) applyDecisions(run);
    });
  }
  cosign(who: string, runId: string, cardId: string, input: unknown) {
    const b = object(input);
    if (typeof b.accept !== "boolean") throw badRequest("请确认是否接受");
    return this.change(who, runId, "decision.cosign", (run) => {
      status(run, "AWAITING_DECISIONS");
      const c = run.cards.find((v) => v.id === cardId);
      if (!c || c.status !== "AWAITING_COSIGN") throw invalidState("此卡当前不可共签");
      if (![c.approverMemberId, ...c.cosignerMemberIds].includes(who) || c.confirmations.includes(who))
        throw forbidden("需要尚未确认的影响方共签");
      if (b.accept) {
        c.confirmations.push(who);
        if ([c.approverMemberId, ...c.cosignerMemberIds].every((m) => c.confirmations.includes(m)))
          c.status = "RESOLVED";
        if (run.cards.every((v) => v.status === "RESOLVED")) applyDecisions(run);
      } else {
        const reason = string(b.reason, "异议理由");
        c.rationale = reason;
        c.bounceCount++;
        c.confirmations = [];
        c.status = c.bounceCount >= 2 ? "MICRO_SYNC_RECOMMENDED" : "OPEN";
        if (c.bounceCount >= 2)
          c.brief = [
            c.question,
            ...sourceNodes(run)
              .filter((s) => c.anchors.includes(s.ref))
              .map((s) => s.node.statement),
            "上次方案：" + c.selectedText,
            "异议：" + reason,
            ...run.facts
          ].join("\n");
        c.selectedText = null;
      }
    });
  }
  contract(who: string, runId: string, input: unknown, valid: (a: string) => boolean) {
    const b = object(input);
    const c: VNextContract = {
      id: id(b.id),
      title: string(b.title, "契约标题"),
      providerMemberId: id(b.providerMemberId),
      consumerMemberIds: strings(b.consumerMemberIds, "消费方"),
      signature: string(b.signature, "接口签名"),
      errors: strings(b.errors ?? [], "错误"),
      examples: strings(b.examples, "样例"),
      verificationCommands: strings(b.verificationCommands, "验证命令"),
      anchors: strings(b.anchors, "事实锚点")
    };
    if (c.providerMemberId !== who) throw forbidden("契约由提供方提交");
    if (
      !c.consumerMemberIds.length ||
      c.consumerMemberIds.includes(who) ||
      !c.examples.length ||
      !c.verificationCommands.length ||
      !c.anchors.length ||
      !c.anchors.every(valid)
    )
      throw badRequest("契约需要消费方、样例、验证命令和有效事实锚点");
    return this.change(who, runId, "contract.proposed", (run) => {
      status(run, "GRILLING", "AWAITING_SIGNOFF");
      if (c.consumerMemberIds.some((m) => !memberIds(run).includes(m))) throw badRequest("消费方须在本 Run 内");
      const prev = run.contracts.find((item) => item.id === c.id);
      if (prev && prev.providerMemberId !== who) throw forbidden("仅契约提供方可修改");
      run.contracts = run.contracts.filter((item) => item.id !== c.id).concat(c);
      if (run.status === "AWAITING_SIGNOFF") setHash(run);
    });
  }
  sign(who: string, runId: string, input: unknown) {
    const b = object(input);
    return this.store.tx(() => {
      const run = this.get(who, runId);
      if (run.signatures.includes(who) && run.canonicalHash === b.hash) return run;
      status(run, "AWAITING_SIGNOFF");
      if (typeof b.hash !== "string" || b.hash !== run.canonicalHash)
        throw revisionConflict("签收摘要过期，请查看当前原文");
      run.signatures.push(who);
      if (run.signatures.length === run.participants.length) this.freeze(run);
      return this.store.save(run, who, "spec.signed");
    });
  }
  reject(who: string, runId: string, input: unknown) {
    const b = object(input),
      reason = string(b.reason, "异议理由");
    const proposed = b.proposedText ? string(b.proposedText, "建议条款") : null;
    return this.change(who, runId, "spec.rejected", (run) => {
      status(run, "AWAITING_SIGNOFF");
      if (typeof b.hash !== "string" || b.hash !== run.canonicalHash)
        throw revisionConflict("签收摘要过期，请查看当前原文");
      const clause = run.clauses.find((c) => c.clauseId === b.clauseId);
      if (!clause) throw notFound("签收异议所指条款不存在");
      const prior = rulingFor(run, clause);
      const question = "签收异议 · " + clause.clauseId + "\n" + reason;
      const sources = prior?.anchors ?? clause.anchors;
      const options = unique([
        clause.canonicalText,
        ...(proposed ? [proposed] : []),
        ...(prior?.options.map((o) => o.text) ?? [])
      ]);
      const replacement = cardFor(
        run,
        sources.filter((a) => a.startsWith("grill:")),
        question,
        options
      );
      replacement.anchors = unique([...replacement.anchors, ...sources]);
      replacement.cosignerMemberIds = unique(
        [...replacement.cosignerMemberIds, who].filter((m) => m !== replacement.approverMemberId)
      );
      if (prior) {
        replacement.id = prior.id;
        replacement.bounceCount = prior.bounceCount + 1;
        run.cards.splice(run.cards.indexOf(prior), 1, replacement);
      } else run.cards.push(replacement);
      if (replacement.bounceCount >= 2) {
        replacement.status = "MICRO_SYNC_RECOMMENDED";
        replacement.brief = [question, ...options, ...replacement.anchors].join("\n");
      }
      run.objections.push({
        memberId: who,
        clauseId: clause.clauseId,
        hash: b.hash,
        reason,
        proposedText: proposed,
        at: now()
      });
      run.canonicalHash = null;
      run.signatures = [];
      run.status = "AWAITING_DECISIONS";
    });
  }
  private freeze(run: VNextRun) {
    const all = this.store.list();
    const resources = (r: VNextRun) => [
      ...r.resourceKeys,
      ...r.contracts.map((c) => "contract:" + c.id),
      ...r.clauses.map((c) => "clause:" + c.clauseId)
    ];
    const mine = resources(run);
    const overlaps = (a: string, b: string) =>
      a === b || a.startsWith(b.replace(/\/$/, "") + "/") || b.startsWith(a.replace(/\/$/, "") + "/");
    run.blockers = unique([
      ...run.dependsOnRunIds.filter((d) => all.find((r) => r.id === d)?.status !== "COMPLETED"),
      ...all
        .filter(
          (r) =>
            r.id !== run.id &&
            r.status === "FROZEN_EXECUTING" &&
            resources(r).some((k) => mine.some((v) => overlaps(k, v)))
        )
        .map((r) => r.id)
    ]);
    const current = this.store.clauses();
    for (const c of run.clauses)
      if ((current.find((v) => v.clauseId === c.clauseId)?.revision ?? 0) !== c.baseRevision)
        run.blockers.push("revision:" + c.clauseId);
    if (run.blockers.length) {
      run.status = "OVERLAP_BLOCKED";
      return;
    }
    const time = now();
    for (const c of run.clauses) {
      const card = rulingFor(run, c);
      const adr: VNextADR = {
        id: "ADR-" + randomUUID(),
        runId: run.id,
        clauseId: c.clauseId,
        revision: c.revision,
        decision: c.canonicalText,
        supersedes: c.lastDecisionId,
        sourceCardId: card?.id ?? null,
        rationale: card?.rationale ?? run.objective,
        rejectedAlternatives:
          card?.options
            .filter((o) => o.text !== card.selectedText)
            .map((o) => (o.tradeOffs ? o.text + " · " + o.tradeOffs : o.text)) ?? [],
        anchors: c.anchors,
        decidedByMemberIds: [...run.signatures],
        createdAt: time
      };
      c.lastDecisionId = adr.id;
      this.store.publish(c, adr);
    }
    run.status = "FROZEN_EXECUTING";
    run.frozenAt = time;
  }
  retry(who: string, id: string, rebase: boolean) {
    return this.change(who, id, "freeze.retry", (r) => {
      sponsor(r, who);
      status(r, "OVERLAP_BLOCKED");
      if (!rebase) {
        this.freeze(r);
        return;
      }
      const effective = this.store.clauses();
      for (const c of r.clauses) {
        const previous = effective.find((x) => x.clauseId === c.clauseId);
        c.baseRevision = previous?.revision ?? 0;
        c.revision = c.baseRevision + 1;
        c.lastDecisionId = previous?.lastDecisionId ?? null;
      }
      r.blockers = [];
      setHash(r);
    });
  }
  private followup(run: VNextRun, who: string, summary: string, append: boolean) {
    let child = append
      ? this.store.list().find((r) => r.parentRunId === run.id && r.status === "GRILLING" && !r.grills.length)
      : undefined;
    if (!child) {
      child = this.create(run.sponsorMemberId, {
        title: (run.title + " · 后续").slice(0, 160),
        objective: summary,
        participants: run.participants
      });
      child.parentRunId = run.id;
    } else child.objective += "\n" + summary;
    this.store.save(child, who, "followup.context");
    return child.id;
  }
  signal(who: string, id: string, input: unknown) {
    const b = object(input),
      summary = string(b.summary, "发现"),
      kind = b.kind;
    if (kind !== "FLAG_FOLLOWUP" && kind !== "FATAL_BLOCKER") throw badRequest("信号类型无效");
    return this.change(who, id, "execution.signal", (run) => {
      status(run, "FROZEN_EXECUTING");
      run.signals.push({
        kind,
        summary,
        memberId: who,
        childRunId: kind === "FLAG_FOLLOWUP" ? this.followup(run, who, summary, true) : null
      });
    });
  }
  close(who: string, id: string, reason: string | null) {
    return this.store.tx(() => {
      const run = this.change(who, id, reason ? "aborted" : "completed", (r) => {
        sponsor(r, who);
        status(r, "FROZEN_EXECUTING");
        if (reason) {
          const fatal = r.signals.find((s) => s.kind === "FATAL_BLOCKER");
          if (!fatal) throw invalidState("中止并重对齐需要致命阻塞记录");
          fatal.childRunId = this.followup(r, who, fatal.summary + "\n" + reason, false);
        }
        r.status = reason ? "ABORTED" : "COMPLETED";
        r.completedAt = now();
      });
      for (const waiting of this.store
        .list()
        .filter((r) => r.status === "OVERLAP_BLOCKED" && r.blockers.includes(id))) {
        this.freeze(waiting);
        this.store.save(waiting, who, "freeze.rechecked");
      }
      return run;
    });
  }
}
