import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { extname, resolve, sep } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { v30 as V } from "@vibe-git/protocol";
import { openDatabase } from "./db/database.js";
import { DomainError } from "./domain/errors.js";
import { EventHub } from "./events/hub.js";
import { CloudflareTunnelManager, type CloudflareManager } from "./integrations/cloudflare/manager.js";
import { V20Repository } from "./v20/repository.js";
import { ensureV20Runtime } from "./v20/runtime-secrets.js";
import { registerV20Routes } from "./v20/routes.js";
import { V20Service } from "./v20/service.js";
import { openStorage } from "./v30/storage-driver.js";
import { routes as registerV30 } from "./v30/routes.js";
import { Repository as V30Repository } from "./v30/repository.js";

function defaultDataRoot(): string {
  return resolve(process.env.VIBE_GIT_DATA_DIR?.trim() || resolve(homedir(), ".vibe-git", "development-host"));
}

export interface BuildAppOptions {
  dbPath?: string;
  dataDir?: string;
  /** 默认只提供 API；重建前端后可显式传入构建目录。 */
  staticDir?: string | false;
  logger?: boolean | { level: "warn"; stream?: NodeJS.WritableStream };
  cloudflareManager?: CloudflareManager;
  backupDatabase?: boolean;
  v30Im?: import("./v30/im-gateway.js").ImOptions;
  v30FeishuWsFactory?: import("./v30/feishu-client.js").WsFactory;
  v30FeishuRegisterApp?: import("./v30/feishu-register.js").RegisterApp;
  v30Transport?: typeof fetch;
  v30Codex?: import("./v30/codex-local.js").CodexHooks;
  v30Embedding?: import("./v30/index-engine.js").EmbeddingAdapter;
}

async function backupBeforeSchemaUpgrade(dbPath: string, dataDir: string): Promise<void> {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return;
  const marker = resolve(dataDir, ".v023-database-backed-up");
  if (existsSync(marker)) return;
  const backupDir = resolve(dataDir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destination = resolve(backupDir, `workspace-pre-v023-${stamp}.db`);
  const source = new DatabaseSync(dbPath);
  try { await backup(source, destination); }
  finally { source.close(); }
  writeFileSync(marker, `${destination}\n`, "utf8");
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".map": "application/json; charset=utf-8"
};

async function registerStatic(app: FastifyInstance, staticDir: string): Promise<void> {
  const root = resolve(staticDir);
  if (!existsSync(resolve(root, "index.html"))) return;
  app.get<{ Params: { "*": string } }>("/*", async (request, reply) => {
    if (request.url.startsWith("/api/") || request.url === "/health" || request.url.startsWith("/session/")) {
      return reply.status(404).send({ error: "接口不存在", code: "NOT_FOUND" });
    }
    const raw = request.params["*"] || "index.html";
    let candidate = resolve(root, decodeURIComponent(raw).replace(/^[/\\]+/, ""));
    if (!candidate.startsWith(`${root}${sep}`) && candidate !== root) return reply.status(404).send("Not found");
    if (!existsSync(candidate) || !statSync(candidate).isFile()) candidate = resolve(root, "index.html");
    const extension = extname(candidate).toLowerCase();
    reply.type(MIME[extension] ?? "application/octet-stream");
    reply.header("Cache-Control", extension === ".html" ? "no-cache" : "public, max-age=31536000, immutable");
    return reply.send(readFileSync(candidate));
  });
}

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: true, bodyLimit: V.MAX_REQUEST_BYTES });
  const dataRoot = defaultDataRoot();
  const dbPath = options.dbPath ?? resolve(dataRoot, "workspace.db");
  const dataDir = options.dataDir ?? resolve(dataRoot, "v20");
  if (options.backupDatabase !== false) await backupBeforeSchemaUpgrade(dbPath, dataDir);
  const db = openDatabase(dbPath);
  const repo = new V20Repository(db);
  const runtime = await ensureV20Runtime(repo, dataDir);
  const hub = new EventHub();
  const cloudflareManager = options.cloudflareManager ?? new CloudflareTunnelManager(resolve(dataRoot, "tools/cloudflared.exe"));
  const service = new V20Service(repo, hub, dataDir, cloudflareManager, runtime.inviteToken);

  app.decorate("v20Service", service);
  app.addHook("onClose", async () => {
    await cloudflareManager.close().catch((error: unknown) => app.log.error(error));
    db.close();
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError) return reply.status(error.statusCode).send({ error: error.message, code: error.code, details: error.details });
    if ((error as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE")
      return reply.status(413).send({ error: "请求内容超过 " + V.MAX_REQUEST_BYTES / 1024 + " KiB，请缩短内容或分篇上传。", code: "BAD_REQUEST" });
    app.log.error(error);
    return reply.status(500).send({ error: "Host 内部错误", code: "INTERNAL_ERROR" });
  });

  const storage=openStorage(db);
  app.addHook("onClose",async()=>storage.close());
  try {
    await app.register(async scope => registerV30(scope, new V30Repository(storage.db,dataDir,storage.kind),
      dataDir, options.v30Transport, options.v30Embedding, options.v30Im, db, options.v30FeishuWsFactory,
      options.v30FeishuRegisterApp, options.v30Codex, cloudflareManager), { prefix: "/api/v30" });
  } catch(error) {await app.close();throw error}
  await app.register(async scope => registerV20Routes(scope, service, cloudflareManager));
  if (options.staticDir) await registerStatic(app, options.staticDir);
  return app;
}
