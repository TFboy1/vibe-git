import { createHash } from "node:crypto";
import { basename, extname } from "node:path/posix";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import ts from "typescript";
import { badRequest, notFound, revisionConflict } from "../domain/errors.js";
import type { V20Service } from "../v20/service.js";
import { authenticateVNext } from "./auth.js";

export interface NavigationQuery {
  repo?: string;
  mode?: string;
  q?: string;
  path?: string;
  cursor?: string;
  limit?: string;
}
interface Item {
  kind: string;
  name: string;
  path: string;
  anchor: string;
  line?: number;
  detail?: string;
}
interface Chunk {
  anchor: string;
  text: string;
  start: number;
  end: number;
}
interface Located {
  kind: string;
  name: string;
  line: number;
  detail?: string;
}
interface Cursor {
  revision: string;
  query: string;
  key: string;
  skip: number;
}
const maxFiles = 16,
  maxChars = 512 * 1024;

function position(anchor: string, prefix: string) {
  const match = /^([\s\S]+):L(\d+)-L(\d+)$/.exec(anchor.slice(prefix.length));
  if (!match) throw new Error("镜像锚点格式无效");
  return { path: match[1]!, start: Number(match[2]), end: Number(match[3]) };
}
function readCursor(raw: unknown, revision: string, query: string): Cursor {
  if (typeof raw !== "string" || raw.length > 8192) throw badRequest("导航游标无效");
  let value: Cursor;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString()) as Cursor;
  } catch {
    throw badRequest("导航游标无效");
  }
  if (
    !value ||
    value.query !== query ||
    typeof value.key !== "string" ||
    !Number.isSafeInteger(value.skip) ||
    value.skip < 0
  )
    throw badRequest("导航游标与当前查询不匹配");
  if (value.revision !== revision) throw revisionConflict("镜像已更新，请重新查询");
  return value;
}

