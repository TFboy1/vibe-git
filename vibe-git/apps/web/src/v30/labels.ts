import type { v30 as V } from "@vibe-git/protocol";
export const starterPrompts = ["给登录接口加上刷新令牌，老用户不能掉线","梳理新版埋点方案，对齐前后端字段","设计扫码登录流程，明确交互与安全边界"];

export const roles = {
  pm: "产品",
  design: "设计",
  frontend: "前端",
  backend: "后端",
  mobile: "移动端",
  infra: "基建",
  qa: "测试",
  lead: "负责人"
} satisfies Record<V.DomainRole, string>;
export const kinds = { stakeholder: "业务 / 产品 / 设计", code: "研发成员" };
export const modes = {
  tiered: "智能协商（推荐：可试探让步，签收前确认）",
  strict: "严格把关（遇分歧先问我）",
  autonomous_ratify: "全权代理（谈完统一签收）"
} satisfies Record<V.DelegationMode, string>;
export const tiers = { HARD: "红线", FLEXIBLE: "偏好", DELEGATED: "放权", OPEN_Q: "待回答" } satisfies Record<
  V.EpistemicTier,
  string
>;
export const tierHelp = { HARD: "不可妥协", FLEXIBLE: "可协商", DELEGATED: "AI 自主定", OPEN_Q: "待对方回答" };
export const backends = {
  api_key: "网页直连（API Key）",
  codex_local: "本机 Codex",
  orca_orchestration: "Orca 多代理"
};
export const providers = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  openai_compatible: "兼容 OpenAI 的服务"
};
export const statuses = {
  GRILLING: "梳理想法",
  NEGOTIATING: "自动协商中",
  AWAITING_DECISIONS: "等待拍板",
  AWAITING_SIGNOFF: "等待签收",
  OVERLAP_BLOCKED: "等待上游",
  FROZEN_EXECUTING: "交付中",
  COMPLETED: "已完成",
  ABORTED: "已中止"
} satisfies Record<V.Run["status"], string>;
export const cardStatuses = {
  OPEN: "待选方案",
  VALIDATING_CUSTOM_OPTION: "核对自定义方案",
  AWAITING_COSIGN: "等待共签",
  MICRO_SYNC_RECOMMENDED: "需要当面商量",
  RESOLVED: "已达成共识",
  DISMISSED: "已撤销"
} satisfies Record<V.DecisionCard["status"], string>;
export const checks = {
  checking: "检查中",
  clear: "表述清楚",
  ambiguous: "还需澄清",
  confirmed: "已确认",
  failed: "检查未完成"
};
export const phases = { FACTS: "核对事实", CONVERGENCE: "集中讨论分歧", RESIDUAL: "梳理剩余问题" };
export const messages = {
  CLARIFY_QUERY: "询问事实",
  QUERY_RESPONSE: "事实答复",
  CHALLENGE: "提出异议",
  CONCESSION_PROPOSAL: "提出让步",
  CONTRACT_DRAFT: "拟定接口约定",
  ASK_HUMAN: "需要你回答",
  HUMAN_REPLY: "成员答复"
} satisfies Record<V.NegotiationMessage["kind"], string>;
export const stops = {
  NO_PROGRESS: "无新进展，转为人工拍板",
  MAX_ROUNDS: "已达轮次上限",
  TOKEN_BUDGET: "已达预算上限",
  TIME_BUDGET: "已达时间上限"
};
export const jobs = {
  DISPATCHING: "正在分配",
  RUNNING_SERVER_PROXY: "云端处理中",
  RUNNING_LOCAL_RUNNER: "本机处理中",
  QUEUED_OFFLINE: "本机离线",
  WAITING_WAKEUP: "等待本机上线",
  PAUSED_ASK_HUMAN: "等待成员答复",
  COMPLETED: "已完成",
  TIMED_OUT_ESCALATED: "超时待处置"
} satisfies Record<V.DispatchJobStatus, string>;
export const tasks = {
  PENDING: "尚未开始",
  READY: "可以开始",
  IN_PROGRESS: "进行中",
  BLOCKED: "遇到阻塞",
  AWAITING_VERIFY: "待验收",
  DONE: "已完成"
} satisfies Record<V.WorkstreamTask["status"], string>;
export const platforms = { feishu: "飞书", wecom: "企业微信", dingtalk: "钉钉", slack: "Slack" };
export const deliveries = { sending: "待投递", sent: "已送达", failed: "失败", unconfirmed: "待确认送达" };
export const signals = { FLAG_FOLLOWUP: "后续跟进", FATAL_BLOCKER: "交付阻塞" };
export const permissions = {
  space_admin: "空间管理员",
  sponsor: "发起人",
  dri: "领域主责",
  member: "成员",
  viewer: "只读"
};
export const shortSha = (sha: string) => sha.slice(0, 7);
export function formatTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes())
  );
}
export function anchorLabel(a: V.FactAnchor) {
  switch (a.kind) {
    case "code":
      return (
        a.repoId + " · " + a.path + " 第 " + a.startLine + (a.endLine === a.startLine ? "" : "–" + a.endLine) + " 行"
      );
    case "doc":
      return a.docId + " · 第 " + a.revision + " 版 · " + a.sectionId;
    case "clause":
      return a.clauseId + " · 第 " + a.revision + " 版";
    case "grill":
      return "访谈边界 · " + a.nodeId;
  }
}
export function cardNeedsMe(card: V.DecisionCard, id: string) {
  const voter = [...card.approverMemberIds, ...card.cosignerMemberIds].includes(id);
  switch (card.status) {
    case "OPEN":
      return voter;
    case "AWAITING_COSIGN":
      return voter && !card.selectedOutcome?.decidedByMemberIds.includes(id);
    case "VALIDATING_CUSTOM_OPTION":
      return card.customOptionD?.authorMemberId === id && card.customOptionD.checkStatus !== "checking";
    case "MICRO_SYNC_RECOMMENDED":
      return voter || card.tieBreakerMemberId === id;
    default:
      return false;
  }
}
