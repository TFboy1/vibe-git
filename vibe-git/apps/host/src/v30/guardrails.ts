import { v30 as V } from "@vibe-git/protocol";
import { badRequest, DomainError, forbidden, invalidState } from "../domain/errors.js";
import { hash, now, uid, type Repository } from "./repository.js";
import { checkEvidence, freeze, origins, publishSpec } from "./spec.js";
import { createRun, defaultRunParticipants, upstreamRun } from "./create-run.js";

const unique = <T>(items: T[]) => [...new Set(items)];
const sameRepo = (a: V.WorkstreamTask, b: V.WorkstreamTask) => !a.repoId || !b.repoId || a.repoId === b.repoId;
export function checkBoundaries(task: Pick<V.WorkstreamTask, "ownedPaths" | "excludedPaths">) {
  try {
    [...task.ownedPaths, ...task.excludedPaths].forEach(V.normalizeOwnershipPath);
  } catch {
    throw badRequest("任务边界需要安全的仓库相对路径");
  }
}
function excluded(pattern: string, exclusions: string[]) {
  const p = V.normalizeOwnershipPath(pattern);
  return exclusions.some((raw) => {
    const e = V.normalizeOwnershipPath(raw),
      subtree = e.replace(/\/\*\*$/, "");
    return p === e || (!/[*?[{(]/.test(subtree) && V.ownsPath(p, [subtree]));
  });
}
// Intersect two glob patterns without enumerating repository files (new paths also count).
// A star can skip a token or consume one while remaining at its current position.
function intersect(a: string[], b: string[], star: string, compatible: (a: string, b: string) => boolean) {
  const pending: [number, number][] = [[0, 0]],
    seen = new Set<string>();
  while (pending.length) {
    const [i, j] = pending.pop()!,
      key = i + "," + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > 16384) return true; // Bound work on unusually long ambiguous patterns.
    const x = a[i],
      y = b[j];
    if (x === undefined && y === undefined) return true;
    if (x === star) pending.push([i + 1, j]);
    if (y === star) pending.push([i, j + 1]);
    if (x !== undefined && y !== undefined && (x === star || y === star || compatible(x, y)))
      pending.push([x === star ? i : i + 1, y === star ? j : j + 1]);
  }
  return false;
}
function pathOverlap(a: string, b: string) {
  const segments = (path: string) => {
    const parts = V.normalizeOwnershipPath(path)
      .toLowerCase()
      .split("/")
      .filter((x) => x !== ".");
    // Brace/extglob alternatives can span directories. Conservatively retain their shared literal prefix.
    const complex = parts.findIndex((p) => /[{(]/.test(p));
    if (complex >= 0) return [...parts.slice(0, complex), "**"];
    if (!parts.some((p) => /[*?\[]/.test(p))) parts.push("**");
    return parts;
  };
  return intersect(segments(a), segments(b), "**", (x, y) => {
    if (x.includes("[") || y.includes("[")) return true;
    return intersect([...x], [...y], "*", (u, v) => u === v || u === "?" || v === "?");
  });
}
export function overlaps(repo: Repository, run: V.Run): V.CrossRunOverlapWarning[] {
  const footprint = (r: V.Run) => {
    const tasks = repo.list("tasks", r.id);
    tasks.forEach(checkBoundaries);
    return {
      tasks,
      modules: unique([
        ...origins(repo, r).map((o) => o.node.moduleId),
        ...tasks.flatMap((t) => t.touchedModuleIds ?? [])
      ]),
      contracts: unique([...repo.list("contracts", r.id).map((c) => c.id), ...tasks.flatMap((t) => t.contractIds)])
    };
  };
  const mine = footprint(run);
  return repo
    .list("runs", run.spaceId)
    .filter((r) => r.status === "FROZEN_EXECUTING" && r.id !== run.id)
    .flatMap((other) => {
      const theirs = footprint(other);
      const ownedPaths = unique(
        mine.tasks.flatMap((a) =>
          theirs.tasks
            .filter((b) => sameRepo(a, b))
            .flatMap((b) =>
              a.ownedPaths.flatMap((p) =>
                b.ownedPaths
                  .filter((q) => pathOverlap(p, q) && !excluded(p, b.excludedPaths) && !excluded(q, a.excludedPaths))
                  .map((q) => V.normalizeOwnershipPath(p) + " ↔ " + V.normalizeOwnershipPath(q))
              )
            )
        )
      );
      const touchedModuleIds = mine.modules.filter((id) => theirs.modules.includes(id));
      const contractIds = mine.contracts.filter((id) => theirs.contracts.includes(id));
      return ownedPaths.length + touchedModuleIds.length + contractIds.length
        ? [{ conflictingRunId: other.id, ownedPaths, touchedModuleIds, contractIds }]
        : [];
    });
}
export function resolveOverlap(repo: Repository, run: V.Run, actor: V.Member, input: V.OverlapResolution) {
  if (actor.id !== run.sponsorMemberId) throw forbidden("仅发起人可调整 Run 边界与依赖");
  if (run.status !== "OVERLAP_BLOCKED") throw invalidState("当前 Run 未被重叠门禁阻塞");
  if (input.action === "release_aborted_dependency") {
    const id = input.upstreamRunId;
    if (!run.dependsOnRunIds.includes(id) || repo.get("runs", run.spaceId, id).status !== "ABORTED")
      throw invalidState("仅能解除已中止的上游依赖");
    run.dependsOnRunIds = run.dependsOnRunIds.filter(up => up !== id);
  } else if (input.action === "declare_dependency") {
    const visited = new Set<string>();
    function visit(id: string) {
      if (id === run.id) throw badRequest("Run 依赖成环");
      if (visited.has(id)) return;
      visited.add(id);
      upstreamRun(repo, run.spaceId, id).dependsOnRunIds.forEach(visit);
    }
    input.dependsOnRunIds.forEach(visit);
    run.dependsOnRunIds = unique([...run.dependsOnRunIds, ...input.dependsOnRunIds]);
  }
  if (input.action !== "adjust_boundaries") {
    repo.put("runs", run.spaceId, run.id, run);
    repo.event(run.spaceId, run.id, "run.dependencies_updated", run.id);
    return freeze(repo, run, actor, false, input.action === "release_aborted_dependency" ? input.specHash : undefined);
  }
  for (const { taskId, ...bounds } of input.tasks) {
    const task = repo.get("tasks", run.id, taskId);
    checkBoundaries(bounds);
    for (const id of bounds.contractIds) repo.get("contracts", run.id, id);
    repo.put("tasks", run.id, taskId, { ...task, ...bounds });
  }
  run.overlapWarnings = overlaps(repo, run);
  publishSpec(repo, run); // Boundary changes invalidate signatures.
  return run;
}
export function unlock(repo: Repository, run: V.Run) {
  const tasks = repo.list("tasks", run.id);
  for (const task of tasks.filter(
    (t) =>
      t.status === "PENDING" &&
      t.dependencies.every((d) => tasks.some((u) => u.id === d.upstreamTaskId && u.status === "DONE"))
  ))
    repo.put("tasks", run.id, task.id, { ...task, status: "READY" });
}
export function completeRun(repo: Repository, run: V.Run, frozen: string[] = []) {
  if (run.status !== "FROZEN_EXECUTING" || repo.list("tasks", run.id).some((t) => t.status !== "DONE"))
    throw invalidState("仍有任务尚未人工确认完成");
  run.status = "COMPLETED";
  run.completedAt = now();
  repo.put("runs", run.spaceId, run.id, run);
  repo.event(run.spaceId, run.id, "run.closed", run.id);
  for (const next of repo
    .list("runs", run.spaceId)
    .filter((r) => r.status === "OVERLAP_BLOCKED" && r.dependsOnRunIds.includes(run.id)))
    try {
      const result = repo.atomic(() =>
        freeze(repo, next, repo.get("members", run.spaceId, next.sponsorMemberId), true)
      );
      if (result.status === "FROZEN_EXECUTING") frozen.push(next.id);
      if (result.status === "SIGNOFF_REFRESH_REQUIRED")
        repo.event(run.spaceId, next.id, "run.signoff_refresh_required", next.id);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // Invalidated downstream evidence must never roll back an upstream human's DONE.
      repo.event(run.spaceId, next.id, "run.freeze_review_required", next.id);
    }
  return run;
}
function executing(run: V.Run) {
  if (run.status !== "FROZEN_EXECUTING") throw invalidState("仅可操作已冻结并正在执行的 Run");
}
function assignee(task: V.WorkstreamTask, actor: V.Member) {
  if (task.assigneeMemberId !== actor.id) throw forbidden("仅任务负责人可执行");
}
function child(repo: Repository, run: V.Run, actor: V.Member, title: string, objective: string) {
  const members = defaultRunParticipants(repo, run.spaceId).filter(id => run.participantMemberIds.includes(id));
  const sponsor = members.includes(run.sponsorMemberId) ? repo.activeMember(run.spaceId, run.sponsorMemberId) : actor;
  return createRun(repo, sponsor, { title, objective, parentRunId: run.id,
    participantMemberIds: members, negotiationConfig: run.negotiationConfig });
}
export function signal(
  repo: Repository,
  run: V.Run,
  actor: V.Member,
  task: V.WorkstreamTask,
  kind: V.TaskSignal["kind"],
  summary: string,
  anchors: V.FactAnchor[]
) {
  executing(run);
  assignee(task, actor);
  checkEvidence(repo, run, anchors);
  if (kind === "FATAL_BLOCKER" && !anchors.length) throw badRequest("致命阻塞需要可核实的事实锚点");
  const event: V.TaskSignal = {
    id: uid(),
    runId: run.id,
    taskId: task.id,
    memberId: actor.id,
    kind,
    summary,
    anchors,
    notifiedMemberIds: unique([task.assigneeMemberId, run.sponsorMemberId]),
    createdAt: now()
  };
  if (kind === "FLAG_FOLLOWUP") {
    const previous = repo
      .list("task_signals", run.id)
      .filter((s) => s.childRunId)
      .map((s) => repo.get("runs", run.spaceId, s.childRunId!))
      .find((r) => r.status === "GRILLING" && !repo.list("grills", r.id).length);
    if (previous) {
      previous.objective += "\n" + summary;
      repo.put("runs", run.spaceId, previous.id, previous);
      event.childRunId = previous.id;
    } else event.childRunId = child(repo, run, actor, run.title + " · 后续", summary).id;
    task.followUpFlags.push({ id: event.id, summary, anchors, createdAt: event.createdAt });
    repo.put("tasks", run.id, task.id, task);
  }
  repo.put("task_signals", run.id, event.id, event);
  repo.event(run.spaceId, run.id, kind, event.id);
  return event;
}
export function realign(repo: Repository, run: V.Run, actor: V.Member): V.AbortAndRealignResult {
  executing(run);
  if (actor.id !== run.sponsorMemberId) throw forbidden("仅发起人可中止并重对齐");
  const blockers = repo.list("task_signals", run.id).filter((s) => s.kind === "FATAL_BLOCKER");
  if (!blockers.length) throw invalidState("缺少致命阻塞记录");
  for (const b of blockers) checkEvidence(repo, run, b.anchors);
  run.status = "ABORTED";
  run.completedAt = now();
  repo.put("runs", run.spaceId, run.id, run);
  repo.event(run.spaceId, run.id, "run.aborted", run.id);
  const replacementRun = child(
    repo,
    run,
    actor,
    run.title + " · 重对齐",
    [run.objective, ...blockers.map((b) => b.taskId + " · " + b.summary + " " + JSON.stringify(b.anchors))].join("\n")
  );
  return { abortedRun: run, replacementRun, blockerIds: blockers.map((b) => b.id) };
}
export function commands(repo: Repository, task: V.WorkstreamTask) {
  return unique([
    ...task.verificationCommands,
    ...task.contractIds.flatMap((id) => repo.get("contracts", task.runId, id).verificationCommands)
  ]);
}
function commandsPassed(repo: Repository, task: V.WorkstreamTask, e: V.CompletionEvidence) {
  const required = commands(repo, task);
  return (
    e.commandResults.length === required.length &&
    required.every((command) =>
      e.commandResults.some((r) => r.command === command && r.exitCode === 0 && r.sha256 === hash(command))
    )
  );
}
export function recordEvidence(
  repo: Repository,
  run: V.Run,
  actor: V.Member,
  task: V.WorkstreamTask,
  evidence: V.CompletionEvidence
) {
  executing(run);
  assignee(task, actor);
  if (!["READY", "IN_PROGRESS", "AWAITING_VERIFY", "BLOCKED"].includes(task.status))
    throw invalidState("任务依赖未就绪或已完成");
  if (task.baseSha && evidence.baseSha !== task.baseSha) throw invalidState("任务验收基线不一致");
  if (![evidence.baseSha, evidence.headSha].every((s) => /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(s)))
    throw badRequest("需要完整 Git 提交 SHA");
  const lexical = evidence.changedPaths.filter((p) => {
    try {
      return !V.ownsPath(p, task.ownedPaths) || V.ownsPath(p, task.excludedPaths);
    } catch {
      return true;
    }
  });
  evidence.ownershipViolations = unique([
    ...evidence.ownershipViolations,
    ...lexical,
    ...(evidence.resolvedViolations ?? []).map((v) => v.path)
  ]);
  const passed = commandsPassed(repo, task, evidence);
  task.completionEvidence = evidence;
  task.ownershipApprovals = [];
  task.ownershipReview = evidence.ownershipViolations.map((path) => ({
    path,
    memberIds: impactedOwners(repo, run, task, path)
  }));
  task.status = passed && !evidence.ownershipViolations.length ? "AWAITING_VERIFY" : "BLOCKED";
  repo.event(run.spaceId, run.id, "task.verified", task.id);
  return repo.put("tasks", run.id, task.id, task);
}
function impactedOwners(repo: Repository, run: V.Run, task: V.WorkstreamTask, path: string) {
  try {
    const targets = (task.completionEvidence?.resolvedViolations ?? [])
      .filter((v) => v.path === path)
      .map((v) => v.target);
    V.normalizeOwnershipPath(path);
    if (targets.includes(null)) return [];
    if (!targets.length || !V.ownsPath(path, task.ownedPaths) || V.ownsPath(path, task.excludedPaths))
      targets.push(path);
    const active = repo
      .list("runs", run.spaceId)
      .filter((r) => r.status === "FROZEN_EXECUTING")
      .flatMap((r) => repo.list("tasks", r.id))
      .filter((t) => (t.runId !== task.runId || t.id !== task.id) && sameRepo(t, task));
    const groups = targets.map((p) =>
      active
        .filter((t) => V.ownsPath(p!, t.ownedPaths) && !V.ownsPath(p!, t.excludedPaths))
        .map((t) => t.assigneeMemberId)
    );
    const mirror = task.repoId ? repo.find("repo_mirrors", run.spaceId, task.repoId) : undefined;
    const moduleOwners = mirror
      ? repo
          .list("members", run.spaceId)
          .filter((m) => m.ownedModuleIds.some((id) => mirror.moduleIds.includes(id)))
          .map((m) => m.id)
      : [];
    const owners = groups.map((group) => (group.length ? group : moduleOwners));
    return owners.every((g) => g.length) ? unique(owners.flat()) : [];
  } catch {
    return [];
  }
}
export function ownershipInbox(repo: Repository, member: V.Member) {
  return repo
    .list("runs", member.spaceId)
    .filter((r) => r.status === "FROZEN_EXECUTING")
    .flatMap((r) =>
      repo
        .list("tasks", r.id)
        .filter((t) => t.status === "BLOCKED" && t.completionEvidence)
        .flatMap((t) => {
          const paths = (t.ownershipReview ?? [])
            .filter(
              (v) =>
                v.memberIds.includes(member.id) &&
                !t.ownershipApprovals?.some((a) => a.memberId === member.id && a.paths.includes(v.path))
            )
            .map((v) => v.path);
          return paths.length
            ? [{ runId: r.id, taskId: t.id, title: t.title, paths, headSha: t.completionEvidence!.headSha }]
            : [];
        })
    );
}
export function approveOwnership(
  repo: Repository,
  run: V.Run,
  actor: V.Member,
  task: V.WorkstreamTask,
  note: string,
  headSha: string
) {
  executing(run);
  const evidence = task.completionEvidence;
  if (task.status !== "BLOCKED" || !evidence || evidence.headSha !== headSha) throw invalidState("验收证据已经变化");
  const paths = (task.ownershipReview ?? []).filter((v) => v.memberIds.includes(actor.id)).map((v) => v.path);
  if (!paths.length) throw forbidden("仅受影响的路径 Owner 可确认本次越界");
  (task.ownershipApprovals ??= []).push({ memberId: actor.id, note, paths, headSha });
  repo.event(run.spaceId, run.id, "task.ownership_approved", task.id);
  return repo.put("tasks", run.id, task.id, task);
}
export function completionIssue(repo: Repository, task: V.WorkstreamTask, headSha: string | undefined) {
  const e = task.completionEvidence;
  if (
    !["BLOCKED", "AWAITING_VERIFY"].includes(task.status) ||
    !e ||
    e.headSha !== headSha ||
    !commandsPassed(repo, task, e)
  )
    return "须提交通过全部验证命令的当前证据";
  for (const p of e.ownershipViolations) {
    const owners = task.ownershipReview?.find((v) => v.path === p)?.memberIds ?? [];
    if (
      !owners.length ||
      !owners.every((id) =>
        task.ownershipApprovals?.some((a) => a.memberId === id && a.headSha === headSha && a.paths.includes(p))
      )
    )
      return "越界路径尚未获受影响 Owner 确认";
  }
}
export function confirmDone(
  repo: Repository,
  run: V.Run,
  actor: V.Member,
  task: V.WorkstreamTask,
  headSha: string,
  frozen: string[] = []
) {
  executing(run);
  assignee(task, actor);
  const issue = completionIssue(repo, task, headSha);
  if (issue) throw invalidState(issue);
  task.status = "DONE";
  repo.put("tasks", run.id, task.id, task);
  repo.event(run.spaceId, run.id, "task.done", task.id);
  unlock(repo, run);
  if (repo.list("tasks", run.id).every((t) => t.status === "DONE")) completeRun(repo, run, frozen);
  return task;
}