function declarations(path: string, body: string, mode: string): Located[] {
  const output: Located[] = [];
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    const file = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      const at = (target: ts.Node) => file.getLineAndCharacterOfPosition(target.getStart(file)).line + 1;
      if (mode === "dependencies") {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        )
          output.push({
            kind: ts.isImportDeclaration(node) ? "import" : "re-export",
            name: node.moduleSpecifier.text,
            line: at(node.moduleSpecifier)
          });
        if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          node.moduleReference.expression &&
          ts.isStringLiteral(node.moduleReference.expression)
        )
          output.push({
            kind: "import",
            name: node.moduleReference.expression.text,
            line: at(node.moduleReference.expression)
          });
      } else if (
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isMethodSignature(node)
      ) {
        if (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)))
          output.push({ kind: ts.SyntaxKind[node.kind], name: node.name.text, line: at(node.name) });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return output;
  }
  const lines = body.split("\n");
  if (extname(path) === ".proto") {
    let comment = false;
    lines.forEach((line, i) => {
      // Remove block comments even when their terminator precedes a declaration on the same line.
      let visible = "";
      for (let pos = 0; pos < line.length; ) {
        if (comment) {
          const end = line.indexOf("*/", pos);
          if (end < 0) break;
          pos = end + 2;
          comment = false;
          continue;
        }
        const block = line.indexOf("/*", pos),
          single = line.indexOf("//", pos);
        if (single >= 0 && (block < 0 || single < block)) {
          visible += line.slice(pos, single);
          break;
        }
        if (block < 0) {
          visible += line.slice(pos);
          break;
        }
        visible += line.slice(pos, block);
        pos = block + 2;
        comment = true;
      }
      const m =
        mode === "dependencies"
          ? /^\s*(import)\s+(?:(?:public|weak)\s+)?["']([^"']+)["']/.exec(visible)
          : /^\s*(service|rpc|message|enum)\s+([A-Za-z_]\w*)/.exec(visible);
      if (m) output.push({ kind: "proto-" + m[1], name: m[2]!, line: i + 1 });
    });
    return output;
  }
  if (mode === "dependencies" || !/\.(?:ya?ml|json)$/i.test(path)) return output;
  const signature = lines.findIndex(
    (s) => /^\s*["']?(openapi|swagger)["']?\s*:/.test(s) || /^\s*\{\s*"(openapi|swagger)"\s*:/.test(s)
  );
  if (signature < 0) return output;
  output.push({ kind: "openapi", name: basename(path), line: signature + 1 });
  if (extname(path) === ".json") {
    const doc = ts.parseJsonText(path, body);
    function visit(node: ts.Node) {
      if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name)) {
        const key = node.name.text;
        if (key.startsWith("/") || (key === "operationId" && ts.isStringLiteral(node.initializer))) {
          const name = key.startsWith("/") ? key : (node.initializer as ts.StringLiteral).text;
          output.push({
            kind: key === "operationId" ? "openapi-operation" : "openapi-path",
            name,
            line: doc.getLineAndCharacterOfPosition(node.getStart(doc)).line + 1
          });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(doc);
  } else {
    lines.forEach((s, i) => {
      const route = /^\s+["']?(\/[^\s"']*)["']?\s*:\s*(?:#.*)?$/.exec(s);
      const operation = /^\s+operationId\s*:\s*["']?([\w.-]+)/.exec(s);
      if (route || operation)
        output.push({
          kind: route ? "openapi-path" : "openapi-operation",
          name: (route ?? operation)![1]!,
          line: i + 1
        });
    });
  }
  return output;
}

export function navigateFacts(db: DatabaseSync, input: NavigationQuery) {
  if (input.repo === undefined)
    return {
      sources: db
        .prepare("SELECT source AS id,revision FROM vnext_fact_sources WHERE owner='mirror' ORDER BY source LIMIT 64")
        .all()
    };
  const { repo } = input,
    mode = input.mode ?? "tree",
    q = input.q ?? "",
    limit = Number(input.limit ?? 25);
  if (
    typeof repo !== "string" ||
    repo.length > 64 ||
    !["tree", "text", "symbols", "dependencies"].includes(mode) ||
    typeof q !== "string" ||
    q.length > 256 ||
    (mode === "text" && !q.length) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw badRequest("镜像查询参数无效");
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.length > 2048))
    throw badRequest("镜像路径无效");
  const path = (input.path ?? "").replace(/\/$/, "");
  const head = db.prepare("SELECT revision FROM vnext_fact_sources WHERE source=? AND owner='mirror'").get(repo);
  if (!head) throw notFound("镜像不存在");
  const revision = String(head.revision),
    prefix = repo + "@" + revision + ":";
  const scope = mode === "tree" && path ? path + "/" : mode !== "tree" && path ? path + ":L" : "";
  const keyHash = createHash("sha256")
    .update(JSON.stringify([repo, mode, q, path]))
    .digest("base64url");
  const cursor = input.cursor === undefined ? { key: scope, skip: 0 } : readCursor(input.cursor, revision, keyHash);
  let key = cursor.key,
    skip = cursor.skip,
    visited = 0,
    chars = 0;
  const items: Item[] = [];
  const next = db.prepare(
    "SELECT anchor FROM vnext_current_facts WHERE anchor>=? AND anchor<? ORDER BY anchor LIMIT 1"
  );
  const rows = db.prepare("SELECT anchor,text FROM vnext_current_facts WHERE anchor>=? AND anchor<? ORDER BY anchor");
  const encode = () =>
    Buffer.from(JSON.stringify({ revision, query: keyHash, key, skip } satisfies Cursor)).toString("base64url");
  while (true) {
    const following = next.get(prefix + key, repo + "@" + revision + ";");
    if (!following) break;
    const anchor = String(following.anchor),
      entry = position(anchor, prefix);
    if (!anchor.slice(prefix.length).startsWith(scope)) break;
    if (items.length >= limit || visited >= maxFiles || chars >= maxChars)
      return { revision, items, nextCursor: encode() };
    visited++;
    if (mode === "tree") {
      const tail = entry.path.slice(scope.length),
        slash = tail.indexOf("/");
      if (slash >= 0) {
        const name = tail.slice(0, slash);
        items.push({ kind: "directory", name, path: scope + name, anchor });
        key = scope + name + "0"; // next byte after '/' skips the entire subtree
      } else {
        items.push({ kind: "file", name: tail, path: entry.path, anchor });
        key = entry.path + ":M";
      }
      continue;
    }
    const chunks = rows
      .all(prefix + entry.path + ":L", prefix + entry.path + ":M")
      .map((r) => {
        const loc = position(String(r.anchor), prefix);
        return { ...loc, anchor: String(r.anchor), text: String(r.text) };
      })
      .filter((r) => r.path === entry.path)
      .sort((a, b) => a.start - b.start);
    const fileLines: string[] = [];
    const lineToChunk = new Map<number, Chunk>();
    for (const c of chunks)
      c.text.split("\n").forEach((s, i) => {
        fileLines[c.start - 1 + i] = s;
        lineToChunk.set(c.start + i, c);
        chars += s.length;
      });
    const found: Located[] =
      mode === "text"
        ? fileLines.flatMap((s, i) =>
            s.includes(q) ? [{ kind: "text", line: i + 1, name: q, detail: s.trim().slice(0, 300) }] : []
          )
        : declarations(entry.path, fileLines.join("\n"), mode).filter((x) => !q || x.name === q);
    while (skip < found.length && items.length < limit) {
      const hit = found[skip++]!,
        chunk = lineToChunk.get(hit.line);
      if (chunk)
        items.push({
          ...hit,
          path: entry.path,
          anchor: chunk.anchor,
          detail: hit.detail ?? fileLines[hit.line - 1]?.trim().slice(0, 300) ?? ""
        });
    }
    if (skip < found.length) return { revision, items, nextCursor: encode() };
    key = entry.path + ":M";
    skip = 0;
  }
  return { revision, items, nextCursor: null };
}

export function registerFactNavigation(app: FastifyInstance, service: V20Service, db: DatabaseSync) {
  app.get<{ Querystring: NavigationQuery }>("/api/vnext/facts/navigation", async (req) => {
    authenticateVNext(req, service);
    return navigateFacts(db, req.query);
  });
}
