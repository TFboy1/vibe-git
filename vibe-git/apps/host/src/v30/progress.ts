import { v30 as V } from "@vibe-git/protocol";
import type { Repository } from "./repository.js";
import { completionIssue } from "./guardrails.js";
import { requiredVoters } from "./decisions.js";

export const runStatus: Record<V.Run["status"], string> = {
  GRILLING: "梳理想法中", NEGOTIATING: "助手协商中", AWAITING_DECISIONS: "等待团队决策", AWAITING_SIGNOFF: "等待签收",
  OVERLAP_BLOCKED: "等待上游议题", FROZEN_EXECUTING: "执行中", COMPLETED: "已完成", ABORTED: "已中止"
};
export interface RunTodo { memberId: string; kind: "idea" | "ask" | "decision" | "sign" | "task"; id: string; label: string }
const taskStatus: Record<V.WorkstreamTask["status"], string> = {
  PENDING: "等待依赖", READY: "可领取", IN_PROGRESS: "进行中", BLOCKED: "受阻", AWAITING_VERIFY: "待确认", DONE: "已完成"
};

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
  return { count, detail, completed: done.map(name), pending: pending.map(name), pendingIds: pending };
}

export function unanswered(repo: Repository, run: V.Run) {
  if (run.status !== "NEGOTIATING") return [];
  const messages = repo.list("messages", run.id), answered = new Set(messages.map(m => m.inReplyToId));
  return messages.filter(m => m.kind === "ASK_HUMAN" && !answered.has(m.id));
}

export function runReport(repo: Repository, run: V.Run) {
  const todos: RunTodo[] = [], ideas = teamProgress(repo, run, false);
  const name = (id: string) => repo.get("members", run.spaceId, id).displayName;
  const add = (kind: RunTodo["kind"], id: string, label: string, members: string[]) =>
    members.forEach(memberId => todos.push({ memberId, kind, id, label }));
  if (run.status === "GRILLING") add("idea", run.id, "待提交想法", ideas.pendingIds);
  const asks = unanswered(repo, run);
  for (const ask of asks) add("ask", ask.id, "待答复 · " + ask.subject, ask.toActors.flatMap(a => a.memberId ? [a.memberId] : []));
  const cards = repo.list("cards", run.id).filter(c => !["RESOLVED", "DISMISSED"].includes(c.status));
  if (run.status === "AWAITING_DECISIONS") for (const c of cards) {
    let voters = requiredVoters(c);
    if (c.status === "OPEN" && c.approverMemberIds.length) voters = c.approverMemberIds;
    if (c.status === "VALIDATING_CUSTOM_OPTION") voters = c.customOptionD && c.customOptionD.checkStatus !== "checking" ? [c.customOptionD.authorMemberId] : [];
    if (c.status === "MICRO_SYNC_RECOMMENDED") voters = [c.tieBreakerMemberId];
    add("decision", c.id, "待决策 · " + c.title, voters.filter(id => !c.selectedOutcome?.decidedByMemberIds.includes(id)));
  }
  const signs = run.specSnapshotRevision ? teamProgress(repo, run, true) : undefined;
  if (run.status === "AWAITING_SIGNOFF" && signs) add("sign", String(run.specSnapshotRevision), "待签收共识", signs.pendingIds);
  const tasks = repo.list("tasks", run.id);
  for (const t of tasks) if (run.status === "FROZEN_EXECUTING" && !completionIssue(repo, t, t.completionEvidence?.headSha))
    add("task", t.id, "待确认任务 · " + t.title, [t.assigneeMemberId]);
  const waiting = repo.list("dispatch_jobs", run.id).filter(j => ["WAITING_WAKEUP", "QUEUED_OFFLINE", "TIMED_OUT_ESCALATED"].includes(j.status));
  const blockers = [
    ...waiting.map(j => name(j.targetMemberId) + " · Runner 离线" + (j.status === "TIMED_OUT_ESCALATED" ? "，待发起人处置" : "")),
    ...(run.overlapWarnings ?? []).map(w => "重叠议题 · " + repo.get("runs", run.spaceId, w.conflictingRunId).title),
    ...run.dependsOnRunIds.flatMap(id => {
      const up = repo.get("runs", run.spaceId, id);
      return up.status === "COMPLETED" ? [] : [(up.status === "ABORTED" ? "上游已中止，请发起人核对依赖 · " : "等待上游 · ") + up.title];
    }),
    ...tasks.filter(t => t.status === "BLOCKED").map(t => t.title + " · " + (completionIssue(repo, t, t.completionEvidence?.headSha) ?? "待人工确认")),
    ...repo.list("task_signals", run.id).filter(s => s.kind === "FATAL_BLOCKER").map(s => (tasks.find(t => t.id === s.taskId)?.title ?? s.taskId) + " · " + name(s.memberId) + " · " + s.summary)
  ];
  const lines = [
    "当前阶段：" + runStatus[run.status],
    ideas.count + (ideas.pending.length ? "，待提交 " + ideas.pending.join("、") : "，全员已提交"),
    "已提交成员：" + (ideas.completed.join("、") || "暂无"),
    "待答复 " + asks.length + (asks.length ? "：" + asks.map(a => a.toActors.flatMap(to => to.memberId ? [name(to.memberId)] : []).join("、") + " · " + a.subject).join("；") : ""),
    "待决策 " + cards.length + (cards.length ? "：" + cards.map(c => {
      const pending = todos.filter(t => t.kind === "decision" && t.id === c.id).map(t => name(t.memberId));
      return c.title + (pending.length ? "（" + pending.join("、") + "）" : "");
    }).join("、") : ""),
    signs ? signs.count + "，" + signs.detail : "尚未开始签收",
    "执行任务 " + tasks.filter(t => t.status === "DONE").length + " / " + tasks.length + (tasks.length ? "\n" + tasks.map(t => name(t.assigneeMemberId) + " · " + t.title + " · " + taskStatus[t.status]).join("\n") : ""),
    "阻塞：" + (blockers.join("；") || "暂无")
  ];
  return { lines, todos };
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
  if (kind === "run.created") return { audience, actorId: run.sponsorMemberId, text: "议题「" + run.title + "」已创建" };
  return { audience, text: "议题「" + run.title + "」已冻结" };
}
