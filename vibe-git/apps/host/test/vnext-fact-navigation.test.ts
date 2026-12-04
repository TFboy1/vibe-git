import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FactIndex } from "../src/vnext/facts.js";
import { codeChunks } from "../src/vnext/fact-chunks.js";
import { navigateFacts, type NavigationQuery } from "../src/vnext/fact-navigation.js";

let db: DatabaseSync, facts: FactIndex;
const repo = "orders",
  sha = "a".repeat(40);
const files = {
  "src/models/order.ts": "export interface Order {\n id:string\n}\nexport type Status = 'open';\n",
  "src/app.ts":
    "import type {\n Order\n} from './models/order';\nexport {Order} from './models/order';\nexport function save(order:Order){ return order.id }\n",
  "api/v1.proto":
    'syntax = "proto3";\nimport public "shared.proto";\nmessage Order { string id=1; }\n// message FalseComment {}',
  "api/schema.yml": "openapi: 3.0.0\npaths:\n  /orders:\n    get:\n      operationId: listOrders",
  "README.md": "Order management"
};
async function seed(revision: string, expected?: string) {
  await facts.replace(
    repo,
    revision,
    expected,
    "mirror",
    "main",
    Object.entries(files).flatMap(([path, body]) => codeChunks(repo, revision, path, body))
  );
}
function query(params: NavigationQuery) {
  const result = navigateFacts(db, { repo, ...params });
  if (!result.items) throw new Error("expected items");
  for (const item of result.items) expect(facts.resolve(item.anchor)).toBeDefined();
  return result;
}
beforeEach(async () => {
  vi.stubEnv("VIBE_GIT_LOCAL_EMBEDDINGS", "");
  db = new DatabaseSync(":memory:");
  facts = new FactIndex(db, ".");
  await seed(sha);
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});
it("lists direct children, discovers real declarations and shows static dependencies with line locations", () => {
  expect(navigateFacts(db, {}).sources).toMatchObject([{ id: repo, revision: sha }]);
  expect(query({ mode: "tree" }).items!.map((i) => i.path)).toEqual(["README.md", "api", "src"]);
  expect(query({ mode: "tree", path: "src" }).items!.map((i) => i.name)).toEqual(["app.ts", "models"]);
  expect(query({ mode: "symbols", q: "Order" }).items).toMatchObject([
    { kind: "proto-message", path: "api/v1.proto", line: 3 },
    { kind: "InterfaceDeclaration", path: "src/models/order.ts", line: 1 }
  ]);
  expect(query({ mode: "symbols", q: "listOrders" }).items).toMatchObject([{ kind: "openapi-operation", line: 5 }]);
  expect(query({ mode: "dependencies", path: "src/app.ts" }).items).toMatchObject([
    { name: "./models/order", kind: "import", line: 3 },
    { name: "./models/order", kind: "re-export", line: 4 }
  ]);
  expect(query({ mode: "dependencies", q: "shared.proto" }).items).toMatchObject([{ kind: "proto-import" }]);
  expect(query({ mode: "symbols", q: "FalseComment" }).items).toEqual([]);
});
it("resumes literal matches without duplication, and refuses cursors from another query or revision", async () => {
  const request = { mode: "text", q: "Order", limit: "1" };
  let page = query(request);
  const cursor = page.nextCursor!;
  const found: string[] = [];
  while (true) {
    found.push(...page.items!.map((h) => h.path + "#" + h.line));
    if (!page.nextCursor) break;
    page = query({ ...request, cursor: page.nextCursor });
  }
  expect(found.length).toBeGreaterThan(3);
  expect(new Set(found).size).toBe(found.length);
  expect(query({ mode: "text", q: "order.*" }).items).toEqual([]);
  expect(() => query({ ...request, q: "Status", cursor })).toThrow(/不匹配/);
  await seed("b".repeat(40), sha);
  expect(() => query({ ...request, cursor })).toThrow(/更新/);
  expect(query({ mode: "symbols", q: "Status" }).items![0]?.anchor).toContain("@" + "b".repeat(40));
});
it("respects a narrower inclusion filter at the same SHA while keeping historical anchors resolvable", async () => {
  const previous = query({ mode: "symbols", q: "Order" }).items![0]!.anchor;
  const selected = codeChunks(repo, sha, "src/app.ts", files["src/app.ts"]);
  await facts.replace(repo, sha, sha, "mirror", "main", selected);
  expect(facts.resolve(previous)).toBeDefined();
  expect(query({ mode: "symbols", q: "Order" }).items).toEqual([]);
  expect(query({ mode: "tree" }).items!.map((i) => i.path)).toEqual(["src"]);
});
