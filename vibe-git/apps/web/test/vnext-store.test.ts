import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVNext } from "../src/v30/store";

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.unstubAllGlobals());

function workspace() {
  let member = "m1";
  const get = vi.fn(async (path: string) => {
    const id = path.split("/")[4];
    if (path.endsWith("/inbox")) return Response.json([]);
    if (path.endsWith("/network")) return Response.json({});
    return Response.json({ space: { id }, member: { id: member }, eventCursor: 0, runs: [] });
  });
  vi.stubGlobal("location", new URL("http://localhost/vnext"));
  vi.stubGlobal("WebSocket", class { close() {} });
  vi.stubGlobal("fetch", get);
  return { s: useVNext(), get, changeIdentity: () => { member = "m2"; } };
}

it("保存已确认但刷新失败时仅重试读取，阻止重复写入", async () => {
  const { s, get } = workspace();
  await s.enter("a");
  const save = vi.fn(async () => {});
  get.mockRejectedValueOnce(new Error("offline"));
  expect(await s.act(save)).toBe(true);
  expect(s.syncError).toContain("无需重复提交");
  expect(await s.act(save)).toBe(false);
  expect(save).toHaveBeenCalledOnce();
  await s.act();
  expect(s.busy).toBe(false);
  expect(s.syncError).toBe("");
  expect(get.mock.calls.at(-1)?.[0]).toBe("/api/v30/spaces/a/inbox");
  s.stop();
});

it("空间切换保留各自的草稿，身份更换或会话结束后不可读取旧稿", async () => {
  const { s, changeIdentity } = workspace();
  await s.enter("a");
  s.drafts.home = "空间 A";
  await s.enter("b");
  expect(s.drafts.home).toBeUndefined();
  s.drafts.home = "空间 B";
  await s.enter("a");
  expect(s.drafts.home).toBe("空间 A");
  changeIdentity();
  await s.refresh();
  expect(s.drafts.home).toBeUndefined();
  s.drafts.home = "新身份";
  s.stop();
  await s.enter("a");
  expect(s.drafts.home).toBeUndefined();
  s.stop();
});

it("退出后迟到的空间列表不会重新建立连接", async () => {
  const { s, get } = workspace();
  const pending = Promise.withResolvers<Response>();
  get.mockReturnValueOnce(pending.promise);
  const init = s.init();
  s.stop();
  pending.resolve(Response.json({ spaces: [{ id: "late" }] }));
  await expect(init).rejects.toMatchObject({ name: "AbortError" });
  expect(get).toHaveBeenCalledOnce();
  expect(s.data).toBeUndefined();
  expect(s.spaces).toEqual([]);
});

it("登录失效取消旧请求，迟到的响应不能锁住或解锁新会话", async () => {
  const { s, get } = workspace();
  await s.enter("a");
  const pending = Promise.withResolvers<Response>(), current = Promise.withResolvers<void>();
  const continueOld = vi.fn();
  get.mockReturnValueOnce(pending.promise);
  const old = s.act(async () => { await s.api(s.base + "/runs", "POST", {}); continueOld(); });
  s.stop();
  expect(s.busy).toBe(false);
  await s.enter("b");
  const next = s.act(() => current.promise);
  pending.resolve(Response.json({ id: "old" }));
  expect(await old).toBe(false);
  expect(continueOld).not.toHaveBeenCalled();
  expect(s.busy).toBe(true);
  expect(s.spaceId).toBe("b");
  expect(s.error).toBe("");
  current.resolve();
  expect(await next).toBe(true);
  expect(s.busy).toBe(false);
  s.stop();
});

it("按序列化后的 UTF-8 字节数拒绝超大请求", async () => {
  const { s, get } = workspace();
  await expect(s.api("/docs", "POST", { markdown: '测"'.repeat(130000) })).rejects.toThrow("600 KiB");
  expect(get).not.toHaveBeenCalled();
});
