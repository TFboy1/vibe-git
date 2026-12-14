import { mkdtemp, rm } from "node:fs/promises";
import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { networkInterfaces, tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CloudflareTunnelStatus } from "@vibe-git/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { CloudflareTunnelManager, type CloudflareManager } from "../src/integrations/cloudflare/manager.js";
import { CloudflaredInstaller } from "../src/integrations/cloudflare/installer.js";
import * as cloudflareProcess from "../src/integrations/cloudflare/process.js";

vi.mock("node:os", async importOriginal => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, networkInterfaces: vi.fn(os.networkInterfaces) };
});
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.mocked(networkInterfaces).mockReset(); }
});
const profile = { displayName: "管理员", kind: "stakeholder", roles: ["pm"], ownedModuleIds: [], defaultDelegationMode: "tiered" };
const tunnelUrl = "https://team.trycloudflare.com";
async function setup(rbacEnabled = false) {
  vi.stubEnv("VIBE_GIT_PUBLIC_ORIGIN", undefined);
  vi.stubEnv("PORT", "8899");
  let running = false;
  const status = async (): Promise<CloudflareTunnelStatus> => ({
    phase: running ? "running" : "ready", running, installed: true, url: running ? tunnelUrl : null,
    version: "fixture", updatedAt: "", logs: ["private diagnostic"], lastError: null
  });
  const tunnel = {
    status: vi.fn(status), install: vi.fn(status), close: vi.fn(async () => {}),
    start: vi.fn(async () => { running = true; return status(); }),
    stop: vi.fn(async () => { running = false; return status(); })
  } satisfies CloudflareManager;
  const dir = await mkdtemp(join(tmpdir(), "vnext-wave-b-")), dbPath = join(dir, "workspace.db");
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const app = await buildApp({ dbPath, dataDir: dir, backupDatabase: false, cloudflareManager: tunnel });
  cleanup.push(() => app.close());
  const created = await app.inject({ method: "POST", url: "/api/v30/spaces", payload: { name: "共享空间", profile, rbacEnabled } });
  expect(created.statusCode).toBe(200);
  const { space, invite } = created.json();
  const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
  const base = "/api/v30/spaces/" + space.id, headers = { cookie };
  const network = () => app.inject({ url: base + "/network", headers });
  const toggle = (action: string, memberCookie = cookie) => app.inject({
    method: "POST", url: base + "/network/tunnel", headers: { cookie: memberCookie }, payload: { action }
  });
  async function joinMember() {
    const response = await app.inject({ method: "POST", url: base + "/join", payload: { invite, profile: { ...profile, displayName: "队友" } } });
    expect(response.statusCode).toBe(200);
    return String(response.headers["set-cookie"]).split(";")[0]!;
  }
  return { app, dbPath, base, space, tunnel, headers, network, toggle, joinMember };
}

