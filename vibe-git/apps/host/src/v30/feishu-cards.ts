import type { v30 as V } from "@vibe-git/protocol";
import { hash } from "./repository.js";
const plain = (content: string) => ({ tag: "plain_text", content });
const line = (content: string) => ({ tag: "div", text: plain(content) });
const btn = (label: string, value: object, primary = false) => ({
  tag: "button",
  text: plain(label),
  value,
  type: primary ? "primary" : "default"
});
const actions = (...buttons: object[]) => ({ tag: "action", actions: buttons });
const card = (title: string, elements: object[]) => ({
  config: { wide_screen_mode: true, update_multi: true },
  header: { template: "blue", title: plain(title) },
  elements
});
const form = (label: string, value: object, fields: [string, string][]) => ({
  tag: "form",
  name: "form_" + (value as { action: string }).action,
  elements: [
    ...fields.map(([name, title]) => ({
      tag: "input",
      name,
      required: true,
      label: plain(title),
      placeholder: plain(title)
    })),
    { ...btn(label, value), name: "submit", action_type: "form_submit" }
  ]
});
const aiForm = (value: object) => [
  line("需要个人 AI 时，可在此私聊表单连接 OpenAI。密钥经飞书传到本机后加密保存。"),
  form("连接我的 AI 助手", { ...value, action: "bind_ai" }, [["key", "个人 OpenAI API Key"]])
];
const tiers = { HARD: "必须满足", FLEXIBLE: "可协商", DELEGATED: "交给助手", OPEN_Q: "待澄清" };
export function grillCard(
  run: V.Run,
  member: V.Member,
  draft: { question: string; nodes: V.BoundaryNode[] },
  revision: string
) {
  const base = { runId: run.id, memberId: member.id, revision };
  return card("整理我的想法 · " + run.title, [
    line(draft.question),
    ...draft.nodes.flatMap((n) => [
      line(tiers[n.tier] + " · " + n.statement),
      ...(n.domain === member.roles[0] || member.roles.includes(n.domain)
        ? [
            actions(
              ...(["HARD", "FLEXIBLE", "DELEGATED"] as const).map((tier) =>
                btn(tiers[tier], { ...base, action: "tier", nodeId: n.id, tier }, n.tier === tier)
              )
            )
          ]
        : [])
    ]),
    actions(btn("确认我的想法", { ...base, action: "grill_freeze" }, true)),
    ...(!member.computeBackend.primary.credentialVaultRef ? aiForm(base) : [])
  ]);
}
export const notice = (title: string, text: string) => card(title, [line(text)]);
export function askCard(run: V.Run, memberId: string, msg: V.NegotiationMessage, options: string[]) {
  return card("请你确认 · " + run.title, [
    line(msg.body),
    line("直接回复这条私聊，或选择下方答案。"),
    ...options
      .slice(0, 5)
      .map((answer) => actions(btn(answer, { action: "answer", runId: run.id, memberId, askId: msg.id, answer }))),
    form("提交回答", { action: "answer", runId: run.id, memberId, askId: msg.id }, [["answer", "你的回答"]])
  ]);
}
const anchor = (a: V.FactAnchor) => {
  switch (a.kind) {
    case "clause":
      return "条款 " + a.clauseId + " · 修订 " + a.revision;
    case "grill":
      return "访谈边界 " + a.nodeId;
    case "doc":
      return "文档 " + a.docId + " · " + a.sectionId;
    case "code":
      return a.path + " 第 " + a.startLine + "–" + a.endLine + " 行";
  }
};
export function decisionCard(c: V.DecisionCard, member: V.Member) {
  const memberId = member.id;
  const base = { runId: c.runId, cardId: c.id, memberId, revision: hash(JSON.stringify(c)) };
  const value = (action: string, extra = {}) => ({ ...base, action, ...extra });
  const els: object[] = [line(c.summary), ...c.evidenceAnchors.map((a) => line(anchor(a)))];
  if (c.selectedOutcome)
    els.push(line("当前结论 · " + c.selectedOutcome.finalStatement + "\n理由 · " + c.selectedOutcome.rationale));
  if (c.status === "OPEN")
    for (const o of c.options)
      els.push(
        line(o.id + " · " + o.label + "\n" + o.tradeOffs),
        actions(btn("选择 " + o.id, value("preset", { option: o.id })))
      );
  if (
    c.status === "OPEN" ||
    (c.customOptionD?.authorMemberId === memberId && c.status === "VALIDATING_CUSTOM_OPTION")
  ) {
    if (c.customOptionD)
      els.push(
        line("方案 D · " + c.customOptionD.statement + "\n" + (c.customOptionD.ambiguityNotes ?? "正在核对表述"))
      );
    if (!member.computeBackend.primary.credentialVaultRef) els.push(...aiForm(base));
    els.push(
      form("提交方案 D", value("custom"), [
        ["statement", "方案 D 的具体结论"],
        ["rationale", "理由与验收条件"]
      ])
    );
    if (c.status === "VALIDATING_CUSTOM_OPTION")
      els.push(
        actions(
          ...(c.customOptionD?.checkStatus === "clear" ? [btn("确认方案 D", value("confirm_d"), true)] : []),
          btn("撤回草案", value("withdraw_d"))
        )
      );
  }
  if (c.status === "AWAITING_COSIGN" && !c.selectedOutcome?.decidedByMemberIds.includes(memberId))
    els.push(
      actions(btn("同意共签", value("agree"), true)),
      form("驳回", value("bounce"), [["rationale", "需要调整的原因"]])
    );
  if (c.status === "MICRO_SYNC_RECOMMENDED")
    els.push(
      line(c.microSyncBriefMarkdown ?? "请用 5 分钟对齐剩余分歧。"),
      form("提交微对齐结论", value("micro_sync"), [
        ["statement", "共同确认的结论"],
        ["rationale", "选择理由"]
      ])
    );
  if (c.status === "RESOLVED") els.push(line("已完成共签"));
  return card("团队决策 · " + c.title, els);
}
// Split long plain text at code point boundaries. Joining the pieces restores the exact canonical text.
function textBlocks(value: string) {
  const blocks: ReturnType<typeof line>[] = [];
  let chunk = "",
    bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes + size > 8000) {
      blocks.push(line(chunk));
      chunk = "";
      bytes = 0;
    }
    chunk += char;
    bytes += size;
  }
  blocks.push(line(chunk));
  return blocks;
}
export function signCards(run: V.Run, memberId: string, spec: V.ZeroTranslationSpecView) {
  const els: object[] = [];
  for (const c of spec.clauses)
    els.push(
      line((spec.relevantClauseIds.includes(c.clauseId) ? "与你有关 · " : "") + c.title),
      ...textBlocks(c.canonicalText)
    );
  for (const c of spec.concessions)
    els.push(...textBlocks("已协商调整 · " + c.originalText + "\n共同结论 · " + c.canonicalText));
  for (const [label, list] of [
    ["你提供", spec.give],
    ["你接收", spec.get]
  ] as const)
    for (const c of list) els.push(...textBlocks(label + " · " + c.title + "\n" + c.signature));
  const base = { runId: run.id, memberId, specHash: spec.specHash };
  const signed = (id: string) => spec.signoffs.some((s) => s.memberId === id && s.specHash === spec.specHash);
  if (signed(memberId)) els.push(line("你已核对并签收这一版规范。"));
  else if (spec.requiredMemberIds.includes(memberId))
    els.push(actions(btn("我已核对，确认签收", { ...base, action: "sign" }, true)));
  if (
    memberId === run.sponsorMemberId &&
    spec.requiredMemberIds.every(signed) &&
    run.status === "AWAITING_SIGNOFF"
  )
    els.push(actions(btn("冻结并开始执行", { ...base, action: "freeze" }, true)));
  if (run.status === "FROZEN_EXECUTING") els.push(line("规范已冻结，团队可以开始执行。"));
  const pages: object[][] = [[]];
  let bytes = 0;
  for (const element of els) {
    const size = Buffer.byteLength(JSON.stringify(element));
    if (bytes + size > 24000 || pages.at(-1)!.length >= 45) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1)!.push(element);
    bytes += size;
  }
  return pages.map((elements, i) =>
    card("共识签收 · " + run.title + (pages.length > 1 ? " · " + (i + 1) + "/" + pages.length : ""), elements)
  );
}
