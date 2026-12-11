import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, invalidState } from "../domain/errors.js";
import { HostCompute, readOnlyTools } from "./compute.js";
import { hash, now, uid, type Repository } from "./repository.js";
import { assertAnchor } from "./spec.js";

interface Exchange {
  mode: "fast" | "full";
  input: string;
  question: string;
  nodes: V.BoundaryNode[];
}
export function history(repo: Repository, run: V.Run, member: V.Member): Exchange[] {
  const row = repo.db.prepare("SELECT data FROM v30_interviews WHERE runId=? AND memberId=?").get(run.id, member.id);
  return row ? JSON.parse(String(row.data)) : [];
}
export function saveHistory(repo: Repository, run: V.Run, member: V.Member, exchanges: Exchange[]) {
  repo.db.prepare("INSERT INTO v30_interviews VALUES(?,?,?) ON CONFLICT(runId,memberId) DO UPDATE SET data=excluded.data")
    .run(run.id, member.id, JSON.stringify(exchanges));
}
export function context(repo: Repository, run: V.Run, member: V.Member) {
  const clauses = repo
    .list("clauses", run.spaceId)
    .filter((c) => c.status === "ACTIVE")
    .sort(
      (a, b) => Number(member.ownedModuleIds.includes(b.moduleId)) - Number(member.ownedModuleIds.includes(a.moduleId))
    );
  return {
    clauses,
    adrs: repo.list("ledger", run.spaceId).slice(-12).reverse(),
    exchanges: history(repo, run, member),
    publicBoundaries: repo.list("grills", run.id).flatMap((tree) =>
      tree.nodes.map((node) => ({
        statement: node.statement,
        anchor: { kind: "grill", grillTreeId: tree.id, nodeId: node.id }
      }))
    )
  };
}
export const interviewOutput = V.object({
  question: V.str,
  nodes: T.Array(V.BoundaryNode, { minItems: 1, maxItems: 16 })
});
const remit: Record<V.DomainRole, string> = {
  pm: "业务目标、非目标、验收与优先级",
  design: "交互状态、体验及响应边界",
  frontend: "界面契约、兼容与性能",
  backend: "接口、数据迁移与安全",
  mobile: "客户端兼容、资源与接口",
  infra: "部署、容量与恢复",
  qa: "测试策略、灰度与回滚",
  lead: "架构、依赖与交付风险"
};
export async function interview(
  repo: Repository,
  adapter: HostCompute,
  run: V.Run,
  member: V.Member,
  mode: "fast" | "full",
  input: string
) {
  const facts = context(repo, run, member);
  if (run.status !== "GRILLING" || repo.find("grills", run.id, member.id)) throw invalidState("边界已经冻结");
  if (mode === "fast" && facts.exchanges.length >= 2)
    throw invalidState("快速模式最多两轮，可以编辑后冻结或切换完整模式");
  repo.event(run.spaceId, run.id, "index.lookup", run.id);
  const result = await adapter.executeTurn(member.id, {
    actorRole: "local_grill",
    runId: run.id,
    turnId: uid(),
    billingMemberId: member.id,
    targetActorMemberId: member.id,
    systemPrompt:
      "先查现行条款、近期 ADR 及已公开边界。已有答案不得问人。仅询问：" +
      member.roles.map((r) => remit[r]).join("、") +
      "。超域项标 OPEN_Q 并指定 targetDomain。同一边界沿用 clauseId 和节点 id。" +
      (mode === "fast" ? "只问一个关键问题。" : "逐轮澄清边界及验收条件。"),
    inputPayload: {
      objective: run.objective,
      roles: member.roles,
      ownedModuleIds: member.ownedModuleIds,
      facts,
      centralFacts: adapter.index.semantic(run.spaceId, {
        query: (run.objective + " " + input).slice(0, 4096),
        limit: 8
      }),
      input
    },
    outputSchema: interviewOutput,
    readOnlyTools,
    maxTokens: 2200,
    timeoutMs: 120000
  });
  if (!V.conforms(interviewOutput, result.structuredOutput)) throw invalidState(result.error ?? "访谈未返回有效边界");
  for (const node of result.structuredOutput.nodes) node.supportingAnchors.forEach((a) => assertAnchor(repo, run, a));
  const exchange = { mode, input, ...result.structuredOutput };
  return repo.atomic(() => {
    const current = repo.get("runs", run.spaceId, run.id);
    if (
      current.status !== "GRILLING" || current.objective !== run.objective || !current.participantMemberIds.includes(member.id) ||
      repo.find("grills", run.id, member.id) ||
      history(repo, run, member).length !== facts.exchanges.length
    )
      throw invalidState("访谈已变化，请刷新后继续");
    saveHistory(repo, run, member, [...facts.exchanges, exchange]);
    return exchange;
  });
}
export function freezeTree(
  repo: Repository,
  run: V.Run,
  member: V.Member,
  nodes: V.BoundaryNode[],
  delegationMode: V.DelegationMode,
  attachedDocIds: string[],
  localInterview = false
) {
  if (run.status !== "GRILLING" || repo.find("grills", run.id, member.id) || (!localInterview && !history(repo, run, member).length))
    throw invalidState("需要完成本人访谈并提交一次边界树");
  for (const docId of attachedDocIds) repo.get("documents", run.spaceId, docId);
  const parents = new Map(nodes.map((n) => [n.id, n.parentId]));
  if (parents.size !== nodes.length) throw badRequest("节点 ID 重复");
  for (const n of nodes) {
    if ((!member.roles.includes(n.domain) && n.tier !== "OPEN_Q") || (n.tier === "OPEN_Q" && !n.targetDomain))
      throw badRequest("跨域问题需要 OPEN_Q 与目标领域");
    let id: string | null = n.id;
    const visited = new Set<string>();
    while (id !== null) {
      if (visited.has(id) || !parents.has(id)) throw badRequest("边界父节点缺失或成环");
      visited.add(id);
      id = parents.get(id)!;
    }
    n.supportingAnchors.forEach((a) => assertAnchor(repo, run, a));
  }
  const payload = {
    id: uid(),
    runId: run.id,
    ownerMemberId: member.id,
    revision: 1,
    nodes,
    delegationMode,
    attachedDocIds,
    frozenAt: now()
  };
  const tree = repo.put("grills", run.id, member.id, { ...payload, sha256: hash(JSON.stringify(payload)) });
  repo.event(run.spaceId, run.id, "grill.frozen", tree.id);
  return tree;
}
