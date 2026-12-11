import { v30 as V } from "@vibe-git/protocol";
import type { Repository } from "./repository.js";

export function teamProgress(repo: Repository, run: V.Run, signing: boolean) {
  const ids = signing ? V.effectiveSigners(run) : run.participantMemberIds;
  const digest = signing && repo.db.prepare("SELECT json_extract(data,'$.specHash') AS hash FROM v30_snapshots WHERE runId=?").get(run.id)?.hash;
  const finished = new Set(signing
    ? repo.list("signoffs", run.id).filter(s => s.specHash === digest).map(s => s.memberId)
    : repo.list("grills", run.id).map(t => t.ownerMemberId));
  const done = ids.filter(id => finished.has(id)), pending = ids.filter(id => !finished.has(id));
  const name = (id: string) => repo.get("members", run.spaceId, id).displayName;
  const count = (signing ? "已签收 " : "已提交 ") + done.length + " / " + ids.length;
  const detail = pending.length ? (signing ? "待签收" : "还在等待") + " " + pending.map(name).join("、")
    : signing ? "全员已签收" : "全员想法已齐，AI 正在自动对齐…";
  return { count, detail, completed: done.map(name), pending: pending.map(name) };
}

export function eventNotice(repo: Repository, space: string, runId: string | null, kind: string, id: string): V.SpaceNotice | undefined {
  if (kind === "member.joined")
    return { text: repo.get("members", space, id).displayName + " 加入了空间", actorId: id };
  if (!runId || !["run.created", "run.frozen", "card.created", "card.opened", "card.resolved", "member.signed", "grill.frozen"].includes(kind)) return;
  const run = repo.find("runs", space, runId);
  if (!run) return;
  const audience = run.participantMemberIds;
  if (kind === "member.signed" || kind === "grill.frozen") {
    const signing = kind === "member.signed";
    const actorId = signing ? id : repo.list("grills", runId).find(t => t.id === id)?.ownerMemberId;
    if (!actorId) return;
    const progress = teamProgress(repo, run, signing);
    const actor = repo.get("members", space, actorId).displayName;
    return { actorId, audience, text: actor + (signing ? " 刚刚签收了共识" : " 刚刚提交了想法") + "（" + progress.count + "），" + progress.detail };
  }
  if (kind.startsWith("card.")) {
    const card = repo.find("cards", runId, id);
    return { audience, text: "「" + (card?.title ?? run.title) + "」" + (kind === "card.resolved" ? "已完成决策" : "待团队决策") };
  }
  return { audience, text: "议题「" + run.title + "」" + (kind === "run.created" ? "已创建" : "已冻结") };
}
