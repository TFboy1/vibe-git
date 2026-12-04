import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, mkdir } from "node:fs/promises";
import { isAbsolute, join, matchesGlob } from "node:path";
import { codeChunks, type FactChunk } from "./fact-chunks.js";
import type { FactIndex } from "./facts.js";
import { badRequest } from "../domain/errors.js";

const run = promisify(execFile);
export interface Mirror {
  id: string;
  url: string;
  branch: string;
  include?: string[];
}
export async function mirrorConfig(): Promise<Mirror[]> {
  const file = process.env.VIBE_GIT_MIRRORS_FILE;
  if (!file) return [];
  const entries: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(entries) || entries.length > 64) throw new Error("镜像配置应为最多 64 个仓库的数组");
  const ids = new Set<string>();
  for (const m of entries) {
    if (
      !m ||
      typeof m.id !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(m.id) ||
      ids.has(m.id) ||
      typeof m.url !== "string" ||
      !(isAbsolute(m.url) || /^https:\/\//.test(m.url) || /^ssh:\/\//.test(m.url)) ||
      typeof m.branch !== "string" ||
      !/^[\w][\w./-]{0,150}$/.test(m.branch) ||
      m.branch.includes("..") ||
      (m.include !== undefined &&
        (!Array.isArray(m.include) || !m.include.every((v: unknown) => typeof v === "string" && v.length <= 512)))
    )
      throw new Error("镜像配置包含无效地址、分支、路径规则或重复名称");
    ids.add(m.id);
  }
  return entries;
}
export async function git(
  dir: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  maxBuffer = 8 * 1024 * 1024
): Promise<string> {
  try {
    const { stdout } = await run("git", ["-c", "core.hooksPath=.vibe-git-no-hooks", "-C", dir, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120000,
      maxBuffer,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:https:ssh", ...env }
    });
    return stdout;
  } catch {
    throw new Error("Git 操作失败，请检查配置的仓库、分支、读取权限或容量限制");
  }
}
const textFile =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|sh|c|cpp|h|cs|proto|graphql|vue|sql|md|mdx|txt|toml|ya?ml|json)$/i;
const excluded =
  /(?:^|\/)(?:\.git|\.env(?:\..*)?|node_modules|dist|vendor|build|target|coverage|\.ssh|secrets?)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)|\.min\.[jt]s$/i;
export class MirrorService {
  private readonly syncing = new Map<string, Promise<{ id: string; revision: string; indexed: number }>>();
  constructor(readonly facts: FactIndex) {}
  sync(m: Mirror) {
    let work = this.syncing.get(m.id);
    if (!work) {
      work = this.index(m).finally(() => this.syncing.delete(m.id));
      this.syncing.set(m.id, work);
    }
    return work;
  }
  private async index(m: Mirror) {
    const dir = join(this.facts.dataDir, "mirrors", m.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await git(dir, ["init", "--bare", "--quiet"]);
    await git(dir, ["check-ref-format", "refs/heads/" + m.branch]);
    await git(dir, [
      "fetch",
      "--no-tags",
      "--depth=1",
      "--no-recurse-submodules",
      m.url,
      "+refs/heads/" + m.branch + ":refs/heads/baseline"
    ]);
    const revision = (await git(dir, ["rev-parse", "refs/heads/baseline^{commit}"])).trim();
    const previous = this.facts.head(m.id);
    const configStamp = JSON.stringify([
      m.branch,
      m.include ?? null,
      process.env.VIBE_GIT_LOCAL_EMBEDDINGS ?? null,
      process.env.VIBE_GIT_EMBED_MODEL ?? null,
      1
    ]);
    this.facts.db.exec(
      "CREATE TABLE IF NOT EXISTS vnext_mirror_cache(source TEXT PRIMARY KEY,revision TEXT,stamp TEXT,indexed INTEGER)"
    );
    const cached = this.facts.db
      .prepare("SELECT indexed FROM vnext_mirror_cache WHERE source=? AND revision=? AND stamp=?")
      .get(m.id, revision, configStamp);
    if (previous?.revision === revision && cached) return { id: m.id, revision, indexed: Number(cached.indexed) };
    const entries = (await git(dir, ["ls-tree", "-r", "-l", "-z", revision])).split("\0");
    const rows: FactChunk[] = [];
    let indexedBytes = 0;
    const selected: Array<{ path: string; blob: string }> = [];
    // Read immutable Git blobs directly. Symlinks and gitlinks never enter the index.
    for (const entry of entries) {
      const match = /^(100(?:644|755)) blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const [, , blob, bytes, path] = match;
      if (
        !path ||
        !blob ||
        !textFile.test(path) ||
        excluded.test(path) ||
        Number(bytes) > 256 * 1024 ||
        (m.include && !m.include.some((glob) => matchesGlob(path, glob)))
      )
        continue;
      indexedBytes += Number(bytes);
      if (indexedBytes > 32 * 1024 * 1024 || selected.length >= 10000)
        throw badRequest("镜像超出单仓索引上限，请收窄 include 范围");
      selected.push({ path, blob });
    }
    if (selected.length) {
      const output = await new Promise<Buffer>((resolve, reject) => {
        const child = execFile(
          "git",
          ["-C", dir, "cat-file", "--batch"],
          { encoding: "buffer", windowsHide: true, timeout: 120000, maxBuffer: 36 * 1024 * 1024 },
          (error, stdout) => (error ? reject(new Error("读取镜像对象失败")) : resolve(stdout))
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(selected.map((f) => f.blob).join("\n") + "\n");
      });
      let offset = 0;
      for (const file of selected) {
        const newline = output.indexOf(10, offset);
        const [oid, kind, length] = output.toString("ascii", offset, newline).split(" ");
        const next = newline + 1 + Number(length);
        if (
          newline < offset ||
          oid !== file.blob ||
          kind !== "blob" ||
          !Number.isSafeInteger(next) ||
          output[next] !== 10
        )
          throw new Error("镜像对象格式错误");
        const body = output.toString("utf8", newline + 1, next);
        offset = next + 1;
        if (body.includes("\0") || body.includes("\uFFFD")) continue;
        rows.push(...codeChunks(m.id, revision, file.path, body));
        if (rows.length > 50000) throw badRequest("镜像超出单仓索引上限，请收窄 include 范围");
      }
    }
    await this.facts.replace(m.id, revision, previous?.revision, "mirror", m.branch, rows);
    this.facts.db
      .prepare("INSERT OR REPLACE INTO vnext_mirror_cache VALUES(?,?,?,?)")
      .run(m.id, revision, configStamp, rows.length);
    return { id: m.id, revision, indexed: rows.length };
  }
}
