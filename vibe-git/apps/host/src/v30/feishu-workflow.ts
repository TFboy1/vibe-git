import { v30 as V } from "@vibe-git/protocol";
import { badRequest, DomainError, forbidden, invalidState, unavailable } from "../domain/errors.js";
import { createRun } from "./create-run.js";
import { uploadDocument } from "./index-engine.js";
import { sections } from "./docs-index.js";
import { decide, proposeD, requiredVoters } from "./decisions.js";
import { freezeTree, history, interview, saveHistory } from "./grill.js";
import { humanReply, type Negotiator } from "./negotiation.js";
import { check, hash, now, Repository, uid } from "./repository.js";
import { authorize, policy } from "./rbac.js";
import { settingInput, type SpaceAssistant } from "./assistant.js";
import { detachedKey } from "./members.js";
import { freeze, sign, specView } from "./spec.js";
import type { GitExporter } from "./git-export.js";
import type { Vault } from "./vault.js";
import {
  activeRunsCard, askCard, decisionCard, grillCard, inviteCard, notice, onboardCard, runStatus, signCards, startTopicCard,
  assistantCard, progressCard, thinkingCard, type FeishuOnboardState
} from "./feishu-cards.js";
import { FeishuApi, maxFileBytes, messageText, type EventBody } from "./feishu-client.js";

