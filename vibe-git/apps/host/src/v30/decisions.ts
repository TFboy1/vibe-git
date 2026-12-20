import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { fingerprint, now, uid, type Repository } from "./repository.js";
import { checkEvidence, grillAnchor, keyOf, publishSpec, statements } from "./spec.js";
import { type HostCompute } from "./compute.js";

export const requiredVoters = (c: V.DecisionCard) => [...new Set([...c.approverMemberIds, ...c.cosignerMemberIds])];
export function decisionRevision(card: V.DecisionCard) {
  const outcome = card.selectedOutcome;
  // The proposal and its author stay fixed while independent cosignatures arrive.
  if (card.status !== "AWAITING_COSIGN" || !outcome) return fingerprint(card);
  return fingerprint({ ...card, selectedOutcome: { ...outcome, decidedByMemberIds: outcome.decidedByMemberIds.slice(0, 1) } });
}
export function decisionRoute(
  category: V.DecisionCard["category"],
  run: V.Run,
  members: V.Member[],
  moduleId: string,
  impacted: string[],
  contracts: V.InterfaceContractV30[]
) {
  const voters = (ids: string[]) => [
    ...new Set(ids.filter((id) => !run.excludedMemberIds?.includes(id)).map((id) => run.actingDris?.[id] ?? id))
  ];
  const role = (r: V.DomainRole) => members.filter((m) => m.roles.includes(r)).map((m) => m.id);
  const owners = members.filter((m) => m.ownedModuleIds.includes(moduleId)).map((m) => m.id);
  let approvers: string[] = [],
    cosigners: string[] = [];
  const tieBreakerMemberId =
    (category === "module" || category === "contract" ? role("lead")[0] : null) ?? run.sponsorMemberId;
  switch (category) {
    case "scope":
      approvers = role("pm").slice(0, 1);
      cosigners = impacted;
      break;
    case "experience":
      approvers = role("design").slice(0, 1);
      cosigners = [...role("pm").slice(0, 1), ...role("frontend").slice(0, 1)];
      break;
    case "module":
      approvers = (owners.length ? owners : impacted).slice(0, 1);
      break;
    case "contract":
      cosigners = contracts.flatMap((c) => [c.providerMemberId, ...c.consumerMemberIds]);
      break;
    case "tradeoff":
      approvers = impacted;
      cosigners = impacted;
      break;
  }
  if (category !== "contract" && !approvers.length) approvers = [tieBreakerMemberId];
  return {
    approverMemberIds: voters(approvers),
    cosignerMemberIds: voters(cosigners.filter((id) => category === "tradeoff" || !approvers.includes(id))),
    tieBreakerMemberId: run.actingDris?.[tieBreakerMemberId] ?? tieBreakerMemberId
  };
}
export function escalate(repo: Repository, run: V.Run, reason?: V.CircuitBreaker) {
  const nodes = statements(repo, run);
  const members = repo.list("members", run.spaceId).filter((m) => run.participantMemberIds.includes(m.id));
  const messages = repo.list("messages", run.id);
  for (const id of new Set(nodes.map((o) => o.node.clauseId))) {
    const group = nodes.filter((o) => o.node.clauseId === id),
      first = group[0]!,
      domain = first.node.domain,
      moduleId = first.node.moduleId;
    const contracts = repo.list("contracts", run.id).filter((c) => c.clauseIds.includes(id));
    const texts = [...new Set(group.map((o) => o.text))];
    const pending = messages.filter(
      (m) =>
        ["CHALLENGE", "ASK_HUMAN"].includes(m.kind) &&
        group.some((o) =>
          m.anchors.some((a) => a.kind === "grill" && a.grillTreeId === o.tree.id && a.nodeId === o.node.id)
        ) &&
        !messages.some((reply) => reply.inReplyToId === m.id)
    );
    if (
      texts.length === 1 &&
      !group.some((o) => o.node.tier === "OPEN_Q" && !o.answered) &&
      !pending.length &&
      !contracts.length &&
      reason !== "TOKEN_BUDGET" &&
      reason !== "TIME_BUDGET"
    )
      continue;
    const domains = new Set(group.map((o) => o.node.domain));
    const category = contracts.length
      ? "contract"
      : domains.has("design") && !domains.has("backend")
        ? "experience"
        : domains.size > 1
          ? "tradeoff"
          : domain === "pm"
            ? "scope"
            : domain === "design"
              ? "experience"
              : "module";
    const impacted = [
      ...new Set([
        ...group.map((o) => o.tree.ownerMemberId),
        ...members.filter((m) => m.ownedModuleIds.includes(moduleId)).map((m) => m.id),
        ...contracts.flatMap((c) => [c.providerMemberId, ...c.consumerMemberIds])
      ])
    ];
    const old = repo.find("clauses", run.spaceId, id);
    const proposed = pending
      .filter((m) => m.kind === "CHALLENGE" && m.fromActor.type === "member_agent")
      .map((m) => m.body);
    const candidates = [
      ...new Set([
        ...texts.filter((t) => !group.some((o) => o.text === t && o.node.tier === "OPEN_Q" && !o.answered)),
        ...proposed,
        ...(old ? [old.canonicalText] : [])
      ])
    ];
    const options = candidates.slice(0, 3).map((label, i) => ({
      id: ["A", "B", "C"][i]!,
      label,
      tradeOffs: "采纳该边界，涉及 " + impacted.length + " 位成员及 " + contracts.length + " 份接口契约"
    }));
    const fallback = [
      ["本轮将 " + id + " 排除在交付范围外", "本轮 0 项新增承诺，依赖方须移除对应任务"],
      ["在 " + id + " 的验收边界确认前暂停关联交付", "暂停 1 项条款，保持其他条款排期"]
    ];
    for (const [label, cost] of fallback)
      if (options.length < 3 && !options.some((o) => o.label === label))
        options.push({ id: ["A", "B", "C"][options.length]!, label: label!, tradeOffs: cost! });
    const card: V.DecisionCard = {
      id: uid(),
      runId: run.id,
      domain,
      category,
      clauseId: id,
      moduleId,
      title: id,
      summary: [...texts, ...pending.map((m) => m.body), ...(reason ? [reason] : [])].join("\n"),
      impactScope: { memberIds: impacted, moduleIds: [moduleId], contractIds: contracts.map((c) => c.id) },
      evidenceAnchors: [
        ...new Map(
          [
            ...group.flatMap((o) => [grillAnchor(o), ...o.node.supportingAnchors]),
            ...messages.filter((m) => m.subject === id).flatMap((m) => m.anchors),
            ...contracts.flatMap((c) => c.evidenceAnchors)
          ].map((a) => [keyOf(a), a])
        ).values()
      ],
      ...decisionRoute(category, run, members, moduleId, impacted, contracts),
      options,
      recommendedOptionId: options[0]!.id,
      asyncBounceCount: 0,
      status: "OPEN"
    };
    checkEvidence(repo, run, card.evidenceAnchors);
    repo.put("cards", run.id, card.id, card);
    repo.event(run.spaceId, run.id, "card.opened", card.id);
  }
  if (!repo.list("cards", run.id).length) publishSpec(repo, run);
  else {
    run.status = "AWAITING_DECISIONS";
    repo.put("runs", run.spaceId, run.id, run);
  }
}
function save(repo: Repository, run: V.Run, card: V.DecisionCard, kind: string) {
  if (repo.get("runs", run.spaceId, run.id).status !== "AWAITING_DECISIONS") throw invalidState("Run 已关闭决策");
  checkEvidence(repo, run, card.evidenceAnchors);
  repo.put("cards", run.id, card.id, card);
  repo.event(run.spaceId, run.id, kind, card.id);
  if (card.status === "RESOLVED" && repo.list("cards", run.id).every((c) => c.status === "RESOLVED"))
    publishSpec(repo, run);
  return card;
}
function authorize(run: V.Run, card: V.DecisionCard, id: string) {
  if (run.status !== "AWAITING_DECISIONS" || card.status === "RESOLVED") throw invalidState("决策卡已锁定");
  if (!requiredVoters(card).includes(id) && !(card.asyncBounceCount >= 2 && card.tieBreakerMemberId === id))
    throw forbidden("当前成员不在此卡裁决范围");
}
export async function proposeD(
  repo: Repository,
  adapter: HostCompute,
  run: V.Run,
  card: V.DecisionCard,
  id: string,
  statement: string,
  rationale: string
) {
  authorize(run, card, id);
  if (
    card.status !== "OPEN" &&
    !(
      card.status === "VALIDATING_CUSTOM_OPTION" &&
      card.customOptionD?.authorMemberId === id &&
      card.customOptionD.checkStatus !== "checking"
    )
  )
    throw invalidState("当前不能提交方案 D");
  const proposal: NonNullable<V.DecisionCard["customOptionD"]> = {
    authorMemberId: id,
    statement,
    rationale,
    ambiguityCheckPassed: false,
    checkStatus: "checking"
  };
  card.status = "VALIDATING_CUSTOM_OPTION";
  card.customOptionD = proposal;
  repo.atomic(() => save(repo, run, card, "card.checking"));
  const schema = V.object({ clear: T.Boolean(), notes: V.str });
  try {
    const result = await adapter.executeTurn(id, {
      turnId: uid(),
      runId: run.id,
      targetActorMemberId: id,
      billingMemberId: id,
      actorRole: "ambiguity_checker",
      systemPrompt:
        "检查方案的边界、受影响方和验收条件。仅在三者均明确时返回 clear=true；notes 给出具体依据或待澄清问题。",
      inputPayload: { statement, rationale, conflict: card.summary },
      outputSchema: schema,
      readOnlyTools: [],
      maxTokens: 700,
      timeoutMs: 30000
    });
    if (!V.conforms(schema, result.structuredOutput)) throw invalidState("防歧义检查未完成，可重新提交");
    proposal.ambiguityCheckPassed = result.structuredOutput.clear;
    proposal.ambiguityNotes = result.structuredOutput.notes;
    proposal.checkStatus = proposal.ambiguityCheckPassed ? "clear" : "ambiguous";
  } catch (e) {
    proposal.checkStatus = "failed";
    repo.atomic(() => save(repo, run, card, "card.check_failed"));
    throw e;
  }
  return repo.atomic(() => save(repo, run, card, "card.preview"));
}
export function decide(
  repo: Repository,
  run: V.Run,
  card: V.DecisionCard,
  id: string,
  action: "preset" | "confirm_d" | "withdraw_d" | "micro_sync" | "agree" | "bounce",
  text?: string,
  rationale?: string
) {
  authorize(run, card, id);
  const voters = requiredVoters(card);
  if (action === "withdraw_d") {
    if (
      card.status !== "VALIDATING_CUSTOM_OPTION" ||
      card.customOptionD?.authorMemberId !== id ||
      card.customOptionD.checkStatus === "checking"
    )
      throw invalidState("仅作者可撤回已检查的草案");
    delete card.customOptionD;
    card.status = "OPEN";
    return save(repo, run, card, "card.draft_withdrawn");
  }
  if (action === "bounce" || action === "agree") {
    if (
      card.status !== "AWAITING_COSIGN" ||
      !card.selectedOutcome ||
      card.selectedOutcome.decidedByMemberIds.includes(id) ||
      !voters.includes(id)
    )
      throw invalidState("无待确认的决议");
    if (action === "agree") card.selectedOutcome.decidedByMemberIds.push(id);
    else {
      if (!rationale?.trim()) throw badRequest("请填写驳回理由");
      (card.rejectedProposals ??= []).push({
        option: card.selectedOutcome.finalStatement,
        reason: rationale,
        memberId: id
      });
      card.asyncBounceCount++;
      delete card.selectedOutcome;
      delete card.customOptionD;
      card.status = card.asyncBounceCount >= 2 ? "MICRO_SYNC_RECOMMENDED" : "OPEN";
      if (card.asyncBounceCount >= 2) {
        const bounds = statements(repo, run)
          .filter((o) => o.node.clauseId === card.clauseId)
          .slice(0, 6);
        card.microSyncBriefMarkdown = [
          "# 《5分钟微对齐简报》",
          "待决问题：" + card.title,
          ...bounds.map((o) => "- " + o.node.tier + " · " + o.node.statement.slice(0, 200)),
          "证据：" +
            card.evidenceAnchors
              .slice(0, 6)
              .map((a) => JSON.stringify(a))
              .join("、"),
          "最新分歧：" + rationale.slice(0, 300),
          "参与人：" + [...new Set([...voters, card.tieBreakerMemberId])].join("、"),
          "请回录最终条款并由其余参与方确认。"
        ].join("\n");
      }
      return save(repo, run, card, "card.bounced");
    }
  } else {
    let finalStatement: string, choice: "preset" | "custom_d" | "micro_sync", optionId: string | undefined;
    if (action === "preset") {
      if (card.status !== "OPEN" || !(card.approverMemberIds.length ? card.approverMemberIds : voters).includes(id))
        throw forbidden("需要领域主责人提出决议");
      const opt = card.options.find((o) => o.id === text);
      if (!opt) throw badRequest("未知选项");
      finalStatement = opt.label;
      optionId = opt.id;
      choice = "preset";
    } else if (action === "confirm_d") {
      const d = card.customOptionD;
      if (
        card.status !== "VALIDATING_CUSTOM_OPTION" ||
        d?.authorMemberId !== id ||
        d.checkStatus !== "clear" ||
        !d.ambiguityCheckPassed
      )
        throw invalidState("请先澄清方案并由本人确认");
      d.checkStatus = "confirmed";
      finalStatement = d.statement;
      rationale = d.rationale;
      choice = "custom_d";
    } else {
      if (card.status !== "MICRO_SYNC_RECOMMENDED" || !text?.trim()) throw invalidState("需要微对齐结论");
      finalStatement = text;
      choice = "micro_sync";
    }
    if (!rationale?.trim()) throw badRequest("需要记录决策理由");
    card.selectedOutcome = {
      choice,
      ...(optionId ? { optionId } : {}),
      finalStatement,
      rationale,
      decidedByMemberIds: [id],
      decidedAt: now()
    };
  }
  card.status = voters.every((v) => card.selectedOutcome!.decidedByMemberIds.includes(v))
    ? "RESOLVED"
    : "AWAITING_COSIGN";
  return save(repo, run, card, card.status === "RESOLVED" ? "card.resolved" : "card.cosign_requested");
}
