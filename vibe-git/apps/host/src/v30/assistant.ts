import { Type as T, type Static, type TProperties } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, DomainError, forbidden, invalidState } from "../domain/errors.js";
import { backendInput, credentialInput, selectBackend } from "./compute.js";
import { cancelInput, createRun, defaultRunParticipants, managedRun, updateRun } from "./create-run.js";
import { approveOwnership, confirmDone, ownershipInbox, realign, resolveOverlap } from "./guardrails.js";
import { freeze } from "./spec.js";
import type { Negotiator } from "./negotiation.js";
import type { FeishuBridge } from "./feishu-bridge.js";
import { exportInput, type GitExporter } from "./git-export.js";
import { tokenAudit } from "./governance.js";
import { imEndpoints, type ImGateway } from "./im-gateway.js";
import { uploadDocument } from "./index-engine.js";
import { changeMember, checkMemberChange, updateProfile } from "./members.js";
import { mirrorSettings, updateMirror, type Mirrors } from "./mirror.js";
import { runReport, runStatus } from "./progress.js";
import { admin, authorize, policy, updatePolicy } from "./rbac.js";
import { setSharedComputeEnabled } from "./shared-compute.js";
import { check, hash, uid, type Repository } from "./repository.js";

const sections = [
  { title: "议题管理", description: "建题、调整参与人、推进协商与冻结，处理离线代理、依赖和执行验收。", example: "新建一个议题叫支付验收", more: ["查看议题列表", "查看当前议题详情", "修改当前议题标题为支付验收", "把张三加入当前议题", "重试协商", "把议题冻结", "指定张三为代理", "声明依赖上游议题", "中止并重新对齐", "审批越界路径", "确认任务完成", "取消此议题"] },
  { title: "成员与邀请", description: "邀请队友、修改成员资料、移出成员或解绑飞书。移出会撤销登录，保留历史署名。", example: "生成邀请链接", more: ["把张三移出空间", "解绑张三的飞书", "把张三的角色改为设计"] },
  { title: "我的角色与 AI", description: "连接个人模型或 Runner。管理员可以为没有算力的队友开启队长共享算力。", example: "把我的角色改为后端，遇到分歧先问我", more: ["配置我的 AI", "配置本机 Runner", "开启共享算力", "关闭共享算力"] },
  { title: "代码仓与 PRD", description: "管理镜像、分支、同步间隔、凭据与 Webhook，保存 PRD 并建立索引。", example: "同步所有仓库", more: ["添加仓库 api，地址 https://git.example.com/team/api.git", "将 api 镜像改为每小时同步 main 分支", "配置镜像凭据", "删除镜像 api", "保存 PRD 退款流程，正文为原路退回"] },
  { title: "飞书机器人与协商群", description: "接入机器人、邀请外部助手参与协商，选择接收里程碑更新的汇报群。", example: "把这个群设为汇报群", more: ["开启群聊汇报 oc_xxx", "关闭群聊汇报", "自动建协商群", "邀请张三的机器人 cli_xxx 加入协商群", "配置飞书接入", "解绑飞书机器人"] },
  { title: "规范导出", description: "指定 Git 仓库和分支，选择冻结时自动导出，也可立即导出规范与决议。", example: "立即导出规范", more: ["将规范自动导出到 https://git.example.com/team/docs.git 的 spec 分支"] },
  { title: "权限与通知", description: "汇报进度和阻塞。发起人或管理员可私聊催队友，在群里精准提醒待办成员。", example: "汇报一下进度", more: ["把进度发到群里", "在群里催一下", "催张三", "谁还没签收", "开启 RBAC", "将张三设为管理员", "配置私聊通知", "查看团队 Token 用量"] }
];
const tool = <N extends string, P extends TProperties>(name: N, args: P) => V.object({ tool: T.Literal(name), ...args });
const memberArg = { memberId: V.str };
const profileArgs = T.Partial(T.Omit(V.MemberProfile, ["imHandles"])).properties;
const mirrorArgs = { branch: mirrorSettings.branch, moduleIds: mirrorSettings.moduleIds, syncIntervalSec: mirrorSettings.syncIntervalSec };
const formNames = V.choice("ai", "notification", "mirror", "feishu", "runner");
const runArg = { runId: V.str }, optionalRun = { runId: T.Optional(V.str) };
const chatId = T.Optional(T.String({ pattern: "^oc_[A-Za-z0-9_-]+$" }));
const actionSchema = T.Union([
  tool("answer", { text: T.String({ minLength: 1, maxLength: 2000 }) }), tool("show_help", {}),
  tool("get_team_progress", {}), tool("create_invite_link", {}), tool("get_governance_summary", {}),
  tool("report_progress", { ...optionalRun, postToGroup: T.Optional(T.Boolean()), chatId }),
  tool("nudge_members", { ...optionalRun, memberIds: T.Optional(V.ids), inGroup: T.Optional(T.Boolean()), chatId, note: T.Optional(V.str),
    step: T.Optional(V.choice("idea", "ask", "decision", "sign", "task")) }),
  tool("list_runs", { includeFinished: T.Optional(T.Boolean()) }), tool("get_run_detail", runArg),
  tool("create_run", { title: V.str, objective: T.Optional(V.str), participantMemberIds: T.Optional(V.ids) }),
  tool("start_negotiation", runArg), tool("freeze_run", runArg),
  tool("escalate_offline_job", { ...runArg, jobId: T.Optional(V.str), memberId: T.Optional(V.str),
    action: V.choice("acting_dri", "exclude"), reason: V.str, actingMemberId: T.Optional(V.str) }),
  tool("resolve_overlap", { ...runArg, dependsOnRunIds: T.Array(V.str, { minItems: 1, uniqueItems: true }) }),
  tool("abort_and_realign", runArg),
  tool("approve_ownership", { ...runArg, taskId: V.str, note: V.str }),
  tool("confirm_task_done", { ...runArg, taskId: V.str }),
  tool("configure_report_chat", { enabled: T.Boolean(), chatId }), tool("configure_shared_compute", { enabled: T.Boolean() }),
  tool("rename_run", { runId: V.str, title: V.str }),
  tool("update_run_participants", { runId: V.str, participantMemberIds: V.ids }),
  tool("cancel_run", { runId: V.str, ...cancelInput.properties }),
  tool("update_my_profile", profileArgs), tool("update_member_profile", { ...memberArg, ...profileArgs }),
  tool("remove_member", memberArg), tool("unbind_member_feishu", memberArg), tool("unbind_feishu_app", {}),
  tool("auto_create_relay_group", V.relayInput.properties), tool("invite_external_bot", V.botInput.properties),
  tool("configure_relay", { chatId: T.String(), allowExternalAgentReplies: T.Boolean() }),
  tool("add_repo_mirror", { repoId: V.str, remote: V.str, ...mirrorArgs }), tool("update_repo_mirror", { repoId: V.str, ...mirrorArgs }),
  tool("sync_repo_mirrors", { repoId: T.Optional(V.str) }), tool("delete_repo_mirror", { repoId: V.str }),
  tool("save_prd", { docId: V.str, title: V.str, markdown: V.str }),
  tool("configure_git_export", exportInput.properties), tool("trigger_git_export", {}),
  tool("configure_rbac", { rbacEnabled: T.Optional(T.Boolean()), memberId: T.Optional(V.str), role: T.Optional(V.SpaceRbacRole) }),
  tool("open_setting_form", { form: formNames })
]);
type Action = Static<typeof actionSchema>;
type Destructive = Extract<Action, { tool: "remove_member" | "unbind_feishu_app" | "delete_repo_mirror" | "cancel_run" | "abort_and_realign" }>;
export const assistantInput = V.object({ message: T.String({ minLength: 1, maxLength: 12000, pattern: "\\S" }), ...optionalRun, chatId, confirmToken: T.Optional(V.str) });
export const confirmInput = V.object({ pendingId: V.str, approve: T.Boolean() });
export const settingInput = V.object({ form: formNames, fields: T.Record(T.String(), T.String({ maxLength: 16384 })) });
const containsSecret = (text: string) => V.containsCredential(text) || /\b[A-Za-z0-9_-]{43,}\b/.test(text);
const formLabels = { ai: "个人 AI", notification: "私聊通知", mirror: "镜像凭据", feishu: "飞书接入", runner: "本机 Runner" };

