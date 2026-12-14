import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { Type as T } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest } from "../domain/errors.js";
import { gitBytes, lines, safeGitPath } from "./git.js";
import { parseSections } from "./docs-index.js";
import { check, now, type Repository } from "./repository.js";

export const scopeFields = { repoId: T.Optional(V.str), moduleId: T.Optional(V.str), path: T.Optional(V.str) };
const limit = T.Optional(T.Integer({ minimum: 1, maximum: 150 }));
export const treeQuery = V.object({ ...scopeFields, limit });
export const textQuery = V.object({
  ...scopeFields,
  query: T.String({ minLength: 1, maxLength: 512, pattern: "^[^\\r\\n\\u0000]+$" }),
  limit,
  maxFiles: T.Optional(T.Integer({ minimum: 1, maximum: 1000 })),
  maxLines: T.Optional(T.Integer({ minimum: 1, maximum: 30000 }))
});
export const semanticQuery = V.object({
  ...scopeFields,
  docId: T.Optional(V.str),
  query: T.String({ minLength: 1, maxLength: 4096 }),
  limit
});
type Scope = typeof treeQuery.static;
export type EmbeddingAdapter = (text: string) => number[];

export function codeRange(repoId: string, commitSha: string, path: string, startLine: number, endLine = startLine) {
  const anchor = { kind: "code" as const, repoId, commitSha, path, startLine, endLine };
  return {
    repoId,
    commitSha,
    path,
    startLine,
    endLine,
    anchor,
    citation: repoId + "@" + commitSha + ":" + path + ":L" + startLine + "-L" + endLine
  };
}

