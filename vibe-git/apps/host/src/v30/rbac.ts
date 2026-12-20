import { v30 as V } from "@vibe-git/protocol";
import { forbidden, invalidState } from "../domain/errors.js";
import type { Repository } from "./repository.js";

export function policy(repo: Repository, space: string): V.SpaceRbacPolicy {
  const members = repo.activeMembers(space),
    saved = repo.find("rbac", space, space);
  return {
    spaceId: space,
    rbacEnabled: saved?.rbacEnabled ?? false,
    roles: Object.fromEntries(members.map((m, i) => [m.id, saved?.roles[m.id] ?? (i === 0 ? "space_admin" : "member")]))
  };
}
export function admin(repo: Repository, m: V.Member) {
  if (policy(repo, m.spaceId).roles[m.id] !== "space_admin") throw forbidden("需要空间管理员权限");
}
export function updatePolicy(
  repo: Repository,
  actor: V.Member,
  change: { rbacEnabled?: boolean; memberId?: string; role?: V.SpaceRbacRole }
) {
  return repo.atomic(() => {
    admin(repo, actor);
    const p = policy(repo, actor.spaceId);
    const changed = (change.rbacEnabled !== undefined && change.rbacEnabled !== p.rbacEnabled) ||
      (change.memberId && change.role && change.role !== p.roles[change.memberId]);
    if (change.memberId && change.role) {
      repo.activeMember(p.spaceId, change.memberId);
      p.roles[change.memberId] = change.role;
    }
    if (change.rbacEnabled !== undefined) p.rbacEnabled = change.rbacEnabled;
    if (!Object.values(p.roles).includes("space_admin")) throw invalidState("空间必须保留一位管理员");
    repo.put("rbac", p.spaceId, p.spaceId, p);
    if (changed) repo.event(p.spaceId, null, "rbac.updated", actor.id);
    return p;
  });
}
export function authorize(repo: Repository, m: V.Member, method: string, path: string, body: unknown) {
  const p = policy(repo, m.spaceId),
    role = p.roles[m.id];
  if (!role) throw forbidden("成员已移出空间");
  if (!p.rbacEnabled || role === "space_admin" || method === "GET" || method === "HEAD") return;
  // The assistant authenticates here and authorizes the actual selected operation separately.
  if (method === "POST" && /\/assistant(?:\/confirm)?$/.test(path)) return;
  if (method === "POST" && /\/(index\/(tree|symbol|semantic)|anchors\/validate)$/.test(path)) return;
  if (role === "viewer") throw forbidden("只读成员不能执行此操作");
  if (/\/(mirrors|git-export|invites|docs|members|network)(\/|$)/.test(path)) throw forbidden("空间配置需要管理员权限");
  if (/\/me$/.test(path)) {
    const profile = body as Partial<V.Member> | undefined;
    for (const key of ["roles", "ownedModuleIds"] as const)
      if (profile?.[key] && JSON.stringify(profile[key]) !== JSON.stringify(m[key]))
        throw forbidden("领域权限由管理员管理");
  }
  if (
    /\/(runs|freeze|close|abort-and-realign|escalate|overlap)$/.test(path) &&
    !path.endsWith("/grill/freeze") &&
    role !== "sponsor"
  )
    throw forbidden("需要 Sponsor 权限");
  if (
    (path.endsWith("/approve-ownership") ||
      path.endsWith("/custom") ||
      (path.endsWith("/decision") && !["agree", "bounce"].includes(String((body as { action?: string })?.action)))) &&
    role !== "sponsor" &&
    role !== "dri"
  )
    throw forbidden("需要领域 DRI 权限");
}