const relayKinds = ["CLARIFY_QUERY", "QUERY_RESPONSE", "CHALLENGE", "CONCESSION_PROPOSAL", "CONTRACT_DRAFT"];
const summaries: Record<string, string> = {
  CLARIFY_QUERY: "主持人向成员助手提问",
  QUERY_RESPONSE: "成员助手回复事实",
  CHALLENGE: "助手提出异议",
  CONCESSION_PROPOSAL: "成员助手提出调整",
  CONTRACT_DRAFT: "主持人整理接口契约"
};
const textOf = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const fingerprint = (value: unknown) => hash(JSON.stringify(value));
const greeting = /^(你好|您好|哈喽|嗨|hi|hello|hey|在吗|开始|帮助|菜单|引导|新手引导|重新开始|新需求|怎么用|\/start|\/help|\/menu|\?|？)[!！。.?？~～\s]*$/i;
const recorded = { toast: { type: "success", content: "已记录" } };
const failureMessage = (e: unknown) => e instanceof DomainError ? e.message : "暂时无法完成处理，请稍后重试。";
export class FeishuWorkflow {
  constructor(
    readonly repo: Repository,
    private engine: Negotiator,
    private vault: Vault,
    private exporter: GitExporter,
    private apiFor: (space: string) => FeishuApi,
    private assistant: SpaceAssistant
  ) {}
  private binding(c: V.FeishuBridgeConfig, open: string) {
    return this.repo.db
      .prepare("SELECT memberId FROM v30_feishu_bindings WHERE spaceId=? AND appId=? AND openId=?")
      .get(c.spaceId, c.appId, open);
  }
  private async enroll(c: V.FeishuBridgeConfig, open: string, name?: string) {
    const found = this.binding(c, open);
    if (found) return this.repo.activeMember(c.spaceId, String(found.memberId));
    if (!name) {
      try {
        name = (
          await this.apiFor(c.spaceId).call(
            "contact/v3/users/" + encodeURIComponent(open) + "?user_id_type=open_id"
          )
        ).data?.user?.name;
      } catch {
        /* Contact visibility is optional. */
      }
    }
    return this.repo.atomic(() => {
      if (this.repo.find("feishu_configs", c.spaceId, c.spaceId)?.appId !== c.appId ||
          this.repo.db.prepare("SELECT 1 FROM v30_feishu_events WHERE spaceId=? AND id=?").get(c.spaceId, detachedKey(c.appId, open)))
        throw forbidden("飞书身份已解绑，请用有效空间身份重新绑定");
      const existing = this.binding(c, open);
      if (existing) return this.repo.activeMember(c.spaceId, String(existing.memberId));
      const id = uid(),
        member = this.repo.put("members", c.spaceId, id, {
          id,
          spaceId: c.spaceId,
          displayName: name || "飞书队友 · " + open.slice(-4),
          roles: ["pm"],
          kind: "stakeholder",
          ownedModuleIds: [],
          defaultDelegationMode: "tiered",
          imHandles: { feishu: open },
          computeBackend: { primary: { kind: "api_key" } }
        });
      this.repo.db.prepare("INSERT INTO v30_feishu_bindings VALUES(?,?,?,?)").run(c.spaceId, c.appId, open, id);
      this.repo.event(c.spaceId, null, "member.joined", id);
      return member;
    });
  }
  private openId(c: V.FeishuBridgeConfig, id: string) {
    return this.repo.db
      .prepare("SELECT openId FROM v30_feishu_bindings WHERE spaceId=? AND appId=? AND memberId=?")
      .get(c.spaceId, c.appId, id)?.openId as string | undefined;
  }
  rememberDmChat(c: V.FeishuBridgeConfig, open: string, chatId: unknown, overwrite = true) {
    const id = textOf(chatId);
    if (!id.startsWith("oc_") || id === c.agentRelayChatId) return;
    const key = "dmchat:" + c.appId + ":" + open;
    const sql = overwrite
      ? "INSERT INTO v30_feishu_events(spaceId,id,data) VALUES(?,?,?) ON CONFLICT(spaceId,id) DO UPDATE SET data=excluded.data"
      : "INSERT INTO v30_feishu_events(spaceId,id,data) VALUES(?,?,?) ON CONFLICT(spaceId,id) DO NOTHING";
    this.repo.db.prepare(sql).run(c.spaceId, key, JSON.stringify({ chatId: id }));
  }
  private dmTarget(c: V.FeishuBridgeConfig, open: string): { id: string; type: "chat_id" | "open_id" } {
    if (open.startsWith("oc_")) return { id: open, type: "chat_id" };
    const row = this.repo.db
      .prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?")
      .get(c.spaceId, "dmchat:" + c.appId + ":" + open);
    const chatId = row ? textOf(JSON.parse(String(row.data)).chatId) : "";
    return chatId.startsWith("oc_") ? { id: chatId, type: "chat_id" } : { id: open, type: "open_id" };
  }
  sendDmText(c: V.FeishuBridgeConfig, open: string, text: string) {
    const dest = this.dmTarget(c, open);
    return this.apiFor(c.spaceId).send(dest.id, dest.type, "text", { text });
  }
  // Both callers bind inside the transaction that consumes the authorization.
  bindMember(space: string, appId: string, memberId: string, open: string) {
    const member = this.repo.activeMember(space, memberId);
    const db = this.repo.db;
    const rows = db.prepare(
      "SELECT memberId,openId FROM v30_feishu_bindings WHERE spaceId=? AND appId=? AND (memberId=? OR openId=?)"
    ).all(space, appId, memberId, open);
    if (rows.some(row => row.memberId !== memberId || row.openId !== open)) throw invalidState("身份已有绑定");
    if (!rows.length) db.prepare("INSERT INTO v30_feishu_bindings VALUES(?,?,?,?)").run(space, appId, open, memberId);
    db.prepare("DELETE FROM v30_feishu_events WHERE spaceId=? AND id=?").run(space, detachedKey(appId, open));
    return this.repo.put("members", space, memberId, { ...member, imHandles: { ...member.imHandles, feishu: open } });
  }
  private onboardState(c: V.FeishuBridgeConfig, member: V.Member): FeishuOnboardState {
    const row = this.repo.db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?")
      .get(c.spaceId, "onboard:" + c.appId + ":" + member.id);
    return row ? JSON.parse(String(row.data)) : {
      completed: false, role: member.roles[0] ?? "pm", mode: "fast",
      delegation: member.defaultDelegationMode ?? "tiered", goalKind: "new_feature"
    };
  }
  private saveOnboard(c: V.FeishuBridgeConfig, member: V.Member, state: FeishuOnboardState) {
    this.repo.db.prepare("INSERT INTO v30_feishu_events(spaceId,id,data) VALUES(?,?,?) ON CONFLICT(spaceId,id) DO UPDATE SET data=excluded.data")
      .run(c.spaceId, "onboard:" + c.appId + ":" + member.id, JSON.stringify(state));
  }
  async welcome(c: V.FeishuBridgeConfig, member: V.Member, fresh = false) {
    const state = this.onboardState(c, member);
    state.completed = false;
    if (fresh) {
      state.topicRunId = null;
      delete state.pendingTopic;
    } else if (!state.pendingTopic) delete state.topicRunId;
    this.saveOnboard(c, member, state);
    await this.deliver(c, member.id, "onboard", onboardCard(member, state));
  }
  private sending = new Map<string, Promise<void>>();
  flushCard(c: V.FeishuBridgeConfig, target: string) {
    const key = c.spaceId + ":" + target;
    const active = this.sending.get(key);
    if (active) return active;
    const work = (async () => {
      const db = this.repo.db,
        api = this.apiFor(c.spaceId);
      for (;;) {
        const row = db
          .prepare("SELECT * FROM v30_feishu_cards WHERE spaceId=? AND target=? AND appId=?")
          .get(c.spaceId, target, c.appId);
        if (!row?.pending) return;
        const current = JSON.parse(String(row.pending));
        if (row.messageId) await api.patch(String(row.messageId), current);
        else {
          const dest = this.dmTarget(c, String(row.recipient));
          const sent = await api.send(
            dest.id,
            dest.type,
            "interactive",
            current,
            hash(key + (dest.type === "chat_id" ? ":" + dest.id : "")).slice(0, 40)
          );
          db.prepare("UPDATE v30_feishu_cards SET messageId=? WHERE spaceId=? AND target=?").run(
            sent.message_id,
            c.spaceId,
            target
          );
        }
        db.prepare("UPDATE v30_feishu_cards SET pending=NULL WHERE spaceId=? AND target=? AND pending=?").run(
          c.spaceId,
          target,
          row.pending
        );
      }
    })().finally(() => this.sending.delete(key));
    this.sending.set(key, work);
    return work;
  }
  async deliver(c: V.FeishuBridgeConfig, id: string, key: string, card: object, requireDelivery = false) {
    const open = this.openId(c, id);
    if (!open) return;
    const target = [c.appId, id, key].join(":");
    if (requireDelivery) {
      // A required frame must reach the wire before another pending update can replace it.
      const lane = c.spaceId + ":" + target;
      for (let active = this.sending.get(lane); active; active = this.sending.get(lane)) await active.catch(() => {});
    }
    if (this.openId(c, id) !== open || this.repo.find("feishu_configs", c.spaceId, c.spaceId)?.appId !== c.appId) return;
    this.repo.db
      .prepare(
        "INSERT INTO v30_feishu_cards(spaceId,target,appId,recipient,pending) VALUES(?,?,?,?,?) ON CONFLICT(spaceId,target) DO UPDATE SET pending=excluded.pending"
      )
      .run(c.spaceId, target, c.appId, open, JSON.stringify(card));
    // Retry the delivery independently of the interview, approval or billing operation.
    const delivery = this.flushCard(c, target);
    if (requireDelivery) await delivery;
    else await delivery.catch((e) => {
      console.warn("[feishu] card delivery failed:", target, e instanceof Error ? e.message : String(e));
    });
  }
  private async withFeedback(c: V.FeishuBridgeConfig, member: V.Member, target: string, waiting: object,
    work: () => Promise<object>, failed: (message: string) => object) {
    let ready = false;
    try {
      await this.deliver(c, member.id, target, waiting, true);
      const result = await work();
      ready = true;
      await this.deliver(c, member.id, target, result, true);
      return recorded;
    } catch (e) {
      const message = failureMessage(e);
      const card = ready
        ? notice("卡片更新未完成", "处理结果已保存，飞书暂时无法显示完整卡片。发送「菜单」可查看议题。")
        : failed(message);
      await this.deliver(c, member.id, target, card);
      return { toast: { type: "error", content: message } };
    }
  }
  private async root(c: V.FeishuBridgeConfig, run: V.Run) {
    if (!c.agentRelayEnabled || !c.agentRelayChatId) return;
    const existing = this.repo.find("feishu_threads", c.spaceId, run.id);
    if (existing) return existing.chatId === c.agentRelayChatId ? existing : undefined;
    const msg = await this.apiFor(c.spaceId).send(
      c.agentRelayChatId,
      "chat_id",
      "text",
      {
        text:
          "Agent 协商话题 · " +
          run.title +
          "\n各助手请在本话题内回复。最多 " +
          run.negotiationConfig.maxRounds +
          " 轮。外部助手沿用提问中的 VG-AGENT 格式，将 messageId 复制到 inReplyToId，填写回复类型、正文与证据。"
      },
      hash(run.id + ":" + c.agentRelayChatId + ":root").slice(0, 40)
    );
    const current = this.repo.find("feishu_configs", c.spaceId, c.spaceId);
    if (!current?.enabled || current.appId !== c.appId || current.agentRelayChatId !== c.agentRelayChatId) return;
    const thread = this.repo.put("feishu_threads", c.spaceId, run.id, {
      spaceId: c.spaceId,
      runId: run.id,
      chatId: c.agentRelayChatId,
      rootMessageId: msg.message_id,
      ...(msg.thread_id ? { threadId: msg.thread_id } : {}),
      createdAt: now()
    });
    this.repo.event(c.spaceId, run.id, "feishu.thread", run.id);
    return thread;
  }
  async workflow(c: V.FeishuBridgeConfig, runId: string, kind: string, id: string, noticeData?: V.SpaceNotice) {
    const run = this.repo.get("runs", c.spaceId, runId);
    if (run.status === "ABORTED") return;
    if (run.participantMemberIds.length > 1 && noticeData && ["grill.frozen", "member.signed"].includes(kind)) {
      const card = progressCard(run, noticeData.text);
      await Promise.all(run.participantMemberIds.map(memberId => this.deliver(c, memberId, "progress:" + run.id, card)));
    }
    if (kind === "grill.frozen" || kind === "run.participants_updated") {
      if (run.status !== "GRILLING" || !run.participantMemberIds.every(id => this.repo.find("grills", run.id, id))) return;
      const bound = run.participantMemberIds.filter(id => this.openId(c, id));
      if (!bound.length) return;
      const update = (card: object) => Promise.all(bound.map(id => this.deliver(c, id, "grill:" + run.id, card)));
      await update(thinkingCard("你的想法已确认 · " + run.title, "全员已齐，AI 正在自动对齐与查证..."));
      try {
        const current = this.repo.get("runs", c.spaceId, run.id);
        const next = current.status === "GRILLING" ? await this.engine.drive(c.spaceId, run.id, run.sponsorMemberId) : current;
        await update(notice("你的想法已确认 · " + run.title, "当前进度：" + runStatus[next.status] + "。需要你参与时会在私聊中提醒。"));
      } catch (e) {
        await update(notice("协商未完成 · " + run.title, failureMessage(e)));
        throw e;
      }
      return;
    }
    if (kind === "negotiation.started") {
      await this.root(c, run);
      return;
    }
    if (relayKinds.includes(kind)) {
      const thread = await this.root(c, run);
      if (!thread) return;
      const m = this.repo.get("messages", run.id, id);
      const target = m.toActors.find(a => a.type === "member_agent")?.memberId;
      const actor = kind === "CLARIFY_QUERY" ? target : m.fromActor.memberId ?? target;
      const envelope: V.FeishuRelayEnvelope = {
        version: 1,
        runId,
        round: m.round,
        kind: kind as V.FeishuRelayEnvelope["kind"],
        messageId: id,
        ...(actor ? { memberId: actor } : {}),
        subject: m.subject,
        body: m.body,
        anchors: m.anchors
      };
      const anchor = m.anchors[0];
      const boundary =
        kind === "CLARIFY_QUERY" && anchor?.kind === "grill"
          ? this.repo
              .list("grills", runId)
              .find((t) => t.id === anchor.grillTreeId)
              ?.nodes.find((n) => n.id === anchor.nodeId)
          : undefined;
      const context = boundary ? "\n冻结边界原文 · " + boundary.statement : "";
      const bot = kind === "CLARIFY_QUERY" && c.externalBots?.find(b => b.memberId === target);
      const api = this.apiFor(c.spaceId);
      const openId = bot && (bot.openId ?? await api.botOpenId(thread.chatId, bot.appId).catch(() => undefined));
      if (bot && !openId) {
        if (run.status !== "NEGOTIATING" || this.repo.list("messages", run.id).some(reply => reply.inReplyToId === id)) return;
        // Leave the outgoing event in the durable queue until Feishu supplies a usable mention identity.
        throw invalidState("正在等待队友机器人的 Open ID");
      }
      if (bot && openId && !bot.openId) this.rememberBot(c, bot.appId, openId);
      const mention = openId ? '<at user_id="' + openId + '">队友助手</at> ' : "";
      const live = this.repo.find("feishu_configs", c.spaceId, c.spaceId);
      if (!live?.enabled || live.appId !== c.appId || live.agentRelayChatId !== thread.chatId) return;
      const response = await api.reply(
        thread.rootMessageId,
        mention + summaries[kind] +
          " · 第 " +
          m.round +
          " 轮\n" +
          m.body +
          context +
          "\n[VG-AGENT " +
          JSON.stringify(envelope) +
          "]",
        hash(id).slice(0, 40)
      );
      if (!thread.threadId && response.data?.thread_id && this.repo.find("feishu_threads", c.spaceId, runId)?.rootMessageId === thread.rootMessageId)
        this.repo.put("feishu_threads", c.spaceId, runId, { ...thread, threadId: response.data.thread_id });
    } else if (kind === "ASK_HUMAN") {
      const msg = this.repo.get("messages", run.id, id);
      const opts =
        this.repo.list("dispatch_jobs", run.id).find((j) => j.askId === id)?.result?.humanAsk?.suggestedOptions ??
        [];
      for (const a of msg.toActors)
        if (a.memberId) await this.deliver(c, a.memberId, id, askCard(run, a.memberId, msg, opts));
    } else if (kind.startsWith("card.")) {
      const card = this.repo.get("cards", runId, id);
      for (const m of new Set([...requiredVoters(card), card.tieBreakerMemberId])) {
        const checking = card.customOptionD?.checkStatus === "checking" && card.customOptionD.authorMemberId === m;
        await this.deliver(c, m, id, checking ? this.checkingD(card) : decisionCard(card, this.repo.get("members", c.spaceId, m)));
      }
    } else if (["spec.published", "member.signed", "run.frozen"].includes(kind)) {
      for (const id of new Set([...V.effectiveSigners(run), run.sponsorMemberId])) {
        const member = this.repo.get("members", c.spaceId, id);
        const pages = signCards(run, id, specView(this.repo, run, member));
        for (const [i, page] of pages.entries()) {
          const final = i === pages.length - 1;
          await this.deliver(c, id, "spec:" + run.id + (final ? "" : ":page:" + i), page, !final);
        }
      }
    } else if (kind === "run.created" || kind === "run.participant_added") {
      const invited = kind === "run.created" ? run.participantMemberIds : [id];
      for (const id of invited.filter(id => id !== run.sponsorMemberId && run.participantMemberIds.includes(id)))
        await this.deliver(
          c,
          id,
          "invite:" + run.id,
          inviteCard(run, id)
        );
    }
  }
  private rememberBot(c: V.FeishuBridgeConfig, appId: string, openId: string) {
    const current = this.repo.find("feishu_configs", c.spaceId, c.spaceId);
    if (!current || current.appId !== c.appId || current.agentRelayChatId !== c.agentRelayChatId || !/^ou_[\w]+$/.test(openId)) return;
    const entry = current.externalBots?.find(b => b.appId === appId);
    if (!entry || entry.openId) return;
    entry.openId = openId;
    this.repo.put("feishu_configs", current.spaceId, current.spaceId, current);
  }
  relay(c: V.FeishuBridgeConfig, event: EventBody) {
    const { sender, message: m } = event;
    if (
      !c.agentRelayEnabled ||
      !c.allowExternalAgentReplies ||
      !c.agentRelayChatId ||
      m.chat_id !== c.agentRelayChatId ||
      [c.botOpenId, c.appId].some((id) => id && Object.values(sender.sender_id ?? {}).includes(id))
    )
      return;
    const thread = this.repo
      .list("feishu_threads", c.spaceId)
      .find(
        (t) =>
          t.chatId === m.chat_id &&
          (m.root_id === t.rootMessageId ||
            m.parent_id === t.rootMessageId ||
            (t.threadId && t.threadId === m.thread_id))
      );
    if (!thread) return;
    const raw = messageText(m).text;
    const block = typeof raw === "string" && /\[VG-AGENT\s+(\{[^]*\})\]\s*$/.exec(raw);
    if (!block) return;
    const payload = check(V.FeishuRelayEnvelope, JSON.parse(block[1]!));
    if (payload.runId !== thread.runId) throw forbidden("话题与议题不匹配");
    if (["app", "bot"].includes(sender.sender_type) && c.externalBots?.length) {
      const bot = c.externalBots.find(b => b.memberId === payload.memberId);
      const ids = Object.values(sender.sender_id ?? {});
      if (!bot || !ids.some(id => id === bot.appId || (bot.openId && id === bot.openId)))
        throw forbidden("该机器人未分派给此成员");
    }
    if (
      !["app", "bot"].includes(sender.sender_type) &&
      this.binding(c, sender.sender_id?.open_id ?? "")?.memberId !== payload.memberId
    )
      throw forbidden("成员仅能回复分派给自己的作业");
    this.engine.dispatcher.completeRelay(this.repo.get("runs", c.spaceId, thread.runId), payload);
  }
  private activeRuns(member: V.Member) {
    return this.repo.list("runs", member.spaceId).reverse().filter(run =>
      run.participantMemberIds.includes(member.id) && run.status !== "COMPLETED" && run.status !== "ABORTED");
  }
  private pendingAsks(member: V.Member, runs: V.Run[]) {
    return runs.filter(run => run.status === "NEGOTIATING").flatMap(run => {
      const messages = this.repo.list("messages", run.id);
      return messages.filter(m => m.kind === "ASK_HUMAN" && m.toActors.some(a => a.memberId === member.id) &&
        !messages.some(reply => reply.inReplyToId === m.id)).map(msg => ({ run, msg }));
    });
  }
  private async importDocument(c: V.FeishuBridgeConfig, member: V.Member, messageId: string, docId: string, name: string, content: string) {
    const target = "import:" + messageId + ":" + docId, receipt = c.appId + ":" + target;
    const count = this.repo.atomic(() => {
      // Feishu can redeliver the same message under another event ID or after a host restart.
      const existing = this.repo.db.prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?").get(c.spaceId, receipt);
      if (existing) return Number(existing.data);
      const doc = uploadDocument(this.repo, c.spaceId, docId, name, content, this.engine.adapter.index.embed);
      const count = sections(this.repo, c.spaceId, docId, doc.revision).length;
      this.repo.db.prepare("INSERT INTO v30_feishu_events VALUES(?,?,?)").run(c.spaceId, receipt, JSON.stringify(count));
      return count;
    });
    await this.deliver(c, member.id, target,
      notice("文档已导入", "已导入文档「" + name + "」，拆分为 " + count + " 个章节，后续协商会自动引用其中的条款！"));
  }
  async receive(c: V.FeishuBridgeConfig, type: string, event: EventBody) {
    if (type === "card.action.trigger") return this.action(c, event);
    const { message: m, sender } = event;
    if (!m || !sender) return;
    if (c.agentRelayChatId && m.chat_id === c.agentRelayChatId && sender.sender_type === "app" && sender.sender_id?.app_id && sender.sender_id?.open_id)
      this.rememberBot(c, sender.sender_id.app_id, sender.sender_id.open_id);
    if (c.agentRelayChatId && m.chat_id === c.agentRelayChatId && (m.root_id || m.thread_id || m.parent_id)) {
      this.relay(c, event);
      return;
    }
    const open = textOf(sender.sender_id?.open_id);
    if (!open || open === c.botOpenId || sender.sender_type !== "user") return;
    const dm = m.chat_type === "p2p", { text, mentioned } = messageText(m, c.botOpenId);
    if (dm) this.rememberDmChat(c, open, m.chat_id, true);
    if (!dm && !mentioned) return;
    const reply = (text: string) => this.sendDmText(c, open, text);
    if (!["text", "post", "file"].includes(m.message_type)) {
      if (dm) await reply("暂时还看不懂图片/语音消息，可以直接发文字、富文本，或直接发 .md / .txt 需求文档给我。");
      return;
    }
    if (!text && m.message_type !== "file") return;
    if (dm && /^绑定\s+/.test(text)) {
      const member = this.link(c, open, text.replace(/^绑定\s+/, "").trim());
      return this.welcome(c, member);
    }
    const member = await this.enroll(c, open, sender.name);
    const api = this.apiFor(c.spaceId);
    const canImport = () => {
      if (this.binding(c, open)?.memberId !== member.id) throw forbidden("飞书身份已解绑");
      authorize(this.repo, this.repo.activeMember(c.spaceId, member.id), "POST", "/docs", {});
    };
    if (m.message_type === "file") {
      const file = JSON.parse(m.content), name = textOf(file?.file_name);
      if (!/\.(?:md|txt)$/i.test(name)) { await reply("目前支持 .md / .txt 需求文档，请转换格式后重新发送。"); return; }
      if (Number(file.file_size) > maxFileBytes) { await reply("文档超过 512 KiB，请拆分后发送。"); return; }
      canImport();
      const content = await api.downloadResource(m.message_id, file.file_key);
      canImport();
      return this.importDocument(c, member, m.message_id, "feishu-file:" + file.file_key, name, content);
    }
    const links = [...text.matchAll(/https:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larksuite\.com)\/docx\/([\w-]+)/gi)];
    let importNote = "";
    for (const id of new Set(links.map(match => match[1]!))) {
      try {
        canImport();
        const { data } = await api.call("docx/v1/documents/" + encodeURIComponent(id) + "/raw_content");
        if (typeof data?.content !== "string") throw unavailable("飞书未返回文档正文");
        const title = data.content.trimStart().split(/\r?\n/, 1)[0]?.replace(/^#+\s*/, "").slice(0, 80) || "飞书文档 " + id;
        canImport();
        await this.importDocument(c, member, m.message_id, "feishu-docx:" + id, title, data.content);
      } catch (e) {
        importNote = e instanceof DomainError && e.statusCode === 403 ? e.message :
          "暂未能读取云文档，可上传 .md 文件，或授予机器人 docx:document:readonly 权限并与它共享文档。";
      }
    }
    if (importNote) await reply(importNote);
    else if (links.length && text === links[0]![0]) return;
    if (links.length && this.binding(c, open)?.memberId !== member.id) throw forbidden("飞书身份已解绑");
    if (dm && V.isSettingsMessage(text) && (!m.parent_id || text.startsWith("/") || V.assistantCommand(text) || !this.pendingAsks(member, this.activeRuns(member)).length)) {
      const target = "assistant:" + (m.message_id || uid());
      const focused = this.onboardState(c, member).topicRunId;
      const runId = focused && this.activeRuns(member).some(r => r.id === focused) ? focused : undefined;
      const work = async () => assistantCard(await this.assistant.message(member, { message: text, ...(runId ? { runId } : {}) }, undefined, () => {
        if (this.binding(c, open)?.memberId !== member.id) throw forbidden("飞书身份已解绑");
      }), member.id, target);
      if (V.assistantCommand(text)) return this.deliver(c, member.id, target, await work());
      return this.withFeedback(c, member, target, thinkingCard("正在思考…", "正在核对空间设置与操作权限。"), work,
        message => notice("空间设置未完成", message));
    }
    if (greeting.test(text)) return this.welcome(c, member, /^(新需求|重新开始)/.test(text));
    const all = this.activeRuns(member), asks = dm ? this.pendingAsks(member, all) : [];
    const state = this.onboardState(c, member);
    if (asks.length) {
      const focused = asks.filter(({ run }) => run.id === state.topicRunId);
      const selected =
        asks.find(({ msg }) =>
          this.repo.db
            .prepare("SELECT 1 FROM v30_feishu_cards WHERE spaceId=? AND target=? AND messageId=?")
            .get(c.spaceId, [c.appId, member.id, msg.id].join(":"), m.parent_id || "")
        ) ?? (asks.length === 1 ? asks[0] : focused.length === 1 ? focused[0] : undefined);
      if (selected) {
        return this.answer(c, member, selected.run, selected.msg.id, text);
      } else
        await this.sendDmText(c, open, "你有多个待答问题。请引用对应的问题卡片回复，或在卡片上提交答案。");
      return;
    }
    const grilling = all.filter(r => r.status === "GRILLING");
    const openRuns = grilling.filter(r => !this.repo.find("grills", r.id, member.id));
    const run = state.topicRunId === null ? undefined :
      openRuns.find(r => r.id === state.topicRunId) ?? openRuns.find(r => history(this.repo, r, member).length) ??
      (state.completed ? openRuns.find(r => r.sponsorMemberId !== member.id) : undefined);
    const previous = run && history(this.repo, run, member).at(-1);
    if (!state.completed && !previous) {
      state.pendingTopic = text;
      state.topicRunId = run?.id ?? null;
      this.saveOnboard(c, member, state);
      return this.deliver(c, member.id, "onboard", onboardCard(member, state));
    }
    if (!run && state.topicRunId !== null && grilling.length && !openRuns.length) {
      await this.sendDmText(c, open, "你已确认本轮想法。其余参与人确认后，助手会自动开始协商。");
      return;
    }
    const fresh = state.topicRunId === null;
    const current = this.repo.atomic(() => this.prepareGrill(c, member, state, text, run));
    const result = this.grill(c, member, current, !state.completed && previous ? previous.mode : state.mode, text);
    if (fresh) await this.deliver(c, member.id, "onboard", activeRunsCard(member, this.activeRuns(member)));
    return result;
  }
  private prepareGrill(c: V.FeishuBridgeConfig, member: V.Member, state: FeishuOnboardState, text: string, run?: V.Run) {
    authorize(this.repo, member, "POST", "/grill", {});
    if (!run) {
      authorize(this.repo, member, "POST", "/runs", {});
      const participants = this.repo.db
        .prepare("SELECT memberId FROM v30_feishu_bindings WHERE spaceId=? AND appId=?")
        .all(c.spaceId, c.appId);
      run = createRun(this.repo, member, {
        title: Array.from(text).slice(0, 38).join(""),
        objective: text,
        participantMemberIds: participants.map((p) => String(p.memberId)),
        negotiationConfig: { tokenBudget: 100000 }
      });
    }
    state.topicRunId = run.id;
    delete state.pendingTopic;
    this.saveOnboard(c, member, state);
    return run;
  }
  private grill(c: V.FeishuBridgeConfig, member: V.Member, run: V.Run, mode: FeishuOnboardState["mode"], text: string) {
    return this.withFeedback(c, member, "grill:" + run.id,
      thinkingCard("正在思考 · " + run.title, "助手正在理解你的需求并整理关键边界，请稍候..."), async () => {
        let draft;
        if (V.canRunOnHost(member.computeBackend.primary)) {
          draft = await interview(this.repo, this.engine.adapter, run, member, mode, text);
        } else {
          const before = history(this.repo, run, member);
          const current = this.repo.get("runs", c.spaceId, run.id);
          if (!current.participantMemberIds.includes(member.id)) throw forbidden("你已移出此议题");
          if (current.status !== "GRILLING" || this.repo.find("grills", run.id, member.id))
            throw invalidState("本轮想法已确认");
          if (mode === "fast" && before.length >= 2) throw invalidState("快速模式已完成两轮，请核对并确认下面的想法。");
          const nodes = [...(before.at(-1)?.nodes ?? [])];
          if (nodes.length >= 16) throw invalidState("已整理 16 条边界，请先确认这一组想法");
          const id = uid();
          nodes.push({
            id, parentId: null, domain: member.roles[0]!, statement: text, tier: "FLEXIBLE",
            supportingAnchors: [], clauseId: id, moduleId: "需求"
          });
          draft = { mode, input: text, question: "这条要求怎样才算完成？可以补充验收条件，或直接确认下面的原话。", nodes };
          saveHistory(this.repo, run, member, [...before, draft]);
        }
        return grillCard(run, member, draft, fingerprint(draft));
      }, message => {
        const error = notice("处理未完成 · " + run.title, message + "\n可以直接重新发一句话重试。");
        const last = history(this.repo, run, member).at(-1);
        if (last && !this.repo.find("grills", run.id, member.id))
          error.elements.push(...grillCard(run, member, last, fingerprint(last)).elements);
        return error;
      });
  }
  issueLink(member: V.Member) {
    const code = uid();
    this.repo.db
      .prepare("INSERT INTO v30_feishu_events VALUES(?,?,?)")
      .run(
        member.spaceId,
        "link:" + hash(code),
        JSON.stringify({ memberId: member.id, expires: Date.now() + 600000 })
      );
    return { command: "绑定 " + code };
  }
  private link(c: V.FeishuBridgeConfig, open: string, code: string) {
    return this.repo.atomic(() => {
      const key = "link:" + hash(code),
        row = this.repo.db
          .prepare("SELECT data FROM v30_feishu_events WHERE spaceId=? AND id=?")
          .get(c.spaceId, key);
      const ticket = row && JSON.parse(String(row.data));
      if (!ticket || ticket.expires < Date.now()) throw forbidden("绑定口令已失效");
      const member = this.bindMember(c.spaceId, c.appId, ticket.memberId, open);
      this.repo.db.prepare("DELETE FROM v30_feishu_events WHERE spaceId=? AND id=?").run(c.spaceId, key);
      return member;
    });
  }
  private answer(c: V.FeishuBridgeConfig, member: V.Member, run: V.Run, id: string, text: string) {
    authorize(this.repo, member, "POST", "/reply", {});
    if (!this.pendingAsks(member, [run]).some(({ msg }) => msg.id === id)) throw forbidden("此问题已处理或未分派给你");
    let saved = false;
    return this.withFeedback(c, member, id,
      thinkingCard("已收到回答，正在继续协商...", "助手正在结合你的答复推进对齐，请稍候..."), async () => {
        const current = this.repo.get("runs", c.spaceId, run.id);
        this.repo.atomic(() => this.engine.dispatcher.humanAnswered(current, humanReply(this.repo, current, member.id, id, text)));
        saved = true;
        await this.engine.drive(c.spaceId, run.id, member.id);
        return notice("已提交回答", text);
      }, message => saved
        ? notice("回答已保存，协商未完成 · " + run.title, message + "\n可在「菜单」中查看议题的当前进度。")
        : notice("答复处理未完成 · " + run.title, message + "\n请引用这张卡片重新发送回答。"));
  }
  private checkingD(d: V.DecisionCard) {
    return thinkingCard("正在核对方案 D · " + d.title, "助手正在检查方案是否存在歧义，请稍候...");
  }
  private async onboardAction(c: V.FeishuBridgeConfig, member: V.Member, v: EventBody, fields: EventBody) {
    const show = async (card: object) => {
      await this.deliver(c, member.id, "onboard", card);
      return recorded;
    };
    if (v.action === "onboard_open") {
      await this.welcome(c, member, true);
      return recorded;
    }
    if (v.action === "onboard_list")
      return show(activeRunsCard(member, this.activeRuns(member), Number.isSafeInteger(v.page) ? v.page : 0));

    const state = this.onboardState(c, member);
    if (v.action === "onboard_resume") {
      const run = this.activeRuns(member).find(r => r.id === v.runId);
      if (!run) throw forbidden("此议题已结束或未分派给你");
      state.topicRunId = run.id;
      delete state.pendingTopic;
      this.saveOnboard(c, member, state);
      let detail = "当前进度：" + runStatus[run.status] + "。";
      if (run.status === "GRILLING" && !this.repo.find("grills", run.id, member.id)) {
        const draft = history(this.repo, run, member).at(-1);
        if (!draft) return show(state.completed ? startTopicCard(member, state) : onboardCard(member, state));
        await this.deliver(c, member.id, "grill:" + run.id, grillCard(run, member, draft, fingerprint(draft)));
        detail += draft.question + "\n直接回复私聊即可继续梳理。";
      } else if (run.status === "NEGOTIATING") {
        const ask = this.pendingAsks(member, [run])[0];
        if (ask) detail += "\n" + ask.msg.body + "\n请在问题卡片上提交答案。";
      } else if (run.status === "AWAITING_DECISIONS") detail += "请在这个议题的团队决策卡上选择方案。";
      else if (run.status === "AWAITING_SIGNOFF") detail += "请在这个议题的共识签收卡上核对原文。";
      return show(notice("继续议题 · " + run.title, detail));
    }
    authorize(this.repo, member, "PATCH", "/me", {});
    if (v.action === "onboard_topic" || v.action === "onboard_confirm") {
      const confirm = v.action === "onboard_confirm";
      if (confirm && state.completed) return recorded;
      if (!confirm && !state.completed) throw invalidState("请先点选偏好并确认");
      const text = confirm ? state.pendingTopic : check(V.str, textOf(fields.topic ?? v.topic));
      if (text && greeting.test(text)) {
        await this.welcome(c, member, true);
        return recorded;
      }
      const run = this.repo.atomic(() => {
        if (confirm) {
          member = this.repo.get("members", c.spaceId, member.id);
          const p = policy(this.repo, c.spaceId);
          if (p.rbacEnabled && p.roles[member.id] !== "space_admin") state.role = member.roles[0] ?? "pm";
          const roles = member.roles[0] === state.role ? member.roles : [state.role];
          authorize(this.repo, member, "PATCH", "/me", { roles });
          member = this.repo.put("members", c.spaceId, member.id, {
            ...member, roles, defaultDelegationMode: state.delegation,
            kind: ["frontend", "backend", "mobile", "infra", "qa"].includes(state.role) ? "code" : "stakeholder"
          });
          this.repo.event(c.spaceId, null, "member.updated", member.id);
          state.completed = true;
        }
        if (!text) {
          state.topicRunId ??= null;
          this.saveOnboard(c, member, state);
          return;
        }
        const selected = state.topicRunId ? this.activeRuns(member).find(r => r.id === state.topicRunId) : undefined;
        if (state.topicRunId && (!selected || selected.status !== "GRILLING" || this.repo.find("grills", selected.id, member.id) ||
            history(this.repo, selected, member).length)) throw invalidState("议题已更新，请在「菜单」中继续议题或发起新需求");
        return this.prepareGrill(c, member, state, text, selected);
      });
      if (!run || !text) return show(startTopicCard(member, state));
      const [result] = await Promise.all([
        this.grill(c, member, run, state.mode, text), show(activeRunsCard(member, this.activeRuns(member)))
      ]);
      return result;
    }
    if (state.completed) throw invalidState("引导已完成，发送「菜单」可重新选择偏好");
    switch (v.action) {
      case "onboard_role": {
        const role = check(V.DomainRole, v.role);
        authorize(this.repo, member, "PATCH", "/me", { roles: role === member.roles[0] ? member.roles : [role] });
        state.role = role;
        break;
      }
      case "onboard_goal":
        state.goalKind = check(V.choice("new_feature", "change_align", "quick_chat"), v.goalKind);
        state.mode = state.goalKind === "change_align" ? "full" : "fast";
        break;
      case "onboard_delegation":
        state.delegation = check(V.DelegationMode, v.delegation);
        break;
      default:
        throw badRequest("未知的引导操作");
    }
    this.saveOnboard(c, member, state);
    return show(onboardCard(member, state));
  }
  private async action(c: V.FeishuBridgeConfig, event: EventBody) {
    const v = event.action?.value,
      fields = event.action?.form_value ?? {},
      open = textOf(event.operator?.open_id);
    if (!open || !textOf(v?.action)) throw badRequest("卡片操作缺少成员或操作类型");
    this.rememberDmChat(c, open, event.context?.open_chat_id, false);
    const member = await this.enroll(c, open, event.operator.name);
    if (v.memberId !== member.id) throw forbidden("这张卡片未分派给你");
    if (["assistant_form", "assistant_confirm", "assistant_cancel"].includes(v.action)) {
      const target = check(V.str, v.target);
      const row = this.repo.db.prepare("SELECT messageId FROM v30_feishu_cards WHERE spaceId=? AND target=? AND recipient=?")
        .get(c.spaceId, [c.appId, member.id, target].join(":"), open);
      if (!target.startsWith("assistant:") || !row?.messageId) throw forbidden("助手卡片已失效");
      // Keep this one response address: confirming release removes all of the bot's local delivery records.
      const api = this.apiFor(c.spaceId);
      const result = v.action === "assistant_form" ? await this.assistant.saveForm(member, check(settingInput, { form: v.form, fields }))
        : this.assistant.confirm(member, check(V.str, v.pendingId), v.action === "assistant_confirm");
      const card = assistantCard(result, member.id, target);
      await api.patch(String(row.messageId), card).catch(() => {});
      return { toast: { type: "success", content: result.text }, card: { type: "raw", data: card } };
    }
    if (v.action.startsWith("onboard_")) return this.onboardAction(c, member, v, fields);
    const run = this.repo.get("runs", c.spaceId, check(V.str, v.runId));
    if (!run.participantMemberIds.includes(member.id)) throw forbidden("这张卡片未分派给你");
    const authPath: Record<string, string> = {
      grill_freeze: "grill/freeze",
      tier: "grill",
      custom: "custom",
      sign: "signoff",
      freeze: "freeze",
      answer: "reply",
      bind_ai: "me/credential"
    };
    authorize(this.repo, member, "POST", "/" + (authPath[v.action] ?? "decision"), v);
    let card: object;
    if (v.action === "bind_ai") {
      if (V.canRunOnHost(member.computeBackend.primary) || !textOf(fields.key))
        throw badRequest("成员已连接助手或密钥为空");
      this.repo.atomic(() => {
        this.vault.bind(member.id, textOf(fields.key));
        const spec: V.ComputeBackendSpec = {
          kind: "api_key",
          provider: "openai",
          model: "gpt-4o-mini",
          credentialVaultRef: member.id
        };
        this.repo.put("byok_configs", c.spaceId, member.id, spec);
        member.computeBackend.primary = spec;
        this.repo.put("members", c.spaceId, member.id, member);
      });
      if (v.cardId) {
        const decision = this.repo.get("cards", run.id, check(V.str, v.cardId));
        card = decisionCard(decision, member);
        await this.deliver(c, member.id, decision.id, card);
        return { toast: { type: "success", content: "个人助手已连接" }, card: { type: "raw", data: card } };
      }
    }
    if (["grill_freeze", "tier", "bind_ai"].includes(v.action)) {
      const exchanges = history(this.repo, run, member),
        draft = exchanges.at(-1);
      if (
        !draft ||
        run.status !== "GRILLING" ||
        this.repo.find("grills", run.id, member.id) ||
        fingerprint(draft) !== v.revision
      )
        throw invalidState("边界已更新，请使用最新卡片");
      if (v.action === "tier") {
        const node = draft.nodes.find((n) => n.id === v.nodeId);
        if (!node || !member.roles.includes(node.domain) || !["HARD", "FLEXIBLE", "DELEGATED"].includes(v.tier))
          throw forbidden("无法调整此边界");
        node.tier = v.tier;
        saveHistory(this.repo, run, member, exchanges);
        card = grillCard(run, member, draft, fingerprint(draft));
      } else if (v.action === "bind_ai") {
        card = grillCard(run, member, draft, fingerprint(draft));
      } else {
        this.repo.atomic(() => freezeTree(this.repo, run, member, draft.nodes, member.defaultDelegationMode, []));
        // The durable grill.frozen handler owns the status card while the last confirmation drives negotiation.
        if (run.participantMemberIds.every(id => this.repo.find("grills", run.id, id))) return recorded;
        card = notice("你的想法已确认", draft.nodes.map((n) => n.statement).join("\n"));
      }
      await this.deliver(c, member.id, "grill:" + run.id, card);
    } else if (v.action === "answer") {
      return this.answer(c, member, run, check(V.str, v.askId), check(V.str, fields.answer ?? v.answer));
    } else if (v.action === "sign" || v.action === "freeze") {
      if (v.action === "sign") this.repo.atomic(() => sign(this.repo, run, member, check(V.str, v.specHash)));
      else {
        if (v.specHash !== specView(this.repo, run, member).specHash) throw invalidState("规范版本已更新");
        const result = this.repo.atomic(() => freeze(this.repo, run, member));
        await this.exporter.afterFreeze(c.spaceId, result, result.status === "FROZEN_EXECUTING");
      }
      card = signCards(run, member.id, specView(this.repo, run, member)).at(-1)!;
    } else {
      const d = this.repo.get("cards", run.id, check(V.str, v.cardId));
      if (v.revision !== fingerprint(d)) throw invalidState("决策已更新，请核对最新卡片后重试");
      if (v.action === "custom") {
        if (!requiredVoters(d).includes(member.id) && d.tieBreakerMemberId !== member.id) throw forbidden("这张卡片未分派给你");
        const statement = check(V.str, fields.statement), rationale = check(V.str, fields.rationale);
        return this.withFeedback(c, member, d.id, this.checkingD(d), async () => {
          const latest = this.repo.get("cards", run.id, d.id);
          if (fingerprint(latest) !== v.revision) throw invalidState("决策已更新，请核对最新卡片后重试");
          const updated = await proposeD(this.repo, this.engine.adapter, this.repo.get("runs", c.spaceId, run.id),
            latest, member.id, statement, rationale);
          return decisionCard(updated, member);
        }, message => decisionCard(this.repo.get("cards", run.id, d.id), member, "方案 D 核对未完成 · " + message));
      }
      const updated = this.repo.atomic(() =>
        decide(this.repo, run, d, member.id,
          check(V.choice("preset", "agree", "bounce", "confirm_d", "withdraw_d", "micro_sync"), v.action),
          v.action === "preset" ? v.option : fields.statement,
          textOf(fields.rationale) || (v.action === "preset" ? d.options.find(o => o.id === v.option)?.tradeOffs : undefined))
      );
      card = decisionCard(updated, member);
    }
    return { toast: { type: "success", content: "已记录" }, card: { type: "raw", data: card } };
  }
}
