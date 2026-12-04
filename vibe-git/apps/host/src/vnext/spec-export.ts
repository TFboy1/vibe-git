import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { VNextADR, VNextClause } from "@vibe-git/protocol";
import { git } from "./mirrors.js";

export const specBranch = "refs/heads/docs/vibe-git-spec";
function filename(value: string) {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}

export async function exportSpec(db: DatabaseSync, directory: string) {
  // Capture both views synchronously before any asynchronous Git operation.
  const clauses = db
    .prepare("SELECT data FROM vnext_clauses ORDER BY clause_id")
    .all()
    .map((r) => JSON.parse(String(r.data)) as VNextClause);
  const decisions = db
    .prepare("SELECT data FROM vnext_ledger ORDER BY id")
    .all()
    .map((r) => JSON.parse(String(r.data)) as VNextADR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await git(directory, ["init", "--bare", "--quiet"]);
  const previous = (await git(directory, ["for-each-ref", "--format=%(objectname)", specBranch])).trim();
  if (!decisions.length) return { branch: specBranch, commit: previous || null, changed: false };
  const temporary = await mkdtemp(join(tmpdir(), "vibe-spec-"));
  try {
    const work = join(temporary, "tree");
    const specs = join(work, "docs", "spec"),
      adrs = join(work, "docs", "decisions");
    await mkdir(specs, { recursive: true });
    await mkdir(adrs, { recursive: true });
    const groups = new Map<string, VNextClause[]>();
    for (const c of clauses) {
      const group = groups.get(c.domain) ?? [];
      group.push(c);
      groups.set(c.domain, group);
    }
    for (const [domain, values] of groups) {
      const sections = values.map(
        (c) =>
          `<!-- clause: ${c.clauseId} | rev: ${c.revision} | adr: ${c.lastDecisionId} -->\n## ${c.clauseId}\n\n${c.canonicalText}\n`
      );
      await writeFile(join(specs, filename(domain) + ".md"), sections.join("\n"));
    }
    for (const d of decisions) {
      const lines = [
        "# " + d.id,
        "",
        d.decision,
        "",
        "## 依据",
        "",
        d.rationale,
        "",
        "## 记录",
        "",
        "```json",
        JSON.stringify(d, null, 2),
        "```",
        ""
      ];
      await writeFile(join(adrs, filename(d.id) + ".md"), lines.join("\n"));
    }
    const env = {
      GIT_DIR: directory,
      GIT_INDEX_FILE: join(temporary, "index"),
      GIT_WORK_TREE: work,
      GIT_AUTHOR_NAME: "Vibe-Git",
      GIT_AUTHOR_EMAIL: "spec@localhost",
      GIT_COMMITTER_NAME: "Vibe-Git",
      GIT_COMMITTER_EMAIL: "spec@localhost"
    };
    await git(work, ["add", "--force", "--all", "--", "docs"], env);
    const tree = (await git(work, ["write-tree"], env)).trim();
    if (previous && tree === (await git(directory, ["rev-parse", previous + "^{tree}"])).trim())
      return { branch: specBranch, commit: previous, changed: false };
    const commit = (
      await git(
        work,
        ["commit-tree", tree, ...(previous ? ["-p", previous] : []), "-m", "Export signed Vibe-Git specification"],
        env
      )
    ).trim();
    await git(directory, ["update-ref", specBranch, commit, previous || "0".repeat(commit.length)]);
    return { branch: specBranch, commit, changed: true };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
