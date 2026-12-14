import { v30 as V } from "@vibe-git/protocol";
import { now, type Repository } from "./repository.js";

export function auditBudget(repo: Repository, run: V.Run, threshold: 80 | 100) {
  repo.db
    .prepare(
      `INSERT INTO v30_budget_audit(runId, threshold, usedTokens, tokenBudget, createdAt)
    SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM v30_budget_audit WHERE runId=? AND threshold=?)
    ON CONFLICT(runId,threshold) DO NOTHING`
    )
    .run(run.id, threshold, run.budget.usedTokens, run.negotiationConfig.tokenBudget, now(), run.id, threshold);
}
const empty = (): V.ClosureMetrics => ({
  activeRuns: 0,
  completedRuns: 0,
  asks: { open: 0, closed: 0 },
  decisions: { open: 0, closed: 0 },
  signoffs: { open: 0, closed: 0 },
  closureRate: 0,
  averageClosureMs: 0,
  suppressedMessages: 0
});
const kinds = ["asks", "decisions", "signoffs"] as const;
function closureRate(c: V.ClosureMetrics) {
  const closed = kinds.reduce((n, k) => n + c[k].closed, 0),
    open = kinds.reduce((n, k) => n + c[k].open, 0);
  return closed + open ? closed / (closed + open) : 0;
}
function metrics(repo: Repository, run: V.Run) {
  const c = empty(),
    messages = repo.list("messages", run.id);
  const events = repo.db
    .prepare("SELECT kind,entityId,createdAt FROM v30_events WHERE spaceId=? AND runId=? ORDER BY cursor")
    .all(run.spaceId, run.id);
  let duration = 0,
    samples = 0;
  const track = (kind: (typeof kinds)[number], opened?: string, closed?: string) => {
    c[kind][closed ? "closed" : "open"]++;
    if (closed && opened) {
      duration += Math.max(0, Date.parse(closed) - Date.parse(opened));
      samples++;
    }
  };
  const replyTimes = new Map(messages.filter((m) => m.kind === "HUMAN_REPLY").map((m) => [m.inReplyToId, m.createdAt]));
  for (const m of messages) {
    if (m.kind === "ASK_HUMAN") track("asks", m.createdAt, replyTimes.get(m.id));
    else if (m.kind !== "HUMAN_REPLY") c.suppressedMessages++;
  }
  const stamps = new Map(events.map((e) => [e.kind + "/" + e.entityId, String(e.createdAt)]));
  c.suppressedMessages += events.filter((e) => e.kind === "index.lookup").length;
  for (const card of repo.list("cards", run.id))
    track(
      "decisions",
      stamps.get("card.opened/" + card.id),
      ["RESOLVED", "DISMISSED"].includes(card.status)
        ? (stamps.get("card.resolved/" + card.id) ?? card.selectedOutcome?.decidedAt)
        : undefined
    );
  if (run.specSnapshotRevision) {
    const snap = repo.db.prepare("SELECT data FROM v30_snapshots WHERE runId=?").get(run.id);
    if (snap) {
      const digest = JSON.parse(String(snap.data)).specHash;
      const signed = new Map(
        repo
          .list("signoffs", run.id)
          .filter((s) => s.specHash === digest)
          .map((s) => [s.memberId, s.signedAt])
      );
      for (const id of V.effectiveSigners(run))
        track("signoffs", stamps.get("spec.published/" + run.id), signed.get(id));
    }
  }
  c.activeRuns = Number(!["ABORTED", "COMPLETED"].includes(run.status));
  c.completedRuns = Number(run.status === "COMPLETED");
  c.closureRate = closureRate(c);
  c.averageClosureMs = samples ? duration / samples : 0;
  return { closure: c, duration, samples };
}
const zero = () => ({ input: 0, output: 0, total: 0 });
export function tokenAudit(repo: Repository, space: string, runId?: string): V.TokenAuditReport {
  const runs = runId ? [repo.get("runs", space, runId)] : repo.list("runs", space);
  const members = new Map(repo.list("members", space).map((m) => [m.id, { memberId: m.id, ...zero() }]));
  const providers = new Map<string, V.TokenAuditReport["providers"][number]>(),
    closure = empty();
  const report: V.TokenAuditReport = {
    spaceId: space,
    members: [],
    providers: [],
    runs: [],
    turns: [],
    audit: [],
    closure
  };
  let duration = 0,
    samples = 0;
  // Space settings can use personal compute before the first Run exists.
  const contexts = [...runs.map(run => run.id), ...(runId ? [] : ["space:" + space])];
  for (const [i, contextId] of contexts.entries()) {
    const run = runs[i];
    const m = run ? metrics(repo, run) : { closure: empty(), duration: 0, samples: 0 };
    const entry = {
      runId: contextId,
      tokenBudget: run?.negotiationConfig.tokenBudget ?? 0,
      budgetedTokens: 0,
      closure: m.closure,
      ...zero()
    };
    const usage = repo.db.prepare(`SELECT * FROM v30_usage WHERE runId=? ORDER BY createdAt,turnId`).all(contextId);
    for (const row of usage) {
      const member = members.get(String(row.memberId)),
        provider = String(row.provider),
        model = String(row.model);
      if (row.status !== "pending")
        report.turns.push({
          runId: contextId,
          memberId: String(row.memberId),
          turnId: String(row.turnId),
          role: String(row.role),
          provider,
          model,
          status: String(row.status),
          createdAt: String(row.createdAt),
          input: Number(row.input),
          output: Number(row.output),
          total: Number(row.input) + Number(row.output)
        });
      const key = JSON.stringify([provider, model]),
        p = providers.get(key) ?? { provider, model, ...zero() };
      providers.set(key, p);
      for (const t of [member, p, entry])
        if (t) {
          t.input += Number(row.input);
          t.output += Number(row.output);
          t.total = t.input + t.output;
        }
      if (row.role === "coordinator" || row.role === "member_proxy")
        entry.budgetedTokens += Number(row.input) + Number(row.output);
    }
    if (!run) continue;
    report.runs.push(entry);
    const audit = repo.db.prepare("SELECT * FROM v30_budget_audit WHERE runId=? ORDER BY threshold").all(run.id);
    report.audit.push(
      ...audit.map((r) => ({
        runId: run.id,
        threshold: Number(r.threshold) as 80 | 100,
        usedTokens: Number(r.usedTokens),
        tokenBudget: Number(r.tokenBudget),
        createdAt: String(r.createdAt)
      }))
    );
    for (const k of kinds) {
      closure[k].open += m.closure[k].open;
      closure[k].closed += m.closure[k].closed;
    }
    for (const k of ["activeRuns", "completedRuns", "suppressedMessages"] as const) closure[k] += m.closure[k];
    duration += m.duration;
    samples += m.samples;
  }
  closure.closureRate = closureRate(closure);
  closure.averageClosureMs = samples ? duration / samples : 0;
  report.members = [...members.values()];
  report.providers = [...providers.values()];
  return report;
}
