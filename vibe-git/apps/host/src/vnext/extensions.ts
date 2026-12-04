import { timingSafeEqual, createHash, createHmac } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { badRequest, forbidden, notFound, requireCaptain } from "../domain/errors.js";
import type { V20Service } from "../v20/service.js";
import { authenticateVNext } from "./auth.js";
import { FactIndex } from "./facts.js";
import { mirrorConfig, MirrorService } from "./mirrors.js";
import { exportSpec } from "./spec-export.js";
import { registerRunStream } from "./stream.js";
import { registerFactNavigation } from "./fact-navigation.js";

function digest(s: string) {
  return createHash("sha256").update(s).digest();
}
export function registerVNextExtensions(app: FastifyInstance, service: V20Service, db: DatabaseSync, dataDir: string) {
  const facts = new FactIndex(db, dataDir),
    mirrors = new MirrorService(facts);
  const prefix = "/api/vnext/facts";
  app.get<{ Querystring: { q?: string } }>(prefix, async (req) => {
    authenticateVNext(req, service);
    if (typeof req.query.q !== "string" || !req.query.q.trim() || req.query.q.length > 4000)
      throw badRequest("请输入检索词");
    return { hits: await facts.searchSemantic(req.query.q) };
  });
  app.get<{ Querystring: { anchor?: string } }>(prefix + "/anchor", async (req) => {
    authenticateVNext(req, service);
    const hit = typeof req.query.anchor === "string" && facts.resolve(req.query.anchor);
    if (!hit) throw notFound("事实锚点不存在");
    return hit;
  });
  app.post<{ Body: { documentId: string; title: string; markdown: string; expectedRevision?: string } }>(
    prefix + "/documents",
    async (req) => {
      const member = authenticateVNext(req, service),
        b = req.body;
      if (!b || typeof b !== "object") throw badRequest("缺少文档");
      return facts.document(member.id, b.documentId, b.title, b.markdown, b.expectedRevision);
    }
  );
  let pendingSync: Promise<unknown> | undefined;
  const sync = () =>
    (pendingSync ??= (async () => {
      const sources = [];
      for (const m of await mirrorConfig()) sources.push(await mirrors.sync(m));
      return { sources };
    })().finally(() => {
      pendingSync = undefined;
    }));
  app.post(prefix + "/sync", async (req) => {
    requireCaptain(authenticateVNext(req, service));
    return sync();
  });
  app.register(async (scoped) => {
    scoped.removeContentTypeParser("application/json");
    scoped.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scoped.post<{ Body: Buffer }>(prefix + "/webhook", async (req) => {
      const secret = process.env.VIBE_GIT_MIRROR_WEBHOOK_SECRET;
      if (!secret || !Buffer.isBuffer(req.body)) throw forbidden("镜像同步凭据无效");
      const token = req.headers["x-gitlab-token"];
      const signed = req.headers["x-hub-signature-256"] ?? req.headers["x-gitea-signature"];
      const signature = typeof signed === "string" ? signed.replace(/^sha256=/, "") : "";
      const tokenOK = typeof token === "string" && timingSafeEqual(digest(secret), digest(token));
      const signatureOK =
        /^[a-f\d]{64}$/i.test(signature) &&
        timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha256", secret).update(req.body).digest());
      if (!tokenOK && !signatureOK) throw forbidden("镜像同步凭据无效");
      return sync();
    });
  });
  const exportDir = join(dataDir, "exports", "spec.git");
  let exporting: ReturnType<typeof exportSpec> | undefined,
    exported = -1;
  const publish = () =>
    (exporting ??= (async () => {
      const count = Number(db.prepare("SELECT COUNT(*) n FROM vnext_ledger").get()?.n);
      const result = await exportSpec(db, exportDir);
      exported = count;
      return result;
    })().finally(() => {
      exporting = undefined;
    }));
  app.post("/api/vnext/spec/export", async (req) => {
    requireCaptain(authenticateVNext(req, service));
    return publish();
  });
  const timers: Array<ReturnType<typeof setInterval>> = [];
  if (process.env.VIBE_GIT_EXPORT_SPEC === "1")
    timers.push(
      setInterval(() => {
        const n = Number(db.prepare("SELECT COUNT(*) n FROM vnext_ledger").get()?.n);
        if (n && n !== exported) void publish().catch((e) => app.log.error(e));
      }, 3000).unref()
    );
  if (process.env.VIBE_GIT_MIRRORS_FILE) {
    const seconds = Number(process.env.VIBE_GIT_MIRROR_INTERVAL_SECONDS ?? 900);
    if (!Number.isFinite(seconds) || seconds < 10 || seconds > 86400)
      throw new Error("镜像同步周期须为 10 至 86400 秒");
    timers.push(
      setInterval(() => {
        void sync().catch((e) => app.log.error(e));
      }, seconds * 1000).unref()
    );
    app.addHook("onReady", async () => {
      void sync().catch((e) => app.log.error(e));
    });
  }
  registerFactNavigation(app, service, db);
  registerRunStream(app, service, db);
  app.addHook("preClose", async () => {
    for (const timer of timers) clearInterval(timer);
    await Promise.allSettled([pendingSync, exporting]);
  });
}
