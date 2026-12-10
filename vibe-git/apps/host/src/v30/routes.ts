import websocket from "@fastify/websocket";
import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest, forbidden, invalidState } from "../domain/errors.js";
import { ApiKeyAdapter, endpoint, type Transport } from "./compute.js";
import { Vault } from "./vault.js";
import { decide, proposeD } from "./decisions.js";
import { context, freezeTree, interview } from "./grill.js";
import { humanReply, Negotiator } from "./negotiation.js";
import { check, now, Repository, uid } from "./repository.js";
import { freeze, sign, specView } from "./spec.js";

type Path = { Params: { spaceId: string; runId: string; cardId: string }; Querystring: { cursor?: string } };
const spacePath = "/spaces/:spaceId",
  runPath = spacePath + "/runs/:runId",
  cardPath = runPath + "/cards/:cardId";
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
export async function routes(app: FastifyInstance, repo: Repository, dir: string, transport?: Transport) {
  const vault = new Vault(repo, dir),
    adapter = new ApiKeyAdapter(repo, vault, transport),
    engine = new Negotiator(repo, adapter);
  app.addHook("onClose", async () => {
    engine.close();
  });
  // A terminated host cannot finish an in-flight provider call. Keep the draft editable on restart.
  repo.db.exec(`UPDATE v30_cards SET data=json_set(data,'$.customOptionD.checkStatus','failed')
    WHERE json_extract(data,'$.customOptionD.checkStatus')='checking'`);
  await app.register(websocket, { options: { maxPayload: 1024 } });
  app.addHook("onRequest", async (req) => {
    sameOrigin(req);
  });
  const me = (q: FastifyRequest<Path>) => {
    const s = q.params.spaceId;
    return repo.get("members", s, repo.authenticate(s, cookies(q)[sessionName(s)] ?? ""));
  };
  const session = (q: FastifyRequest<Path>) => {
    const member = me(q),
      run = repo.get("runs", member.spaceId, q.params.runId);
    if (!run.participantMemberIds.includes(member.id)) throw forbidden("仅本 Run 参与成员可访问");
    return { member, run };
  };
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
      const token = cookies(q)[sessionName(s.id)];
      if (!token) return false;
      try {
        repo.authenticate(s.id, token);
        return true;
      } catch {
        return false;
      }
    })
  );
  app.post("/spaces", async (q, reply) => {
    const data = check(V.object({ name: V.str, profile }), q.body);
    return repo.atomic(() => {
      const id = uid(),
        space = repo.put("spaces", "", id, { id, name: data.name, createdAt: now() });
      return { ...join(q, reply, space, data.profile), invite: repo.issue(space.id, null) };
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
      m.computeBackend = { primary: spec };
      repo.put("members", m.spaceId, m.id, m);
      repo.event(m.spaceId, null, "credential.bound", m.id);
      return { masked: "••••••••", member: m };
    });
  });
  app.get<Path>(spacePath, async (q) => {
    const m = me(q),
      s = m.spaceId;
    return {
      space: repo.get("spaces", "", s),
      member: m,
      members: repo.list("members", s),
      runs: repo.list("runs", s),
      ledger: repo.list("ledger", s),
      clauses: repo.list("clauses", s)
    };
  });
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
      negotiationConfig: { maxRounds: 3, timeBudgetMs: 300000, softOfflineTimeoutSec: 30, ...b.negotiationConfig },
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
    return {
      run,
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
    repo.atomic(() => humanReply(repo, run, member.id, b.askId, b.answer));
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
    return repo.atomic(() => freeze(repo, run, member));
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
    run.status = status;
    run.completedAt = now();
    return repo.atomic(() => {
      repo.put("runs", run.spaceId, run.id, run);
      repo.event(run.spaceId, run.id, "run.closed", run.id);
      return run;
    });
  });
}
