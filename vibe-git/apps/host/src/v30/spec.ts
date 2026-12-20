import { v30 as V } from "@vibe-git/protocol";
import { invalidState, forbidden, revisionConflict } from "../domain/errors.js";
import { type Repository, hash, now } from "./repository.js";
import { overlaps, unlock } from "./guardrails.js";
import { requireAnchor } from "./docs-index.js";

export interface Origin {
  tree: V.GrillTree;
  node: V.BoundaryNode;
}
export const keyOf = (a: V.FactAnchor) => JSON.stringify(a, Object.keys(a).sort());
export const grillAnchor = ({ tree, node }: Origin): V.FactAnchor => ({
  kind: "grill",
  grillTreeId: tree.id,
  nodeId: node.id
});
export function origins(repo: Repository, run: V.Run) {
  return repo.list("grills", run.id).flatMap((tree) => tree.nodes.map((node) => ({ tree, node })));
}
export const assertAnchor = requireAnchor;
export function checkEvidence(repo: Repository, run: V.Run, anchors: V.FactAnchor[]) {
  for (const anchor of anchors) requireAnchor(repo, run, anchor);
}
export function checkProxyReply(repo: Repository, run: V.Run, origin: Origin, targetMemberId: string,
  action: string, policy: string, reply: {kind:string;statement:string;anchors:V.FactAnchor[]}) {
  checkEvidence(repo,run,reply.anchors);
  if (reply.kind === "propose_override" && (policy !== "PROPOSED_OVERRIDE" || targetMemberId !== origin.tree.ownerMemberId))
    throw invalidState("当前授权不允许提出红线备选");
  if (reply.kind === "concede" && (action === "query" || origin.node.tier === "HARD" ||
      targetMemberId !== origin.tree.ownerMemberId || ["ASK_HUMAN","FACT_ONLY","PROPOSED_OVERRIDE"].includes(policy)))
    throw invalidState("禁止越权让步或修改 HARD");
  if (reply.kind === "fact" && (!reply.anchors.length || (origin.node.tier !== "OPEN_Q" && reply.statement !== origin.node.statement)))
    throw invalidState("事实答复不得改写冻结边界");
}
export function statements(repo: Repository, run: V.Run) {
  const messages = repo.list("messages", run.id).reverse();
  return origins(repo, run).map((origin) => {
    const anchor = grillAnchor(origin);
    const reply = messages.find(
      (m) =>
        ["HUMAN_REPLY", "CONCESSION_PROPOSAL", "QUERY_RESPONSE"].includes(m.kind) &&
        m.anchors[0] &&
        keyOf(m.anchors[0]) === keyOf(anchor)
    );
    return { ...origin, text: reply?.body ?? origin.node.statement, answered: !!reply };
  });
}

