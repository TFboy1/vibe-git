import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feishuSetup } from "../src/v30-feishu-cli.js";

let dir: string;
const confirmUrl = "https://accounts.larksuite.com/activate?user_code=abc&from=sdk";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibe-feishu-cli-"));
  vi.stubEnv("VIBE_GIT_HOME", dir);
  vi.stubEnv("VIBE_GIT_HOST", "http://127.0.0.1:8787");
  vi.stubEnv("VIBE_GIT_TOKEN", undefined);
  vi.stubEnv("VIBE_GIT_SPACE", undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
function host(route: (path: string, init: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    return path === "/health" ? Response.json({ ok: true, service: "vibe-git-host" }) : route(path, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
describe("vibe-git feishu setup", () => {
  it("复用 Host，用显式空间和 Lark 域名开始，延迟收到二维码只打开一次", async () => {
    vi.stubEnv("VIBE_GIT_TOKEN", "admin-token");
    vi.stubEnv("VIBE_GIT_SPACE", "env-space");
    let polls = 0;
    const http = host((path, init) => {
      expect(new Headers(init.headers).get("cookie")).toBe("vg30_selected=admin-token");
      if (path.endsWith("/start")) {
        expect(path).toBe("/api/v30/spaces/selected/feishu/register/start");
        expect(JSON.parse(String(init.body))).toEqual({ domain: "lark" });
        return Response.json({ sessionId: "abc", status: "starting" });
      }
      expect(path).toBe("/api/v30/spaces/selected/feishu/register/abc");
      expect(init.method).toBe("GET");
      return Response.json(++polls < 3 ? { status: "polling", url: confirmUrl } : { status: "completed", botName: "开发助手" });
    });
    const open = vi.fn();
    await feishuSetup(["--space", "selected", "--lark"], open);
    expect(String(http.mock.calls[0]![0])).toMatch(/\/health$/);
    expect(open.mock.calls).toEqual([[confirmUrl]]);
    const output = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(output).toContain(confirmUrl);
    expect(output).toContain("已连接 · 开发助手");
    expect(output).toContain("现在直接在飞书里给机器人发消息即可开始协作");
    expect(output).not.toContain("admin-token");
  });
  it("本机没有空间时创建默认空间并保存身份，重复运行选择同一空间，--no-open 仍打印链接", async () => {
    let creations = 0;
    host((path, init) => {
      const headers = new Headers(init.headers);
      if (path === "/api/v30/spaces") {
        if (init.method === "GET") return Response.json({ spaces: headers.get("authorization") === "Bearer saved-token" ? [{ id: "space" }] : [], hasLegacyV20: false });
        expect(JSON.parse(String(init.body))).toMatchObject({ ifEmpty: true, name: "我的协作空间", profile: { roles: ["pm"] } });
        creations++;
        return Response.json({ space: { id: "space", name: "我的协作空间" } }, { headers: { "set-cookie": "vg30_space=saved-token; HttpOnly" } });
      }
      expect(headers.get("cookie")).toBe("vg30_space=saved-token");
      if (path.endsWith("/start")) return Response.json({ status: "awaiting_scan", sessionId: "abc", url: confirmUrl });
      return Response.json({ status: "completed", botName: "协作助手" });
    });
    const open = vi.fn();
    await feishuSetup(["--no-open"], open);
    await feishuSetup(["--no-open"], open);
    expect(creations).toBe(1);
    expect(open).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(confirmUrl);
  });
  it.each(["failed", "cancelled", "expired"])("使用环境空间并报告 %s 终态", async status => {
    vi.stubEnv("VIBE_GIT_TOKEN", "token");
    vi.stubEnv("VIBE_GIT_SPACE", "existing");
    host((path) => {
      expect(path).toBe("/api/v30/spaces/existing/feishu/register/start");
      return Response.json({ sessionId: "abc", status, ...(status === "failed" ? { error: "授权失败" } : {}) });
    });
    await expect(feishuSetup([], vi.fn())).rejects.toThrow(/授权失败|已取消|已过期/);
  });
  it("多空间需选择，远端空列表及缺少管理员凭证时保留原有空间", async () => {
    vi.stubEnv("VIBE_GIT_TOKEN", "token");
    let spaces: object[] = [{ id: "one", name: "甲" }, { id: "two", name: "乙" }];
    host((path, init) => {
      expect(path).toBe("/api/v30/spaces");
      expect(init.method).toBe("GET");
      return Response.json(spaces);
    });
    await expect(feishuSetup([], vi.fn())).rejects.toThrow(/--space/);
    spaces = [];
    vi.stubEnv("VIBE_GIT_HOST", "https://remote.example");
    vi.stubEnv("VIBE_GIT_TOKEN", undefined);
    await expect(feishuSetup([], vi.fn())).rejects.toThrow(/没有可访问的空间/);
    await expect(feishuSetup(["--space", "private"], vi.fn())).rejects.toThrow(/VIBE_GIT_TOKEN/);
  });
});
