import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FactIndex } from "../src/vnext/facts.js";
import { MirrorService, git } from "../src/vnext/mirrors.js";
import { RunStore } from "../src/vnext/store.js";
import { exportSpec, specBranch } from "../src/vnext/spec-export.js";

const resources: Array<{ db: DatabaseSync; dir: string }> = [];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "vibe-facts-")),
    db = new DatabaseSync(":memory:");
  resources.push({ dir, db });
  return { db, dir, index: new FactIndex(db, dir) };
}
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const { db, dir } of resources.splice(0)) {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("indexes independent Git baselines with line anchors and preserves old evidence after sync", async () => {
  const { index, dir } = await setup(),
    mirrors = new MirrorService(index);
  const who = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@localhost"
  };
  for (const [id, body] of [
    ["frontend", "export const sessionTTL = 30;"],
    ["backend", "export const sessionTTL = 60;"]
  ] as const) {
    const url = join(dir, id);
    await mkdir(url);
    await git(url, ["init", "-b", "main"]);
    await writeFile(join(url, "session.ts"), "// contract\n" + body + "\n");
    await git(url, ["add", "session.ts"]);
    await git(url, ["commit", "-m", "baseline"], who);
    await mirrors.sync({ id, url, branch: "main" });
  }
  const hits = index.search("sessionTTL").filter((h) => h.text.includes("export const"));
  expect(hits.map((h) => h.source).sort()).toEqual(["backend", "frontend"]);
  for (const h of hits) {
    expect(h.anchor).toMatch(/@[a-f0-9]{40}:session\.ts:L2-L2$/);
    expect(index.resolve(h.anchor)?.text).toBe(h.text);
  }
  const url = join(dir, "backend"),
    old = hits.find((h) => h.source === "backend")!;
  await writeFile(join(url, "session.ts"), "export const sessionTTL = 90;\n");
  await git(url, ["add", "session.ts"]);
  await git(url, ["commit", "-m", "change"], who);
  await mirrors.sync({ id: "backend", url, branch: "main" });
  expect(index.resolve(old.anchor)?.text).toContain("60");
  expect(index.search("sessionTTL").some((h) => h.anchor === old.anchor)).toBe(false);
}, 30000);

it("keeps historical Markdown sections and enforces author and revision boundaries", async () => {
  const { index } = await setup();
  const body = "# 登录\n\n会话期限为 30 天\n\n```md\n# 不是标题\n```";
  expect((await index.document("pm", "prd", "PRD", body)).indexed).toBe(1);
  const anchor = index.search("会话期限")[0]!.anchor;
  await expect(index.document("qa", "prd", "PRD", "替换")).rejects.toThrow();
  await expect(index.document("pm", "prd", "PRD", "替换", "0")).rejects.toThrow();
  await index.document("pm", "prd", "PRD", body.replace("30", "60"), "1");
  expect(index.resolve(anchor)?.text).toContain("30");
  expect(index.search("会话期限")[0]?.text).toContain("60");
});

it("retains a fenced code example longer than the target chunk size", async () => {
  const { index } = await setup();
  const sample = ["\x60\x60\x60ts", ...Array.from({ length: 75 }, (_, i) => "const feld" + i + " = " + i + ";"), "\x60\x60\x60"].join("\n");
  await index.document("dev", "example", "API", "# API\n\n" + sample + "\n\nSee the next paragraph.");
  expect(index.search("feld74")[0]?.text).toContain(sample);
});

it("retrieves synonymous text through the configured local vector service", async () => {
  const { index } = await setup();
  vi.stubEnv("VIBE_GIT_LOCAL_EMBEDDINGS", "http://127.0.0.1:9123/v1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const input = JSON.parse(String(init.body)).input as string[];
      return Response.json({
        data: input.map((s, index) => ({ index, embedding: /expiration|有效期/.test(s) ? [1, 0] : [0, 1] }))
      });
    })
  );
  await index.document("pm", "policy", "产品", "账号有效期由工单决定");
  await index.document("qa", "other", "设计", "图标使用深蓝色");
  expect((await index.searchSemantic("expiration", 1))[0]?.source).toBe("doc:policy");
});

it("exports signed clauses and ADR to an idempotent dedicated Git branch", async () => {
  const { db, dir } = await setup(),
    store = new RunStore(db),
    repo = join(dir, "export.git");
  store.publish(
    {
      clauseId: "AUTH.TTL",
      domain: "backend",
      canonicalText: "保持会话 30 天。",
      revision: 1,
      baseRevision: 0,
      lastDecisionId: "ADR-1",
      ownerMemberIds: ["pm"],
      anchors: [],
      annotations: []
    },
    {
      id: "ADR-1",
      runId: "r",
      clauseId: "AUTH.TTL",
      decision: "保持会话 30 天。",
      revision: 1,
      supersedes: null,
      sourceCardId: null,
      rationale: "兼容旧客户端",
      rejectedAlternatives: [],
      decidedByMemberIds: ["pm"],
      anchors: [],
      createdAt: "2026-01-01"
    }
  );
  const first = await exportSpec(db, repo);
  expect(first.changed).toBe(true);
  expect(await git(repo, ["show", specBranch + ":docs/spec/backend.md"])).toContain("保持会话 30 天。");
  expect(await git(repo, ["show", specBranch + ":docs/decisions/ADR-1.md"])).toContain("兼容旧客户端");
  expect(await exportSpec(db, repo)).toEqual({ ...first, changed: false });
}, 20000);
