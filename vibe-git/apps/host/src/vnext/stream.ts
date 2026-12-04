import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket } from "ws";
import type { V20Service } from "../v20/service.js";

export function registerRunStream(app: FastifyInstance, service: V20Service, db: DatabaseSync) {
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const readers = new Map<WebSocket, () => void>();
  const events = db.prepare(`SELECT seq,run_id AS runId,kind,actor_id AS actorId,created_at AS createdAt
    FROM vnext_events e WHERE seq>? AND EXISTS(SELECT 1 FROM vnext_runs r,json_each(r.data,'$.participants') m
      WHERE r.id=e.run_id AND json_extract(m.value,'$.memberId')=?) ORDER BY seq LIMIT 128`);
  app.server.on("upgrade", (request, socket, head) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== "/api/vnext/stream") {
        socket.destroy();
        return;
      }
      const bearer = request.headers.authorization,
        cookie = request.headers.cookie,
        origin = request.headers.origin;
      if (!bearer && (!origin || new URL(origin).host !== request.headers.host)) throw new Error("Invalid origin");
      const viewer = () => (bearer ? service.authenticateBearer(bearer) : service.authenticateSession(cookie));
      viewer();
      let after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid cursor");
      ws.handleUpgrade(request, socket, head, (client) => {
        const flush = () => {
          try {
            const member = viewer();
            if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > 64 * 1024) return;
            for (const e of events.all(after, member.id)) {
              client.send(JSON.stringify(e));
              after = Number(e.seq);
            }
          } catch {
            client.close(1008, "Session expired");
          }
        };
        readers.set(client, flush);
        client.on("error", () => client.terminate());
        client.once("close", () => readers.delete(client));
        flush();
      });
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  });
  const timer = setInterval(() => {
    for (const flush of readers.values()) flush();
  }, 1000).unref();
  app.addHook("preClose", async () => {
    clearInterval(timer);
    for (const client of readers.keys()) client.terminate();
    ws.close();
  });
}
