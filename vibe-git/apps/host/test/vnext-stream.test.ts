import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";

let root: string, app: Awaited<ReturnType<typeof buildApp>>, origin: string;
let closed: boolean;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vnext-stream-"));
  const config = join(root, "mirrors.json");
  await writeFile(config, "[]");
  vi.stubEnv("VIBE_GIT_MIRRORS_FILE", config);
  vi.stubEnv("VIBE_GIT_MIRROR_WEBHOOK_SECRET", "");
  vi.stubEnv("VIBE_GIT_EXPORT_SPEC", "0");
  vi.stubEnv("VIBE_GIT_MIRROR_INTERVAL_SECONDS", "900");
  app = await buildApp({
    dbPath: join(root, "isolated.sqlite"),
    dataDir: root,
    backupDatabase: false,
    staticDir: false
  });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  closed = false;
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  try {
    if (!closed) await app.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

function connect(after: number, headers: Record<string, string> = {}) {
  const client = new WebSocket(origin.replace(/^http:/, "ws:") + "/api/vnext/stream?after=" + after, { headers });
  sockets.push(client);
  return client;
}

it("rejects unauthenticated upgrades, replays only the member's events after a cursor and closes idle clients at shutdown", async () => {
  const denied = connect(0);
  const [error] = await once(denied, "error");
  expect(String(error)).toContain("403");
  const { inviteToken } = JSON.parse(await readFile(join(root, "invite.json"), "utf8"));
  const register = async (label: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/vnext/join",
      headers: { "x-vibe-action": "1" },
      payload: { label, invite: inviteToken }
    });
    expect(res.statusCode, res.body).toBe(200);
    return { id: res.json().id as string, cookie: "vibe_session=" + res.cookies[0]!.value };
  };
  const alice = await register("Alice"),
    bob = await register("Bob");
  const wrongOrigin = connect(0, { cookie: alice.cookie, origin: "http://unrelated.invalid" });
  expect(String((await once(wrongOrigin, "error"))[0])).toContain("403");

  const create = async (actor: typeof alice, title: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/vnext/runs",
      headers: { cookie: actor.cookie, "x-vibe-action": "1" },
      payload: { title, objective: title, participants: [{ memberId: actor.id, domain: "pm" }] }
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().id as string;
  };
  const first = await create(alice, "First");
  const headers = { cookie: alice.cookie, origin };
  const initial = connect(0, headers);
  const [data] = await once(initial, "message");
  const point = JSON.parse(String(data)) as { seq: number; runId: string };
  expect(point.runId).toBe(first);
  const disconnected = once(initial, "close");
  initial.close();
  await disconnected;
  const hidden = await create(bob, "Hidden from Alice");
  const second = await create(alice, "Second");
  const replay = connect(point.seq, headers);
  const received: Array<{ runId: string; seq: number }> = [];
  replay.on("message", (raw) => received.push(JSON.parse(raw.toString())));
  await vi.waitFor(() => expect(received.map((e) => e.runId)).toEqual([second]), { timeout: 3000 });
  const live = await create(alice, "Live");
  await vi.waitFor(() => expect(received.map((e) => e.runId)).toEqual([second, live]), { timeout: 4000 });
  expect(received.some((e) => e.runId === hidden || e.seq <= point.seq)).toBe(false);
  const clientClosed = once(replay, "close");
  // If shutdown waits for the still-connected WebSocket, this test must fail and release the socket.
  const deadline = setTimeout(() => replay.close(4000, "test shutdown deadline"), 3500);
  try {
    await app.close();
    closed = true;
    const [code] = await clientClosed;
    expect(code).not.toBe(4000);
    expect(replay.readyState).toBe(WebSocket.CLOSED);
  } finally {
    clearTimeout(deadline);
  }
}, 15000);

it("checks raw-body GitHub and Gitea HMACs and GitLab tokens before syncing a local empty mirror set", async () => {
  const body = '{\n  "ref": "refs/heads/main",\n  "change": "订单"\n}\n';
  const secret = "synthetic-test-secret";
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const notify = (headers: Record<string, string>, raw = body) =>
    fetch(origin + "/api/vnext/facts/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw
    });
  expect((await notify({ "x-gitlab-token": secret })).status).toBe(403);
  vi.stubEnv("VIBE_GIT_MIRROR_WEBHOOK_SECRET", secret);
  expect((await notify({})).status).toBe(403);
  expect((await notify({ "x-gitlab-token": "wrong" })).status).toBe(403);
  expect((await notify({ "x-gitea-signature": "bad-length" })).status).toBe(403);
  expect(
    (await notify({ "x-hub-signature-256": "sha256=" + signature }, JSON.stringify(JSON.parse(body)))).status
  ).toBe(403);
  const cases: Array<Record<string, string>> = [
    { "x-hub-signature-256": "sha256=" + signature },
    { "x-gitea-signature": signature },
    { "x-gitlab-token": secret }
  ];
  for (const headers of cases) {
    const accepted = await notify(headers);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ sources: [] });
  }
});
