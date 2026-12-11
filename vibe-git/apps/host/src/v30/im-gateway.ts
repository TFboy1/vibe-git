import { createHmac } from "node:crypto";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, DomainError } from "../domain/errors.js";
import { check, hash, now, secret, uid, type Repository } from "./repository.js";
import { specView } from "./spec.js";
import type { Vault } from "./vault.js";

export interface ImOptions {
  localRelayOrigin?: string;
  transport?: typeof fetch;
  windowMs?: number;
  ttlMs?: number;
  clock?: () => number;
  publicOrigin?: string;
}
type Item = V.ImDeliveryRecord["items"][number];
const targetKinds = {
  HUMAN_ASK_REQUIRED: "ask",
  DECISION_CARD_ASSIGNED: "decision",
  SIGNOFF_READY: "signoff",
  LOCAL_RUNNER_OFFLINE: "runner"
} as const;
export const imEndpoints = {
  feishu: "https://open.feishu.cn/open-apis/im/v1/messages",
  slack: "https://slack.com/api/chat.postMessage",
  wecom: "https://qyapi.weixin.qq.com/cgi-bin/message/send",
  dingtalk: "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend"
};
const vaultId = (space: string, id: string) => "im:" + space + ":" + id;
const gone = () => new DomainError(410, "INVALID_STATE", "票据已过期或已兑换");
const safeMarkdown = (s: string) =>
  s
    .replace(/[\[\]()<>@*_#`]/g, " ")
    .replace(/https?:\/\//gi, "")
    .slice(0, 300);

function card(cfg: V.ImWebhookConfig, items: (Item & { url: string })[], count: number) {
  const title = "Run · " + count + " 项待办",
    first = items[0]!;
  const lines = items.map((i) => safeMarkdown(i.summary).slice(0, cfg.platform === "wecom" ? 48 : 300));
  switch (cfg.platform) {
    case "slack":
      return {
        channel: cfg.recipient,
        text: title,
        unfurl_links: false,
        unfurl_media: false,
        blocks: items.map((i, n) => ({
          type: "section",
          text: { type: "plain_text", text: lines[n] },
          accessory: {
            type: "button",
            text: { type: "plain_text", text: "查看待办" },
            action_id: "item_" + n,
            url: i.url
          }
        }))
      };
    case "feishu":
      return {
        receive_id: cfg.recipient,
        msg_type: "interactive",
        content: JSON.stringify({
          header: { title: { tag: "plain_text", content: title } },
          elements: items.flatMap((i, n) => [
            { tag: "div", text: { tag: "plain_text", content: lines[n] } },
            {
              tag: "action",
              actions: [{ tag: "button", text: { tag: "plain_text", content: "查看待办" }, url: i.url }]
            }
          ])
        })
      };
    case "wecom":
      return {
        touser: cfg.recipient,
        agentid: Number(cfg.appId),
        msgtype: "markdown",
        markdown: { content: title + "\n" + items.map((i, n) => lines[n] + " [查看](" + i.url + ")").join("\n") }
      };
    case "dingtalk":
      return {
        robotCode: cfg.appId,
        userIds: [cfg.recipient],
        msgKey: "sampleActionCard",
        msgParam: JSON.stringify({
          title,
          text: items.map((i, n) => lines[n] + " [查看](" + i.url + ")").join("\n\n"),
          singleTitle: "处理待办",
          singleURL: first.url
        })
      };
  }
}

export class ImGateway {
  private readonly timer: NodeJS.Timeout;
  private inFlight: Promise<void> | undefined;
  private readonly clock: () => number;
  readonly origin: string;
  constructor(
    private readonly repo: Repository,
    private readonly vault: Vault,
    private readonly options: ImOptions = {}
  ) {
    this.clock = options.clock ?? Date.now;
    this.origin = new URL(options.publicOrigin ?? process.env.VIBE_GIT_PUBLIC_ORIGIN ?? "http://localhost:8787").origin;
    repo.db.exec(
      `UPDATE v30_im_deliveries SET data=json_set(data,'$.status','unconfirmed') WHERE json_extract(data,'$.status')='sending'`
    );
    repo.onWorkflowEvent = (...args) => this.observe(...args);
    this.timer = setInterval(
      () => void this.flush().catch((e) => console.error("IM 网关批处理失败", e.message)),
      1000
    ).unref();
  }
  async close() {
    clearInterval(this.timer);
    this.repo.onWorkflowEvent = undefined;
    await this.inFlight;
  }
  private endpoint(platform: V.ImPlatform, webhookUrl: string) {
    let url: URL;
    try {
      url = new URL(webhookUrl);
    } catch {
      throw badRequest("私聊 API 地址无效");
    }
    const official = new URL(imEndpoints[platform]);
    const localRelay = url.origin === this.options.localRelayOrigin &&
      url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!localRelay && url.origin !== official.origin) || url.pathname !== official.pathname || url.username || url.password || url.hash)
      throw badRequest("请使用该平台的单用户应用消息 API");
    return url;
  }
  configure(space: string, member: string, input: V.ImWebhookInput) {
    this.repo.get("members", space, member);
    const { platform, recipient, appId, webhookUrl, accessToken, signingSecret, enabled } = check(V.ImWebhookInput, input);
    const url = this.endpoint(platform, webhookUrl);
    if (
      !/^[a-zA-Z0-9_.-]{1,128}$/.test(recipient) ||
      (platform === "slack" && !/^[UD][A-Z0-9]+$/.test(recipient)) ||
      (platform === "feishu" && !recipient.startsWith("ou_"))
    )
      throw badRequest("需要单个用户的私聊 ID");
    const config = this.repo.find("im_configs", space, member);
    const previous =
      config?.platform === platform && (config.webhookUrl ?? imEndpoints[platform]) === url.origin + url.pathname
        ? (JSON.parse(this.vault.read(vaultId(space, member))) as { token?: string; signingSecret?: string })
        : undefined;
    const token =
      accessToken ?? (platform === "wecom" ? url.searchParams.get("access_token") : null) ?? previous?.token;
    if (platform === "wecom" && (!appId || !/^[1-9]\d*$/.test(appId) || !token))
      throw badRequest("企业微信需要应用 AgentID 和访问令牌");
    if ((platform !== "wecom" && !token) || (platform === "dingtalk" && !appId))
      throw badRequest("缺少应用访问令牌或 RobotCode");
    // Rebuild the query so a supplied URL cannot change the target type.
    url.search = "";
    if (platform === "feishu") url.searchParams.set("receive_id_type", "open_id");
    if (platform === "wecom") url.searchParams.set("access_token", token!);
    return this.repo.atomic(() => {
      this.vault.bind(
        vaultId(space, member),
        JSON.stringify({ url: url.href, token, signingSecret: signingSecret ?? previous?.signingSecret })
      );
      return this.repo.put("im_configs", space, member, {
        spaceId: space,
        memberId: member,
        platform,
        recipient,
        webhookUrl: url.origin + url.pathname,
        enabled,
        ...(appId ? { appId } : {})
      });
    });
  }
  private observe(space: string, runId: string | null, event: string, id: string) {
    if (!runId) return;
    const remove = (kind: V.ImHighPriorityEventKind, target: string, member?: string) => {
      const args = [space, runId, kind, target];
      if (member) args.push(member);
      this.repo.db
        .prepare(
          "DELETE FROM v30_pending WHERE spaceId=? AND runId=? AND kind=? AND targetId=?" +
            (member ? " AND memberId=?" : "")
        )
        .run(...args);
    };
    if (event === "HUMAN_REPLY") {
      const parent = this.repo.get("messages", runId, id).inReplyToId;
      if (parent) remove("HUMAN_ASK_REQUIRED", parent);
    } else if (event === "card.resolved" || event === "card.cosign_requested" || event === "card.bounced")
      remove("DECISION_CARD_ASSIGNED", id);
    else if (event === "member.signed") remove("SIGNOFF_READY", this.repo.get("signoffs", runId, id).specHash, id);
    else if (event === "run.closed" || event === "run.aborted")
      this.repo.db.prepare("DELETE FROM v30_pending WHERE spaceId=? AND runId=?").run(space, runId);
    else if (
      event.startsWith("dispatch.") &&
      !["dispatch.QUEUED_OFFLINE", "dispatch.TIMED_OUT_ESCALATED"].includes(event)
    )
      remove("LOCAL_RUNNER_OFFLINE", id);
    else if (
      [
        "negotiation.NO_PROGRESS",
        "negotiation.MAX_ROUNDS",
        "negotiation.TOKEN_BUDGET",
        "negotiation.TIME_BUDGET"
      ].includes(event)
    )
      this.repo.db
        .prepare(
          "DELETE FROM v30_pending WHERE spaceId=? AND runId=? AND kind IN ('HUMAN_ASK_REQUIRED','LOCAL_RUNNER_OFFLINE')"
        )
        .run(space, runId);
    else if (event === "spec.published")
      this.repo.db
        .prepare("DELETE FROM v30_pending WHERE spaceId=? AND runId=? AND kind='SIGNOFF_READY'")
        .run(space, runId);
    if (
      ![
        "ASK_HUMAN",
        "card.opened",
        "card.bounced",
        "card.cosign_requested",
        "spec.published",
        "LOCAL_RUNNER_OFFLINE"
      ].includes(event)
    )
      return;
    const run = this.repo.get("runs", space, runId);
    const queue = (member: string, kind: V.ImHighPriorityEventKind, target: string, summary: string) => {
      if (!this.repo.find("im_configs", space, member)?.enabled) return;
      const t = this.clock();
      const row = this.repo.db
        .prepare("SELECT min(dueAt) due FROM v30_pending WHERE spaceId=? AND memberId=? AND runId=? AND dueAt>?")
        .get(space, member, runId, t);
      const due = Number(row?.due ?? t + (this.options.windowMs ?? 180000));
      this.repo.db
        .prepare(
          `INSERT INTO v30_pending VALUES(?,?,?,?,?,?,?) ON CONFLICT(spaceId,runId,memberId,kind,targetId)
        DO UPDATE SET summary=excluded.summary`
        )
        .run(space, runId, member, kind, target, summary, due);
    };
    if (event === "ASK_HUMAN") {
      const ask = this.repo.get("messages", runId, id);
      for (const a of ask.toActors)
        if (a.type === "human" && a.memberId) queue(a.memberId, "HUMAN_ASK_REQUIRED", id, ask.body);
    } else if (event === "spec.published") {
      for (const member of V.effectiveSigners(run)) {
        const spec = specView(this.repo, run, this.repo.get("members", space, member));
        if (spec.signoffs.some((s) => s.memberId === member)) continue;
        const contracts = new Set([...spec.give, ...spec.get].map((c) => c.id)).size;
        queue(
          member,
          "SIGNOFF_READY",
          spec.specHash,
          "等待签收，涉及你 " + spec.concessions.length + " 处让步 / " + contracts + " 份契约"
        );
      }
    } else if (event === "LOCAL_RUNNER_OFFLINE") {
      const job = this.repo.get("dispatch_jobs", runId, id);
      queue(job.billingMemberId, "LOCAL_RUNNER_OFFLINE", id, "本机 Runner 离线，请上线或切换本人 BYOK");
    } else {
      const c = this.repo.get("cards", runId, id),
        micro = c.status === "MICRO_SYNC_RECOMMENDED";
      const voters = new Set([
        ...c.approverMemberIds,
        ...c.cosignerMemberIds,
        ...(micro ? [c.tieBreakerMemberId] : [])
      ]);
      for (const m of voters)
        if (!c.selectedOutcome?.decidedByMemberIds.includes(m))
          queue(
            m,
            "DECISION_CARD_ASSIGNED",
            id,
            (micro ? c.microSyncBriefMarkdown : undefined) ?? "待裁决 · " + c.title
          );
    }
  }
  redeem(token: string, authorize: (space: string, member: string) => void): V.DeepLinkTarget {
    return this.repo.atomic(() => {
      const digest = hash(token),
        row = this.repo.db.prepare("SELECT * FROM v30_tickets WHERE digest=?").get(digest);
      if (!row || row.consumedAt || Date.parse(String(row.expiresAt)) <= this.clock()) throw gone();
      authorize(String(row.spaceId), String(row.memberId));
      const consumed = new Date(this.clock()).toISOString();
      if (
        !this.repo.db
          .prepare("UPDATE v30_tickets SET consumedAt=? WHERE digest=? AND consumedAt IS NULL AND expiresAt>?")
          .run(consumed, digest, consumed).changes
      )
        throw gone();
      return {
        spaceId: String(row.spaceId),
        runId: String(row.runId),
        targetKind: row.targetKind as V.DeepLinkTarget["targetKind"],
        targetId: String(row.targetId)
      };
    });
  }
  private action(
    record: V.ImDeliveryRecord,
    item: Item,
    targetKind: V.DeepLinkTarget["targetKind"] = targetKinds[item.kind]
  ) {
    const token = secret(),
      expiry = new Date(this.clock() + (this.options.ttlMs ?? 900000)).toISOString();
    this.repo.db
      .prepare("INSERT INTO v30_tickets VALUES(?,?,?,?,?,?,?,NULL)")
      .run(hash(token), record.spaceId, record.runId, record.memberId, targetKind, item.targetId, expiry);
    return { ...item, url: this.origin + "/vnext?ticket=" + token };
  }
  flush() {
    if (!this.inFlight)
      this.inFlight = this.deliverDue().finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
  private async deliverDue() {
    const repo = this.repo;
    const batches = repo.db
      .prepare("SELECT DISTINCT spaceId,runId,memberId,dueAt FROM v30_pending WHERE dueAt<=? ORDER BY dueAt")
      .all(this.clock());
    for (const row of batches) {
      const space = String(row.spaceId),
        run = String(row.runId),
        member = String(row.memberId),
        due = Number(row.dueAt);
      const batch = repo.atomic(() => {
        const rows = repo.db
          .prepare(
            "DELETE FROM v30_pending WHERE spaceId=? AND runId=? AND memberId=? AND dueAt=? RETURNING kind,targetId,summary"
          )
          .all(space, run, member, due);
        const cfg = repo.find("im_configs", space, member);
        if (!cfg?.enabled || !rows.length) return;
        const items = rows.map((r) => ({
          kind: r.kind as Item["kind"],
          targetId: String(r.targetId),
          summary: String(r.summary)
        }));
        const record: V.ImDeliveryRecord = {
          id: uid(),
          spaceId: space,
          runId: run,
          memberId: member,
          platform: cfg.platform,
          createdAt: now(),
          status: "sending",
          items
        };
        repo.put("im_deliveries", space, record.id, record);
        const actions = items.slice(0, 5).map((i) => this.action(record, i));
        if (items.length > actions.length)
          actions.push(
            this.action(
              record,
              {
                kind: items[0]!.kind,
                targetId: record.id,
                summary: "查看全部 " + items.length + " 项待办"
              },
              "delivery"
            )
          );
        return { record, cfg, payload: card(cfg, actions, items.length) };
      });
      if (!batch) continue;
      const { record, cfg, payload } = batch;
      try {
        const { url, token, signingSecret } = JSON.parse(this.vault.read(vaultId(space, member)));
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (cfg.platform === "dingtalk") headers["x-acs-dingtalk-access-token"] = token;
        else if (cfg.platform !== "wecom") headers.authorization = "Bearer " + token;
        const body = JSON.stringify(payload);
        if (signingSecret) headers["x-vibe-signature"] = createHmac("sha256", signingSecret).update(body).digest("hex");
        const response = await (this.options.transport ?? fetch)(this.endpoint(cfg.platform, url).href, {
          method: "POST",
          redirect: "error",
          headers,
          body,
          signal: AbortSignal.timeout(10000)
        });
        const result = await response.json();
        const accepted =
          cfg.platform === "slack"
            ? result.ok === true
            : cfg.platform === "feishu"
              ? result.code === 0
              : cfg.platform === "wecom"
                ? result.errcode === 0 && !result.invaliduser
                : !!result.processQueryKey && !result.invalidStaffIdList?.length;
        record.status = response.ok && accepted ? "sent" : "failed";
      } catch {
        record.status = "failed";
      }
      repo.put("im_deliveries", space, record.id, record);
    }
  }
}
