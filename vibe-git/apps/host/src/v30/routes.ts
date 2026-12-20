import { ImGateway, type ImOptions } from "./im-gateway.js";
import { FeishuBridge } from "./feishu-bridge.js";
import type { WsFactory } from "./feishu-client.js";
import type { RegisterApp } from "./feishu-register.js";
import { feishuRoutes } from "./feishu-routes.js";
import { governanceRoutes } from "./governance-routes.js";
import { admin, authorize, policy, updatePolicy } from "./rbac.js";
import { changeMember, updateProfile } from "./members.js";
import { assistantInput, confirmInput, settingInput } from "./assistant.js";
import type { DatabaseSync } from "node:sqlite";
import { networkInterfaces } from "node:os";
import type { CloudflareManager } from "../integrations/cloudflare/manager.js";
import websocket from "@fastify/websocket";
import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v30 as V, type CloudflareTunnelStatus } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState, revisionConflict, unavailable } from "../domain/errors.js";
import { HostCompute, credentialInput, credentialTestInput, type Transport } from "./compute.js";
import { LocalCodex, localHostAllowed, type CodexHooks } from "./codex-local.js";
import { hasSharedComputeCandidate, setSharedComputeEnabled } from "./shared-compute.js";
import { Vault } from "./vault.js";
import { createMirror, updateMirror, Mirrors } from "./mirror.js";
import {
  CentralIndex,
  treeQuery,
  textQuery,
  semanticQuery,
  uploadDocument,
  type EmbeddingAdapter
} from "./index-engine.js";
import { sections, validateFactAnchor } from "./docs-index.js";
import { GitExporter, exportInput } from "./git-export.js";
import { decide, decisionRevision, proposeD } from "./decisions.js";
import { context, draftRevision, freezeTree, interview } from "./grill.js";
import { humanReply, Negotiator } from "./negotiation.js";
import { check, fingerprint, now, Repository, uid } from "./repository.js";
import { completeRun, completionIssue, ownershipInbox } from "./guardrails.js";
import { executionRoutes, type Path } from "./execution-routes.js";
import { freeze, sign, specView } from "./spec.js";

const spacePath = "/spaces/:spaceId",
  runPath = spacePath + "/runs/:runId",
  cardPath = runPath + "/cards/:cardId";
import { cancelInput, createRun, defaultRunParticipants, runInput, runPatch, updateRun } from "./create-run.js";
const profile = V.MemberProfile;
const profileRevision = (m: V.Member) => fingerprint([m.displayName, m.kind, m.roles, m.ownedModuleIds, m.defaultDelegationMode]);
const sessionName = (id: string) => "vg30_" + id;
const cookies = (request: FastifyRequest) =>
  Object.fromEntries((request.headers.cookie ?? "").split(";").map((s) => s.trim().split("=")));
