import { Type as T } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { v30 as V } from "@vibe-git/protocol";
import { forbidden, unavailable } from "../domain/errors.js";
import { check, type Repository } from "./repository.js";
import { admin, policy, updatePolicy } from "./rbac.js";
import { tokenAudit } from "./governance.js";
import type { ImGateway } from "./im-gateway.js";
import { migrateV20 } from "./v20-archive.js";
import type { Path } from "./execution-routes.js";

export function governanceRoutes(
  app: FastifyInstance,
  repo: Repository,
  source: DatabaseSync | undefined,
  gateway: ImGateway,
  me: (q: FastifyRequest<Path>) => V.Member,
  token: (q: FastifyRequest, space: string) => string
) {
  const base = "/spaces/:spaceId",
    archives = base + "/migrations/v20-archive";
  app.post("/tickets/redeem", async (q, reply) => {
    reply.header("Cache-Control", "no-store");
    return gateway.redeem(check(V.object({ ticket: V.str }), q.body).ticket, (space, member) => {
      const credential = token(q, space);
      if (credential && repo.authenticate(space, credential) !== member) throw forbidden("票据属于其他成员");
    });
  });
  app.post<Path>(base + "/session", async (q, reply) => {
    const space = q.params.spaceId,
      credential = token(q, space);
    if (!q.headers.authorization) throw forbidden("请输入本人空间凭证");
    repo.authenticate(space, credential);
    reply.header("Cache-Control", "no-store");
    reply.header(
      "Set-Cookie",
      "vg30_" +
        space +
        "=" +
        credential +
        "; Path=/api/v30; HttpOnly; SameSite=Strict" +
        (q.protocol === "https" ? "; Secure" : "")
    );
    return { spaceId: space };
  });
  app.get<Path>(base + "/im/deliveries/:deliveryId", async (q) => {
    const m = me(q),
      delivery = repo.get("im_deliveries", m.spaceId, q.params.deliveryId);
    if (delivery.memberId !== m.id) throw forbidden("私聊属于其他成员");
    return delivery;
  });
  app.get<Path>(base + "/governance", async (q) => {
    const m = me(q),
      p = policy(repo, m.spaceId),
      isAdmin = p.roles[m.id] === "space_admin";
    return {
      policy: p,
      report: tokenAudit(repo, m.spaceId),
      webhooks: repo.list("im_configs", m.spaceId).filter((c) => isAdmin || c.memberId === m.id),
      deliveries: repo
        .list("im_deliveries", m.spaceId)
        .filter((d) => isAdmin || d.memberId === m.id)
        .reverse()
        .slice(0, 50)
    };
  });
  app.get<Path>(base + "/runs/:runId/governance", async (q) => {
    const m = me(q),
      run = repo.get("runs", m.spaceId, q.params.runId);
    if (!run.participantMemberIds.includes(m.id)) admin(repo, m);
    return tokenAudit(repo, m.spaceId, run.id);
  });
  app.put<Path>(base + "/rbac", async (q) =>
    updatePolicy(repo, me(q), check(V.object({ rbacEnabled: T.Boolean() }), q.body))
  );
  app.put<Path>(base + "/rbac/:memberId", async (q) =>
    updatePolicy(repo, me(q), { memberId: q.params.memberId, ...check(V.object({ role: V.SpaceRbacRole }), q.body) })
  );
  app.put<Path>(base + "/im/webhooks/:memberId", async (q) => {
    const m = me(q);
    admin(repo, m);
    return gateway.configure(m.spaceId, q.params.memberId, check(V.ImWebhookInput, q.body));
  });
  app.post<Path>(archives, async (q) => {
    const m = me(q);
    admin(repo, m);
    const b = check(V.object({ captainToken: V.str }), q.body);
    if (!source) throw unavailable("未连接旧房间数据库");
    return migrateV20(repo, source, m.spaceId, b.captainToken);
  });
  app.get<Path>(archives, async (q) => {
    const spaceId = me(q).spaceId;
    return repo.db
      .prepare(
        `SELECT id, json_extract(data,'$.sourceRoomId') AS room,
      json_extract(data,'$.sha256') AS digest, json_extract(data,'$.createdAt') AS stamp
      FROM v30_archives WHERE scope=? ORDER BY rowid DESC`
      )
      .all(spaceId)
      .map((row) => ({ id: row.id, spaceId, sourceRoomId: row.room, sha256: row.digest, createdAt: row.stamp }));
  });
  app.get<Path>(archives + "/:archiveId", async (q) => repo.get("archives", me(q).spaceId, q.params.archiveId));
}
