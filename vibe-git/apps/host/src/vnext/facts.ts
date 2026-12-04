import type { DatabaseSync } from "node:sqlite";
import { badRequest, forbidden, revisionConflict } from "../domain/errors.js";
import { transaction } from "../db/database.js";
import { documentChunks, terms, type FactChunk, type FactHit } from "./fact-chunks.js";
export type { FactHit } from "./fact-chunks.js";

interface Source {
  revision: string;
  owner: string;
  title: string;
}
type Vector = number[];
function norm(v: Vector): number {
  return Math.sqrt(v.reduce((s, x) => s + x * x, 0));
}
function publicHit(r: FactHit): FactHit {
  return { anchor: r.anchor, source: r.source, text: r.text };
}

function embeddingConfig() {
  const base = process.env.VIBE_GIT_LOCAL_EMBEDDINGS;
  if (!base) return null;
  const url = new URL(base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("向量服务必须使用同机环回地址");
  return { url: url.href.replace(/\/$/, "") + "/embeddings", model: process.env.VIBE_GIT_EMBED_MODEL || "local" };
}
async function embed(texts: string[], config: NonNullable<ReturnType<typeof embeddingConfig>>): Promise<Vector[]> {
  const response = await fetch(config.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: config.model, input: texts })
  });
  if (!response.ok) throw new Error("本地向量服务请求失败");
  const { data } = (await response.json()) as { data: { index: number; embedding: number[] }[] };
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("向量服务返回条数错误");
  const sorted = data.sort((a, b) => a.index - b.index);
  const dim = sorted[0]?.embedding?.length;
  if (
    !dim ||
    dim > 8192 ||
    sorted.some(
      (r, i) =>
        r.index !== i ||
        !Array.isArray(r.embedding) ||
        r.embedding.length !== dim ||
        !r.embedding.every(Number.isFinite)
    )
  )
    throw new Error("向量服务输出无效");
  return sorted.map((r) => {
    const n = norm(r.embedding) || 1;
    return r.embedding.map((v) => v / n);
  });
}

