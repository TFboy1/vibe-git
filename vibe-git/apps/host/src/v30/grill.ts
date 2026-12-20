import { Type as T, type Static } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, invalidState, revisionConflict } from "../domain/errors.js";
import { HostCompute, readOnlyTools } from "./compute.js";
import { fingerprint, hash, now, uid, type Repository } from "./repository.js";
import { assertAnchor } from "./spec.js";

export const interviewOutput = V.object({
  question: V.str,
  nodes: T.Array(V.BoundaryNode, { minItems: 1, maxItems: 16 }),
  questions: T.Optional(T.Array(V.object({
    id: V.str, title: V.str, body: V.str,
    options: T.Optional(T.Array(V.str, { minItems: 2, maxItems: 4 })),
    recommendedAnswer: V.str
  }), { maxItems: 8 })),
  frontierEmpty: T.Optional(T.Boolean()),
  pendingBranches: T.Optional(T.Array(V.str, { maxItems: 12 }))
});
export interface Exchange extends Static<typeof interviewOutput> {
  mode: "fast" | "full";
  round?: number;
  input: string;
  acceptanceText?: string;
}
export function formatFrontierAcceptance(exchange: Pick<Exchange, "questions">) {
  const answers = exchange.questions?.map(q => q.id + "=" + q.recommendedAnswer);
  return "全部接受本轮推荐方案，请展开设计树下一轮前沿问题" + (answers?.length ? "：\n" + answers.join("\n") : "。");
}
function formatExchange(mode: Exchange["mode"], input: string, output: Static<typeof interviewOutput>): Exchange {
  const exchange: Exchange = { mode, input, ...output };
  if (exchange.questions?.length) {
    exchange.questions = exchange.questions.map((q, i) => ({
      ...q, id: "Q" + (i + 1),
      recommendedAnswer: q.recommendedAnswer.replace(/^(?:➡️?\s*)?(?:推荐[：:]\s*)?/u, "").trim() || q.recommendedAnswer
    }));
    if (!/❓\s*(?:\*\*)?Q1\b/u.test(exchange.question)) {
      exchange.question = exchange.questions.map(q =>
        "❓ **" + q.id + "** - **" + q.title + "**: " + q.body + "\n\n➡️ 推荐：" + q.recommendedAnswer
      ).join("\n\n---\n\n");
    }
    exchange.acceptanceText = formatFrontierAcceptance(exchange);
  }
  if (exchange.questions?.length || exchange.pendingBranches?.length) exchange.frontierEmpty = false;
  else if (exchange.frontierEmpty) exchange.questions = [];
  return exchange;
}
export function history(repo: Repository, run: V.Run, member: V.Member): Exchange[] {
  const row = repo.db.prepare("SELECT data FROM v30_interviews WHERE runId=? AND memberId=?").get(run.id, member.id);
  return row ? JSON.parse(String(row.data)) : [];
}
export const draftRevision = (run: V.Run, draft?: Exchange) => fingerprint([run.objective, draft]);
export function saveHistory(repo: Repository, run: V.Run, member: V.Member, exchanges: Exchange[]) {
  repo.db.prepare("INSERT INTO v30_interviews VALUES(?,?,?) ON CONFLICT(runId,memberId) DO UPDATE SET data=excluded.data")
    .run(run.id, member.id, JSON.stringify(exchanges));
  // Notify other tabs without including the private interview in the event.
  repo.event(run.spaceId, run.id, "grill.updated", run.id);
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
  input: string,
  revision?: string
) {
  const facts = context(repo, run, member);
  if (run.status !== "GRILLING" || repo.find("grills", run.id, member.id)) throw invalidState("边界已经冻结");
  const expected = draftRevision(run, facts.exchanges.at(-1));
  if (revision && revision !== expected) throw revisionConflict("访谈已更新，请核对最新问题后再回答。");
  repo.event(run.spaceId, run.id, "index.lookup", run.id);
  const result = await adapter.executeTurn(member.id, {
    actorRole: "local_grill",
    runId: run.id,
    turnId: uid(),
    billingMemberId: member.id,
    targetActorMemberId: member.id,
    systemPrompt:
      "先查现行条款、近期 ADR、代码仓和文档中心索引、已公开边界。查事实由你负责，只有决策交给本人。" +
      "优先用 query_central_index、get_clause、get_adr、get_grill_node 只读查证，绝不向人索取能查到的事实。" +
      "尚在查证的事实是未定前提，暂缓依赖它的问题，本轮照常提出其他已就绪的问题。\n" +
      "把需求映射为设计树（Design Tree）：每项决策都分叉到依赖它的下游决策。穷尽追问直至双方理解一致，不能留下静默假设。" +
      "本人的领域与取舍：" + member.roles.map(r => remit[r]).join("、") +
      "。从零到一的目标先厘清与本人有关的核心轮廓、非目标、关键取舍，再谈接口、数据、异常和验收。" +
      "跨域项标 OPEN_Q 并指定 targetDomain，同一边界沿用 clauseId 和节点 id。每轮 nodes 保留累计的边界草稿。\n" +
      "按前沿分轮（Frontier-by-Round）：将当前所有前置条件已定、无需猜测答案的决策一次问完。" +
      "用 questions 列出 Q1、Q2……，每题有 title、body 和明确的 recommendedAnswer，让回答“是／同意／按推荐”即可采纳。" +
      "适合选择时给 2–4 个具体 options；同一主题可合并决策以容纳整轮前沿。" +
      "question 用「❓ **Q1** - **标题**: 正文\n\n➡️ 推荐：推荐答案」展示各题，用空行和 --- 分隔。" +
      "依赖本轮未决问题的下游分支放入 pendingBranches，绝不提前猜。等待本人答复后重算前沿，" +
      "只采纳明确答复的题目，单题答案不能代替其他题目的决策。\n" +
      "只有每个分支都走完、所有决策和事实前提都已厘清时才设 frontierEmpty=true、questions=[]、pendingBranches=[]，" +
      "并在 question 中总结共识，请本人确认。其他时候 frontierEmpty=false。接受推荐只推进访谈，绝不自动冻结。\n" +
      (mode === "fast" ? "快速模式优先聚焦最高影响分支，尽量 2–3 轮收束，有未决项就继续。"
        : "完整模式沿设计树穷尽所有分支，逐轮展开直到 frontierEmpty。"),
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
    maxTokens: 6000,
    timeoutMs: 120000
  });
  if (!V.conforms(interviewOutput, result.structuredOutput)) throw invalidState(result.error ?? "访谈未返回有效边界");
  for (const node of result.structuredOutput.nodes) node.supportingAnchors.forEach((a) => assertAnchor(repo, run, a));
  const exchange = formatExchange(mode, input, result.structuredOutput);
  exchange.round = facts.exchanges.length + 1;
  return repo.atomic(() => {
    const current = repo.get("runs", run.spaceId, run.id);
    if (
      current.status !== "GRILLING" || !current.participantMemberIds.includes(member.id) ||
      repo.find("grills", run.id, member.id) ||
      draftRevision(current, history(repo, run, member).at(-1)) !== expected
    )
      throw revisionConflict("访谈已变化，请核对最新内容后继续。");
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
  localInterview = false,
  revision?: string
) {
  const draft = localInterview ? undefined : history(repo, run, member).at(-1);
  if (run.status !== "GRILLING" || repo.find("grills", run.id, member.id) || (!localInterview && !draft))
    throw invalidState("需要完成本人访谈并提交一次边界树");
  if (revision && revision !== draftRevision(run, draft)) throw revisionConflict("访谈已更新，请核对最新想法后再确认");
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
