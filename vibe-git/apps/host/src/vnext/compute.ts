import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { VNextContract } from "@vibe-git/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { badRequest, unavailable } from "../domain/errors.js";
import { ComputeProvider, type Budget, list, line, object } from "./compute-provider.js";
import { cloudEnabled, field } from "./compute-vault.js";

interface Hit {
  anchor: string;
  source: string;
  text: string;
}
interface Node {
  id: string;
  tag: string;
  text: string;
  topic?: string;
  targetDomain?: string;
}
interface Participant {
  memberId: string;
  domain: string;
  policy: string;
  nodes: Node[];
}
interface Ref {
  memberId: string;
  nodeId: string;
}
interface Conflict {
  memberIds: string[];
  nodeIds: string[];
  question: string;
  options: string[];
  optionTradeOffs?: string[];
}
interface Suggestion extends Ref {
  text: string;
  needsHuman: boolean;
  anchors: string[];
  proposedOverride?: boolean;
}
interface Round {
  ownerId: string;
  runId: string;
  objective?: string;
  round: number;
  participants: Participant[];
  facts: Hit[];
  previous?: string[];
  tokenBudget?: number;
  totalTokenBudget?: number;
  deadline?: number;
}
type Search = (query: string) => Promise<Hit[]> | Hit[];

const standaloneBudget = (): Budget => ({ remaining: 24000, used: 0, deadline: Date.now() + 45000 });
const excerpts = (hits: Hit[]) => hits.slice(0, 8).map(({ anchor, text }) => ({ anchor, text: text.slice(0, 600) }));
function ref(value: unknown, participants: Participant[]): Ref {
  const r = object(value),
    memberId = line(r.memberId, 160),
    nodeId = line(r.nodeId, 160);
  if (!participants.some((p) => p.memberId === memberId && p.nodes.some((n) => n.id === nodeId)))
    throw unavailable("模型引用了冻结树中不存在的节点");
  return { memberId, nodeId };
}
function anchored(value: unknown, hits: Hit[]): string[] {
  const anchors = list(value, 16).map((a) => line(a, 1024));
  if (anchors.some((a) => !hits.some((h) => h.anchor === a))) throw unavailable("模型引用了未经检索的事实");
  return [...new Set(anchors)];
}
function fallback(member: Participant, why: string): Conflict[] {
  return member.nodes.map((n) => ({
    memberIds: [member.memberId],
    nodeIds: [n.id],
    question: why + "。请确认：" + n.text,
    options: n.tag === "OPEN_Q" ? [] : [n.text]
  }));
}

