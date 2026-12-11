export interface AssistantReply {
  text: string;
  sections?: { title: string; description: string; example: string; more?: string[] }[];
  inviteUrl?: string;
  pendingAction?: { pendingId: string; summary: string; expiresAt: string };
  form?: "ai" | "notification" | "mirror" | "feishu" | "runner";
}

export interface SettingField { name: string; label: string; secret?: boolean; optional?: boolean; options?: string[] }
export const assistantForms: Record<NonNullable<AssistantReply["form"]>, SettingField[]> = {
  ai: [{ name: "provider", label: "供应商", options: ["openai", "openai_compatible", "anthropic", "google"] },
    { name: "model", label: "模型" }, { name: "baseUrl", label: "兼容 API 基址", optional: true },
    { name: "apiKey", label: "个人 API Key", secret: true }],
  notification: [{ name: "memberId", label: "成员 ID 或姓名" }, { name: "platform", label: "平台", options: ["feishu", "wecom", "dingtalk", "slack"] },
    { name: "recipient", label: "单用户 ID" }, { name: "webhookUrl", label: "应用消息 API（留空使用平台默认地址）", optional: true },
    { name: "appId", label: "AgentID / RobotCode", optional: true },
    { name: "accessToken", label: "应用访问令牌（留空沿用）", optional: true, secret: true },
    { name: "signingSecret", label: "签名密钥（留空沿用）", optional: true, secret: true },
    { name: "enabled", label: "启用私聊通知", options: ["开启", "关闭"] }],
  mirror: [{ name: "repoId", label: "仓库标识" }, { name: "kind", label: "凭据类型", options: ["access_token", "deploy_key", "none"] },
    { name: "value", label: "只读凭据", optional: true, secret: true }, { name: "webhookSecret", label: "Webhook 密钥", optional: true, secret: true }],
  feishu: [{ name: "appId", label: "App ID" }, { name: "appSecret", label: "App Secret", secret: true },
    { name: "connectionMode", label: "连接方式", options: ["long_connection", "webhook"] },
    { name: "verificationToken", label: "Verification Token", optional: true, secret: true }, { name: "encryptKey", label: "Encrypt Key", optional: true, secret: true }],
  runner: [{ name: "kind", label: "个人算力", options: ["codex_local", "orca_orchestration", "api_key"] },
    { name: "orcaAgentId", label: "Orca Agent ID", optional: true }, { name: "orcaEnvironment", label: "Orca 环境", optional: true },
    { name: "fallback", label: "离线时使用个人 API Key", options: ["关闭", "开启"] }]
};

export function assistantCommand(message: string) {
  const text = message.trim().replace(/[。！!？?]+$/, "").trim().toLowerCase();
  if (["/help", "/帮助", "有哪些设置", "你能帮我做什么"].includes(text)) return "help";
  if (["/status", "/进度", "查看谁还没提交", "查看团队进度"].includes(text)) return "status";
  if (["/invite", "生成邀请链接"].includes(text)) return "invite";
}

// Keep product requirements in the interview. An explicit /config works for any wording.
export function containsCredential(text: string) {
  return /(?:-----BEGIN [\w ]*PRIVATE KEY-----|Bearer\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{6,}|(?:api[ _-]?key|app[ _-]?secret|access[ _-]?token|verification[ _-]?token|encrypt[ _-]?key|密钥|口令|邀请码)\s*[:：=]\s*\S+|[#?&](?:invite|token|ticket)=[^\s&]+|https?:\/\/[^\s/]+:[^\s/]+@)/i.test(text);
}
export function isSettingsMessage(message: string) {
  const text = message.trim().replace(/^(?:请(?:你)?|帮我|麻烦)(?:帮我)?\s*/, "")
    .replace(/([\u3400-\u9fff])\s+(?=[A-Za-z])/g, "$1");
  if (assistantCommand(text) || /^\/(?:config|assistant)(?:\s|$)/i.test(text) || containsCredential(text)) return true;
  if (/(?:功能|页面|系统|产品)(?:应当|应该|必须|需要|要支持)|(?:时|之前|之后)(?:应当|应该|必须|需要)/.test(text)) return false;
  if (/^(?:取消|重命名|修改|调整|增减)(?:此|这个|当前|本次)?议题|^(?:把|将).{1,70}(?:(?:加入|移出)(?:此|这个|当前)?议题|议题.{0,35}(?:改名|改为|改成))/.test(text)) return true;
  return /^(?:把|将|给|为).{1,70}(?:移出空间|移除成员|设为.{0,8}管理员|设为只读|改为.{0,8}角色|解绑飞书|建协商群|加入协商群|邀请.{0,18}机器人)/.test(text)
    || /^(?:解绑.{1,35}的飞书|(?:立即|自动)导出规范|(?:把|将)(?:规范(?:自动)?导出到|协商群切换到|.{1,32}的?(?:负责模块|角色|镜像)改为)|配置本机\s*Runner|同步(?:所有|全部)仓库)/i.test(text)
    || /^(?:(?:自动)?(?:建|创建)(?:立)?(?:飞书)?协商群|(?:邀请|添加).{0,40}(?:机器人|cli_)|(?:移除|删除|解绑|释放|添加|同步|编辑|配置|开启|启用|关闭|禁用|切换|连接|设置|导出|导入|上传|保存|查看|查询|检查|生成|触发|列出|修改|更新)\s*(?:(?:我|团队|空间|成员|队友)的?)?(?:飞书|成员|机器人|代码仓|仓库|镜像|Git|PRD|文档|规范|导出|RBAC|管理员|角色|授权|委托|AI|算力|通知|私聊|治理|用量|Token|进度|邀请|谁|权限|协商群|Runner)|(?:把|将)我的(?:角色|授权|委托|昵称|名字)|谁(?:还没|未|已)(?:提交|签收))/i.test(text);
}