// Sparse hashed term frequencies keep the local vocabulary bounded, including Chinese and compound identifiers.
type Vector = Record<number, number>;
function frequencies(text: string) {
  const counts: Vector = {};
  const add = (s: string, w: number) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    const k = (h >>> 0) % 8192;
    counts[k] = (counts[k] ?? 0) + w;
  };
  for (const [token] of text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    add(token, 1);
    for (let i = 0; i + 1 < token.length; i++) add("~" + token.slice(i, i + 2), 0.3);
  }
  return counts;
}
function normalize(v: Vector) {
  const length = Math.sqrt(Object.values(v).reduce((sum, n) => sum + n * n, 0));
  if (length) for (const k in v) v[k] = v[k]! / length;
  return v;
}
function weighted(terms: Vector, df: Vector, count: number) {
  for (const k in terms) terms[k] = Math.log1p(terms[k]!) * (1 + Math.log((1 + count) / (1 + (df[k] ?? 0))));
  return normalize(terms);
}
function externalVector(embed: EmbeddingAdapter, text: string) {
  const v = embed(text);
  if (!v.length || v.length > 16384 || !v.every(Number.isFinite)) throw badRequest("嵌入适配器返回无效向量");
  return normalize(Object.fromEntries(v.map((n, i) => [i, n])));
}
export function addChunk(
  repo: Repository,
  space: string,
  id: string,
  anchor: V.FactAnchor,
  citation: string,
  body: string,
  part: number,
  embedding?: EmbeddingAdapter
) {
  if (!body.trim()) return;
  const text = (anchor.kind === "code" ? anchor.path : id) + "\n" + body;
  repo.db
    .prepare("INSERT INTO v30_index_chunks VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(
      space,
      anchor.kind,
      id,
      citation,
      JSON.stringify(anchor),
      body,
      JSON.stringify(frequencies(text)),
      null,
      embedding ? JSON.stringify(externalVector(embedding, text)) : null,
      part
    );
}
// Corpus-level IDF changes when a source is revised. Publish all normalized vectors in the same transaction.
export function fitIndex(repo: Repository, space: string) {
  const terms = repo.db.prepare("SELECT rowid,terms FROM v30_index_chunks WHERE spaceId=? ORDER BY rowid");
  const df: Vector = {};
  let count = 0;
  for (const row of terms.iterate(space)) {
    count++;
    for (const term in JSON.parse(String(row.terms))) df[Number(term)] = (df[Number(term)] ?? 0) + 1;
  }
  const update = repo.db.prepare("UPDATE v30_index_chunks SET embedding=? WHERE rowid=?");
  for (const row of terms.iterate(space))
    update.run(JSON.stringify(weighted(JSON.parse(String(row.terms)), df, count)), row.rowid!);
  repo.db
    .prepare(
      "INSERT INTO v30_index_models VALUES(?,?,?) ON CONFLICT(spaceId) DO UPDATE SET chunkCount=excluded.chunkCount,df=excluded.df"
    )
    .run(space, count, JSON.stringify(df));
}
function declaration(path: string, line: string) {
  const s = line.trim();
  if (/\.[cm]?[jt]sx?$/.test(path) || path.endsWith(".vue")) {
    const decl =
      /^(?:(?:export|default|declare|async|abstract)\s+)*(?:interface|type|enum|class|function)\s+([\w$]+)/.exec(s) ??
      /^export\s+(?:const|let|var)\s+([\w$]+)/.exec(s) ??
      /^export\s+(\{[^}]+\}|\*(?:\s+as\s+\w+)?)/.exec(s) ??
      /(?:module\.)?exports\.(\w+)\s*=/.exec(s) ??
      /(?:app|router|server|fastify)\.(?:get|post|put|patch|delete|route)\s*\(\s*["'\x60]([^"'\x60]+)/i.exec(s);
    return decl?.[1];
  }
  if (path.endsWith(".py"))
    return /^(?:async\s+)?(?:def|class)\s+(\w+)|^@[\w.]+\.(?:get|post|put|patch|delete)\(["']([^"']+)/
      .exec(s)
      ?.slice(1)
      .find(Boolean);
  if (path.endsWith(".go")) return /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)(\w+)/.exec(s)?.[1];
  if (path.endsWith(".proto")) return /^(?:message|service|rpc|enum)\s+(\w+)/.exec(s)?.[1];
  if (/\.ya?ml$/i.test(path)) {
    const scalar = /^(?:operationId|title|\$id):\s*["']?([^"'#]+?)["']?\s*$/.exec(s);
    return scalar?.[1] ?? /^["']?(\/[^"': ]+|openapi|\$schema|definitions|schemas)["']?\s*:/.exec(s)?.[1];
  }
}
// Read schema vocabulary from the JSON object, then locate its literal declarations in the original source.
function jsonDeclarations(body: string, source: string[]) {
  const result = new Map<number, string[]>();
  let schema;
  try {
    schema = JSON.parse(body);
  } catch {
    return result;
  }
  if (!schema || typeof schema !== "object") return result;
  const keys = new Set([
    ...Object.keys(schema.paths ?? {}),
    ...Object.keys(schema.components?.schemas ?? {}),
    ...Object.keys(schema.$defs ?? {}),
    ...Object.keys(schema.definitions ?? {})
  ]);
  if (!keys.size && !schema.openapi && !schema.swagger && !schema.$schema && !schema.type && !schema.$id) return result;
  source.forEach((line, i) => {
    const names: string[] = [];
    for (const m of line.matchAll(/("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*")?/g)) {
      const key: string = JSON.parse(m[1]!);
      if (keys.has(key)) names.push(key);
      else if (m[2] && ["title", "operationId", "$id", "$schema", "openapi"].includes(key))
        names.push(JSON.parse(m[2]));
    }
    if (names.length) result.set(i, [...new Set(names.filter(Boolean))]);
  });
  return result;
}
type GitFile = { kind: V.RepoTreeEntry["kind"]; path: string; oid: string; size: number };
function readBatch(dir: string, batch: GitFile[]) {
  if (!batch.length) return [];
  const bytes = gitBytes(dir, ["cat-file", "--batch"], batch.map((f) => f.oid + "\n").join(""));
  let offset = 0;
  return batch.map((f) => {
    const header = bytes.indexOf(10, offset);
    if (header < 0 || bytes.toString("ascii", offset, header) !== f.oid + " blob " + f.size)
      throw badRequest("Git 对象大小不一致");
    offset = header + f.size + 2;
    const content = bytes.subarray(header + 1, offset - 1);
    if (!content.includes(0)) {
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
      } catch {
        /* binary */
      }
    }
    return null;
  });
}
export function indexRepository(repo: Repository, m: V.RepositoryMirror, dir: string, embed?: EmbeddingAdapter) {
  const sha = m.commitSha!;
  const raw = gitBytes(dir, ["ls-tree", "-rtlz", "--full-tree", sha]).toString("utf8");
  repo.db.prepare("DELETE FROM v30_index_files WHERE spaceId=? AND repoId=?").run(m.spaceId, m.repoId);
  repo.db
    .prepare("DELETE FROM v30_index_chunks WHERE spaceId=? AND kind='code' AND sourceId=?")
    .run(m.spaceId, m.repoId);
  const insert = repo.db.prepare("INSERT INTO v30_index_files VALUES(?,?,?,?,?,?,?,?,?)");
  const documents = new Set<string>();
  function store(f: GitFile, body: string | null) {
    if (body?.trim() && /\.(md|markdown)$/i.test(f.path)) {
      const id = "git:" + m.repoId + "/" + f.path;
      uploadDocument(repo, m.spaceId, id, posix.basename(f.path), body, embed, {
        repoId: m.repoId,
        path: f.path,
        blobSha: f.oid,
        commitSha: sha
      });
      documents.add(id);
    }
    const source = body === null ? [] : lines(body);
    const manifest: V.InterfaceDeclarationEntry[] = [];
    const starts = new Set([0]);
    source.forEach((line, i) => {
      const name = declaration(f.path, line);
      if (name) {
        const r = codeRange(m.repoId, sha, f.path, i + 1);
        manifest.push({ ...r, name, declaration: line.trim().slice(0, 800) });
      }
      if (name || (/\.mdx?$/i.test(f.path) && /^#{1,6}\s/.test(line))) starts.add(i);
    });
    if (body && f.path.endsWith(".json")) {
      for (const [i, names] of jsonDeclarations(body, source)) {
        starts.add(i);
        for (const name of names)
          manifest.push({
            ...codeRange(m.repoId, sha, f.path, i + 1),
            name,
            declaration: source[i]!.trim().slice(0, 800)
          });
      }
    }
    const boundaries = [...starts].sort((a, b) => a - b).concat(source.length);
    const syncedDoc = documents.has("git:" + m.repoId + "/" + f.path);
    for (let j = 1; !syncedDoc && j < boundaries.length; j++) {
      const start = boundaries[j - 1]!,
        end = boundaries[j]!;
      const r = codeRange(m.repoId, sha, f.path, start + 1, end);
      addChunk(repo, m.spaceId, m.repoId, r.anchor, r.citation, source.slice(start, end).join("\n"), 0, embed);
    }
    const parent = posix.dirname(f.path);
    insert.run(
      m.spaceId,
      m.repoId,
      f.path,
      parent === "." ? "" : parent,
      f.kind,
      f.oid,
      body === null ? null : source.length,
      JSON.stringify(manifest),
      body
    );
  }
  let batch: GitFile[] = [],
    size = 0;
  const flush = () => {
    readBatch(dir, batch).forEach((body, i) => store(batch[i]!, body ?? null));
    batch = [];
    size = 0;
  };
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t"),
      path = entry.slice(tab + 1);
    if (!safeGitPath(path)) continue;
    const [mode, , oid, length] = entry.slice(0, tab).split(/\s+/);
    const kind =
      mode === "040000" ? "directory" : mode === "120000" ? "symlink" : mode === "160000" ? "submodule" : "file";
    const f: GitFile = { kind, path, oid: oid!, size: Number(length) };
    if (kind !== "file" || f.size > 1 << 20) {
      store(f, null);
      continue;
    }
    batch.push(f);
    size += f.size;
    if (batch.length >= 128 || size >= 4 << 20) flush();
  }
  flush();
  archiveMissingDocuments(repo, m, documents);
  fitIndex(repo, m.spaceId);
}
export function archiveMissingDocuments(repo: Repository, m: V.RepositoryMirror, current: Set<string>) {
  for (const d of repo.list("documents", m.spaceId)) {
    if (d.source?.repoId !== m.repoId || d.archived || current.has(d.docId)) continue;
    repo.put("documents", m.spaceId, d.docId, { ...d, archived: true });
    repo.db
      .prepare("DELETE FROM v30_index_chunks WHERE spaceId=? AND kind='doc' AND sourceId=?")
      .run(m.spaceId, d.docId);
  }
}

export function uploadDocument(
  repo: Repository,
  space: string,
  docId: string,
  title: string,
  markdown: string,
  embed?: EmbeddingAdapter,
  source?: V.IndexedDocument["source"]
) {
  if (!source && docId.startsWith("git:")) throw badRequest("git: 文档标识由镜像同步维护");
  return repo.atomic(() => {
    const previous = repo.find("documents", space, docId);
    if (source && previous?.source?.blobSha === source.blobSha && !previous.archived) return previous;
    const doc = {
      spaceId: space,
      docId,
      title,
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: now(),
      ...(source ? { source } : {})
    };
    const sections = parseSections(doc, markdown);
    repo.put("documents", space, docId, doc);
    const insert = repo.db.prepare("INSERT INTO v30_document_sections VALUES(?,?,?,?,?)");
    repo.db.prepare("DELETE FROM v30_index_chunks WHERE spaceId=? AND kind='doc' AND sourceId=?").run(space, docId);
    for (const s of sections) {
      insert.run(space, docId, doc.revision, s.sectionId, JSON.stringify(s));
      const paragraphs = s.paragraphs.length ? s.paragraphs : [""];
      paragraphs.forEach((p, i) =>
        addChunk(repo, space, docId, s.anchor, s.citation, (s.title + "\n" + p).trim(), i, embed)
      );
    }
    if (!source) fitIndex(repo, space);
    repo.event(space, null, "document.indexed", docId);
    return doc;
  });
}

export class CentralIndex {
  constructor(
    readonly repo: Repository,
    readonly embed?: EmbeddingAdapter
  ) {}
  private mirrors(s: string, q: Scope) {
    return this.repo
      .list("repo_mirrors", s)
      .filter(
        (m) => m.commitSha && (!q.repoId || m.repoId === q.repoId) && (!q.moduleId || m.moduleIds.includes(q.moduleId))
      )
      .sort((a, b) => a.repoId.localeCompare(b.repoId, "en"));
  }
  tree(space: string, input: Scope) {
    const q = check(treeQuery, input),
      limit = q.limit ?? 100;
    const entries: V.RepoTreeEntry[] = [],
      declarations: V.InterfaceDeclarationEntry[] = [];
    const sql = this.repo.db.prepare(
      "SELECT path,kind,declarations FROM v30_index_files WHERE spaceId=? AND repoId=? AND (path=? OR substr(path,1,length(?))=?) ORDER BY path LIMIT ?"
    );
    let truncated = false;
    for (const m of this.mirrors(space, q)) {
      const path = q.path ?? "",
        prefix = path ? path.replace(/\/$/, "") + "/" : "";
      for (const row of sql.all(space, m.repoId, path, prefix, prefix, limit - entries.length + 1)) {
        if (entries.length >= limit) {
          truncated = true;
          break;
        }
        entries.push({
          repoId: m.repoId,
          commitSha: m.commitSha!,
          path: String(row.path),
          kind: row.kind as V.RepoTreeEntry["kind"]
        });
        const decls: V.InterfaceDeclarationEntry[] = JSON.parse(String(row.declarations));
        if (decls.length > limit - declarations.length) truncated = true;
        declarations.push(...decls.slice(0, limit - declarations.length));
      }
    }
    return { entries, declarations, truncated };
  }
  symbol(space: string, input: typeof textQuery.static): V.SymbolSearchHit[] {
    const q = check(textQuery, input),
      maxLines = q.maxLines ?? 12000,
      maxFiles = q.maxFiles ?? 500,
      limit = q.limit ?? 30;
    const candidates: { text: string; file: string; repo: V.RepositoryMirror; line: number }[] = [];
    let visited = 0,
      bytes = 0;
    // Walk the immutable Git directory tree, never the host filesystem or a collaborator's worktree.
    const children = this.repo.db.prepare(
      "SELECT path,kind FROM v30_index_files WHERE spaceId=? AND repoId=? AND parent=? ORDER BY path"
    );
    const content = this.repo.db.prepare("SELECT body FROM v30_index_files WHERE spaceId=? AND repoId=? AND path=?");
    const full = () => visited >= maxFiles || candidates.length >= maxLines || bytes >= 4 << 20;
    const visit = (m: V.RepositoryMirror, parent: string) => {
      for (const row of children.all(space, m.repoId, parent)) {
        if (full()) break;
        const file = String(row.path);
        if (q.path && file !== q.path && !file.startsWith(q.path + "/") && !q.path.startsWith(file + "/")) continue;
        if (row.kind === "directory") {
          visit(m, file);
          continue;
        }
        if (row.kind !== "file") continue;
        visited++;
        const body = content.get(space, m.repoId, file)?.body;
        if (typeof body !== "string") continue;
        // Scan only the remaining line budget, even for single files with millions of short lines.
        let from = 0,
          line = 0;
        while (from < body.length && candidates.length < maxLines && bytes < 4 << 20) {
          const nl = body.indexOf("\n", from),
            end = nl < 0 ? body.length : nl;
          const text = body.slice(from, end).replace(/\r$/, "");
          candidates.push({ text, file, repo: m, line: ++line });
          bytes += Buffer.byteLength(text) + 1;
          from = end + 1;
        }
      }
    };
    for (const m of this.mirrors(space, q)) if (!full()) visit(m, "");
    if (!candidates.length) return [];
    // Both search backends see exactly the same bounded, ordered input and literal query.
    const rg = spawnSync(
      "rg",
      ["--no-config", "--color", "never", "-F", "-n", "-m", String(limit), "--", q.query, "-"],
      {
        input: candidates.map((c) => c.text + "\n").join(""),
        encoding: "utf8",
        windowsHide: true,
        timeout: 2500,
        maxBuffer: 8 << 20
      }
    );
    const matches =
      !rg.error && (rg.status === 0 || rg.status === 1)
        ? rg.stdout
            .split("\n")
            .filter(Boolean)
            .map((s) => Number(s.slice(0, s.indexOf(":"))) - 1)
        : candidates.flatMap((c, i) => (c.text.includes(q.query) ? [i] : [])).slice(0, limit);
    return matches.map((i) => {
      const c = candidates[i]!;
      const start = Math.max(0, c.text.indexOf(q.query) - 160);
      return {
        ...codeRange(c.repo.repoId, c.repo.commitSha!, c.file, c.line),
        snippet: c.text.slice(start, start + 1000)
      };
    });
  }
  semantic(space: string, input: typeof semanticQuery.static) {
    const q = check(semanticQuery, input);
    const ids = this.mirrors(space, q).map((m) => m.repoId);
    const sql = this.repo.db
      .prepare(`SELECT c.citation,c.anchor,c.body,c.embedding,c.externalEmbedding FROM v30_index_chunks c
      LEFT JOIN v30_documents d ON c.kind='doc' AND d.scope=c.spaceId AND d.id=c.sourceId
      WHERE c.spaceId=:space AND (:docId IS NULL OR (c.kind='doc' AND c.sourceId=:docId))
      AND (:scoped=0 OR (CASE c.kind WHEN 'doc' THEN json_extract(d.data,'$.source.repoId') ELSE c.sourceId END) IN (SELECT value FROM json_each(:repos)))
      AND (:path='' OR (CASE c.kind WHEN 'doc' THEN json_extract(d.data,'$.source.path') ELSE json_extract(c.anchor,'$.path') END)=:path
        OR instr((CASE c.kind WHEN 'doc' THEN json_extract(d.data,'$.source.path') ELSE json_extract(c.anchor,'$.path') END),:path || '/')=1)
      ORDER BY c.citation,c.part`);
    const args = {
      space,
      docId: q.docId ?? null,
      scoped: Number(!!(q.repoId || q.moduleId || q.path)),
      repos: JSON.stringify(ids),
      path: q.path ?? ""
    };
    const model = this.repo.db.prepare("SELECT df,chunkCount FROM v30_index_models WHERE spaceId=?").get(space);
    if (!model) return [];
    const query = this.embed
      ? externalVector(this.embed, q.query)
      : weighted(frequencies(q.query), JSON.parse(String(model.df)), Number(model.chunkCount));
    const dimensions = Object.keys(query).map(Number);
    const hits: V.SemanticSearchHit[] = [];
    for (const row of sql.iterate(args)) {
      const v = this.embed
        ? row.externalEmbedding
          ? JSON.parse(String(row.externalEmbedding))
          : externalVector(this.embed, String(row.body))
        : JSON.parse(String(row.embedding));
      const score = dimensions.reduce((n, k) => n + query[k]! * (v[k] ?? 0), 0);
      if (score > 0)
        hits.push({
          score,
          citation: String(row.citation),
          anchor: JSON.parse(String(row.anchor)),
          snippet: String(row.body).slice(0, 1400)
        });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, q.limit ?? 12);
  }
}