export function createCompute(db: DatabaseSync, transport: typeof fetch = fetch) {
  const provider = new ComputeProvider(db, transport);
  return {
    provider,
    async draftContract(input: {
      ownerId: string;
      runId: string;
      request: string;
      consumerMemberIds: string[];
      facts: Hit[];
    }): Promise<VNextContract> {
      const hits = input.facts.slice(0, 8);
      if (!hits.length) throw badRequest("未检索到契约依据，请添加事实源或选定锚点");
      const output = await provider.turn(
        input.ownerId,
        "contract_drafter",
        input.runId,
        "Draft a specific interface contract using the supplied excerpts. Compare provider and consumer behavior; surface mismatched types, routes or error formats. Cite each independent relevant source, including both repositories if present. Give acceptance examples and verification commands as reviewable text. Do not execute commands. Output {title,signature,errors:string[],examples:string[],verificationCommands:string[],anchors:string[]}. All anchors must be exact excerpt IDs.",
        { request: input.request, excerpts: excerpts(hits) },
        standaloneBudget()
      );
      const anchors = anchored(output.anchors, hits);
      const examples = list(output.examples, 16).map((x) => line(x)),
        verificationCommands = list(output.verificationCommands, 16).map((x) => line(x));
      if (!anchors.length || !examples.length || !verificationCommands.length)
        throw unavailable("契约草案缺少锚点、验收样例或验证命令");
      return {
        id: randomUUID(),
        title: line(output.title, 500),
        providerMemberId: input.ownerId,
        consumerMemberIds: input.consumerMemberIds,
        signature: line(output.signature),
        errors: list(output.errors, 16).map((x) => line(x)),
        examples,
        verificationCommands,
        anchors
      };
    },
    async grill(ownerId: string, domain: string, goal: string, answers: string[], hits: Hit[]) {
      const evidence = excerpts(hits);
      const output = await provider.turn(
        ownerId,
        "local_grill",
        null,
        "Ask one unanswered question in the specified role's domain. Look up facts in the supplied excerpts first. Do not re-ask known facts. Return {question:string,options:string[],facts:string[]} where facts are exact excerpt anchor IDs.",
        { domain, goal, answers, excerpts: evidence },
        standaloneBudget()
      );
      return {
        question: line(output.question),
        options: list(output.options, 8).map((x) => line(x)),
        facts: anchored(output.facts, hits.slice(0, 8))
      };
    },
    async checkOption(input: {
      ownerId: string;
      runId: string | null;
      statement: string;
      rationale: string;
      context?: string;
    }) {
      const output = await provider.turn(
        input.ownerId,
        "ambiguity_checker",
        input.runId,
        "Check the proposed decision for ambiguity in scope, actors, timing and acceptance. Return {clear:boolean,questions:string[]}. Each question must identify a specific missing boundary.",
        { proposal: input.statement, rationale: input.rationale, context: input.context ?? "" },
        standaloneBudget()
      );
      if (typeof output.clear !== "boolean") throw unavailable("防歧义检查未返回结论");
      const questions = list(output.questions, 10).map((x) => line(x));
      if (!output.clear && !questions.length) throw unavailable("防歧义检查未提供需澄清的问题");
      return { passed: output.clear && questions.length === 0, notes: questions.join("\n"), questions };
    },
    async negotiate(input: Round) {
      if (!Number.isInteger(input.round) || input.round < 1 || input.round > 3)
        throw badRequest("协商轮次必须在 1 到 3 之间");
      const budget = {
        remaining: input.tokenBudget ?? 24000,
        used: 0,
        deadline: input.deadline ?? Date.now() + 90000,
        negotiationLimit: input.totalTokenBudget ?? 120000
      };
      const result: { facts: string[]; suggestions: Suggestion[]; conflicts: Conflict[]; tokens: number } = {
        facts: [],
        suggestions: [],
        conflicts: [],
        tokens: 0
      };
      const { participants, runId } = input;
      const hits = input.facts.slice(0, 8);
      const queries = new Map<string, Array<{ owner: Participant; node: Node; question: string }>>();
      try {
        const out = await provider.turn(
          input.ownerId,
          "coordinator",
          runId,
          "Route unresolved open questions and factual uncertainties to the relevant participant. Review previous evidence and replies; follow up only if uncertainty remains. Identify contradictory constraints. Do not speak for participants or resolve conflicts. Return {facts:string[],conflicts:[{refs:[{memberId,nodeId}],question,options:[{text,tradeOffs}]}],queries:[{memberId,nodeId,targetMemberId,question}]}. Use only supplied IDs and excerpt anchors. Each option must contain adoptable clause text and a trade-off grounded in the supplied evidence. Never invent numerical estimates or treat absent evidence as agreement.",
          {
            round: input.round,
            objective: input.objective ?? "",
            participants,
            excerpts: excerpts(hits),
            previousEvidenceAndReplies: input.previous ?? []
          },
          budget
        );
        result.facts = anchored(out.facts, hits);
        for (const item of list(out.conflicts, 64)) {
          const c = object(item),
            refs = list(c.refs, 32).map((v) => ref(v, participants));
          if (!refs.length) throw unavailable("冲突缺少来源");
          const choices = list(c.options, 3).map((option) => {
            if (typeof option === "string") return { text: line(option), tradeOffs: "" };
            const o = object(option);
            return { text: line(o.text), tradeOffs: line(o.tradeOffs) };
          });
          result.conflicts.push({
            memberIds: refs.map((r) => r.memberId),
            nodeIds: refs.map((r) => r.nodeId),
            question: line(c.question),
            options: choices.map((o) => o.text),
            optionTradeOffs: choices.map((o) => o.tradeOffs)
          });
        }
        for (const item of list(out.queries, 64)) {
          const q = object(item),
            origin = ref(q, participants);
          const owner = participants.find((p) => p.memberId === origin.memberId)!;
          const node = owner.nodes.find((n) => n.id === origin.nodeId)!;
          const target = participants.find(
            (p) => p.memberId === q.targetMemberId && (!node.targetDomain || node.targetDomain === p.domain)
          );
          if (!target) throw unavailable("协调员选择的目标领域无效");
          const items = queries.get(target.memberId) ?? [];
          items.push({ owner, node, question: line(q.question) });
          queries.set(target.memberId, items);
        }
      } catch {
        result.conflicts = participants.flatMap((p) => fallback(p, "协调算力不可用、预算触顶或输出无效"));
        result.tokens = budget.used;
        return result;
      }
      // Preserve deterministic member isolation: a targeted agent sees its own frozen tree and only questions routed to it.
      const replies = await Promise.all(
        participants.map(async (member) => {
          const directed = queries.get(member.memberId) ?? [];
          const suggestions: Suggestion[] = [],
            factIds: string[] = [],
            conflicts: Conflict[] = [];
          if (!directed.length) return { suggestions, factIds, conflicts };
          try {
            const output = await provider.turn(
              member.memberId,
              "member_proxy",
              runId,
              "Answer each targeted question within your own domain and delegation policy. Return {answers:[{memberId,nodeId,text,askHuman:boolean,facts:string[]}]}. memberId/nodeId identify the SOURCE question. Supply only actual retrieved evidence anchor IDs. Set askHuman for uncertain or ungrounded answers.",
              {
                domain: member.domain,
                policy: member.policy,
                ownBoundaries: member.nodes,
                questions: directed.map((q) => ({
                  memberId: q.owner.memberId,
                  nodeId: q.node.id,
                  question: q.question,
                  sourceBoundary: q.node.text
                })),
                excerpts: excerpts(hits)
              },
              budget
            );
            const answers = list(output.answers, directed.length);
            const seen = new Set<string>();
            for (const answer of answers) {
              const a = object(answer),
                origin = ref(a, participants);
              const q = directed.find((q) => q.owner.memberId === origin.memberId && q.node.id === origin.nodeId);
              const refKey = JSON.stringify([origin.memberId, origin.nodeId]);
              if (!q || seen.has(refKey) || typeof a.askHuman !== "boolean")
                throw unavailable("成员答复与定向提问不匹配");
              seen.add(refKey);
              const text = line(a.text),
                anchors = anchored(a.facts, hits);
              const changed = text !== q.node.text;
              const proposedOverride =
                changed &&
                q.node.tag === "HARD" &&
                q.owner.policy === "autonomous_ratify" &&
                member.policy !== "strict" &&
                !a.askHuman &&
                anchors.length > 0;
              // An authorized HARD alternative can enter the final human signoff bundle; it never takes effect here.
              const needsHuman =
                a.askHuman ||
                (changed &&
                  ((q.node.tag === "HARD" && !proposedOverride) ||
                    q.owner.policy === "strict" ||
                    member.policy === "strict")) ||
                (!anchors.length && (q.node.tag === "OPEN_Q" || (changed && q.node.tag === "FLEXIBLE")));
              suggestions.push({
                ...origin,
                text,
                needsHuman,
                anchors,
                ...(proposedOverride ? { proposedOverride: true } : {})
              });
              factIds.push(...anchors);
            }
            if (seen.size !== directed.length) throw unavailable("成员未答复全部定向问题");
          } catch {
            suggestions.length = 0;
            factIds.length = 0;
            for (const q of directed)
              conflicts.push({
                memberIds: [q.owner.memberId],
                nodeIds: [q.node.id],
                question: "目标成员算力未能确认：" + q.question,
                options: q.node.tag === "OPEN_Q" ? [] : [q.node.text]
              });
          }
          return { suggestions, factIds, conflicts };
        })
      );
      for (const reply of replies) {
        result.conflicts.push(...reply.conflicts);
        result.facts.push(...reply.factIds);
        for (const s of reply.suggestions) {
          const prior = result.suggestions.find((r) => r.memberId === s.memberId && r.nodeId === s.nodeId);
          if (prior && prior.text !== s.text)
            result.conflicts.push({
              memberIds: [s.memberId],
              nodeIds: [s.nodeId],
              question: "定向答复对同一边界有分歧",
              options: [prior.text, s.text]
            });
          else if (prior) {
            prior.needsHuman ||= s.needsHuman;
            prior.anchors = [...new Set([...prior.anchors, ...s.anchors])];
          } else result.suggestions.push(s);
        }
      }
      result.facts = [...new Set(result.facts)];
      result.tokens = budget.used;
      return result;
    }
  };
}

