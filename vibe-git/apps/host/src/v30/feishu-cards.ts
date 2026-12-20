import { v30 as V } from "@vibe-git/protocol";
import { decisionRevision } from "./decisions.js";
import { runStatus, type RunTodo } from "./progress.js";
export { runStatus };
const plain = (content: string) => ({ tag: "plain_text", content });
const line = (content: string) => ({ tag: "div", text: plain(content) });
const btn = (label: string, value: object, primary = false) => ({
  tag: "button",
  text: plain(label),
  value,
  type: primary ? "primary" : "default"
});
const actions = (...buttons: object[]) => ({ tag: "action", actions: buttons });
const card = (title: string, elements: object[], template = "blue") => ({
  config: { wide_screen_mode: true, update_multi: true },
  header: { template, title: plain(title) },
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
export interface FeishuOnboardState {
  completed: boolean;
  role: V.DomainRole;
  mode: "fast" | "full";
  delegation: V.DelegationMode;
  goalKind: "new_feature" | "change_align" | "quick_chat";
  pendingTopic?: string;
  // null reserves the next message for a new topic. A run id explicitly selects a conversation.
  topicRunId?: string | null;
}
const roles: Record<V.DomainRole, string> = {
  pm: "产品 / 业务", design: "设计", frontend: "前端", backend: "后端", qa: "测试", lead: "负责人",
  mobile: "移动端", infra: "基础设施"
};
const goals = {
  new_feature: "快速梳理（推荐 · 1–2 轮）", change_align: "深度梳理（完整访谈）", quick_chat: "先聊聊想法"
};
const delegations: Record<V.DelegationMode, string> = {
  tiered: "智能协商（推荐）", strict: "严格先问我", autonomous_ratify: "全权代理谈完再批"
};
export const thinkingCard = (title: string, detail: string) => card(title, [line(detail)], "wathet");
export const helpCard = (r: V.AssistantReply) => card("空间设置 · /help", [
  line(r.text), ...(r.sections ?? []).map(s => line(s.title + "\n" + s.description + "\n试试「" + [s.example, ...(s.more ?? [])].join("」「") + "」")),
  line("/status 查看进度 · /invite 生成邀请 · /config 加一句设置请求")
]);
export const progressCard = (run: V.Run, text: string) => card("团队进度 · " + run.title, [line(text)], "green");
export function assistantCard(r: V.AssistantReply, memberId: string, target: string) {
  if (r.sections) return helpCard(r);
  const value = { memberId, target }, elements: object[] = [line(r.text)];
  if (r.pendingAction) {
    const pending = { ...value, pendingId: r.pendingAction.pendingId };
    elements.push(actions(btn("确认执行", { ...pending, action: "assistant_confirm" }, true), btn("取消", { ...pending, action: "assistant_cancel" })));
  }
  if (r.inviteUrl) elements.push(actions({ tag: "button", text: plain("打开邀请链接"), url: r.inviteUrl }));
  if (r.form) {
    const body = form("保存设置", { ...value, action: "assistant_form", form: r.form }, []);
    body.elements.unshift(...V.assistantForms[r.form].map(f => ({ tag: "input", name: f.name, required: !f.optional,
      label: plain(f.label), placeholder: plain(f.options?.join(" / ") ?? f.label) })));
    elements.push(body);
  }
  return card(r.pendingAction ? "请确认空间操作" : "空间助手", elements, r.pendingAction ? "orange" : "blue");
}
export function onboardCard(member: V.Member, state: FeishuOnboardState, roleProtected = false) {
  const memberId = member.id;
  const preview = Array.from(state.pendingTopic ?? "");
  const roleButton = (role: V.DomainRole) => btn(roles[role], { action: "onboard_role", memberId, role }, state.role === role);
  return card("开始协作前，先点选 3 个问题", [
    ...(preview.length ? [line("已记住你刚发的内容：「" + preview.slice(0, 100).join("") +
      (preview.length > 100 ? "…" : "") + "」，先点选下面 3 个问题（约 10 秒），点确认后马上开始梳理！")] : []),
    line("问题 1 · 你的角色是什么？"),
    ...(roleProtected ? [line("当前角色「" + roles[member.roles[0]!] + "」受空间权限策略保护。如需变更，请联系空间管理员。")] : []),
    actions(roleButton("pm"), roleButton("design"), roleButton("frontend")),
    actions(roleButton("backend"), roleButton("qa"), roleButton("lead"),
      ...(["mobile", "infra"].includes(state.role) ? [roleButton(state.role)] : [])),
    line("问题 2 · 这次想怎么梳理？"),
    actions(...Object.entries(goals).map(([goalKind, label]) =>
      btn(label, { action: "onboard_goal", memberId, goalKind }, state.goalKind === goalKind))),
    line("问题 3 · 遇到分歧时，AI 帮我把握到什么程度？"),
    actions(...Object.entries(delegations).map(([delegation, label]) =>
      btn(label, { action: "onboard_delegation", memberId, delegation }, state.delegation === delegation))),
    actions(btn(preview.length ? "选好了，开始梳理「" + preview.slice(0, 12).join("") + "」→" : "选好了，下一步输入需求 →",
      { action: "onboard_confirm", memberId }, true), btn("查看进行中的议题", { action: "onboard_list", memberId }))
  ]);
}
export function startTopicCard(member: V.Member, state: FeishuOnboardState) {
  const topic = { action: "onboard_topic", memberId: member.id };
  return card("已就绪：" + [roles[state.role], state.mode === "fast" ? "快速梳理" : "深度梳理", delegations[state.delegation]].join(" · "), [
    ...["给登录加刷新令牌，老用户不掉线", "对齐前后端新接口字段与错误码", "梳理新功能核心交互与异常态"]
      .map(text => actions(btn(text, { ...topic, topic: text }))),
    form("开始整理需求", topic, [["topic", "说说你想做的需求"]]),
    line("也可以直接发一条私聊消息开始"),
    actions(btn("重新选择角色与偏好", { action: "onboard_open", memberId: member.id }))
  ]);
}
export function activeRunsCard(member: V.Member, runs: V.Run[], page = 0) {
  const memberId = member.id, size = 12;
  page = Math.max(0, Math.min(page, Math.ceil(runs.length / size) - 1));
  return card("进行中的议题", [
    ...(!runs.length ? [line("你目前没有进行中的议题。")] : []),
    ...runs.slice(page * size, (page + 1) * size).flatMap(run => [
      line(run.title + " · " + runStatus[run.status]),
      actions(btn("继续这个议题", { action: "onboard_resume", memberId, runId: run.id }))
    ]),
    actions(...(page ? [btn("上一页", { action: "onboard_list", memberId, page: page - 1 })] : []),
      ...((page + 1) * size < runs.length ? [btn("下一页", { action: "onboard_list", memberId, page: page + 1 })] : []),
      btn("发起新需求", { action: "onboard_open", memberId }, true))
  ]);
}
const tiers = { HARD: "必须满足", FLEXIBLE: "可协商", DELEGATED: "交给助手", OPEN_Q: "待澄清" };
export interface GrillCardDraft {
  question: string;
  nodes: V.BoundaryNode[];
  questions?: { id: string; title: string; body: string; options?: string[]; recommendedAnswer: string }[];
  frontierEmpty?: boolean;
  pendingBranches?: string[];
}
export function grillCard(
  run: V.Run,
  member: V.Member,
  draft: GrillCardDraft,
  revision: string
) {
  const base = { runId: run.id, memberId: member.id, revision };
  const questions = draft.questions ?? [], only = questions.length === 1 ? questions[0] : undefined;
  return card("整理我的想法 · " + run.title, [
    ...(questions.length ? questions.map((q, i) => line("❓ Q" + (i + 1) + " - " + q.title + "\n" + q.body + "\n➡️ 推荐：" + q.recommendedAnswer)) : [line(draft.question)]),
    ...(draft.pendingBranches?.length ? [line("待展开分支：" + draft.pendingBranches.join("、"))] : []),
    ...(!draft.frontierEmpty ? [
      ...(questions.length ? [actions(btn("全部接受推荐，进入下一轮 →", { ...base, action: "grill_accept_recommended" }, true))] : []),
      ...(only?.options && only.options.length >= 2 && only.options.length <= 4
        ? [actions(...only.options.map(option => btn(option, { ...base, action: "grill_answer_option", questionId: only.id, option })))] : []),
      line(questions.length ? "直接回复私聊文字可逐题作答或修改某题，或点上方按钮按推荐继续追问" : "直接回复私聊文字，补充你的想法或修改意见。"),
      form("提交回答", { ...base, action: "grill_reply" }, [["answer", "你的回答或修改意见"]])
    ] : []),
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
    actions(btn(draft.frontierEmpty ? "设计树已厘清 · 确认我的想法" : questions.length ? "提前确认我的想法" : "确认我的想法",
      { ...base, action: "grill_freeze" }, !!draft.frontierEmpty || !questions.length)),
    ...(!V.canRunOnHost(member.computeBackend.primary) ? aiForm(base) : [])
  ]);
}
export const notice = (title: string, text: string) => card(title, [line(text)]);
export const groupHelpCard = () => notice("群内空间助手", "在群里 @我，说「汇报一下进度」「催一下队友」或「把这个群设为汇报群」。发送 /help 查看用法。");
export const reportCard = (run: V.Run, lines: string[]) => card((run.status === "COMPLETED" ? "🎉 议题已完成 · " : "团队汇报 · ") + run.title, lines.flatMap(textBlocks), "green");
export const actionNotice = (title: string, detail: string, label: string, value: object) =>
  card(title, [line(detail), actions(btn(label, value, true))]);
export const nudgeCard = (run: V.Run, memberId: string, todos: RunTodo[], note?: string) =>
  card("催办提醒 · " + run.title, [
    line(note || "队友提醒你处理以下待办。"),
    ...todos.map(t => actions(btn(t.label, { action: "open_todo", runId: run.id, memberId, kind: t.kind, id: t.id })))
  ], "orange");
export const groupNudgeCard = (run: V.Run, targets: { open: string; labels: string[] }[], note?: string) =>
  card("团队待办提醒 · " + run.title, [
    ...(note ? [line(note)] : []),
    ...targets.flatMap(t => [{ tag: "div", text: { tag: "lark_md", content: '<at id=' + t.open + '></at>' } }, line(t.labels.join("；"))])
  ], "orange");
export const aiSetupCard = (run: V.Run, memberId: string, detail: string, retryInput: string) => card("访谈需要 AI · " + run.title, [
  line(detail), ...aiForm({ runId: run.id, memberId, retryInput })
]);
export const inviteCard = (run: V.Run, memberId: string) => card("邀请你参与 · " + run.title, [
  line("进入议题后，直接私聊回复你的想法即可开始梳理。"),
  actions(btn("继续这个议题", { action: "onboard_resume", memberId, runId: run.id }, true))
]);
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
export function decisionCard(c: V.DecisionCard, member: V.Member, error?: string) {
  const memberId = member.id;
  const base = { runId: c.runId, cardId: c.id, memberId, revision: decisionRevision(c) };
  const value = (action: string, extra = {}) => ({ ...base, action, ...extra });
  const els: object[] = [...(error ? [line(error)] : []), line(c.summary), ...c.evidenceAnchors.map((a) => line(anchor(a)))];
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
        line("方案 D · " + c.customOptionD.statement + "\n" + (c.customOptionD.checkStatus === "failed"
          ? "核对未完成，可修改后重新提交或撤回。" : c.customOptionD.ambiguityNotes ?? "正在核对表述"))
      );
    if (!V.canRunOnHost(member.computeBackend.primary)) els.push(...aiForm(base));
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
