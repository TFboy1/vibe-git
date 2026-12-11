import { v30 as V } from "@vibe-git/protocol";
import { Type as T, type Static } from "@sinclair/typebox";
import { badRequest } from "../domain/errors.js";
import { now, uid, type Repository } from "./repository.js";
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