export function registerComputeRoutes(
  app: FastifyInstance,
  compute: ReturnType<typeof createCompute>,
  auth: (req: FastifyRequest) => { id: string },
  search: Search = () => []
) {
  const base = "/api/vnext/compute";
  const { vault } = compute.provider;
  app.get(base + "/me", async (req) => ({ ...vault.status(auth(req).id), allowCloud: cloudEnabled() }));
  app.put(base + "/me", async (req) => ({ ...vault.bind(auth(req).id, req.body), allowCloud: cloudEnabled() }));
  app.delete(base + "/me", async (req) => ({ ...vault.remove(auth(req).id), allowCloud: cloudEnabled() }));
  app.get(base + "/usage", async (req) => ({ items: compute.provider.usage(auth(req).id) }));
  app.post(base + "/grill", async (req) => {
    const id = auth(req).id,
      b = (req.body ?? {}) as Record<string, unknown>;
    const domain = field(b.domain, "领域", 100),
      goal = field(b.goal, "目标", 4000);
    if (b.answers !== undefined && (!Array.isArray(b.answers) || b.answers.length > 20))
      throw badRequest("访谈回答无效");
    const answers = ((b.answers as unknown[]) ?? []).map((a) => field(a, "回答", 1500));
    return compute.grill(id, domain, goal, answers, await search([goal, ...answers.slice(-2)].join(" ")));
  });
  app.post(base + "/check", async (req) => {
    const id = auth(req).id,
      b = (req.body ?? {}) as Record<string, unknown>;
    const result = await compute.checkOption({
      ownerId: id,
      runId: null,
      statement: field(b.proposal, "自定义方案", 4000),
      rationale: field(b.context, "上下文", 4000)
    });
    return { clear: result.passed, questions: result.questions };
  });
}
