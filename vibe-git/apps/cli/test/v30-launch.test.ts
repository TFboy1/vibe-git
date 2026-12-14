import { describe, expect, it } from "vitest";
import { ensureVNextHost, probeVNextHost, resolveVNextTarget } from "../src/v30-launch.js";

describe("v30-launch", () => {
  it("resolves default local target and custom VIBE_GIT_HOST", () => {
    const def = resolveVNextTarget({});
    expect(def).toEqual({
      probeBase: "http://127.0.0.1:8787",
      displayBase: "http://localhost:8787",
      vnextUrl: "http://localhost:8787/vnext",
      port: 8787,
      isLocal: true
    });

    const customPort = resolveVNextTarget({ PORT: "9090" });
    expect(customPort.vnextUrl).toBe("http://localhost:9090/vnext");
    expect(customPort.probeBase).toBe("http://127.0.0.1:9090");

    const remote = resolveVNextTarget({ VIBE_GIT_HOST: "https://vibe.example.com/" });
    expect(remote.vnextUrl).toBe("https://vibe.example.com/vnext");
    expect(remote.isLocal).toBe(false);
  });

  it("reuses an already running local vNext host without spawning", async () => {
    let spawned = 0;
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ ok: true, service: "vibe-git-host", version: "0.20", pid: 4321 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as unknown as typeof fetch;

    const result = await ensureVNextHost({
      env: {},
      fetchImpl: fakeFetch,
      spawnHost: () => {
        spawned += 1;
        return { pid: 9999 };
      }
    });

    expect(result).toEqual({ url: "http://localhost:8787/vnext", started: false, pid: 4321 });
    expect(spawned).toBe(0);
  });

  it("spawns local vNext host when not running and waits until healthy", async () => {
    let calls = 0;
    let spawned = 0;
    const fakeFetch = (async () => {
      calls += 1;
      if (calls < 2) throw new Error("ECONNREFUSED");
      return new Response(JSON.stringify({ ok: true, service: "vibe-git-host", version: "0.20", pid: 7777 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const result = await ensureVNextHost({
      env: { PORT: "18787" },
      fetchImpl: fakeFetch,
      spawnHost: () => {
        spawned += 1;
        return { pid: 7777 };
      },
      timeoutMs: 3000
    });

    expect(spawned).toBe(1);
    expect(result).toEqual({ url: "http://localhost:18787/vnext", started: true, pid: 7777 });
  });

  it("rejects non-vibe-git health responses cleanly", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ ok: true, service: "other-app" }), { status: 200 })) as unknown as typeof fetch;
    expect(await probeVNextHost("http://127.0.0.1:8787", fakeFetch)).toBeNull();
  });
});
