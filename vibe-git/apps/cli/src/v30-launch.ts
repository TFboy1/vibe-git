import { spawn } from "node:child_process";
import { closeSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { openLogFile } from "@vibe-git/protocol/logging";
import { hostLogPath } from "./config.js";
import { isAlive } from "./host-process.js";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const ENTRY = fileURLToPath(new URL("../../host/dist/index.js", import.meta.url));

export interface VNextTarget {
  probeBase: string;
  displayBase: string;
  vnextUrl: string;
  port: number;
  isLocal: boolean;
}

export interface VNextHealth {
  ok?: boolean;
  service?: string;
  version?: string;
  pid?: number;
}

export function resolveVNextTarget(env: NodeJS.ProcessEnv = process.env): VNextTarget {
  const custom = env.VIBE_GIT_HOST?.trim().replace(/\/+$/, "");
  if (custom) {
    const parsed = new URL(custom);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const isLocal = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
    return {
      probeBase: custom,
      displayBase: custom,
      vnextUrl: `${custom}/vnext`,
      port,
      isLocal
    };
  }
  const rawPort = env.PORT?.trim();
  const port = rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : 8787;
  return {
    probeBase: `http://127.0.0.1:${port}`,
    displayBase: `http://localhost:${port}`,
    vnextUrl: `http://localhost:${port}/vnext`,
    port,
    isLocal: true
  };
}

export async function probeVNextHost(
  probeBase: string,
  fetchImpl: typeof fetch = fetch
): Promise<VNextHealth | null> {
  try {
    const response = await fetchImpl(`${probeBase}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    const body = (await response.json()) as VNextHealth;
    if (body?.ok && body.service === "vibe-git-host") return body;
    return null;
  } catch {
    return null;
  }
}

export async function ensureVNextHost(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  spawnHost?: () => { pid?: number };
  timeoutMs?: number;
} = {}): Promise<{ url: string; started: boolean; pid?: number }> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const target = resolveVNextTarget(env);

  const existing = await probeVNextHost(target.probeBase, fetchImpl);
  if (existing) {
    return { url: target.vnextUrl, started: false, ...(existing.pid !== undefined ? { pid: existing.pid } : {}) };
  }

  if (!target.isLocal) {
    throw new Error(`无法连接到远端控制面 ${target.displayBase}，请确认服务已启动`);
  }

  let spawnedPid: number | undefined;
  if (options.spawnHost) {
    spawnedPid = options.spawnHost().pid;
  } else {
    if (!existsSync(ENTRY)) throw new Error("缺少 Host 构建产物，请在 vibe-git/ 目录运行 npm run build");
    const fd = openLogFile(hostLogPath());
    const child = spawn(process.execPath, [ENTRY], {
      detached: true,
      windowsHide: true,
      cwd: ROOT,
      stdio: ["ignore", fd, fd],
      env: {
        ...env,
        PORT: String(target.port),
        HOST: env.HOST ?? "0.0.0.0",
        VIBE_GIT_LOG_FILE: env.VIBE_GIT_LOG_FILE ?? hostLogPath()
      }
    });
    child.unref();
    closeSync(fd);
    spawnedPid = child.pid;
  }

  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    const health = await probeVNextHost(target.probeBase, fetchImpl);
    if (health) {
      const pid = health.pid ?? spawnedPid;
      return { url: target.vnextUrl, started: true, ...(pid !== undefined ? { pid } : {}) };
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  if (spawnedPid && isAlive(spawnedPid)) {
    try { process.kill(spawnedPid, "SIGTERM"); } catch { /* ignore */ }
  }
  throw new Error(`vNext 控制面启动超时，请查看 ${hostLogPath()}`);
}
