import type { v30 as V } from "@vibe-git/protocol";
import { invalidState } from "../domain/errors.js";
import { authorize, policy } from "./rbac.js";
import { hash, now, type Repository } from "./repository.js";

export const detachedKey = (appId: string, openId: string) => "detached:" + appId + ":" + hash(openId);

export function updateProfile(repo: Repository, actor: V.Member, patch: Partial<V.MemberProfile>, target = actor.id) {
  const member = repo.activeMember(actor.spaceId, target);
  authorize(repo, actor, "PATCH", target === actor.id ? "/me" : "/members/" + target, patch);
  return repo.atomic(() => {
    const updated = repo.put("members", actor.spaceId, target, { ...member, ...patch });
    repo.event(actor.spaceId, null, "member.updated", target);
    return updated;
  });
}

export function checkMemberChange(repo: Repository, actor: V.Member, id: string, remove: boolean) {
  authorize(repo, actor, "DELETE", "/members/" + id, {});
  const member = repo.activeMember(actor.spaceId, id);
  const p = policy(repo, actor.spaceId);
  if (remove && p.roles[id] === "space_admin" && Object.values(p.roles).filter(r => r === "space_admin").length === 1)
    throw invalidState("请先将另一位成员设为管理员，空间必须保留一位管理员");
  return { member, p };
}

export function changeMember(repo: Repository, actor: V.Member, id: string, remove: boolean) {
  const space = actor.spaceId, db = repo.db;
  return repo.atomic(() => {
    const { member, p } = checkMemberChange(repo, actor, id, remove);
    for (const row of db.prepare("SELECT appId,openId FROM v30_feishu_bindings WHERE spaceId=? AND memberId=?").all(space, id)) {
      // An old DM or card must not silently auto-enrol the detached person as a new member.
      db.prepare("INSERT INTO v30_feishu_events VALUES(?,?,?) ON CONFLICT(spaceId,id) DO NOTHING")
        .run(space, detachedKey(String(row.appId), String(row.openId)), "{}");
      db.prepare("DELETE FROM v30_feishu_cards WHERE spaceId=? AND appId=? AND recipient=?").run(space, row.appId!, row.openId!);
    }
    db.prepare("DELETE FROM v30_feishu_bindings WHERE spaceId=? AND memberId=?").run(space, id);
    db.prepare("DELETE FROM v30_feishu_events WHERE spaceId=? AND id LIKE 'link:%' AND json_extract(data,'$.memberId')=?").run(space, id);
    if (member.imHandles) delete member.imHandles.feishu;
    if (remove) {
      member.removedAt = now();
      member.computeBackend = { primary: { kind: "api_key" } };
      delete p.roles[id];
      repo.put("rbac", space, space, p);
      db.prepare("DELETE FROM v30_access WHERE spaceId=? AND memberId=?").run(space, id);
      db.prepare("DELETE FROM v30_local_runners WHERE scope=? AND json_extract(data,'$.memberId')=?").run(space, id);
      db.prepare("DELETE FROM v30_byok_configs WHERE scope=? AND id=?").run(space, id);
      db.prepare("DELETE FROM v30_im_configs WHERE scope=? AND id=?").run(space, id);
      db.prepare("DELETE FROM v30_vault WHERE memberId IN (?,?)").run(id, "im:" + space + ":" + id);
      db.prepare("DELETE FROM v30_assistant_pending WHERE spaceId=? AND memberId=?").run(space, id);
      const c = repo.find("feishu_configs", space, space);
      if (c?.externalBots) repo.put("feishu_configs", space, space, { ...c, externalBots: c.externalBots.filter(b => b.memberId !== id) });
    }
    repo.put("members", space, id, member);
    repo.event(space, null, remove ? "member.removed" : "member.updated", id);
    return { ok: true };
  });
}
