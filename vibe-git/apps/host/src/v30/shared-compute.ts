import { v30 as V } from "@vibe-git/protocol";
import { isDeepStrictEqual } from "node:util";
import type { HostCompute } from "./compute.js";
import { policy } from "./rbac.js";
import type { Repository } from "./repository.js";

export function isSharedComputeEnabled(repo: Repository, spaceId: string) {
  return repo.find("spaces", "", spaceId)?.sharedComputeEnabled ?? true;
}

export function setSharedComputeEnabled(repo: Repository, spaceId: string, enabled: boolean) {
  return repo.atomic(() => {
    const space = repo.put("spaces", "", spaceId, { ...repo.get("spaces", "", spaceId), sharedComputeEnabled: enabled });
    repo.event(spaceId, null, "space.updated", spaceId);
    return space;
  });
}

function hasVaultKey(repo: Repository, id: string) {
  return !!repo.db.prepare("SELECT 1 FROM v30_vault WHERE memberId=?").get(id);
}

function* hostSpecs(repo: Repository, owner: V.Member, memberId: string) {
  for (const spec of [owner.computeBackend.primary, owner.computeBackend.fallback]) {
    if (spec && V.canRunOnHost(spec) &&
        (V.isHostCodex(spec) || (spec.credentialVaultRef === owner.id && hasVaultKey(repo, owner.id))))
      yield { ownerId: owner.id, spec, shared: owner.id !== memberId };
  }
}

function* candidates(repo: Repository, spaceId: string, memberId: string, run?: V.Run, captainsOnly = false) {
  const member = repo.find("members", spaceId, memberId);
  if (!member || member.removedAt || (run && (run.spaceId !== spaceId || !run.participantMemberIds.includes(memberId)))) return;
  if (!captainsOnly) yield* hostSpecs(repo, member, memberId);
  if (!isSharedComputeEnabled(repo, spaceId)) return;
  // A Runner owner with a saved BYOK and automatic fallback disabled chose manual takeover.
  const { computeBackend } = member;
  if (computeBackend.primary.kind !== "api_key" && !V.isHostCodex(computeBackend.primary) &&
      !computeBackend.fallback && hasVaultKey(repo, member.id)) return;
  const roles = policy(repo, spaceId).roles;
  const admins = Object.keys(roles).filter(id => roles[id] === "space_admin");
  for (const id of new Set([run?.sponsorMemberId, ...admins])) {
    if (id && id !== memberId && roles[id]) yield* hostSpecs(repo, repo.activeMember(spaceId, id), memberId);
  }
}

export function hasSharedComputeCandidate(repo: Repository, spaceId: string, memberId: string, run?: V.Run,
  selected?: { ownerId: string; spec: V.ComputeBackendSpec }) {
  for (const candidate of candidates(repo, spaceId, memberId, run, true)) {
    if (!selected || (candidate.ownerId === selected.ownerId && isDeepStrictEqual(candidate.spec, selected.spec))) return true;
  }
  return false;
}

export async function resolveSharedCompute(repo: Repository, adapter: HostCompute, spaceId: string, memberId: string, run?: V.Run) {
  for (const source of candidates(repo, spaceId, memberId, run)) {
    if (V.isHostCodex(source.spec) && (await adapter.codex.status(source.ownerId)).status !== "available") continue;
    return source;
  }
}
