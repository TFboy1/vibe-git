import { ImGateway, type ImOptions } from "./im-gateway.js";
import { governanceRoutes } from "./governance-routes.js";
import { authorize, policy, updatePolicy } from "./rbac.js";
import type { DatabaseSync } from "node:sqlite";
import websocket from "@fastify/websocket";
import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { ApiKeyAdapter, endpoint, type Transport } from "./compute.js";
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
import { validBranch, validRemote } from "./git.js";
import { GitExporter } from "./git-export.js";
import { decide, proposeD } from "./decisions.js";
import { context, freezeTree, interview } from "./grill.js";
import { humanReply, Negotiator } from "./negotiation.js";
import { check, now, Repository, uid } from "./repository.js";
import { completeRun, completionIssue, ownershipInbox } from "./guardrails.js";
import { executionRoutes, type Path } from "./execution-routes.js";
import { freeze, sign, specView } from "./spec.js";

const spacePath = "/spaces/:spaceId",
  runPath = spacePath + "/runs/:runId",
  cardPath = runPath + "/cards/:cardId";
const defaultSoftTimeoutSec = 15 * 60;
const profile = V.MemberProfile;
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
  legacyDb?: DatabaseSync
) {
  const vault = new Vault(repo, dir),
    gateway = new ImGateway(repo,vault,imOptions),
    mirrors = new Mirrors(repo, vault, embedding),
    index = new CentralIndex(repo, embedding),
    exporter = new GitExporter(repo),
    adapter = new ApiKeyAdapter(repo, vault, transport, index),
    engine = new Negotiator(repo, adapter);
  app.decorate("imGateway",gateway);
  app.addHook("onClose", async () => {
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
    const member = repo.get("members", s, repo.authenticate(s, token(q, s)));
    authorize(repo, member, q.method, q.routeOptions.url ?? "", q.body);
    return member;
  };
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
      b = check(V.object({ docId: V.str, title: V.str, markdown: V.str }), q.body);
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
    const b = check(V.object({ remote: V.str, branch: T.Optional(V.str), autoExport: T.Boolean() }), q.body);
    return repo.put("git_exports", space, space, {
      spaceId: space,
      remote: validRemote(b.remote, dir),
      branch: validBranch(b.branch ?? "docs/vibe-git-spec"),
      autoExport: b.autoExport
    });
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
  app.get("/spaces", async (q) =>
    repo.list("spaces", "").filter((s) => {
      const credential = token(q,s.id);
      if (!credential) return false;
      try {
        repo.authenticate(s.id, credential);
        return true;
      } catch {
        return false;
      }
    })
  );
  app.post("/spaces", async (q, reply) => {
    const data = check(V.object({ name: V.str, profile, rbacEnabled:T.Optional(T.Boolean()) }), q.body);
    return repo.atomic(() => {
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
  app.patch<Path>(spacePath + "/me", async (q) => {
    const m = me(q),
      p = check(profile, q.body);
    return repo.atomic(() => {
      const result = repo.put("members", m.spaceId, m.id, { ...m, ...p });
      repo.event(m.spaceId, null, "member.updated", m.id);
      return result;
    });
  });
  app.put<Path>(spacePath + "/me/credential", async (q) => {
    const m = me(q),
      b = check(V.object({ provider: V.Provider, model: V.str, baseUrl: T.Optional(V.str), apiKey: V.str }), q.body);
    const spec: V.ComputeBackendSpec = {
      kind: "api_key",
      provider: b.provider,
      model: b.model,
      credentialVaultRef: m.id,
      ...(b.baseUrl ? { baseUrl: b.baseUrl } : {})
    };
    endpoint(spec);
    return repo.atomic(() => {
      vault.bind(m.id, b.apiKey);
      repo.put("byok_configs", m.spaceId, m.id, spec);
      if (m.computeBackend.primary.kind === "api_key") m.computeBackend = { primary: spec };
      else if (m.computeBackend.fallback) m.computeBackend.fallback = spec;
      repo.put("members", m.spaceId, m.id, m);
      repo.event(m.spaceId, null, "credential.bound", m.id);
      return { masked: "••••••••", member: m };
    });
  });
  app.get<Path>(spacePath, async (q) => {
    const m = me(q),
      s = m.spaceId,
      permissions = policy(repo, s);
    return {
      space: repo.get("spaces", "", s),
      member: m,
      canEditRoles: !permissions.rbacEnabled || permissions.roles[m.id] === "space_admin",
      ownershipReviews: ownershipInbox(repo, m),
      members: repo.list("members", s),
      runs: repo.list("runs", s),
      ledger: repo.list("ledger", s),
      clauses: repo.list("clauses", s)
    };
  });
  const presence = new Map<string, Map<import("ws").WebSocket, string>>();
  app.get<Path>(spacePath + "/events", async (q) => repo.events(me(q).spaceId, cursor(q)));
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
      const s = q.params.spaceId;
      const pump = () => {
        if (sending || socket.readyState !== 1) return;
        sending = true;
        const sendBatch = () => {
          if (socket.readyState !== 1) return;
          const batch = repo.events(s, pos);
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
    const member = me(q),
      s = member.spaceId,
      b = check(
        V.object({
          title: V.str,
          objective: V.str,
          participantMemberIds: V.ids,
          parentRunId: T.Optional(V.str),
          dependsOnRunIds: T.Optional(V.ids),
          negotiationConfig: T.Intersect([
            T.Partial(V.NegotiationConfig),
            T.Object({ tokenBudget: V.NegotiationConfig.properties.tokenBudget })
          ])
        }),
        q.body
      );
    if (
      b.negotiationConfig.hardOfflineTimeoutSec !== undefined &&
      b.negotiationConfig.hardOfflineTimeoutSec <= (b.negotiationConfig.softOfflineTimeoutSec ?? defaultSoftTimeoutSec)
    )
      throw badRequest("硬超时必须晚于软超时");
    for (const id of b.participantMemberIds) repo.get("members", s, id);
    for (const id of [...(b.dependsOnRunIds ?? []), ...(b.parentRunId ? [b.parentRunId] : [])]) repo.get("runs", s, id);
    const run: V.Run = {
      ...b,
      id: uid(),
      spaceId: s,
      sponsorMemberId: member.id,
      participantMemberIds: [...new Set([member.id, ...b.participantMemberIds])],
      dependsOnRunIds: b.dependsOnRunIds ?? [],
      status: "GRILLING",
      negotiationConfig: { maxRounds: 3, timeBudgetMs: 300000, softOfflineTimeoutSec: defaultSoftTimeoutSec, ...b.negotiationConfig },
      budget: { usedTokens: 0, warned: false },
      rounds: [],
      currentRound: 0,
      specSnapshotRevision: 0,
      createdAt: now()
    };
    return repo.atomic(() => {
      repo.put("runs", s, run.id, run);
      repo.event(s, run.id, "run.created", run.id);
      return run;
    });
  });
  app.get<Path>(runPath, async (q) => {
    const { member, run } = session(q);
    const tasks = repo.list("tasks", run.id);
    return {
      run,
      jobs: repo.list("dispatch_jobs", run.id).map(({ id, targetMemberId, billingMemberId, status, updatedAt }) => ({
        id,
        targetMemberId,
        billingMemberId,
        status,
        updatedAt
      })),
      tasks,
      confirmableTaskIds: tasks.filter(t => t.assigneeMemberId === member.id && !completionIssue(repo, t, t.completionEvidence?.headSha)).map(t => t.id),
      signals: repo.list("task_signals", run.id),
      centralFacts: index.semantic(run.spaceId, { query: run.objective.slice(0, 4096), limit: 8 }),
      trees: repo.list("grills", run.id),
      messages: repo.list("messages", run.id),
      cards: repo.list("cards", run.id),
      context: context(repo, run, member),
      spec: run.specSnapshotRevision ? specView(repo, run, member) : null
    };
  });
  app.post<Path>(runPath + "/grill", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ mode: V.choice("fast", "full"), input: V.str }), q.body);
    return interview(repo, adapter, run, member, b.mode, b.input);
  });
  app.post<Path>(runPath + "/grill/freeze", async (q) => {
    const { member, run } = session(q),
      b = check(
        V.object({
          nodes: V.GrillTree.properties.nodes,
          delegationMode: V.DelegationMode,
          attachedDocIds: T.Optional(V.ids)
        }),
        q.body
      );
    return repo.atomic(() => freezeTree(repo, run, member, b.nodes, b.delegationMode, b.attachedDocIds ?? []));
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
  app.post<Path>(cardPath + "/custom", async (q) => {
    const { member, run } = session(q),
      b = check(V.object({ statement: V.str, rationale: V.str }), q.body);
    return proposeD(
      repo,
      adapter,
      run,
      repo.get("cards", run.id, q.params.cardId),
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
          text: T.Optional(V.str),
          rationale: T.Optional(V.str)
        }),
        q.body
      );
    return repo.atomic(() =>
      decide(repo, run, repo.get("cards", run.id, q.params.cardId), member.id, b.action, b.text, b.rationale)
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
    const result = repo.atomic(() => freeze(repo, run, member));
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
