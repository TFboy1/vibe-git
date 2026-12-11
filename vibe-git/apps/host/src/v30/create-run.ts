import { v30 as V } from "@vibe-git/protocol";
import { Type as T, type Static } from "@sinclair/typebox";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { authorize, policy } from "./rbac.js";
import { now, uid, type Repository } from "./repository.js";
export function defaultRunParticipants(repo: Repository, spaceId: string) {
  return repo.activeMembers(spaceId).map(member => member.id);
}
export const runInput = V.object({
  title: V.str,
  objective: V.str,
  participantMemberIds: V.ids,
  parentRunId: T.Optional(V.str),
  dependsOnRunIds: T.Optional(V.ids),
  negotiationConfig: T.Intersect([
    T.Partial(V.NegotiationConfig),
    T.Object({ tokenBudget: V.NegotiationConfig.properties.tokenBudget })
  ])
});
export function createRun(repo: Repository, member: V.Member, b: Static<typeof runInput>) {
  const s = member.spaceId;
  if (
    b.negotiationConfig.hardOfflineTimeoutSec !== undefined &&
    b.negotiationConfig.hardOfflineTimeoutSec <= (b.negotiationConfig.softOfflineTimeoutSec ?? 900)
  )
    throw badRequest("硬超时必须晚于软超时");
  for (const id of [member.id, ...b.participantMemberIds]) repo.activeMember(s, id);
  for (const id of [...(b.dependsOnRunIds ?? []), ...(b.parentRunId ? [b.parentRunId] : [])])
    repo.get("runs", s, id);
  const run: V.Run = {
    ...b,
    id: uid(),
    spaceId: s,
    sponsorMemberId: member.id,
    participantMemberIds: [...new Set([member.id, ...b.participantMemberIds])],
    dependsOnRunIds: b.dependsOnRunIds ?? [],
    status: "GRILLING",
    negotiationConfig: { maxRounds: 3, timeBudgetMs: 300000, softOfflineTimeoutSec: 900, ...b.negotiationConfig },
    budget: { usedTokens: 0, warned: false },
    rounds: [],
    currentRound: 0,
    specSnapshotRevision: 0,
    createdAt: now()
  };
  return repo.atomic(() => {
    repo.put("runs", s, run.id, run);
    repo.event(s, run.id, "run.created", run.id);
    return run;
  });
}

export const runPatch = T.Object({
  title: T.Optional(V.str), objective: T.Optional(V.str), participantMemberIds: T.Optional(V.ids)
}, { minProperties: 1, additionalProperties: false });
export const cancelInput = V.object({ reason: T.Optional(V.str) });

export function managedRun(repo: Repository, member: V.Member, id: string, cancel = false) {
  const run = repo.get("runs", member.spaceId, id);
  authorize(repo, member, cancel ? "POST" : "PATCH", cancel ? "/runs/:runId/cancel" : "/runs/:runId", {});
  if (run.sponsorMemberId !== member.id && policy(repo, member.spaceId).roles[member.id] !== "space_admin")
    throw forbidden("仅议题发起人或空间管理员可管理此议题");
  if (["COMPLETED", "ABORTED"].includes(run.status) || (cancel && run.status === "FROZEN_EXECUTING"))
    throw invalidState("当前议题状态无法执行此操作");
  return run;
}

export function updateRun(repo: Repository, member: V.Member, id: string, patch: Static<typeof runPatch>) {
  return repo.atomic(() => {
    const run = managedRun(repo, member, id);
    if (run.status !== "GRILLING" && (patch.objective !== undefined || patch.participantMemberIds !== undefined))
      throw invalidState("只能在梳理边界阶段修改目标和参与人");
    if (patch.title !== undefined) run.title = patch.title.trim();
    if (patch.objective !== undefined) run.objective = patch.objective.trim();
    const before = run.participantMemberIds;
    if (patch.participantMemberIds) {
      for (const id of patch.participantMemberIds) if (!before.includes(id)) repo.activeMember(run.spaceId, id);
      const frozen = repo.list("grills", run.id).map(t => t.ownerMemberId);
      run.participantMemberIds = [...new Set([run.sponsorMemberId, ...patch.participantMemberIds, ...frozen])];
    }
    repo.put("runs", run.spaceId, run.id, run);
    repo.event(run.spaceId, run.id, patch.participantMemberIds ? "run.participants_updated" : "run.updated", run.id);
    for (const id of run.participantMemberIds) if (!before.includes(id)) repo.event(run.spaceId, run.id, "run.participant_added", id);
    return run;
  });
}