interface Snapshot {
  clauses: V.DraftClause[];
  deltaClauseIds: string[];
  contracts: V.InterfaceContractV30[];
  tasks: V.WorkstreamTask[];
  specHash: string;
}
function compile(repo: Repository, run: V.Run): Snapshot {
  const active = repo.list("clauses", run.spaceId).filter((c) => c.status === "ACTIVE");
  const clauses = new Map<string, V.DraftClause>(
    active.map((c) => [
      c.clauseId,
      {
        clauseId: c.clauseId,
        moduleId: c.moduleId,
        title: c.title,
        canonicalText: c.canonicalText,
        baseRevision: c.revision,
        ownerMemberIds: c.ownerMemberIds,
        evidenceAnchors: [{ kind: "clause", clauseId: c.clauseId, revision: c.revision }]
      }
    ])
  );
  const cards = repo.list("cards", run.id),
    nodes = statements(repo, run),
    messages = repo.list("messages", run.id),
    deltaClauseIds = [...new Set(nodes.map((x) => x.node.clauseId))];
  for (const id of deltaClauseIds) {
    const group = nodes.filter((x) => x.node.clauseId === id),
      first = group[0]!,
      card = cards.find((c) => c.clauseId === id);
    if (card && !card.selectedOutcome) throw invalidState("仍有未裁决决策卡");
    const evidence = [
      ...group.flatMap((o) => [grillAnchor(o), ...o.node.supportingAnchors]),
      ...(card?.evidenceAnchors ?? []),
      ...messages.filter((m) => m.subject === id).flatMap((m) => m.anchors)
    ];
    clauses.set(id, {
      clauseId: id,
      moduleId: first.node.moduleId,
      title: card?.title ?? id,
      canonicalText: card?.selectedOutcome?.finalStatement ?? first.text,
      baseRevision: clauses.get(id)?.baseRevision ?? 0,
      ownerMemberIds: [...new Set(group.map((x) => x.tree.ownerMemberId))],
      evidenceAnchors: [...new Map(evidence.map((a) => [keyOf(a), a])).values()]
    });
  }
  const data = {
    clauses: [...clauses.values()],
    deltaClauseIds,
    contracts: repo.list("contracts", run.id),
    tasks: repo.list("tasks", run.id)
  };
  return { ...data, specHash: hash(JSON.stringify(data)) };
}
function snapshot(repo: Repository, run: V.Run): Snapshot {
  const row = repo.db.prepare("SELECT data FROM v30_snapshots WHERE runId=?").get(run.id);
  if (!row) throw invalidState("尚未生成签收稿");
  return JSON.parse(String(row.data));
}
export function publishSpec(repo: Repository, run: V.Run) {
  if (repo.get("runs", run.spaceId, run.id).frozenAt) throw invalidState("冻结规范不可修改");
  const data = compile(repo, run);
  repo.db
    .prepare("INSERT INTO v30_snapshots VALUES(?,?) ON CONFLICT(runId) DO UPDATE SET data=excluded.data")
    .run(run.id, JSON.stringify(data));
  run.status = "AWAITING_SIGNOFF";
  run.specSnapshotRevision++;
  repo.put("runs", run.spaceId, run.id, run);
  repo.event(run.spaceId, run.id, "spec.published", run.id);
}
export function specView(repo: Repository, run: V.Run, member: V.Member): V.ZeroTranslationSpecView {
  const { clauses, deltaClauseIds, specHash, contracts, tasks } = snapshot(repo, run);
  const give = contracts.filter((c) => c.providerMemberId === member.id),
    get = contracts.filter((c) => c.consumerMemberIds.includes(member.id));
  const mine = tasks.filter((t) => t.assigneeMemberId === member.id);
  const relevant = new Set([...give, ...get, ...mine].flatMap((t) => t.clauseIds));
  const concessions: V.ZeroTranslationSpecView["concessions"] = [];
  for (const origin of origins(repo, run).filter((o) => o.tree.ownerMemberId === member.id)) {
    const clause = clauses.find((c) => c.clauseId === origin.node.clauseId)!;
    if (clause.canonicalText !== origin.node.statement)
      concessions.push({
        clauseId: clause.clauseId,
        originalText: origin.node.statement,
        canonicalText: clause.canonicalText,
        tier: origin.node.tier,
        anchor: grillAnchor(origin),
        evidence: clause.evidenceAnchors
      });
  }
  for (const c of clauses)
    if (member.ownedModuleIds.includes(c.moduleId) || c.ownerMemberIds.includes(member.id)) relevant.add(c.clauseId);
  return {
    runId: run.id,
    clauses,
    deltaClauseIds,
    specHash,
    relevantClauseIds: [...relevant],
    concessions,
    give,
    get,
    tasks: mine,
    requiredMemberIds: V.effectiveSigners(run),
    signoffs: repo.list("signoffs", run.id).filter((s) => s.specHash === specHash)
  };
}
export function sign(repo: Repository, run: V.Run, member: V.Member, digest: string) {
  if (!V.effectiveSigners(run).includes(member.id)) throw forbidden("本轮无需此成员签收");
  if (run.status !== "AWAITING_SIGNOFF" || snapshot(repo, run).specHash !== digest)
    throw invalidState("请重新打开当前签收稿");
  if (repo.find("signoffs",run.id,member.id)?.specHash===digest) return;
  repo.put("signoffs", run.id, member.id, { memberId: member.id, runId: run.id, specHash: digest, signedAt: now() });
  repo.event(run.spaceId, run.id, "member.signed", member.id);
}
export function freeze(repo: Repository, run: V.Run, member: V.Member, automatic = false, specHash?: string) {
  if (run.sponsorMemberId !== member.id) throw forbidden("仅发起人可以冻结 Run");
  if (run.status !== "AWAITING_SIGNOFF" && run.status !== "OVERLAP_BLOCKED") throw invalidState("尚未进入签收");
  const view = specView(repo, run, member);
  if (specHash && specHash !== view.specHash) throw revisionConflict("规范已更新，请核对最新签收稿后再冻结");
  if (view.requiredMemberIds.some((id) => !view.signoffs.some((s) => s.memberId === id)))
    throw invalidState("仍有成员尚未显式签收");
  const pendingDependencies = run.dependsOnRunIds.filter(
    (id) => repo.get("runs", run.spaceId, id).status !== "COMPLETED"
  );
  const warnings = overlaps(repo, run);
  if (pendingDependencies.length || warnings.length) {
    run.overlapWarnings = warnings;
    run.status = "OVERLAP_BLOCKED";
    repo.put("runs", run.spaceId, run.id, run);
    repo.event(run.spaceId, run.id, "run.dependency_blocked", run.id);
    return { status: run.status, run, pendingDependencies, warnings };
  }
  // A concurrent freeze can advance the baseline. Preserve old signatures only against their original digest.
  const current = compile(repo, run);
  const signedIds = new Set(view.clauses.map((c) => c.clauseId));
  const comparable = {
    clauses: current.clauses.filter((c) => signedIds.has(c.clauseId)),
    deltaClauseIds: current.deltaClauseIds,
    contracts: current.contracts,
    tasks: current.tasks
  };
  if (hash(JSON.stringify(comparable)) !== view.specHash) {
    if (!automatic) publishSpec(repo, run);
    return { status: "SIGNOFF_REFRESH_REQUIRED", run };
  }
  const cards = repo.list("cards", run.id),
    nodes = origins(repo, run);
  for (const clause of view.clauses.filter((c) => view.deltaClauseIds.includes(c.clauseId))) {
    const old = repo.find("clauses", run.spaceId, clause.clauseId),
      card = cards.find((c) => c.clauseId === clause.clauseId);
    const n = Number(repo.db.prepare("SELECT count(*) AS n FROM v30_ledger").get()!.n) + 1;
    const id = "ADR-" + String(n).padStart(4, "0"),
      date = now();
    const alternatives =
      card?.options
        .filter((o) => o.id !== card.selectedOutcome?.optionId && o.label !== clause.canonicalText)
        .map((o) => ({ option: o.label, reason: o.tradeOffs })) ?? [];
    for (const { option, reason } of card?.rejectedProposals ?? []) alternatives.push({ option, reason });
    if (card?.customOptionD && card.customOptionD.statement !== clause.canonicalText)
      alternatives.push({ option: card.customOptionD.statement, reason: card.selectedOutcome!.rationale });
    checkEvidence(repo, run, clause.evidenceAnchors);
    repo.put("ledger", run.spaceId, id, {
      id,
      spaceId: run.spaceId,
      runId: run.id,
      ...(card ? { sourceCardId: card.id } : {}),
      domain: card?.domain ?? nodes.find((o) => o.node.clauseId === clause.clauseId)!.node.domain,
      title: clause.title,
      context: card?.summary ?? run.objective,
      decision: clause.canonicalText,
      rejectedAlternatives: alternatives,
      rationale: card?.selectedOutcome?.rationale ?? "参与方已显式签收一致边界",
      decidedByMemberIds: card?.selectedOutcome?.decidedByMemberIds ?? view.requiredMemberIds,
      supersedesDecisionIds: old ? [old.lastDecisionId] : [],
      affectedClauseIds: [clause.clauseId],
      evidenceAnchors: clause.evidenceAnchors,
      revisitCondition: "关联事实或接口契约版本变化时复审",
      createdAt: date
    });
    repo.put("clauses", run.spaceId, clause.clauseId, {
      clauseId: clause.clauseId,
      spaceId: run.spaceId,
      moduleId: clause.moduleId,
      title: clause.title,
      canonicalText: clause.canonicalText,
      status: "ACTIVE",
      revision: clause.baseRevision + 1,
      lastDecisionId: id,
      historyDecisionIds: [...(old?.historyDecisionIds ?? []), id],
      ownerMemberIds: clause.ownerMemberIds,
      updatedAt: date
    });
  }
  run.overlapWarnings = [];
  unlock(repo, run);
  run.status = "FROZEN_EXECUTING";
  run.frozenAt = now();
  repo.put("runs", run.spaceId, run.id, run);
  repo.event(run.spaceId, run.id, "run.frozen", run.id);
  return { status: run.status, run };
}