export class SpaceAssistant {
  constructor(private repo: Repository, private engine: Negotiator, private mirrors: Mirrors, private exporter: GitExporter,
    private bridge: FeishuBridge, private gateway: ImGateway) {}

  private help(m: V.Member): V.AssistantReply {
    const s = m.spaceId, c = this.bridge.config(s), p = policy(this.repo, s), cfg = this.exporter.config(s);
    return { sections, text: this.repo.get("spaces", "", s).name + " · " + Object.keys(p.roles).length + " 位成员 · "
      + this.repo.list("repo_mirrors", s).length + " 个镜像 · 飞书" + (c.appId ? "已绑定" : "未绑定")
      + " · 协商群" + (c.agentRelayEnabled ? "已启用" : "未启用") + " · 导出" + (cfg ? cfg.branch : "未配置")
      + " · 权限控制" + (p.rbacEnabled ? "已开启" : "已关闭") };
  }
  private runs(m: V.Member, includeFinished = false) {
    const isAdmin = policy(this.repo, m.spaceId).roles[m.id] === "space_admin";
    return this.repo.list("runs", m.spaceId).filter(r => (includeFinished || !["COMPLETED", "ABORTED"].includes(r.status))
      && (isAdmin || r.participantMemberIds.includes(m.id)));
  }
  private visibleRun(m: V.Member, id: string) {
    const run = this.repo.get("runs", m.spaceId, id);
    if (!run.participantMemberIds.includes(m.id)) admin(this.repo, m);
    return run;
  }
  private group(m: V.Member, explicit?: string) {
    const c = this.bridge.config(m.spaceId), id = explicit ?? (c.reportChatEnabled ? c.reportChatId : undefined);
    if (!c.enabled || !id) throw invalidState("请先连接飞书并设置汇报群，或在目标群内 @机器人");
    return { c, id };
  }
  private async report(m: V.Member, id?: string, post = false, target?: string): Promise<V.AssistantReply> {
    const runs = id ? [this.visibleRun(m, id)] : this.runs(m);
    if (!runs.length) return { text: "当前没有进行中的议题。" };
    const group = post ? this.group(m, target) : undefined;
    const result = [];
    for (const run of runs) {
      const lines = runReport(this.repo, run).lines;
      if (group) await this.bridge.workflow.report(group.c, group.id, run, lines, true);
      result.push("「" + run.title + "」\n" + lines.join("\n"));
    }
    return { text: (group ? "已发送群聊汇报。\n" : "") + result.join("\n\n"), ...(group ? { postedChatId: group.id } : {}) };
  }
  private async invite(m: V.Member, getOrigin?: () => Promise<string>): Promise<V.AssistantReply> {
    const url = new URL("/vnext", getOrigin ? await getOrigin() : this.gateway.origin);
    m = this.repo.activeMember(m.spaceId, m.id);
    authorize(this.repo, m, "POST", "/invites", {});
    url.hash = new URLSearchParams({ space: m.spaceId, invite: this.repo.issue(m.spaceId, null) }).toString();
    return { text: "邀请链接已生成，可以发给要加入空间的队友。", inviteUrl: url.href };
  }
  async message(actor: V.Member, input: Static<typeof assistantInput>, getOrigin?: () => Promise<string>, verifyBinding?: () => void): Promise<V.AssistantReply> {
    const m = this.repo.activeMember(actor.spaceId, actor.id), space = m.spaceId;
    const message = input.message.trim().replace(/^\/(?:config|assistant)(?:\s+|$)/i, "").trim();
    if (input.confirmToken) {
      if (!["确认执行", "确认", "取消"].includes(message)) throw badRequest("请选择确认执行或取消");
      return this.confirm(m, input.confirmToken, message !== "取消");
    }
    const command = V.assistantCommand(message);
    if (containsSecret(message)) return { text: "凭据请在专用表单输入。可发送「配置我的 AI」「配置镜像凭据」「配置飞书接入」或「配置私聊通知」。" };
    if (command === "help" || !message) return this.help(m);
    if (command === "status" || command === "post_report") return this.report(m, input.runId, command === "post_report", input.chatId);
    if (command === "invite") return this.invite(m, getOrigin);
    const execute = (action: Action) => this.execute(m, action, getOrigin, input);
    if (command === "enable_compute" || command === "disable_compute") return execute({ tool: "configure_shared_compute", enabled: command === "enable_compute" });
    if (command === "enable_report" || command === "disable_report") {
      const id = message.match(/oc_[\w-]+/i)?.[0];
      return execute({ tool: "configure_report_chat", enabled: command === "enable_report", ...(id ? { chatId: id } : {}) });
    }
    if (command === "list_runs") return execute({ tool: "list_runs", includeFinished: /所有|全部|历史/.test(message) });
    if (command === "nudge") return execute({ tool: "nudge_members", inGroup: /群里/.test(message),
      ...(message.includes("签收") ? { step: "sign" } : message.includes("提交") ? { step: "idea" } : {}) });
    const namedNudge = command === "manage" && /^(?:请你?|麻烦)?(?:帮我)?(在群里)?催(?:一下)?\s*([\p{L}\d·_-]+)[。！!]?$/u.exec(message);
    if (namedNudge) {
      const matches = this.repo.activeMembers(space).filter(person => person.displayName === namedNudge[2] || person.id === namedNudge[2]);
      if (matches.length !== 1) return { text: "请指定唯一的待办成员姓名或成员 ID。" };
      return execute({ tool: "nudge_members", memberIds: [matches[0]!.id], inGroup: !!namedNudge[1] });
    }
    if (command === "create_run") {
      const title = message.replace(/^(?:请你?|麻烦)?(?:帮我)?(?:新建(?:一个)?议题(?:叫|名为)|发起新议题)[\s：:「“]*/, "").replace(/[」”]$/, "").trim();
      if (!title) return { text: "请提供新议题的标题。" };
      if (!/[，,；;\n]|参与人|参加|邀请|目标[：:]/.test(title)) return execute({ tool: "create_run", title });
    }
    for (const [phrase, form] of Object.entries({ "配置我的 AI": "ai", "配置镜像凭据": "mirror", "配置飞书接入": "feishu", "配置私聊通知": "notification", "配置本机 Runner": "runner" } as const))
      if (phrase.toLowerCase() === message.toLowerCase()) return this.form(m, form);
    const runs = this.runs(m);
    if (command === "realign" || command === "freeze" || command === "negotiate") {
      const runId = input.runId ?? (runs.length === 1 ? runs[0]!.id : undefined);
      if (!runId) return { text: "请指定议题名称或 ID。可发送「查看议题列表」。" };
      return execute({ tool: command === "realign" ? "abort_and_realign" : command === "freeze" ? "freeze_run" : "start_negotiation", runId });
    }
    const reviews = ownershipInbox(this.repo, m);
    const current = input.runId ? this.repo.get("runs", space, input.runId) : undefined;
    const participating = current?.participantMemberIds.includes(m.id);
    if (current && !reviews.some(r => r.runId === current.id)) this.visibleRun(m, current.id);
    const evidence = new Map<string, string>();
    const contextRuns = runs.map(({ id, title, status, sponsorMemberId, participantMemberIds, overlapWarnings }) => ({
      id, title, status, sponsorMemberId, participantMemberIds, overlapWarnings,
      jobs: this.repo.list("dispatch_jobs", id).filter(j => j.status === "TIMED_OUT_ESCALATED")
        .map(({ id, targetMemberId, billingMemberId }) => ({ id, targetMemberId, billingMemberId })),
      tasks: this.repo.list("tasks", id).map(({ id: taskId, title, assigneeMemberId, status, completionEvidence }) => {
        if (completionEvidence) evidence.set(id + ":" + taskId, completionEvidence.headSha);
        return { id: taskId, title, assigneeMemberId, status, headSha: completionEvidence?.headSha };
      })
    }));
    for (const r of reviews) evidence.set(r.runId + ":" + r.taskId, r.headSha);
    const turn = await this.engine.adapter.executeTurn(m.id, {
      turnId: uid(), runId: participating ? current!.id : "space:" + space, actorRole: "space_assistant", billingMemberId: m.id, targetActorMemberId: m.id,
      systemPrompt: "你是空间设置助手。根据成员本人这句话选择一个工具。只执行明确要求的操作。人名必须精确匹配，重名、意图不明、缺少字段均用 answer 追问。" +
        "当前议题使用 currentRunId，其他议题按唯一标题定位。update_run_participants 填写调整后的完整名单，保留用户未要求移除的成员。" +
        "汇报使用 report_progress，催办使用 nudge_members。群 ID、任务、离线作业和依赖必须来自上下文或用户原话。未指定成员时创建议题拉全员。" +
        "仅在用户明确要求确认完成或审批越界时执行对应工具，保留用户提供的审批说明。绝不可猜测、复述或索取密钥。凭据使用 open_setting_form。回答和确认信息用简洁中文。字段与 tool 同级。",
      inputPayload: { message, currentMemberId: m.id, currentRunId: current?.id ?? (runs.length === 1 ? runs[0]!.id : undefined), currentChatId: input.chatId,
        profile: { roles: m.roles, defaultDelegationMode: m.defaultDelegationMode }, runs: contextRuns, ownershipReviews: reviews,
        members: this.repo.activeMembers(space).map(({ id, displayName }) => ({ id, displayName })),
        mirrors: this.repo.list("repo_mirrors", space).map(({ repoId, branch }) => ({ repoId, branch })),
        snapshot: this.help(m).text },
      outputSchema: actionSchema, readOnlyTools: [], maxTokens: 1800, timeoutMs: 60000
    });
    if (turn.status !== "completed") throw invalidState(turn.error ?? "个人 AI 未完成设置请求，请重试");
    const action = check(actionSchema, turn.structuredOutput);
    verifyBinding?.();
    return this.execute(this.repo.activeMember(space, m.id), action, getOrigin, input, evidence, runs);
  }
  private form(m: V.Member, form: NonNullable<V.AssistantReply["form"]>): V.AssistantReply {
    if (form === "feishu" || form === "notification") admin(this.repo, m);
    else authorize(this.repo, m, "PUT", form === "mirror" ? "/mirrors" : "/me/backend", {});
    return { form, text: "填写" + formLabels[form] + "设置，提交后生效。" };
  }
  async saveForm(actor: V.Member, input: Static<typeof settingInput>): Promise<V.AssistantReply> {
    const m = this.repo.activeMember(actor.spaceId, actor.id), s = m.spaceId;
    this.form(m, input.form);
    const values: Record<string, string> = {};
    for (const field of V.assistantForms[input.form]) {
      const value = input.fields[field.name]?.trim();
      if (!value && !field.optional) throw badRequest("请填写" + field.label);
      if (value && field.options && !field.options.includes(value)) throw badRequest("请选择有效的" + field.label);
      if (value) values[field.name] = value;
    }
    if (input.form === "ai") await this.engine.adapter.bindCredential(m, check(credentialInput, { ...values, makePrimary: true }));
    if (input.form === "runner") selectBackend(this.repo, m, check(backendInput, { ...values, fallback: values.fallback === "开启" }));
    if (input.form === "notification") {
      const { memberId, platform, enabled, ...rest } = values;
      const matches = this.repo.activeMembers(s).filter(x => x.id === memberId || x.displayName === memberId);
      if (matches.length !== 1) throw badRequest("请输入唯一的成员姓名或成员 ID");
      const channel = check(V.ImPlatform, platform);
      this.gateway.configure(s, matches[0]!.id, check(V.ImWebhookInput, { ...rest, platform, enabled: enabled === "开启", webhookUrl: rest.webhookUrl ?? imEndpoints[channel] }));
    }
    if (input.form === "mirror") {
      const { repoId, kind, value, webhookSecret } = values;
      this.repo.get("repo_mirrors", s, repoId!);
      this.mirrors.configure(s, repoId!, check(updateMirror, { credential: { kind, ...(value ? { value } : {}) }, ...(webhookSecret ? { webhookSecret } : {}) }));
    }
    if (input.form === "feishu") {
      const current = this.bridge.config(s);
      if (current.appId && current.appId !== values.appId) throw invalidState("请先确认释放当前机器人，再接入新应用");
      this.bridge.registration.cancelPending(s);
      this.bridge.configure(s, { ...values, connectionMode: check(V.FeishuConnectionMode, values.connectionMode) });
      await this.bridge.connect(s);
    }
    return { text: formLabels[input.form] + "设置已保存。" };
  }
  private destructive(m: V.Member, action: Destructive) {
    const s = m.spaceId;
    if (action.tool === "abort_and_realign") {
      authorize(this.repo, m, "POST", "/abort-and-realign", {});
      const run = managedRun(this.repo, m, action.runId);
      if (run.sponsorMemberId !== m.id) throw forbidden("仅发起人可中止并重对齐");
      if (run.status !== "FROZEN_EXECUTING" || !this.repo.list("task_signals", run.id).some(s => s.kind === "FATAL_BLOCKER"))
        throw invalidState("只有执行中且有致命阻塞记录的议题可以重新对齐");
      return { target: run.id, summary: "中止「" + run.title + "」并基于阻塞证据创建替换议题？" };
    }
    if (action.tool === "cancel_run") {
      const run = managedRun(this.repo, m, action.runId, true);
      return { target: run.id, summary: "取消议题「" + run.title + "」？确认后将结束协商，并移入历史议题。" };
    }
    if (action.tool === "remove_member") {
      const { member } = checkMemberChange(this.repo, m, action.memberId, true);
      return { target: member.id, summary: "移出「" + member.displayName + "」并撤销其登录和飞书绑定。历史决议保留署名。" };
    }
    if (action.tool === "unbind_feishu_app") {
      admin(this.repo, m);
      const id = this.bridge.config(s).appId;
      if (!id) throw invalidState("当前空间尚未绑定机器人");
      return { target: id, summary: "释放飞书机器人 " + id + "，清除本空间的应用密钥和成员绑定，供新团队接入。" };
    }
    authorize(this.repo, m, "DELETE", "/mirrors", {});
    const mirror = this.repo.get("repo_mirrors", s, action.repoId);
    return { target: hash(mirror.repoId + "\n" + mirror.remote), summary: "删除镜像「" + mirror.repoId + "」及其本地索引。" };
  }
  confirm(actor: V.Member, id: string, approve: boolean): V.AssistantReply {
    const db = this.repo.db, s = actor.spaceId;
    return this.repo.atomic(() => {
      const m = this.repo.activeMember(s, actor.id);
      const row = db.prepare("DELETE FROM v30_assistant_pending WHERE id=? AND spaceId=? AND memberId=? AND expiresAt>? RETURNING action")
        .get(id, s, m.id, Date.now());
      if (!row) throw forbidden("确认请求已失效、已处理或属于其他成员");
      if (!approve) return { text: "已取消操作。" };
      const { action, target } = JSON.parse(String(row.action)) as { action: Destructive; target: string };
      if (this.destructive(m, action).target !== target) throw invalidState("操作对象已变更，请重新发起确认");
      switch (action.tool) {
        case "abort_and_realign": {
          const result = realign(this.repo, this.repo.get("runs", s, action.runId), m);
          return { text: "原议题已中止。替换议题「" + result.replacementRun.title + "」 · " + result.replacementRun.id };
        }
        case "cancel_run": this.engine.cancel(m, action.runId, action.reason); return { text: "议题已取消并移入历史议题。" };
        case "remove_member": changeMember(this.repo, m, action.memberId, true); return { text: "成员已移出空间，登录和飞书绑定已撤销。" };
        case "unbind_feishu_app": this.bridge.unbind(m); return { text: "飞书机器人已释放，可以绑定到新空间。" };
        case "delete_repo_mirror": this.mirrors.remove(s, action.repoId); return { text: "已删除镜像 " + action.repoId + "。" };
      }
    });
  }
  private async execute(m: V.Member, action: Action, getOrigin?: () => Promise<string>, context: { runId?: string; chatId?: string } = {},
    evidence = new Map<string, string>(), observedRuns: V.Run[] = []): Promise<V.AssistantReply> {
    const s = m.spaceId;
    switch (action.tool) {
      case "answer": return { text: containsSecret(action.text) ? "请通过设置表单管理凭据。" : action.text };
      case "show_help": return this.help(m);
      case "get_team_progress": return this.report(m, context.runId);
      case "report_progress": return this.report(m, action.runId ?? context.runId, !!(action.postToGroup || action.chatId), action.chatId ?? context.chatId);
      case "nudge_members": {
        const runs = this.runs(m), runId = action.runId ?? context.runId ?? (runs.length === 1 ? runs[0]!.id : undefined);
        if (!runId) return { text: "请指定要催办的议题。可发送「查看议题列表」。" };
        const run = managedRun(this.repo, m, runId);
        const group = context.chatId || action.inGroup || action.chatId ? this.group(m, action.chatId ?? context.chatId).id : undefined;
        const c = this.bridge.config(s);
        if (!c.enabled) throw invalidState("请先连接空间飞书机器人");
        return { text: await this.bridge.workflow.nudge(c, run, action, group) };
      }
      case "list_runs": return { text: this.runs(m, action.includeFinished).map(r => "「" + r.title + "」 · " + runStatus[r.status] + " · " + r.id).join("\n") || "当前没有进行中的议题。" };
      case "get_run_detail": {
        const run = this.visibleRun(m, action.runId);
        const trees = this.repo.list("grills", run.id).flatMap(t => t.nodes.map(n => n.tier + " · " + n.statement));
        const decisions = this.repo.list("cards", run.id).map(c => c.title + " · " + (c.selectedOutcome?.finalStatement ?? c.status));
        const tasks = this.repo.list("tasks", run.id).map(t => {
          const e = t.completionEvidence;
          return [t.title + " · " + t.id, "负责路径：" + t.ownedPaths.join("、"),
            ...(t.excludedPaths.length ? ["排除路径：" + t.excludedPaths.join("、")] : []),
            ...(e ? ["验收提交：" + e.headSha, ...e.commandResults.map(r => r.command + " · 退出码 " + r.exitCode),
              ...(e.ownershipViolations.length ? ["越界路径：" + e.ownershipViolations.join("、")] : [])] : [])].join("\n");
        });
        return { text: ["「" + run.title + "」", run.objective, ...runReport(this.repo, run).lines,
          "冻结边界：" + (trees.join("\n") || "暂无"), "决策：" + (decisions.join("\n") || "暂无"), ...tasks].join("\n") };
      }
      case "create_run": {
        authorize(this.repo, m, "POST", "/runs", {});
        const run = createRun(this.repo, m, { title: action.title, objective: action.objective ?? action.title,
          participantMemberIds: action.participantMemberIds ?? defaultRunParticipants(this.repo, s), negotiationConfig: { tokenBudget: 100000 } });
        return { text: "已创建议题「" + run.title + "」，共 " + run.participantMemberIds.length + " 位参与人。议题 ID " + run.id };
      }
      case "start_negotiation": {
        const run = this.visibleRun(m, action.runId);
        authorize(this.repo, m, "POST", "/negotiate", {});
        try {
          const result = await this.engine.drive(s, run.id, m.id);
          return { text: "「" + run.title + "」当前进度：" + runStatus[result.status] };
        } catch (e) {
          if (!(e instanceof DomainError) || e.code === "CAPABILITY_UNAVAILABLE") this.repo.event(s, run.id, "negotiation.failed", run.id);
          throw e;
        }
      }
      case "freeze_run":
      case "resolve_overlap": {
        const run = this.visibleRun(m, action.runId);
        authorize(this.repo, m, "POST", action.tool === "freeze_run" ? "/freeze" : "/overlap", {});
        const result = this.repo.atomic(() => action.tool === "freeze_run" ? freeze(this.repo, run, m)
          : resolveOverlap(this.repo, run, m, { action: "declare_dependency", dependsOnRunIds: action.dependsOnRunIds }));
        await this.exporter.afterFreeze(s, result, result.status === "FROZEN_EXECUTING");
        return { text: (action.tool === "resolve_overlap" ? "已声明上游依赖。" : "") + "当前进度：" + runStatus[run.status] };
      }
      case "escalate_offline_job": {
        const run = this.visibleRun(m, action.runId);
        authorize(this.repo, m, "POST", "/escalate", {});
        const jobs = this.repo.list("dispatch_jobs", run.id).filter(j => j.status === "TIMED_OUT_ESCALATED" && (!action.jobId || j.id === action.jobId)
          && (!action.memberId || j.billingMemberId === action.memberId || j.targetMemberId === action.memberId));
        if (jobs.length !== 1) throw badRequest("请指定唯一的已超时升级作业 ID 或成员");
        this.repo.atomic(() => this.engine.dispatcher.escalate(run, m, jobs[0]!.id, action.action, action.reason, action.actingMemberId));
        this.engine.resume(run);
        return { text: action.action === "exclude" ? "已排除离线成员，协商将继续。" : "已指定代理 DRI，协商将继续。" };
      }
      case "approve_ownership":
      case "confirm_task_done": {
        authorize(this.repo, m, "POST", action.tool === "approve_ownership" ? "/approve-ownership" : "/done", {});
        const run = this.repo.get("runs", s, action.runId), task = this.repo.get("tasks", run.id, action.taskId);
        const sha = evidence.get(run.id + ":" + task.id);
        if (!sha || sha !== task.completionEvidence?.headSha) throw invalidState("验收证据缺失或已变化，请核对最新提交后重试");
        if (action.tool === "approve_ownership") {
          this.repo.atomic(() => approveOwnership(this.repo, run, m, task, action.note, sha));
          return { text: "已审批「" + task.title + "」的越界路径，验收提交 " + sha };
        }
        const frozen: string[] = [];
        this.repo.atomic(() => confirmDone(this.repo, run, m, task, sha, frozen));
        await this.exporter.afterFreeze(s, task, !!frozen.length);
        return { text: "已确认「" + task.title + "」完成，验收提交 " + sha };
      }
      case "configure_report_chat": {
        admin(this.repo, m);
        const id = action.chatId ?? context.chatId ?? this.bridge.config(s).reportChatId;
        this.bridge.configure(s, { reportChatEnabled: action.enabled, ...(action.enabled && id ? { reportChatId: id } : {}) });
        return { text: action.enabled ? "已开启群聊汇报，汇报群 " + id : "已关闭群聊汇报。" };
      }
      case "configure_shared_compute": {
        admin(this.repo, m);
        setSharedComputeEnabled(this.repo, s, action.enabled);
        return { text: "已" + (action.enabled ? "开启" : "关闭") + "共享算力。" };
      }
      case "create_invite_link": return this.invite(m, getOrigin);
      case "open_setting_form": return this.form(m, action.form);
      case "rename_run":
      case "update_run_participants": {
        const previous = observedRuns.find(r => r.id === action.runId);
        if (!previous) throw invalidState("找不到要修改的议题，请先查看议题列表。");
        if (action.tool === "rename_run") {
          const run = updateRun(this.repo, m, action.runId, { title: action.title, expected: { title: previous.title } });
          return { text: "议题已改名为「" + run.title + "」。" };
        }
        const run = updateRun(this.repo, m, action.runId, { participantMemberIds: action.participantMemberIds,
          expected: { participantMemberIds: previous.participantMemberIds } });
        return { text: "当前参与人：" + run.participantMemberIds.map(id => this.repo.get("members", s, id).displayName).join("、") + "。" };
      }
      case "get_governance_summary": {
        const r = tokenAudit(this.repo, s), c = r.closure;
        return { text: "进行中 " + c.activeRuns + " 个议题，待决策 " + c.decisions.open + " 项，待签收 " + c.signoffs.open
          + " 项。团队已用 " + r.members.reduce((n, p) => n + p.total, 0) + " Token。" };
      }
      case "update_my_profile":
      case "update_member_profile": {
        const { tool: _tool, ...fields } = action;
        const { memberId, ...patch } = fields as typeof fields & { memberId?: string };
        updateProfile(this.repo, m, patch, memberId);
        return { text: "成员资料已更新。" };
      }
      case "abort_and_realign":
      case "cancel_run":
      case "remove_member":
      case "unbind_feishu_app":
      case "delete_repo_mirror": {
        const { target, summary } = this.destructive(m, action), pendingId = uid(), expires = Date.now() + 5 * 60000;
        this.repo.db.prepare("DELETE FROM v30_assistant_pending WHERE expiresAt<=?").run(Date.now());
        this.repo.db.prepare("INSERT INTO v30_assistant_pending VALUES(?,?,?,?,?)").run(pendingId, s, m.id, expires, JSON.stringify({ action, target }));
        return { text: summary, pendingAction: { pendingId, summary, expiresAt: new Date(expires).toISOString() } };
      }
      case "unbind_member_feishu":
        changeMember(this.repo, m, action.memberId, false); return { text: "已解绑成员飞书。" };
      case "auto_create_relay_group":
        await this.bridge.createRelayGroup(m, action); return { text: "协商群已就绪，议题提问会发到对应话题。" };
      case "invite_external_bot": {
        const { tool: _, ...input } = action;
        const bot = await this.bridge.inviteBot(m, input);
        return { text: "已邀请 " + bot.appId + " 加入协商群。" + (bot.openId ? "提问时会自动 @ 它。" : "机器人首次在群内发言后可自动识别并 @，也可直接补充其 Open ID。") };
      }
      case "configure_relay":
        admin(this.repo, m);
        this.bridge.configure(s, { agentRelayEnabled: !!action.chatId, agentRelayChatId: action.chatId, allowExternalAgentReplies: action.allowExternalAgentReplies });
        return { text: "协商群设置已更新。" };
      case "add_repo_mirror":
      case "update_repo_mirror": {
        authorize(this.repo, m, "POST", "/mirrors", {});
        if (action.tool === "update_repo_mirror") this.repo.get("repo_mirrors", s, action.repoId);
        this.mirrors.configure(s, action.repoId, action, action.tool === "add_repo_mirror" ? action.remote : undefined);
        const mirror = await this.mirrors.sync(s, action.repoId);
        return { text: "镜像 " + mirror.repoId + " 已同步至 " + mirror.commitSha?.slice(0, 10) + "。" };
      }
      case "sync_repo_mirrors": {
        authorize(this.repo, m, "POST", "/mirrors/sync", {});
        const ids = action.repoId ? [action.repoId] : this.repo.list("repo_mirrors", s).map(x => x.repoId);
        for (const id of ids) await this.mirrors.sync(s, id);
        return { text: ids.length ? "已同步 " + ids.join("、") + "。" : "空间还没有镜像。" };
      }
      case "save_prd":
        authorize(this.repo, m, "POST", "/docs", {});
        uploadDocument(this.repo, s, action.docId, action.title, action.markdown, this.engine.adapter.index.embed);
        return { text: "PRD 已保存并建立索引。" };
      case "configure_git_export":
        authorize(this.repo, m, "PUT", "/git-export", {});
        this.exporter.configure(s, action); return { text: "规范导出配置已保存。" };
      case "trigger_git_export": {
        authorize(this.repo, m, "POST", "/git-export", {});
        const result = await this.exporter.run(s);
        return { text: "规范已导出到 " + result.branch + " · " + result.commitSha.slice(0, 10) + "。" };
      }
      case "configure_rbac":
        if ((action.memberId === undefined) !== (action.role === undefined) || (action.rbacEnabled === undefined && !action.role))
          throw badRequest("请指定权限开关，或成员及目标权限角色");
        updatePolicy(this.repo, m, action);
        return { text: "空间权限已更新。" };
    }
  }
}