describe("Web 邀请网络", () => {
  it("受管安装缺失时可使用 PATH 中的 cloudflared，并按顺序执行同时到达的启停", async () => {
    vi.spyOn(CloudflaredInstaller.prototype, "installedVersion").mockImplementation(async path => path === "cloudflared" ? "fixture" : null);
    const child = new ChildProcess();
    vi.spyOn(child, "kill").mockImplementation(() => { queueMicrotask(() => child.emit("exit", 0, null)); return true; });
    const start = vi.spyOn(cloudflareProcess, "startCloudflaredProcess").mockImplementation((_path, _target, events) => {
      child.once("exit", events.onExit);
      queueMicrotask(() => events.onUrl(tunnelUrl));
      return child as ChildProcessWithoutNullStreams;
    });
    const manager = new CloudflareTunnelManager("missing-managed-binary");
    const [opened, closed] = await Promise.all([manager.start(), manager.stop()]);
    expect(start).toHaveBeenCalledWith("cloudflared", manager.targetUrl, expect.anything());
    expect(opened).toMatchObject({ running: true, url: tunnelUrl });
    expect(closed).toMatchObject({ installed: true, running: false, url: null });
    expect(child.kill).toHaveBeenCalledOnce();
  });
  it("只列出非内部 IPv4，保留监听端口、去重，读取状态不会启动隧道", async () => {
    const f = await setup();
    const entry = (address: string, family: "IPv4" | "IPv6", internal = false) =>
      ({ address, family, internal, cidr: null, mac: "", netmask: "", scopeid: 0 }) as NetworkInterfaceInfo;
    vi.mocked(networkInterfaces).mockReturnValue({
      vpn: [entry("198.18.0.1", "IPv4")], lo: [entry("127.0.0.1", "IPv4", true)],
      wifi: [entry("fe80::1", "IPv6"), entry("192.168.1.20", "IPv4")],
      ethernet: [entry("192.168.1.20", "IPv4"), entry("10.0.0.4", "IPv4")]
    });
    const port = new URL(await f.app.listen({ host: "127.0.0.1", port: 0 })).port;
    const info = (await f.network()).json();
    expect(info).toEqual({ lanOrigins: ["http://192.168.1.20:" + port, "http://10.0.0.4:" + port, "http://198.18.0.1:" + port],
      publicOrigin: null, tunnelStatus: { installed: true, running: false, url: null } });
    expect(f.tunnel.start).not.toHaveBeenCalled();
    const reply = await f.app.inject({ method: "POST", url: f.base + "/assistant", headers: f.headers, payload: { message: "/invite" } });
    expect(new URL(reply.json().inviteUrl).origin).toBe(info.lanOrigins[0]);
    vi.mocked(networkInterfaces).mockReturnValue({});
    expect((await f.network()).json().lanOrigins).toEqual([]);
  });
  it("开启和停止使用同一个管理器，已配置的公网域名优先", async () => {
    const f = await setup(), member = await f.joinMember();
    const start = await f.toggle("start", member);
    expect(start.json()).toMatchObject({ publicOrigin: tunnelUrl, tunnelStatus: { installed: true, running: true, url: tunnelUrl } });
    vi.stubEnv("VIBE_GIT_PUBLIC_ORIGIN", "https://workspace.example/");
    expect((await f.network()).json().publicOrigin).toBe("https://workspace.example");
    expect((await f.toggle("stop", member)).json()).toMatchObject({ publicOrigin: "https://workspace.example", tunnelStatus: { running: false, url: null } });
    vi.stubEnv("VIBE_GIT_PUBLIC_ORIGIN", undefined);
    expect((await f.network()).json().publicOrigin).toBeNull();
    expect(f.tunnel.start).toHaveBeenCalledOnce();
    expect(f.tunnel.stop).toHaveBeenCalledOnce();
    expect(f.tunnel.install).not.toHaveBeenCalled();
  });
  it("成员可查看状态，RBAC 下仅管理员能启停，未登录和非法动作均被拒绝", async () => {
    const f = await setup(true), member = await f.joinMember();
    expect((await f.app.inject({ url: f.base + "/network", headers: { cookie: member } })).statusCode).toBe(200);
    expect((await f.app.inject({ url: f.base + "/network" })).statusCode).toBe(403);
    for (const action of ["start", "stop"]) expect((await f.toggle(action, member)).statusCode).toBe(403);
    expect((await f.toggle("install")).statusCode).toBe(400);
    expect(f.tunnel.start).not.toHaveBeenCalled();
    expect((await f.toggle("start")).statusCode).toBe(200);
    expect((await f.toggle("stop")).statusCode).toBe(200);
  });
  it("cloudflared 不可用时给出可读错误，局域网邀请仍可用", async () => {
    const f = await setup();
    f.tunnel.status.mockResolvedValue({ ...await f.tunnel.status(), phase: "not_installed", installed: false });
    f.tunnel.start.mockRejectedValueOnce(new Error("private filesystem path"));
    const failed = await f.toggle("start");
    expect(failed.statusCode).toBe(409);
    expect(failed.json()).toEqual({ code: "CAPABILITY_UNAVAILABLE", error: expect.stringContaining("cloudflared") });
    expect(failed.body).not.toContain("private");
    expect((await f.network()).json().tunnelStatus).toEqual({ installed: false, running: false, url: null });
  });
});

it("旧版入口忽略自动创建的空房间，实时识别旧版需求、阶段或任务", async () => {
  const f = await setup(), db = new DatabaseSync(f.dbPath);
  cleanup.push(() => db.close());
  const list = async () => (await f.app.inject({ url: "/api/v30/spaces", headers: f.headers })).json();
  expect(await list()).toEqual({ spaces: [f.space], hasLegacyV20: false });
  for (const sql of [
    "UPDATE meta SET value='已确认需求' WHERE key='v20_requirement_markdown'",
    "INSERT INTO v20_requirement_versions VALUES (1, '{}')",
    "INSERT INTO v20_stages VALUES ('s', 1, '{}')",
    "INSERT INTO v20_stage_tasks VALUES ('t', 's', 'm', '{}')"
  ]) {
    db.exec(sql);
    expect((await list()).hasLegacyV20).toBe(true);
    db.exec("UPDATE meta SET value='' WHERE key='v20_requirement_markdown'; DELETE FROM v20_requirement_versions; DELETE FROM v20_stages; DELETE FROM v20_stage_tasks;");
  }
  expect((await f.app.inject({ url: "/api/v30/spaces" })).json()).toEqual({ spaces: [], hasLegacyV20: false });
});
