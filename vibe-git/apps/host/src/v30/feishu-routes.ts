import type { FastifyInstance, FastifyRequest } from "fastify";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest } from "../domain/errors.js";
import { FeishuBridge, configInput } from "./feishu-bridge.js";
import { registerInput } from "./feishu-register.js";
import type { Path } from "./execution-routes.js";
import { check } from "./repository.js";
import { admin } from "./rbac.js";
export async function feishuRoutes(
  app: FastifyInstance,
  bridge: FeishuBridge,
  me: (q: FastifyRequest<Path>) => V.Member
) {
  const registration = bridge.registration;
  const base = "/spaces/:spaceId/feishu",
    adminMember = (q: FastifyRequest<Path>) => {
      const m = me(q);
      admin(bridge.repo, m);
      return m;
    },
    manager = (q: FastifyRequest<Path>) => adminMember(q).spaceId;
  const register = base + "/register";
  app.post<Path>(base + "/unbind", async q => bridge.unbind(me(q)));
  app.post<Path>(base + "/relay-group", async q => bridge.createRelayGroup(me(q), check(V.relayInput, q.body ?? {})));
  app.post<Path>(base + "/external-bots", async q => bridge.inviteBot(me(q), check(V.botInput, q.body)));
  app.post<Path>(register + "/start", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return registration.start(adminMember(q), check(registerInput, q.body ?? {}));
  });
  app.get<Path>(register + "/:sessionId", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return registration.get(manager(q), q.params.sessionId);
  });
  app.post<Path>(register + "/:sessionId/cancel", async (q) => registration.cancel(manager(q), q.params.sessionId));
  app.get<Path>(base + "/config", async (q) => bridge.config(manager(q)));
  app.put<Path>(base + "/config", async (q) => {
    const space = manager(q),
      input = check(configInput, q.body);
    if (input.appId || input.appSecret !== undefined || input.connectionMode || input.apiBaseUrl || input.enabled === false)
      registration.cancelPending(space);
    const saved = bridge.configure(space, input);
    return input.enabled ? bridge.connect(space) : saved;
  });
  app.post<Path>(base + "/test", async (q) => bridge.test(manager(q)));
  app.post<Path>(base + "/connect", async (q) => bridge.connect(manager(q)));
  app.post<Path>(base + "/disconnect", async (q) => {
    const space = manager(q);
    registration.cancelPending(space);
    return bridge.disconnect(space);
  });
  app.post<Path>(base + "/link", async (q) => bridge.workflow.issueLink(me(q)));
  app.get<Path>(base + "/threads", async (q) => {
    const m = me(q),
      c = bridge.config(m.spaceId);
    if (c.status !== "connected" || !c.agentRelayEnabled) return [];
    return bridge.repo.list("feishu_threads", m.spaceId).filter((t) => {
      const r = bridge.repo.get("runs", m.spaceId, t.runId);
      return (
        r.status === "NEGOTIATING" && t.chatId === c.agentRelayChatId && r.participantMemberIds.includes(m.id)
      );
    });
  });
  await app.register(async (hooks) => {
    hooks.removeContentTypeParser("application/json");
    hooks.addContentTypeParser("application/json", { parseAs: "buffer" }, (_q, raw, done) => done(null, raw));
    for (const prefix of ["/feishu", base])
      for (const suffix of ["/events", "/card-action"])
        hooks.post<Path>(prefix + suffix, async (q) => {
          if (!Buffer.isBuffer(q.body)) throw badRequest("飞书回调需要 JSON");
          return bridge.webhook(q.params.spaceId, q.body, q.headers);
        });
  });
}
