import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";

it("syncs two local Git repos, drafts an anchored contract and requires both parties to sign the same saved contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "vnext-contract-api-"));
  const dataDir = join(root, "host");
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const remotes = [];
    for (const [id, identityType] of [
      ["frontend", "string"],
      ["backend", "number"]
    ] as const) {
      const url = join(root, id);
      await mkdir(url);
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=.disabled",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@invalid.example",
            "-C",
            url,
            ...args
          ],
          { windowsHide: true, stdio: "pipe", encoding: "utf8" }
        );
      git("init", "-q", "-b", "main");
      await writeFile(join(url, "orders.ts"), "export type Order = { orderId: " + identityType + " };\n");
      git("add", "orders.ts");
      git("-c", "commit.gpgsign=false", "commit", "-qm", "Fixture interface");
      remotes.push({ id, url, branch: "main" });
    }
    const config = join(root, "mirrors.json");
    await writeFile(config, JSON.stringify(remotes));
    vi.stubEnv("VIBE_GIT_MIRRORS_FILE", config);
    vi.stubEnv("VIBE_GIT_LOCAL_EMBEDDINGS", "");
    vi.stubEnv("VIBE_GIT_VAULT_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("VIBE_GIT_BYOK_ENDPOINTS", "http://127.0.0.1:8000/v1");
    vi.stubEnv("VIBE_GIT_ALLOW_CLOUD_BYOK", "false");
    const send = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:8000/v1/chat/completions");
      const messages = JSON.parse(String(init?.body)).messages as { content: string }[];
      const input = JSON.parse(messages[1]!.content);
      let output: unknown;
      if (messages[0]!.content.includes("Draft a specific interface contract")) {
        const hits = input.excerpts as { anchor: string; text: string }[];
        expect(hits.some((h) => h.text.includes("orderId: string"))).toBe(true);
        expect(hits.some((h) => h.text.includes("orderId: number"))).toBe(true);
        output = {
          title: "Order ID",
          signature: "GET /orders returns orderId: string",
          errors: ["404"],
          examples: ['{"orderId":"42"}'],
          anchors: hits.map((h) => h.anchor),
          verificationCommands: ["npm test"]
        };
      } else {
        output = { facts: [], conflicts: [], queries: [] };
      }
      return Response.json({
        choices: [{ message: { content: JSON.stringify(output) } }],
        usage: { total_tokens: 80 }
      });
    });
    vi.stubGlobal("fetch", send);
    app = await buildApp({ dbPath: join(root, "workspace.db"), dataDir, backupDatabase: false, staticDir: false });
    const server = app;
    const captain = JSON.parse(await readFile(join(dataDir, "captain.json"), "utf8"));
    const { inviteToken } = JSON.parse(await readFile(join(dataDir, "invite.json"), "utf8"));
    const invite = await app.inject({ method: "POST", url: "/api/v1/join", payload: { invite: inviteToken } });
    expect(invite.statusCode).toBe(200);
    const member = invite.json();
    const api = async (method: "POST" | "GET" | "PUT", suffix: string, nodeToken: string, payload?: object) => {
      const res = await server.inject({
        method,
        url: "/api/vnext" + suffix,
        headers: { authorization: "Bearer " + nodeToken },
        ...(payload ? { payload } : {})
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const sync = await api("POST", "/facts/sync", captain.nodeToken);
    expect(sync.sources).toHaveLength(2);
    const { hits } = await api("GET", "/facts?q=Order", captain.nodeToken);
    const anchors = hits.map((hit: { anchor: string }) => hit.anchor);
    expect(anchors.filter((a: string) => /^(frontend|backend)@[0-9a-f]{40}:orders.ts:L1-L1$/.test(a))).toHaveLength(2);
    await api("PUT", "/compute/me", captain.nodeToken, {
      provider: "compatible",
      model: "fixture",
      apiKey: "synthetic-only",
      endpoint: "http://127.0.0.1:8000/v1"
    });
    const run = await api("POST", "/runs", captain.nodeToken, {
      title: "Orders",
      objective: "Align Order wire format",
      participants: [
        { memberId: captain.nodeId, domain: "backend" },
        { memberId: member.node.id, domain: "frontend" }
      ]
    });
    const path = "/runs/" + run.id;
    const requested = { consumerMemberIds: [member.node.id], request: "Resolve Order identity type", anchors };
    const invalid = await server.inject({
      method: "POST",
      url: "/api/vnext" + path + "/contracts/draft",
      headers: { authorization: "Bearer " + captain.nodeToken },
      payload: { ...requested, consumerMemberIds: ["outsider"] }
    });
    expect(invalid.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const draft = await api("POST", path + "/contracts/draft", captain.nodeToken, requested);
    expect(draft.anchors.sort()).toEqual(anchors.sort());
    expect((await api("GET", path, member.nodeToken)).contracts).toHaveLength(0);
    await api("POST", path + "/contracts", captain.nodeToken, draft);
    for (const [token, tier] of [
      [captain.nodeToken, "HARD"],
      [member.nodeToken, "FLEXIBLE"]
    ]) {
      await api("POST", path + "/grill", token, {
        delegationMode: "tiered",
        nodes: [{ id: "wire", tier, statement: "Use string order ID on the wire", anchors }]
      });
    }
    const aligned = await api("POST", path + "/negotiate", captain.nodeToken);
    expect(aligned.status).toBe("AWAITING_SIGNOFF");
    const consumerView = await api("GET", path, member.nodeToken);
    expect(consumerView.canonicalHash).toBe(aligned.canonicalHash);
    expect(consumerView.contracts).toEqual(aligned.contracts);
    expect((await api("POST", path + "/sign", captain.nodeToken, { hash: aligned.canonicalHash })).status).toBe(
      "AWAITING_SIGNOFF"
    );
    expect((await api("POST", path + "/sign", member.nodeToken, { hash: consumerView.canonicalHash })).status).toBe(
      "FROZEN_EXECUTING"
    );
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    try {
      await app?.close();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 30000);
