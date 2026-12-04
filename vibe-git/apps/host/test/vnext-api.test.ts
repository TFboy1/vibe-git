import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { VNextRun, VNextWorkspace } from "@vibe-git/protocol";
import { buildApp } from "../src/app.js";
it("浏览器按成员写入、离线升级真人、逐字签收并在重启后恢复账本", async () => {
  const temp = await mkdtemp(join(tmpdir(), "vnext-http-"));
  const options = { dataDir: temp, dbPath: join(temp, "workspace.db"), backupDatabase: false };
  let app = await buildApp(options);
  try {
    const captain = JSON.parse(await readFile(join(temp, "captain.json"), "utf8")) as {
      nodeId: string;
      nodeToken: string;
    };
    const invite = (
      JSON.parse(await readFile(join(temp, "invite.json"), "utf8")) as {
        inviteToken: string;
      }
    ).inviteToken;
    const register = async (label: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/vnext/join",
        headers: { "x-vibe-action": "1" },
        payload: { invite, label }
      });
      expect(response.statusCode).toBe(200);
      expect(response.cookies[0]!.httpOnly).toBe(true);
      expect(response.body).not.toContain("nodeToken");
      return {
        id: response.json().id as string,
        headers: { cookie: "vibe_session=" + response.cookies[0]!.value, "x-vibe-action": "1" }
      };
    };
    const pm = await register("PM"),
      be = await register("Backend");
    const cap = { authorization: "Bearer " + captain.nodeToken };
    const headers = pm.headers;
    const input = {
      title: "Session TTL",
      objective: "Declare a shared expiry",
      participants: [
        { memberId: pm.id, domain: "pm" },
        { memberId: be.id, domain: "backend" }
      ]
    };
    const create = () => app.inject({ method: "POST", url: "/api/vnext/runs", headers, payload: input });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/vnext/runs",
          headers: { cookie: headers.cookie },
          payload: input
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/vnext/runs",
          headers: { ...headers, "sec-fetch-site": "cross-site" },
          payload: input
        })
      ).statusCode
    ).toBe(403);
    const created = await create();
    expect(created.statusCode).toBe(200);
    const runId = created.json<VNextRun>().id,
      path = "/api/vnext/runs/" + runId;
    expect((await app.inject({ url: path, headers: cap })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: path + "/negotiate", headers, payload: {} })).statusCode).toBe(409);
    for (const actor of [pm, be]) {
      const frozen = await app.inject({
        method: "POST",
        url: path + "/grill",
        headers: actor.headers,
        payload: {
          delegationMode: "strict",
          nodes: [
            {
              id: "ttl",
              tier: "HARD",
              statement: actor.id === be.id ? "API retains sessions for 30 days" : "Display the expiration date"
            }
          ]
        }
      });
      expect(frozen.statusCode).toBe(200);
    }
    const negotiated = await app.inject({ method: "POST", url: path + "/negotiate", headers, payload: {} });
    expect(negotiated.statusCode).toBe(200);
    let run = negotiated.json<VNextRun>();
    expect(run.status).toBe("AWAITING_DECISIONS");
    expect(run.currentRound).toBe(1);
    for (const card of run.cards) {
      const dri = card.approverMemberId === be.id ? be : pm;
      const r = await app.inject({
        method: "POST",
        url: path + "/cards/" + card.id + "/decide",
        headers: dri.headers,
        payload: { optionId: card.options[0]!.id, rationale: "Confirmed the original requirement" }
      });
      expect(r.statusCode).toBe(200);
      run = r.json<VNextRun>();
    }
    expect(run.status).toBe("AWAITING_SIGNOFF");
    for (const actor of [pm, be]) {
      const r = await app.inject({
        method: "POST",
        url: path + "/sign",
        headers: actor.headers,
        payload: { hash: run.canonicalHash }
      });
      expect(r.statusCode).toBe(200);
      run = r.json<VNextRun>();
    }
    expect(run.status).toBe("FROZEN_EXECUTING");
    const canonical = run.clauses,
      anchor = canonical[0]!.anchors[0]!,
      ref = "/api/vnext/reference?anchor=" + encodeURIComponent(anchor);
    expect((await app.inject({ url: ref, headers: cap })).statusCode).toBe(404);
    expect((await app.inject({ url: ref, headers })).json().text).toBe(canonical[0]!.canonicalText);
    const before = (await app.inject({ url: path + "/events?since=0", headers })).json() as {
      seq: number;
    }[];
    expect(before.length).toBeGreaterThan(5);
    const seq = before.at(-2)!.seq;
    expect((await app.inject({ url: path + "/events?since=" + seq, headers })).json()).toHaveLength(1);
    await app.close();
    app = await buildApp(options);
    const workspace = (await app.inject({ url: "/api/vnext/workspace", headers })).json<VNextWorkspace>();
    expect(workspace.ledger).toHaveLength(2);
    expect(workspace.runs[0]!.clauses).toEqual(canonical);
    expect(workspace.clauses.map((c) => c.canonicalText).sort()).toEqual(canonical.map((c) => c.canonicalText).sort());
  } finally {
    await app.close();
    await rm(temp, { recursive: true, force: true });
  }
});