export class FactIndex {
  constructor(
    readonly db: DatabaseSync,
    readonly dataDir: string
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vnext_fact_sources (source TEXT PRIMARY KEY, revision TEXT NOT NULL, owner TEXT NOT NULL, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vnext_facts (anchor TEXT PRIMARY KEY, source TEXT NOT NULL, revision TEXT NOT NULL, label TEXT NOT NULL, text TEXT NOT NULL, model TEXT, vector BLOB);
      CREATE INDEX IF NOT EXISTS vnext_facts_head ON vnext_facts(source,revision);
      CREATE VIRTUAL TABLE IF NOT EXISTS vnext_fact_terms USING fts5(anchor UNINDEXED, label, body);
      CREATE VIEW IF NOT EXISTS vnext_current_facts AS SELECT f.* FROM vnext_fact_terms t JOIN vnext_facts f ON f.anchor=t.anchor;
    `);
  }
  head(source: string): Source | undefined {
    return this.db
      .prepare("SELECT revision,owner,title FROM vnext_fact_sources WHERE source=?")
      .get(source) as unknown as Source | undefined;
  }
  resolve(anchor: string): FactHit | undefined {
    return this.db.prepare("SELECT anchor,source,text FROM vnext_facts WHERE anchor=?").get(anchor) as unknown as
      | FactHit
      | undefined;
  }
  async replace(
    source: string,
    revision: string,
    expected: string | undefined,
    owner: string,
    title: string,
    rows: FactChunk[]
  ) {
    const config = embeddingConfig();
    const vectors: Vector[] = [];
    if (config)
      for (let i = 0; i < rows.length; i += 32)
        vectors.push(
          ...(await embed(
            rows.slice(i, i + 32).map((r) => r.label + "\n" + r.text.slice(0, 12000)),
            config
          ))
        );
    transaction(this.db, () => {
      if (this.head(source)?.revision !== expected) throw revisionConflict("事实源已更新，请重新同步");
      const insert = this.db.prepare(
        "INSERT INTO vnext_facts(anchor,source,revision,label,text,model,vector) VALUES(?,?,?,?,?,?,?) ON CONFLICT(anchor) DO UPDATE SET model=excluded.model,vector=excluded.vector"
      );
      const tokenize = this.db.prepare("INSERT INTO vnext_fact_terms(anchor,label,body) VALUES(?,?,?)");
      // Keep immutable facts addressable by old signatures; only the latest source revision is searchable.
      this.db
        .prepare(
          "DELETE FROM vnext_fact_terms WHERE anchor IN (SELECT anchor FROM vnext_facts WHERE source=? AND revision=?)"
        )
        .run(source, expected ?? "");
      for (const [i, r] of rows.entries()) {
        const vector = vectors[i];
        insert.run(
          r.anchor,
          source,
          revision,
          r.label,
          r.text,
          config ? config.url + "#" + config.model : null,
          vector ? Buffer.from(Float32Array.from(vector).buffer) : null
        );
        tokenize.run(r.anchor, terms(r.label).join(" "), terms(r.text).join(" "));
      }
      this.db
        .prepare(
          "INSERT INTO vnext_fact_sources VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET revision=excluded.revision,title=excluded.title"
        )
        .run(source, revision, owner, title);
    });
  }
  async document(member: string, id: string, title: string, markdown: string, expectedRevision?: string) {
    if (
      typeof id !== "string" ||
      !/^[\w.-]{1,80}$/.test(id) ||
      typeof title !== "string" ||
      !title.trim() ||
      title.length > 240 ||
      typeof markdown !== "string" ||
      !markdown.trim() ||
      Buffer.byteLength(markdown) > 256 * 1024
    )
      throw badRequest("请输入文档标识、标题和 256 KiB 以内的 Markdown");
    const source = "doc:" + id;
    const previous = this.head(source);
    if (previous && previous.owner !== member) throw forbidden("仅文档作者可更新");
    if (expectedRevision !== undefined && String(previous?.revision ?? "") !== String(expectedRevision))
      throw revisionConflict("文档版本已变化");
    const revision = Number(previous?.revision ?? 0) + 1;
    const rows = documentChunks(id, revision, title, markdown).map((r) => ({ ...r, source }));
    await this.replace(source, String(revision), previous?.revision, member, title, rows);
    return { indexed: rows.length, revision };
  }
  search(query: string, limit = 8): FactHit[] {
    const words = [...new Set(terms(query.slice(0, 4000)))].slice(0, 48);
    if (!words.length) return [];
    const expression = words.map((w) => '"' + w + '"').join(" OR ");
    return this.db
      .prepare(
        `SELECT f.anchor,f.source,f.text FROM vnext_fact_terms t JOIN vnext_facts f ON f.anchor=t.anchor
      WHERE vnext_fact_terms MATCH ? ORDER BY bm25(vnext_fact_terms,0,4,1), f.anchor LIMIT ?`
      )
      .all(expression, Math.max(1, Math.min(40, limit))) as unknown as FactHit[];
  }
  async searchSemantic(query: string, limit = 8): Promise<FactHit[]> {
    const lexical = this.search(query, limit * 2);
    const config = embeddingConfig();
    if (!config || !query.trim()) return lexical.slice(0, limit);
    const [needle] = await embed([query.slice(0, 4000)], config);
    if (!needle) return lexical.slice(0, limit);
    const best: Array<{ anchor: string; score: number }> = [];
    for (const r of this.db
      .prepare(`SELECT anchor,vector FROM vnext_current_facts WHERE model=?`)
      .iterate(config.url + "#" + config.model)) {
      const bytes = r.vector as Uint8Array;
      if (bytes.byteLength !== needle.length * 4) continue;
      const vector = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const score = needle.reduce((sum, v, i) => sum + v * vector.getFloat32(i * 4, true), 0);
      if (best.length >= limit * 2 && score <= best.at(-1)!.score) continue;
      best.push({ anchor: String(r.anchor), score });
      best.sort((a, b) => b.score - a.score);
      if (best.length > limit * 2) best.pop();
    }
    const ranking = new Map<string, number>();
    for (const list of [lexical, best])
      list.forEach((r, i) => ranking.set(r.anchor, (ranking.get(r.anchor) ?? 0) + 1 / (60 + i + 1)));
    return [...ranking]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([anchor]) => publicHit(this.resolve(anchor)!));
  }
}
