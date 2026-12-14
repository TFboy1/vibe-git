import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { v30 as V } from "@vibe-git/protocol";
import { git, gitBytes, validBranch, validRemote } from "./git.js";
import { Type as T } from "@sinclair/typebox";
import { type Repository } from "./repository.js";

function moduleFile(id: string) {
  // Keep simple module names readable and encode anything unsafe as a single distinct Git path component.
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(id) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id)
    ? id
    : "~" + Buffer.from(id).toString("base64url");
}
function render(repo: Repository, space: string) {
  const files = new Map<string, string>();
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const c of repo
    .list("clauses", space)
    .filter((x) => x.status === "ACTIVE")
    .sort((a, b) => cmp(a.clauseId, b.clauseId))) {
    const path = "docs/spec/" + moduleFile(c.moduleId) + ".md";
    files.set(
      path,
      (files.get(path) ?? "") +
        "<!-- clause: " +
        c.clauseId.replaceAll("-->", "--&gt;") +
        " | rev: " +
        c.revision +
        " | adr: " +
        c.lastDecisionId +
        " -->\n## " +
        c.title +
        "\n\n" +
        c.canonicalText +
        "\n\n"
    );
  }
  for (const adr of repo.list("ledger", space)) {
    const headings = [
      "# " + adr.id + " · " + adr.title,
      "## 决议",
      adr.decision,
      "## 背景",
      adr.context,
      "## 理由",
      adr.rationale,
      "## 完整决议记录",
      "~~~json\n" + JSON.stringify(adr, null, 2) + "\n~~~"
    ];
    files.set("docs/decisions/" + adr.id + ".md", headings.join("\n\n") + "\n");
  }
  return files;
}
export const exportInput = V.object({ remote: V.str, branch: T.Optional(V.str), autoExport: T.Boolean() });
export class GitExporter {
  private jobs = new Map<string, Promise<V.GitExportResult>>();
  constructor(private repo: Repository) {}
  config(space: string) {
    return this.repo.find("git_exports", space, space);
  }
  configure(spaceId: string, input: typeof exportInput.static) {
    return this.repo.put("git_exports", spaceId, spaceId, {
      spaceId, remote: validRemote(input.remote, this.repo.dataDir),
      branch: validBranch(input.branch ?? "docs/vibe-git-spec"), autoExport: input.autoExport
    });
  }
  async afterFreeze<T extends object>(space: string, result: T, frozen: boolean) {
    if (!frozen || !this.config(space)?.autoExport) return result;
    try {
      return { ...result, gitExport: await this.run(space) };
    } catch {
      return { ...result, gitExportError: "Run 已冻结，Git 导出失败，请在知识与导出面板重试" };
    }
  }
  run(space: string) {
    // Queue even when another freeze is exporting; take the authoritative snapshot when our turn starts.
    const next = (this.jobs.get(space) ?? Promise.resolve()).catch(() => {}).then(() => this.export(space));
    this.jobs.set(space, next);
    return next.finally(() => {
      if (this.jobs.get(space) === next) this.jobs.delete(space);
    });
  }
  private async export(space: string): Promise<V.GitExportResult> {
    const cfg = this.repo.get("git_exports", space, space),
      remote = validRemote(cfg.remote, this.repo.dataDir);
    const ref = "refs/heads/" + cfg.branch;
    const files = render(this.repo, space),
      names = [...files.keys()].sort();
    const dir = mkdtempSync(join(this.repo.dataDir, ".git-export-"));
    try {
      // Git plumbing writes blobs without checking out remote paths, running filters, or following symlinks.
      await git(dir, ["init", "--bare"]);
      const refs = await git(dir, ["ls-remote", "--", remote, ref, "HEAD"]);
      const targets = new Map(
        refs
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [sha, name] = line.split("\t");
            return [name!, sha!] as const;
          })
      );
      const target = targets.get(ref),
        base = target ?? targets.get("HEAD");
      if (base) {
        await git(dir, ["fetch", "--no-tags", "--depth=1", "--", remote, target ? ref : "HEAD"]);
        // Use the fetched ref as parent, including when a simultaneous export updated the target.
      }
      const parent = base ? await git(dir, ["rev-parse", "FETCH_HEAD"]) : undefined;
      if (parent) gitBytes(dir, ["read-tree", parent]);
      const changes: string[] = [];
      if (parent) {
        const old = gitBytes(dir, ["ls-tree", "-rz", parent, "--", "docs/spec"]).toString("utf8");
        for (const item of old.split("\0")) {
          const [meta, name] = item.split("\t");
          if (!name || files.has(name) || !/^docs\/spec\/[^/]+\.md$/.test(name) || !meta!.startsWith("100644 blob "))
            continue;
          if (
            gitBytes(dir, ["cat-file", "blob", meta!.split(" ")[2]!])
              .subarray(0, 13)
              .toString() === "<!-- clause: "
          )
            changes.push("0 " + "0".repeat(parent.length) + "\t" + name);
        }
      }
      for (const name of names) {
        const oid = gitBytes(dir, ["hash-object", "-w", "--stdin"], files.get(name)!).toString().trim();
        changes.push("100644 " + oid + "\t" + name);
      }
      if (changes.length) gitBytes(dir, ["update-index", "-z", "--index-info"], changes.join("\0") + "\0");
      const tree = await git(dir, ["write-tree"]);
      const unchanged = parent && tree === (await git(dir, ["rev-parse", parent + "^{tree}"]));
      const commitSha = unchanged
        ? parent
        : await git(
            dir,
            [
              "commit-tree",
              tree,
              ...(parent ? ["-p", parent] : []),
              "-m",
              "Export Vibe-Git specifications and decisions"
            ],
            {
              GIT_AUTHOR_NAME: "Vibe-Git",
              GIT_AUTHOR_EMAIL: "export@vibe-git.local",
              GIT_COMMITTER_NAME: "Vibe-Git",
              GIT_COMMITTER_EMAIL: "export@vibe-git.local"
            }
          );
      if (commitSha !== target) await git(dir, ["push", "--", remote, commitSha + ":" + ref]);
      return { branch: cfg.branch, commitSha, changed: commitSha !== target, files: names };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
