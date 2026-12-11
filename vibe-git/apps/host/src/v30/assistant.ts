import { Type as T, type Static, type TProperties } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { backendInput, credentialInput, selectBackend } from "./compute.js";
import { cancelInput, managedRun, updateRun } from "./create-run.js";
import type { Negotiator } from "./negotiation.js";
import type { FeishuBridge } from "./feishu-bridge.js";
import { exportInput, type GitExporter } from "./git-export.js";
import { tokenAudit } from "./governance.js";
import { imEndpoints, type ImGateway } from "./im-gateway.js";
import { uploadDocument } from "./index-engine.js";
import { changeMember, checkMemberChange, updateProfile } from "./members.js";
import { mirrorSettings, updateMirror, type Mirrors } from "./mirror.js";
import { teamProgress } from "./progress.js";
import { admin, authorize, policy, updatePolicy } from "./rbac.js";
import { check, hash, uid, type Repository } from "./repository.js";

const sections = [
  { title: "议题管理", description: "发起人和空间管理员可以改标题、在梳理阶段增减参与人，或确认取消议题。已提交想法的成员会保留。", example: "修改当前议题标题为支付验收", more: ["把张三加入当前议题", "把张三移出当前议题", "取消此议题"] },
  { title: "成员与邀请", description: "邀请队友、修改成员资料、移出成员或解绑飞书。移出会撤销登录，保留历史署名。", example: "生成邀请链接", more: ["把张三移出空间", "解绑张三的飞书", "把张三的角色改为设计"] },
  { title: "我的角色与 AI", description: "修改昵称、领域角色、负责模块和授权，连接个人模型或切换本机 Runner。", example: "把我的角色改为后端，遇到分歧先问我", more: ["配置我的 AI", "配置本机 Runner", "把我的负责模块改为支付"] },
  { title: "代码仓与 PRD", description: "管理镜像、分支、同步间隔、凭据与 Webhook，保存 PRD 并建立索引。", example: "同步所有仓库", more: ["添加仓库 api，地址 https://git.example.com/team/api.git", "将 api 镜像改为每小时同步 main 分支", "配置镜像凭据", "删除镜像 api", "保存 PRD 退款流程，正文为原路退回"] },
  { title: "飞书机器人与协商群", description: "连接或释放机器人、创建或选择协商群，邀请队友的同租户机器人回答指定提问。", example: "自动建协商群", more: ["配置飞书接入", "邀请张三的机器人 cli_xxx 加入协商群", "将协商群切换到 oc_xxx", "解绑飞书机器人"] },
  { title: "规范导出", description: "指定 Git 仓库和分支，选择冻结时自动导出，也可立即导出规范与决议。", example: "立即导出规范", more: ["将规范自动导出到 https://git.example.com/team/docs.git 的 spec 分支"] },
  { title: "权限与通知", description: "切换 RBAC、分配管理员、配置私聊提醒，查看提交、签收、待决策和 Token 用量。", example: "查看谁还没提交", more: ["开启 RBAC", "将张三设为管理员", "配置私聊通知", "查看团队 Token 用量"] }
];
const tool = <N extends string, P extends TProperties>(name: N, args: P) => V.object({ tool: T.Literal(name), ...args });
const memberArg = { memberId: V.str };
const profileArgs = T.Partial(T.Omit(V.MemberProfile, ["imHandles"])).properties;
const mirrorArgs = { branch: mirrorSettings.branch, moduleIds: mirrorSettings.moduleIds, syncIntervalSec: mirrorSettings.syncIntervalSec };
const formNames = V.choice("ai", "notification", "mirror", "feishu", "runner");
const actionSchema = T.Union([
  tool("answer", { text: T.String({ minLength: 1, maxLength: 2000 }) }), tool("show_help", {}),
  tool("get_team_progress", {}), tool("create_invite_link", {}), tool("get_governance_summary", {}),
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
type Destructive = Extract<Action, { tool: "remove_member" | "unbind_feishu_app" | "delete_repo_mirror" | "cancel_run" }>;
export const assistantInput = V.object({ message: T.String({ minLength: 1, maxLength: 12000, pattern: "\\S" }), runId: T.Optional(V.str), confirmToken: T.Optional(V.str) });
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
  private progress(m: V.Member): V.AssistantReply {
    const isAdmin = policy(this.repo, m.spaceId).roles[m.id] === "space_admin";
    const runs = this.repo.list("runs", m.spaceId).filter(r => !["COMPLETED", "ABORTED"].includes(r.status)
      && (isAdmin || r.participantMemberIds.includes(m.id)));
    return { text: runs.map(r => {
      const ideas = teamProgress(this.repo, r, false);
      const decisions = this.repo.list("cards", r.id).filter(c => !["RESOLVED", "DISMISSED"].includes(c.status));
      const signs = r.specSnapshotRevision ? teamProgress(this.repo, r, true) : undefined;
      return "「" + r.title + "」" + ideas.count + (ideas.pending.length ? "，待提交 " + ideas.pending.join("、") : "，全员已提交")
        + (ideas.completed.length ? "\n已提交成员：" + ideas.completed.join("、") : "")
        + "\n待决策 " + decisions.length + (decisions.length ? "：" + decisions.map(c => c.title).join("、") : "")
        + (signs ? " · " + signs.count + "，" + signs.detail : " · 尚未开始签收");
    }).join("\n\n") || "当前没有进行中的议题。" };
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
    if (command === "help" || !message) return this.help(m);
    if (command === "status") return this.progress(m);
    if (command === "invite") return this.invite(m, getOrigin);
    if (containsSecret(message)) return { text: "凭据请在专用表单输入。可发送「配置我的 AI」「配置镜像凭据」「配置飞书接入」或「配置私聊通知」。" };
    for (const [phrase, form] of Object.entries({ "配置我的 AI": "ai", "配置镜像凭据": "mirror", "配置飞书接入": "feishu", "配置私聊通知": "notification", "配置本机 Runner": "runner" } as const))
      if (phrase.toLowerCase() === message.toLowerCase()) return this.form(m, form);
    const isAdmin = policy(this.repo, space).roles[m.id] === "space_admin";
    const current = input.runId ? this.repo.get("runs", space, input.runId) : undefined;
    const participating = current?.participantMemberIds.includes(m.id);
    if (current && !participating && !isAdmin) throw forbidden("仅本议题成员可使用议题上下文");
    const turn = await this.engine.adapter.executeTurn(m.id, {
      turnId: uid(), runId: participating ? current!.id : "space:" + space, actorRole: "space_assistant", billingMemberId: m.id, targetActorMemberId: m.id,
      systemPrompt: "你是空间设置助手。根据成员本人这句话选择一个工具。只执行明确要求的操作。人名必须精确匹配，重名、意图不明、缺少字段均用 answer 追问。" +
        "当前议题使用 currentRunId，其他议题按唯一标题定位。update_run_participants 填写调整后的完整名单，保留用户未要求移除的成员。" +
        "绝不可猜测、复述或索取密钥。凭据使用 open_setting_form。回答和确认信息用简洁中文。字段与 tool 同级。",
      inputPayload: { message, currentMemberId: m.id, currentRunId: current?.id, profile: { roles: m.roles, defaultDelegationMode: m.defaultDelegationMode },
        runs: this.repo.list("runs", space).filter(r => (isAdmin || r.participantMemberIds.includes(m.id)) && !["COMPLETED", "ABORTED"].includes(r.status))
          .map(({ id, title, status, sponsorMemberId, participantMemberIds }) => ({ id, title, status, sponsorMemberId, participantMemberIds })),
        members: this.repo.activeMembers(space).map(({ id, displayName }) => ({ id, displayName })),
        mirrors: this.repo.list("repo_mirrors", space).map(({ repoId, branch }) => ({ repoId, branch })),
        snapshot: this.help(m).text },
      outputSchema: actionSchema, readOnlyTools: [], maxTokens: 1800, timeoutMs: 60000
    });
    if (turn.status !== "completed") throw invalidState(turn.error ?? "个人 AI 未完成设置请求，请重试");
    const action = check(actionSchema, turn.structuredOutput);
    verifyBinding?.();
    return this.execute(this.repo.activeMember(space, m.id), action, getOrigin);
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
        case "cancel_run": this.engine.cancel(m, action.runId, action.reason); return { text: "议题已取消并移入历史议题。" };
        case "remove_member": changeMember(this.repo, m, action.memberId, true); return { text: "成员已移出空间，登录和飞书绑定已撤销。" };
        case "unbind_feishu_app": this.bridge.unbind(m); return { text: "飞书机器人已释放，可以绑定到新空间。" };
        case "delete_repo_mirror": this.mirrors.remove(s, action.repoId); return { text: "已删除镜像 " + action.repoId + "。" };
      }
    });
  }
  private async execute(m: V.Member, action: Action, getOrigin?: () => Promise<string>): Promise<V.AssistantReply> {
    const s = m.spaceId;
    switch (action.tool) {
      case "answer": return { text: containsSecret(action.text) ? "请通过设置表单管理凭据。" : action.text };
      case "show_help": return this.help(m);
      case "get_team_progress": return this.progress(m);
      case "create_invite_link": return this.invite(m, getOrigin);
      case "open_setting_form": return this.form(m, action.form);
      case "rename_run": {
        const run = updateRun(this.repo, m, action.runId, { title: action.title });
        return { text: "议题已改名为「" + run.title + "」。" };
      }
      case "update_run_participants": {
        const run = updateRun(this.repo, m, action.runId, { participantMemberIds: action.participantMemberIds });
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
        updatePolicy(this.repo, m, action); this.repo.event(s, null, "rbac.updated", m.id);
        return { text: "空间权限已更新。" };
    }
  }
}