function sameOrigin(request: FastifyRequest) {
  const origin = request.headers.origin;
  if (origin && origin !== "http://" + request.headers.host && origin !== "https://" + request.headers.host)
    throw forbidden("跨来源请求已拒绝");
}
function cursor(request: FastifyRequest<Path>) {
  const n = Number(request.query.cursor ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw badRequest("事件游标无效");
  return n;
}
export async function routes(
  app: FastifyInstance,
  repo: Repository,
  dir: string,
  transport?: Transport,
  embedding?: EmbeddingAdapter,
  imOptions?: ImOptions,
  legacyDb?: DatabaseSync,
  wsFactory?: WsFactory,
  registerApp?: RegisterApp,
  codexHooks?: CodexHooks,
  tunnel?: CloudflareManager
) {
  const vault = new Vault(repo, dir),
    gateway = new ImGateway(repo,vault,imOptions),
    mirrors = new Mirrors(repo, vault, embedding),
    index = new CentralIndex(repo, embedding),
    exporter = new GitExporter(repo),
    codex = new LocalCodex(codexHooks),
    adapter = new HostCompute(repo, vault, transport, index, codex),
    engine = new Negotiator(repo, adapter);
  const feishu = new FeishuBridge(repo, vault, engine, exporter, mirrors, gateway, wsFactory, registerApp);
  function network(status?: CloudflareTunnelStatus): V.InviteNetwork {
    const listener = app.server.address();
    const port = listener && typeof listener !== "string" ? listener.port : Number(process.env.PORT ?? 8787);
    const lanOrigins = new Set<string>();
    // VPNs and VM adapters can be enumerated before the Wi-Fi that teammates actually share.
    const physical = /^(wi-?fi|wlan|wireless|wl[pox]|eth(?:ernet|\d)|en[0-9opsx]|以太网|无线)/i;
    const interfaces = Object.entries(networkInterfaces()).sort(([a], [b]) => Number(physical.test(b)) - Number(physical.test(a)));
    for (const [, addresses] of interfaces) {
      for (const address of addresses ?? []) {
        if (!address.internal && address.family === "IPv4") lanOrigins.add(new URL(`http://${address.address}:${port}`).origin);
      }
    }
    const configured = URL.parse(process.env.VIBE_GIT_PUBLIC_ORIGIN?.trim() ?? "");
    const url = status?.running ? status.url : null;
    return {
      lanOrigins: [...lanOrigins],
      publicOrigin: configured && ["https:", "http:"].includes(configured.protocol) ? configured.origin : url,
      tunnelStatus: { installed: !!status?.installed, running: !!status?.running, url }
    };
  }
  app.decorate("imGateway",gateway);
  app.addHook("onClose", async () => {
    await codex.close();
    await feishu.close();
    await engine.close();
    await mirrors.close();
    await gateway.close();
  });
  // A terminated host cannot finish an in-flight provider call. Keep the draft editable on restart.
  repo.db.exec(`UPDATE v30_cards SET data=json_set(data,'$.customOptionD.checkStatus','failed')
    WHERE json_extract(data,'$.customOptionD.checkStatus')='checking'`);
  await app.register(websocket, { options: { maxPayload: 1024 } });
  app.addHook("onRequest", async (req) => {
    sameOrigin(req);
    const space = (req.params as { spaceId?: string }).spaceId;
    if (req.headers.authorization && space) repo.authenticate(space, token(req, space));
  });
  const token = (q: FastifyRequest, s: string) =>
    q.headers.authorization
      ? (/^Bearer ([A-Za-z0-9_-]+)$/.exec(q.headers.authorization)?.[1] ?? "!invalid")
      : (cookies(q)[sessionName(s)] ?? "");
  const me = (q: FastifyRequest<Path>) => {
    const s = q.params.spaceId;
    const member = repo.activeMember(s, repo.authenticate(s, token(q, s)));
    authorize(repo, member, q.method, q.routeOptions.url ?? "", q.body);
    return member;
  };
  await feishuRoutes(app, feishu, me);
  app.get<Path>(spacePath + "/network", async (q, reply) => {
    me(q);
    reply.header("Cache-Control", "no-store");
    return network(await tunnel?.status());
  });
  app.post<Path>(spacePath + "/network/tunnel", async (q, reply) => {
    me(q);
    const { action } = check(V.object({ action: V.choice("start", "stop") }), q.body);
    if (!tunnel) throw unavailable("此 Host 未配置 cloudflared");
    reply.header("Cache-Control", "no-store");
    try {
      return network(await tunnel[action]());
    } catch {
      throw unavailable(action === "start" ? "临时公网链接启动失败，请检查 Host 上的 cloudflared 安装与网络连接。" : "临时公网链接停止失败，请检查 Host 上的 cloudflared。");
    }
  });
  app.post<Path>(spacePath + "/assistant", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return feishu.assistant.message(me(q), check(assistantInput, q.body), async () => {
      const info = network(await tunnel?.status());
      return info.publicOrigin ?? info.lanOrigins[0] ?? (q.protocol + "://" + q.host);
    });
  });
  app.post<Path>(spacePath + "/assistant/confirm", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    const b = check(confirmInput, q.body);
    return feishu.assistant.confirm(me(q), b.pendingId, b.approve);
  });
  app.post<Path>(spacePath + "/assistant/settings", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return feishu.assistant.saveForm(me(q), check(settingInput, q.body));
  });
  governanceRoutes(app, repo, legacyDb, gateway, me, token);
  const mirrorPath = spacePath + "/mirrors/:repoId";
  app.get<Path>(spacePath + "/mirrors", async (q) => repo.list("repo_mirrors", me(q).spaceId));
  app.post<Path>(spacePath + "/mirrors", async (q) => {
    const space = me(q).spaceId,
      b = check(createMirror, q.body);
    mirrors.configure(space, b.repoId, b, b.remote);
    return mirrors.sync(space, b.repoId);
  });
  app.get<Path>(mirrorPath, async (q) => repo.get("repo_mirrors", me(q).spaceId, q.params.repoId));
  app.patch<Path>(mirrorPath, async (q) => {
    const space = me(q).spaceId;
    repo.get("repo_mirrors", space, q.params.repoId);
    return mirrors.configure(space, q.params.repoId, check(updateMirror, q.body));
  });
  app.delete<Path>(mirrorPath, async (q) => {
    mirrors.remove(me(q).spaceId, q.params.repoId);
    return { ok: true };
  });
  app.post<Path>(mirrorPath + "/sync", async (q) => mirrors.sync(me(q).spaceId, q.params.repoId));
  await app.register(async (hooks) => {
    // Verify the signature over the exact HTTP payload, independently of space-member cookies.
    hooks.removeContentTypeParser("application/json");
    hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_q, raw, done) => done(null, raw));
    hooks.post<Path>(mirrorPath + "/webhook", async (q) => {
      if (!Buffer.isBuffer(q.body)) throw badRequest("Webhook 需要 JSON 请求体");
      return mirrors.webhook(q.params.spaceId, q.params.repoId, q.body, q.headers);
    });
  });
  app.post<Path>(spacePath + "/index/tree", async (q) => index.tree(me(q).spaceId, check(treeQuery, q.body)));
  app.post<Path>(spacePath + "/index/symbol", async (q) => index.symbol(me(q).spaceId, check(textQuery, q.body)));
  app.post<Path>(spacePath + "/index/semantic", async (q) =>
    index.semantic(me(q).spaceId, check(semanticQuery, q.body))
  );
  app.get<Path>(spacePath + "/docs", async (q) => repo.list("documents", me(q).spaceId));
  app.post<Path>(spacePath + "/docs", async (q) => {
    const s = me(q).spaceId,
      b = check(V.object({
        docId: V.str, title: V.str, markdown: V.str, expectedRevision: T.Optional(T.Integer({ minimum: 0 }))
      }), q.body);
    if (b.expectedRevision !== undefined && b.expectedRevision !== (repo.find("documents", s, b.docId)?.revision ?? 0))
      throw revisionConflict("文档已有新版本，请核对最新修订后再保存。");
    return uploadDocument(repo, s, b.docId, b.title, b.markdown, embedding);
  });
  app.get<Path>(spacePath + "/docs/:docId/sections", async (q) => {
    const revision = q.query.revision === undefined ? undefined : Number(q.query.revision);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) throw badRequest("文档修订号无效");
    return sections(repo, me(q).spaceId, q.params.docId, revision);
  });
  app.post<Path>(spacePath + "/anchors/validate", async (q) =>
    validateFactAnchor(repo, me(q).spaceId, check(V.FactAnchor, q.body))
  );
  app.get<Path>(spacePath + "/git-export", async (q) => ({ config: exporter.config(me(q).spaceId) ?? null }));
  app.put<Path>(spacePath + "/git-export", async (q) => {
    const space = me(q).spaceId;
    return exporter.configure(space, check(exportInput, q.body));
  });
  app.post<Path>(spacePath + "/git-export", async (q) => exporter.run(me(q).spaceId));
  const session = (q: FastifyRequest<Path>) => {
    const member = me(q),
      run = repo.get("runs", member.spaceId, q.params.runId);
    if (!run.participantMemberIds.includes(member.id)) throw forbidden("仅本 Run 参与成员可访问");
    return { member, run };
  };
  executionRoutes(app, repo, engine, exporter, me, session);
  const join = (
    q: FastifyRequest,
    reply: FastifyReply,
    space: V.Space,
    p: Omit<V.Member, "id" | "computeBackend" | "spaceId">
  ) => {
    const id = uid(),
      member = repo.put("members", space.id, id, {
        ...p,
        id,
        spaceId: space.id,
        computeBackend: { primary: { kind: "api_key" } }
      });
    reply.header(
      "Set-Cookie",
      sessionName(space.id) +
        "=" +
        repo.issue(space.id, id) +
        "; Path=/api/v30; HttpOnly; SameSite=Strict; Max-Age=2592000" +
        (q.protocol === "https" ? "; Secure" : "")
    );
    repo.event(space.id, null, "member.joined", id);
    return { space, member };
  };
  // v0.20 creates room and captain metadata even on a brand-new Host.
  const legacyContent = legacyDb?.prepare(`SELECT 1 FROM meta WHERE key='v20_room' AND (
    EXISTS (SELECT 1 FROM v20_requirement_versions) OR EXISTS (SELECT 1 FROM v20_stages)
    OR EXISTS (SELECT 1 FROM v20_stage_tasks)
    OR EXISTS (SELECT 1 FROM meta WHERE key='v20_requirement_markdown' AND trim(value) != '')
  )`);
  app.get("/spaces", async (q): Promise<V.SpaceList> => ({
    hasLegacyV20: !!legacyContent?.get(),
    spaces: repo.list("spaces", "").filter((s) => {
      const credential = token(q,s.id);
      if (!credential) return false;
      try {
        repo.authenticate(s.id, credential);
        return true;
      } catch {
        return false;
      }
    })
  }));
  app.post("/spaces", async (q, reply) => {
    const data = check(V.object({ name: V.str, profile, rbacEnabled:T.Optional(T.Boolean()), ifEmpty:T.Optional(T.Boolean()) }), q.body);
    return repo.atomic(() => {
      if (data.ifEmpty && repo.db.prepare("SELECT 1 FROM v30_spaces LIMIT 1").get())
        throw invalidState("Host 已有空间，请在网页「我的资料与 AI 算力」领取管理员的 VIBE_GIT_TOKEN 再运行");
      const id = uid(),
        space = repo.put("spaces", "", id, { id, name: data.name, createdAt: now() });
      const joined=join(q,reply,space,data.profile);
      updatePolicy(repo,joined.member,{rbacEnabled:data.rbacEnabled ?? false});
      return { ...joined, invite: repo.issue(space.id, null) };
    });
  });
  app.post<Path>(spacePath + "/join", async (q, reply) => {
    const b = check(V.object({ invite: V.str, profile }), q.body);
    repo.authenticate(q.params.spaceId, b.invite, true);
    return repo.atomic(() => join(q, reply, repo.get("spaces", "", q.params.spaceId), b.profile));
  });
  app.post<Path>(spacePath + "/invites", async (q) => ({ invite: repo.issue(me(q).spaceId, null) }));
  app.delete<Path>(spacePath + "/members/:memberId", async q => changeMember(repo, me(q), q.params.memberId, true));
  app.delete<Path>(spacePath + "/members/:memberId/feishu", async q => changeMember(repo, me(q), q.params.memberId, false));
  app.patch<Path>(spacePath + "/me", async (q) => {
    const m = me(q),
      { revision, ...p } = check(V.object({ ...profile.properties, revision: T.Optional(V.str) }), q.body);
    if (revision && revision !== profileRevision(m)) throw revisionConflict("个人资料已更新，请核对后再保存。");
    return updateProfile(repo, m, p);
  });
  app.post<Path>(spacePath + "/me/credential/test", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    const input = check(T.Union([credentialTestInput, V.object({})]), q.body ?? {});
    return adapter.testCredential(me(q), "apiKey" in input ? input : undefined);
  });
  app.put<Path>(spacePath + "/me/credential", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return adapter.bindCredential(me(q), check(credentialInput, q.body));
  });
  const codexPath = spacePath + "/me/codex";
  const localMember = (q: FastifyRequest<Path>) => {
    const member = me(q);
    if (!localHostAllowed(q)) throw forbidden("本机 Codex 只能从 Host 所在电脑启用");
    return member;
  };
  app.get<Path>(codexPath + "/status", async (q, reply) => {
    const member = me(q);
    reply.header("Cache-Control", "no-store");
    return localHostAllowed(q) ? codex.status(member.id) : { status: "unavailable", localHostAllowed: false };
  });
  app.post<Path>(codexPath + "/login", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return codex.login(localMember(q).id);
  });
  app.post<Path>(codexPath + "/cancel", async q => codex.cancel(localMember(q).id));
  app.post<Path>(codexPath + "/activate", async q => {
    const { id, spaceId } = localMember(q);
    const input = check(V.object({ model: T.Optional(T.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._/:-]{0,149}$" })) }), q.body ?? {});
    const status = await codex.status(id);
    if (status.status !== "available") throw invalidState("请先完成本机 Codex 登录");
    const model = input.model ?? status.defaultModel;
    const member = repo.atomic(() => {
      const m = repo.get("members", spaceId, id);
      const byok = m.computeBackend.primary.kind === "api_key" ? m.computeBackend.primary : m.computeBackend.fallback;
      m.computeBackend = {
        primary: { kind: "codex_local", localRunnerNodeId: V.hostCodexNodeId, ...(model ? { model } : {}) },
        ...(byok?.credentialVaultRef === id ? { fallback: byok } : {})
      };
      repo.put("members", spaceId, id, m);
      repo.event(spaceId, null, "member.updated", id);
      return m;
    });
    engine.dispatcher.tick();
    return member;
  });
  app.patch<Path>(spacePath, async (q) => {
    const member = me(q);
    admin(repo, member);
    const { sharedComputeEnabled } = check(V.object({ sharedComputeEnabled: T.Boolean() }), q.body);
    return setSharedComputeEnabled(repo, member.spaceId, sharedComputeEnabled);
  });
  app.get<Path>(spacePath, async (q) => {
    const m = me(q),
      s = m.spaceId,
      permissions = policy(repo, s);
    return {
      space: repo.get("spaces", "", s),
      sharedComputeCandidate: hasSharedComputeCandidate(repo, s, m.id),
      member: m,
      profileRevision: profileRevision(m),
      rbacRole: permissions.rbacEnabled ? permissions.roles[m.id] : undefined,
      defaultParticipantIds: defaultRunParticipants(repo, s, permissions),
      canEditRoles: !permissions.rbacEnabled || permissions.roles[m.id] === "space_admin",
      isSpaceAdmin: permissions.roles[m.id] === "space_admin",
      canManageFeishu: permissions.roles[m.id] === "space_admin",
      ownershipReviews: ownershipInbox(repo, m),
      members: repo.activeMembers(s),
      formerMemberNames: Object.fromEntries(repo.list("members", s).filter(m => m.removedAt).map(m => [m.id, m.displayName])),
      eventCursor: Number(repo.db.prepare("SELECT MAX(cursor) AS n FROM v30_events WHERE spaceId=?").get(s)?.n ?? 0),
      runs: repo.list("runs", s),
      ledger: repo.list("ledger", s),
      clauses: repo.list("clauses", s)
    };
  });
  const presence = new Map<string, Map<import("ws").WebSocket, string>>();
  app.get<Path>(spacePath + "/events", async q => repo.events(q.params.spaceId, cursor(q), me(q).id));
  app.get<Path>(
    spacePath + "/ws",
    {
      websocket: true,
      preValidation: async (q) => {
        me(q);
        cursor(q);
      }
    },
    (socket, q) => {
      let pos = cursor(q),
        sending = false;
      const s = q.params.spaceId, memberId = me(q).id;
      const pump = () => {
        try { repo.authenticate(s, token(q, s)); } catch { socket.close(1008, "session revoked"); return; }
        if (sending || socket.readyState !== 1) return;
        sending = true;
        const sendBatch = () => {
          if (socket.readyState !== 1) return;
          const batch = repo.events(s, pos, memberId);
          if (!batch.length) {
            sending = false;
            return;
          }
          for (const e of batch.slice(0, -1)) socket.send(JSON.stringify(e));
          const last = batch[batch.length - 1]!;
          pos = last.cursor;
          socket.send(JSON.stringify(last), (err) => {
            if (err) socket.terminate();
            else sendBatch();
          });
        };
        sendBatch();
      };
      if (q.query.presence === "1") {
        const clients = presence.get(s) ?? new Map<import("ws").WebSocket, string>();
        presence.set(s, clients);
        clients.set(socket, me(q).id);
        const broadcast = () => {
          const message = JSON.stringify({ spaceId: s, kind: "presence", memberIds: [...new Set(clients.values())] });
          for (const client of clients.keys()) if (client.readyState === 1) client.send(message);
        };
        broadcast();
        socket.once("close", () => {
          clients.delete(socket);
          if (!clients.size) presence.delete(s);
          broadcast();
        });
      }
      repo.bus.on(s, pump);
      socket.on("close", () => repo.bus.off(s, pump));
      pump();
    }
  );
  app.post<Path>(spacePath + "/runs", async (q) => {
    const member = me(q);
    return createRun(repo, member, check(runInput, q.body));
  });
  app.patch<Path>(runPath, async q => updateRun(repo, me(q), q.params.runId, check(runPatch, q.body)));
  app.post<Path>(runPath + "/cancel", async q => engine.cancel(me(q), q.params.runId, check(cancelInput, q.body ?? {}).reason));
  app.get<Path>(runPath, async (q) => {
    const { member, run } = session(q);
    const tasks = repo.list("tasks", run.id), config = feishu.config(run.spaceId);
    const cards = repo.list("cards", run.id), facts = context(repo, run, member);
    const draft = facts.exchanges.at(-1);
    const thread = run.status === "NEGOTIATING" && config.status === "connected" && config.agentRelayEnabled ? repo.find("feishu_threads",run.spaceId,run.id) : undefined;
    return {
      run,
      sharedComputeCandidate: hasSharedComputeCandidate(repo, run.spaceId, member.id, run),
      jobs: repo.list("dispatch_jobs", run.id).map(({ id, targetMemberId, billingMemberId, status, updatedAt }) => ({
        id,
        targetMemberId,
        billingMemberId,
        status,
        updatedAt
      })),
      tasks,
      feishuThread: thread && thread.chatId === config.agentRelayChatId ? thread : undefined,
      confirmableTaskIds: tasks.filter(t => t.assigneeMemberId === member.id && !completionIssue(repo, t, t.completionEvidence?.headSha)).map(t => t.id),
      signals: repo.list("task_signals", run.id),
      centralFacts: index.semantic(run.spaceId, { query: run.objective.slice(0, 4096), limit: 8 }),
      trees: repo.list("grills", run.id),
      messages: repo.list("messages", run.id),
      cards,
      cardRevisions: Object.fromEntries(cards.map(card => [card.id, decisionRevision(card)])),
      draftRevision: draftRevision(run, draft),
      context: facts,
      spec: run.specSnapshotRevision ? specView(repo, run, member) : null
    };
  });
  app.post<Path>(runPath + "/grill", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ mode: V.choice("fast", "full"), input: V.str, revision: T.Optional(V.str) }), q.body);
    const exchange = await interview(repo, adapter, run, member, b.mode, b.input, b.revision);
    return { ...exchange, draftRevision: draftRevision(run, exchange) };
  });
  app.post<Path>(runPath + "/grill/freeze", async (q) => {
    const { member, run } = session(q),
      b = check(
        V.object({
          nodes: V.GrillTree.properties.nodes,
          revision: T.Optional(V.str),
          delegationMode: V.DelegationMode,
          attachedDocIds: T.Optional(V.ids)
        }),
        q.body
      );
    return repo.atomic(() => freezeTree(repo, run, member, b.nodes, b.delegationMode, b.attachedDocIds ?? [], false, b.revision));
  });
  app.post<Path>(runPath + "/negotiate", async (q) => {
    const { member, run } = session(q);
    return engine.drive(run.spaceId, run.id, member.id);
  });
  app.post<Path>(runPath + "/reply", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ askId: V.str, answer: V.str }), q.body);
    repo.atomic(() => engine.dispatcher.humanAnswered(run, humanReply(repo, run, member.id, b.askId, b.answer)));
    return engine.drive(run.spaceId, run.id, member.id);
  });
  function currentCard(run: V.Run, id: string, revision?: string) {
    const card = repo.get("cards", run.id, id);
    if (revision && decisionRevision(card) !== revision) throw revisionConflict("决策已更新，请核对最新卡片后重试");
    return card;
  }
  app.post<Path>(cardPath + "/custom", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ statement: V.str, rationale: V.str, revision: T.Optional(V.str) }), q.body);
    return proposeD(
      repo,
      adapter,
      run,
      currentCard(run, q.params.cardId, b.revision),
      member.id,
      b.statement,
      b.rationale
    );
  });
  app.post<Path>(cardPath + "/decision", async (q) => {
    const { member, run } = session(q),
      b = check(
        V.object({
          action: V.choice("preset", "confirm_d", "withdraw_d", "micro_sync", "agree", "bounce"),
          revision: T.Optional(V.str),
          text: T.Optional(V.str),
          rationale: T.Optional(V.str)
        }),
        q.body
      );
    return repo.atomic(() =>
      decide(repo, run, currentCard(run, q.params.cardId, b.revision), member.id, b.action, b.text, b.rationale)
    );
  });
  app.post<Path>(runPath + "/signoff", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ specHash: V.str }), q.body);
    return repo.atomic(() => {
      sign(repo, run, member, b.specHash);
      return { ok: true };
    });
  });
  app.post<Path>(runPath + "/freeze", async (q) => {
    const { member, run } = session(q);
    const { specHash } = check(V.object({ specHash: T.Optional(V.str) }), q.body ?? {});
    const result = repo.atomic(() => freeze(repo, run, member, false, specHash));
    return exporter.afterFreeze(run.spaceId, result, result.status === "FROZEN_EXECUTING");
  });
  app.post<Path>(runPath + "/close", async (q) => {
    const { member, run } = session(q),
      { status } = check(V.object({ status: V.choice("COMPLETED", "ABORTED") }), q.body);
    if (member.id !== run.sponsorMemberId) throw forbidden("仅发起人可以关闭 Run");
    if (
      (status === "COMPLETED" && run.status !== "FROZEN_EXECUTING") ||
      ["NEGOTIATING", "ABORTED", "COMPLETED"].includes(run.status)
    )
      throw invalidState("当前状态无法关闭");
    if (status === "COMPLETED") {
      const frozen: string[] = [];
      const result = repo.atomic(() => completeRun(repo, run, frozen));
      return exporter.afterFreeze(run.spaceId, result, frozen.length > 0);
    }
    run.status = status;
    run.completedAt = now();
    return repo.atomic(() => {
      repo.put("runs", run.spaceId, run.id, run);
      repo.event(run.spaceId, run.id, "run.closed", run.id);
      return run;
    });
  });
}
