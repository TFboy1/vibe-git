import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { v30 as V } from "@vibe-git/protocol";
import type { EventBody, WsFactory } from "../src/v30/feishu-client.js";
import { buildApp } from "../src/app.js";
import { signCards } from "../src/v30/feishu-cards.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
type Wire = { id: string; recipient?: string; root?: string; content: EventBody };
interface Fake {
  historyMessages: EventBody[];
  origin: string;
  secret: string;
  messages: Wire[];
  requests: string[];
  close(): Promise<void>;
}
const fixtureUrl = new URL("../../../scripts/vnext-e2e-fixtures.mjs", import.meta.url).href;
const profile = {
  displayName: "空间发起人",
  roles: ["pm"],
  ownedModuleIds: [],
  kind: "stakeholder",
  defaultDelegationMode: "tiered"
};
const dm = (open: string, text: string) => ({
  sender: { sender_type: "user", sender_id: { open_id: open } },
  message: {
    message_id: randomUUID(),
    chat_type: "p2p",
    chat_id: "dm",
    message_type: "text",
    content: JSON.stringify({ text })
  }
});
const msgType = "im.message.receive_v1",
  actType = "card.action.trigger";
const body = (type: string, event: object, id: string = randomUUID()) => ({
  schema: "2.0",
  header: { app_id: "cli_fe15800000000001", event_type: type, event_id: id },
  event
});
const buttons = (content: EventBody): EventBody[] => [
  ...(content.elements ?? []).flatMap((e: EventBody) => [...(e.actions ?? []), ...buttons(e)]),
  ...(content.tag === "button" ? [content] : [])
];
async function setup(scenario: "human" | "relay" = "human") {
  const fake: Fake = await (await import(fixtureUrl)).fakeFeishu();
  cleanup.push(fake.close);
  const dir = mkdtempSync(join(tmpdir(), "vg-feishu-")),
    dbPath = join(dir, "store.db");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  let receiver: Parameters<WsFactory>[0]["receive"] | undefined;
  const close = vi.fn(),
    start = vi.fn(async () => {});
  const app = await buildApp({
    dataDir: dir,
    dbPath,
    backupDatabase: false,
    v30FeishuWsFactory: (options) => {
      receiver = options.receive;
      return { close, start };
    },
    v30Transport: async (_url, init) => {
      const input = JSON.parse(String(init?.body)),
        raw = input.messages.at(-1).content;
      const data = JSON.parse(raw.slice(16, -17));
      const user = new Headers(init?.headers).get("authorization")!.endsWith("alpha-key") ? "甲" : "乙";
      let output: unknown;
      if (data.roles) {
        const red = {
          id: "red",
          domain: "pm",
          parentId: null,
          tier: "HARD",
          statement: "保留" + user + "的旧版接口",
          moduleId: "接口",
          clauseId: "red-" + user,
          supportingAnchors: []
        };
        const ux = { ...red, id: "ux", tier: "FLEXIBLE", statement: user + "的显示方式", clauseId: "shared-ui" };
        output = {
          question: "你希望怎样验收？",
          nodes: [red, ux, ...(scenario === "human" ? [{ ...ux, id: "accept", clauseId: "shared-accept" }] : [])]
        };
      } else if (data.phase) {
        const t = data.trees[0];
        output = {
          actions:
            data.phase === "FACTS"
              ? [
                  {
                    kind: scenario === "relay" ? "query" : "challenge",
                    grillTreeId: t.id,
                    nodeId: "red",
                    targetMemberId: t.ownerMemberId,
                    question: "能否确认兼容约定？",
                    anchors: []
                  }
                ]
              : [],
          contracts: [],
          tasks: []
        };
      } else if (data.conflict) output = { clear: true, notes: "范围、影响和验收条件已明确" };
      else throw Error("unexpected model call");
      return Response.json({
        choices: [{ message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 8, completion_tokens: 6 }
      });
    }
  });
  cleanup.push(() => app.close());
  const made = await app.inject({ method: "POST", url: "/api/v30/spaces", payload: { name: "团队", profile } });
  const { space, member } = made.json(),
    cookie = made.headers["set-cookie"]!.toString().split(";")[0]!;
  const base = "/api/v30/spaces/" + space.id;
  async function call(path: string, method: "POST" | "GET" | "PUT" = "GET", payload?: EventBody) {
    const res = await app.inject({
      url: base + path,
      method,
      headers: { cookie },
      ...(payload ? { payload } : {})
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }
  const db = new DatabaseSync(dbPath);
  cleanup.push(() => db.close());
  const config = async (extra: EventBody = {}) =>
    call("/feishu/config", "PUT", {
      appId: "cli_fe15800000000001",
      appSecret: fake.secret,
      apiBaseUrl: fake.origin,
      ...extra
    });
  const push = async (type: string, event: object, id?: string) =>
    (await receiver!(body(type, event, id))) as EventBody;
  const card = async (open: string, action: string, filter: (v: EventBody) => boolean = () => true) => {
    let match: EventBody | undefined;
    await vi.waitFor(
      () => {
        match = fake.messages
          .filter((m) => m.recipient === open)
          .flatMap((m) => buttons(m.content))
          .map((b) => b.value)
          .find((v) => v?.action === action && filter(v));
        expect(match, "missing " + open + " " + action).toBeTruthy();
      },
      { timeout: 3500, interval: 20 }
    );
    return match!;
  };
  const click = (open: string, value: EventBody, fields: object = {}) =>
    push(actType, { operator: { open_id: open }, action: { value, form_value: fields } });
  const run = (id: string): V.Run =>
    JSON.parse(String(db.prepare("SELECT data FROM v30_runs WHERE id=?").get(id)?.data));
  return { fake, app, space, member, cookie, call, db, config, push, card, click, run, close, start };
}
describe("飞书双向协作", () => {
  it("分页群清单、缓存租户令牌、加密保存凭证；HTTP 验签解密和重复事件", async () => {
    const f = await setup(),
      verify = randomUUID(),
      key = randomUUID();
    const cfg = await f.config({ connectionMode: "webhook", verificationToken: verify, encryptKey: key });
    expect(V.conforms(V.FeishuBridgeConfig, cfg)).toBe(true);
    expect(cfg).toMatchObject({ hasAppSecret: true, hasVerificationToken: true, hasEncryptKey: true });
    const result = await f.call("/feishu/test", "POST");
    expect(result).toMatchObject({
      botName: "共识助手",
      botOpenId: "ou_host",
      chats: [
        { chatId: "oc_relay", name: "Agent 协商专用群" },
        { chatId: "oc_project", name: "项目讨论群" }
      ]
    });
    await f.call("/feishu/connect", "POST");
    expect(f.fake.requests.filter((p) => p.includes("tenant_access_token"))).toHaveLength(1);
    const stored = JSON.stringify([
      f.db.prepare("SELECT * FROM v30_feishu_configs").all(),
      f.db.prepare("SELECT * FROM v30_vault").all(),
      cfg,
      result
    ]);
    for (const secret of [verify, key, f.fake.secret]) expect(stored).not.toContain(secret);
    async function post(payload: object, bad = false, scoped = false, old = false) {
      const iv = randomBytes(16),
        cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
      const raw = JSON.stringify({
        encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]).toString(
          "base64"
        )
      });
      const timestamp = String(Math.floor(Date.now() / 1000) - (old ? 500 : 0)),
        nonce = "abc";
      const sig = createHash("sha256")
        .update(timestamp + nonce + key + raw)
        .digest("hex");
      return f.app.inject({
        method: "POST",
        url: (scoped ? "/api/v30/spaces/" + f.space.id : "/api/v30") + "/feishu/events",
        payload: raw,
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": timestamp,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": bad ? "incorrect" : sig
        }
      });
    }
    expect((await post({ type: "url_verification", challenge: "hello", token: verify })).json()).toEqual({
      challenge: "hello"
    });
    const e = body(msgType, dm("ou_new", "确认上线"));
    Object.assign(e.header, { token: verify });
    expect((await post(e, true)).statusCode).toBe(403);
    expect((await post(e, false, false, true)).statusCode).toBe(403);
    expect((await post({ ...e, header: { ...e.header, token: "wrong" } })).statusCode).toBe(403);
    const twice = await Promise.all([post(e), post(e, false, true)]);
    expect(twice.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(f.db.prepare("SELECT count(*) AS n FROM v30_interviews").get()?.n).toBe(1);
    expect(f.fake.messages.filter((m) => m.recipient === "ou_new")).toHaveLength(1);
    await f.call("/feishu/disconnect", "POST");
    expect((await post(e)).statusCode).toBe(403);
  });
  it("令牌模式支持全局和空间卡片回调；绑定口令只能使用一次", async () => {
    const f = await setup(),
      token = randomUUID();
    await f.config({ connectionMode: "webhook", verificationToken: token });
    await f.call("/feishu/connect", "POST");
    const callback = (suffix: string, payload: EventBody) =>
      f.app.inject({ method: "POST", url: "/api/v30/" + suffix, payload });
    const incoming = body(msgType, dm("ou_new", "支持扫码登录"));
    Object.assign(incoming.header, { token });
    expect((await callback("feishu/events", incoming)).statusCode).toBe(200);
    const action = body(actType, {
      operator: { open_id: "ou_new" },
      action: { value: await f.card("ou_new", "tier", (v) => v.tier === "HARD") }
    });
    Object.assign(action.header, { token });
    const first = (await callback("spaces/" + f.space.id + "/feishu/card-action", action)).json();
    expect(first.toast.type).toBe("success");
    expect((await callback("feishu/card-action", action)).json()).toEqual(first);
    const updated = await f.app.inject({
      method: "PUT",
      url: "/api/v30/spaces/" + f.space.id + "/feishu/config",
      headers: { cookie: f.cookie },
      payload: { apiBaseUrl: "https://example.org" }
    });
    expect(updated.statusCode).toBe(400);
    const invite = (await f.call("/invites", "POST")).invite;
    const joined = await f.app.inject({
      method: "POST",
      url: "/api/v30/spaces/" + f.space.id + "/join",
      payload: { invite, profile }
    });
    const denied = await f.app.inject({
      method: "GET",
      url: "/api/v30/spaces/" + f.space.id + "/feishu/config",
      headers: { cookie: String(joined.headers["set-cookie"]).split(";")[0]! }
    });
    expect(denied.statusCode).toBe(403);
    const { command } = await f.call("/feishu/link", "POST");
    for (const open of ["ou_first", "ou_second"]) {
      const e = body(msgType, dm(open, command));
      Object.assign(e.header, { token });
      const res = (await callback("feishu/events", e)).json();
      if (open === "ou_second") expect(res.toast.type).toBe("error");
    }
    expect(f.db.prepare("SELECT openId FROM v30_feishu_bindings WHERE memberId=?").get(f.member.id)?.openId).toBe(
      "ou_first"
    );
  });
  it("从飞书自动入组、追问、选项、共签、方案 D、原文签收直到冻结", async () => {
    const f = await setup();
    await f.config();
    await f.call("/feishu/connect", "POST");
    expect(f.start).toHaveBeenCalledOnce();
    const link = await f.call("/feishu/link", "POST");
    await f.push(msgType, dm("ou_a", link.command));
    await f.call("/me/credential", "PUT", { provider: "openai", model: "gpt-4o-mini", apiKey: "alpha-key" });
    await f.push(msgType, dm("ou_b", "讨论新接口"));
    const id = (await f.card("ou_b", "grill_freeze")).runId;
    await f.click("ou_b", await f.card("ou_b", "bind_ai"), { key: "beta-secret" });
    expect(JSON.stringify(f.db.prepare("SELECT data FROM v30_feishu_events").all())).not.toContain("beta-secret");
    await f.push(msgType, dm("ou_b", "旧版要兼容"));
    await f.push(msgType, dm("ou_a", "兼容甲端"));
    const tier = await f.card("ou_b", "tier", (v) => v.nodeId === "ux" && v.tier === "DELEGATED");
    await f.click("ou_b", tier);
    const confirm = await f.card("ou_b", "grill_freeze");
    expect((await f.click("ou_a", confirm)).toast.type).toBe("error");
    await f.click("ou_b", confirm);
    await f.click("ou_a", await f.card("ou_a", "grill_freeze"));
    const ask = await vi.waitFor(() => {
      const wire = f.fake.messages.find((m) => m.content.header?.title?.content?.includes("请你确认"));
      expect(wire).toBeTruthy();
      return wire!;
    });
    await f.push(msgType, dm(ask.recipient!, "旧版接口继续可用"));
    await vi.waitFor(() => expect(f.run(id).status).toBe("AWAITING_DECISIONS"));
    expect(
      f.db
        .prepare("SELECT 1 FROM v30_messages WHERE scope=? AND json_extract(data,'$.kind')='HUMAN_REPLY'")
        .get(id)
    ).toBeTruthy();
    const preset = await f.card("ou_a", "preset", (v) => v.option === "A");
    await f.click("ou_a", preset);
    await f.click("ou_b", await f.card("ou_b", "bounce"), { rationale: "补充验收方式" });
    await f.click("ou_a", await f.card("ou_a", "custom", (v) => v.cardId === preset.cardId), {
      statement: "保留旧版，灰度期间双读",
      rationale: "按两端兼容用例验收"
    });
    await f.click("ou_a", await f.card("ou_a", "confirm_d"));
    await f.click("ou_b", await f.card("ou_b", "agree"));
    const other = (v: EventBody) => v.cardId !== preset.cardId;
    for (let i = 0; i < 2; i++) {
      await f.click("ou_a", await f.card("ou_a", "preset", (v) => other(v) && v.option === "B"));
      const bounce = await f.card("ou_b", "bounce", other);
      expect((await f.click("ou_b", bounce, { rationale: "需要共同核对" })).toast.type).toBe("success");
    }
    await f.click("ou_a", await f.card("ou_a", "micro_sync", other), {
      statement: "现场确认验收步骤",
      rationale: "两端共同复核"
    });
    await f.click("ou_b", await f.card("ou_b", "agree", other));
    const spec = await f.card("ou_a", "sign");
    const canonical = f.fake.messages.find((m) =>
      buttons(m.content).some((b) => b.value?.specHash === spec.specHash)
    );
    expect(canonical?.content.elements).toContainEqual({
      tag: "div",
      text: { tag: "plain_text", content: "保留旧版，灰度期间双读" }
    });
    await f.click("ou_a", spec);
    await f.click("ou_b", await f.card("ou_b", "sign"));
    await f.click("ou_b", await f.card("ou_b", "freeze"));
    expect(f.run(id).status).toBe("FROZEN_EXECUTING");
    await f.call("/feishu/disconnect", "POST");
    expect(f.close).toHaveBeenCalledOnce();
  });
  it.each(["实时事件", "话题历史"])(
    "%s 仅能完成当前话题的作业，保护 HARD、证据和私聊",
    async (transport) => {
      const f = await setup("relay");
      await f.config({ agentRelayEnabled: true, agentRelayChatId: "oc_relay", allowExternalAgentReplies: true });
      await f.call("/feishu/connect", "POST");
      const link = await f.call("/feishu/link", "POST");
      await f.push(msgType, dm("ou_a", link.command));
      await f.call("/me/credential", "PUT", { provider: "openai", model: "gpt-4o-mini", apiKey: "alpha-key" });
      await f.push(msgType, dm("ou_a", "确认兼容性"));
      const confirm = await f.card("ou_a", "grill_freeze");
      await f.click("ou_a", confirm);
      let q: Wire | undefined;
      await vi.waitFor(() => {
        q = f.fake.messages.find((m) => m.root && m.content.text.includes('"kind":"CLARIFY_QUERY"'));
        expect(q).toBeTruthy();
      });
      const query = JSON.parse(q!.content.text.match(/\[VG-AGENT (.*)\]$/s)[1]);
      const [thread] = await f.call("/feishu/threads");
      expect(thread).toMatchObject({ runId: confirm.runId, chatId: "oc_relay", rootMessageId: q!.root });
      const reply = (change: object = {}, root = q!.root, sender = "ou_external") =>
        f.push(msgType, {
          sender: { sender_type: "app", sender_id: { open_id: sender } },
          message: {
            chat_type: "group",
            chat_id: "oc_relay",
            root_id: root,
            message_type: "text",
            content: JSON.stringify({
              text:
                "[VG-AGENT " +
                JSON.stringify({
                  ...query,
                  kind: "QUERY_RESPONSE",
                  inReplyToId: query.messageId,
                  body: "保留甲的旧版接口",
                  ...change
                }) +
                "]"
            })
          }
        });
      await reply({}, "other");
      await reply({}, q!.root, "ou_host");
      expect((await reply({ kind: "CONCESSION_PROPOSAL", body: "删除旧版" })).toast.type).toBe("error");
      expect((await reply({ body: "修改红线" })).toast.type).toBe("error");
      expect((await reply({ anchors: [{ kind: "clause", clauseId: "missing", revision: 9 }] })).toast.type).toBe(
        "error"
      );
      expect(f.run(confirm.runId).status).toBe("NEGOTIATING");
      if (transport === "实时事件") await reply();
      else
        f.fake.historyMessages.push({
          message_id: "om_history",
          msg_type: "text",
          sender: { sender_type: "app", id: "cli_external" },
          body: {
            content: JSON.stringify({
              text:
                "[VG-AGENT " +
                JSON.stringify({
                  ...query,
                  kind: "QUERY_RESPONSE",
                  inReplyToId: query.messageId,
                  body: "保留甲的旧版接口"
                }) +
                "]"
            })
          }
        });
      await vi.waitFor(() => expect(f.run(confirm.runId).status).not.toBe("NEGOTIATING"), {
        timeout: 15000,
        interval: 75
      });
      const run = f.run(confirm.runId);
      expect(run.currentRound).toBeLessThanOrEqual(run.negotiationConfig.maxRounds);
      expect(run.budget.stopReason).toBe("NO_PROGRESS");
      expect(
        f.db
          .prepare(
            "SELECT count(*) AS n FROM v30_messages WHERE scope=? AND json_extract(data,'$.kind')='QUERY_RESPONSE'"
          )
          .get(run.id)?.n
      ).toBe(1);
      expect(
        f.fake.messages
          .filter((m) => m.recipient?.startsWith("ou_"))
          .every((m) => !JSON.stringify(m.content).includes("[VG-AGENT"))
      ).toBe(true);
      expect(f.fake.messages.filter((m) => m.recipient === "oc_relay")).toHaveLength(1);
      await f.app.close();
      expect(f.close).toHaveBeenCalledOnce();
    },
    20000
  );
  it("长规范按字节分页，逐字保留条款并在最后一页签收", () => {
    const canonicalText = "保留 🚀 与换行。\n".repeat(4700);
    const spec: V.ZeroTranslationSpecView = {
      runId: "r",
      specHash: "snapshot",
      clauses: [
        {
          clauseId: "a",
          moduleId: "m",
          title: "验收",
          canonicalText,
          baseRevision: 0,
          ownerMemberIds: ["p"],
          evidenceAnchors: []
        }
      ],
      deltaClauseIds: ["a"],
      relevantClauseIds: ["a"],
      concessions: [],
      give: [],
      get: [],
      tasks: [],
      requiredMemberIds: ["p"],
      signoffs: []
    };
    const pages = signCards(
      { id: "r", title: "发布", sponsorMemberId: "p", status: "AWAITING_SIGNOFF" } as V.Run,
      "p",
      spec
    );
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((p) => Buffer.byteLength(JSON.stringify(p)) < 30000)).toBe(true);
    expect(pages.slice(0, -1).every((p) => !buttons(p).length)).toBe(true);
    expect(buttons(pages.at(-1)!)[0]?.value.action).toBe("sign");
    const text = pages
      .flatMap((p) => p.elements as EventBody[])
      .filter((e) => e.tag === "div")
      .slice(1)
      .map((e) => e.text.content)
      .join("");
    expect(text).toBe(canonicalText);
  });
});
