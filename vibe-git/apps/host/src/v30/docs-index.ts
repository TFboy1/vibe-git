import { existsSync } from "node:fs";
import { join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { v30 as V } from "@vibe-git/protocol";
import { badRequest } from "../domain/errors.js";
import { gitBytes, lines, mirrorPath, safeGitPath } from "./git.js";
import type { Repository } from "./repository.js";

export function parseSections(doc: V.IndexedDocument, markdown: string): V.DocumentSection[] {
  const ast = fromMarkdown(markdown);
  const result: V.DocumentSection[] = [],
    stack: { depth: number; id: string }[] = [];
  const counts = new Map<string, number>();
  let current: V.DocumentSection | undefined;
  function section(sectionId: string, parentSectionId: string | null, title: string, depth: number) {
    const { docId, revision } = doc;
    const s: V.DocumentSection = {
      docId,
      revision,
      sectionId,
      parentSectionId,
      title,
      depth,
      paragraphs: [],
      anchor: { kind: "doc", docId, revision, sectionId },
      citation: docId + "@" + revision + "#" + sectionId
    };
    result.push(s);
    return s;
  }
  for (const node of ast.children) {
    const source = markdown.slice(node.position!.start.offset, node.position!.end.offset);
    if (node.type === "heading") {
      while (stack.length && stack.at(-1)!.depth >= node.depth) stack.pop();
      const parent = stack.at(-1)?.id ?? "";
      const n = (counts.get(parent) ?? 0) + 1;
      counts.set(parent, n);
      const id = parent ? parent + "." + n : "sec" + n;
      const title = source
        .replace(/^ {0,3}#{1,6}(?:\s+|$)/, "")
        .replace(/\n {0,3}(?:=+|-+)\s*$/, "")
        .replace(/\s+#+\s*$/, "")
        .trim();
      current = section(id, parent || null, title || doc.title, node.depth);
      stack.push({ depth: node.depth, id });
    } else {
      current ??= section("sec0", null, doc.title, 0);
      current.paragraphs.push(source);
    }
  }
  if (!result.length) throw badRequest("文档没有可索引的章节或段落");
  return result;
}

export function sections(repo: Repository, space: string, docId: string, revision?: number): V.DocumentSection[] {
  const doc = repo.get("documents", space, docId);
  return repo.db
    .prepare("SELECT data FROM v30_document_sections WHERE spaceId=? AND docId=? AND revision=? ORDER BY rowid")
    .all(space, docId, revision ?? doc.revision)
    .map((r) => JSON.parse(String(r.data)));
}
export function validateFactAnchor(
  repo: Repository,
  spaceId: string,
  anchor: V.FactAnchor,
  runId?: string
): V.FactAnchorValidationResult {
  let reason: string | undefined;
  switch (anchor.kind) {
    case "doc": {
      const exists = repo.db
        .prepare(`SELECT 1 FROM v30_document_sections s JOIN v30_documents d ON d.scope=s.spaceId AND d.id=s.docId
          WHERE s.spaceId=? AND s.docId=? AND s.revision=? AND s.sectionId=? AND s.revision<=CAST(json_extract(d.data,'$.revision') AS INTEGER)`)
        .get(spaceId, anchor.docId, anchor.revision, anchor.sectionId);
      if (!exists) reason = "DOCUMENT_SECTION_NOT_FOUND";
      break;
    }
    case "clause": {
      const c = repo.find("clauses", spaceId, anchor.clauseId);
      if (!c || anchor.revision < 1 || c.revision < anchor.revision) reason = "CLAUSE_REVISION_NOT_FOUND";
      break;
    }
    case "grill": {
      const exists = repo.db
        .prepare(
          "SELECT 1 FROM v30_grill_trees g JOIN v30_runs r ON r.id=g.scope, json_each(g.data,'$.nodes') n " +
            "WHERE r.scope=? AND (? IS NULL OR r.id=?) AND json_extract(g.data,'$.id')=? AND json_extract(n.value,'$.id')=?"
        )
        .get(spaceId, runId ?? null, runId ?? null, anchor.grillTreeId, anchor.nodeId);
      if (!exists) reason = "GRILL_NODE_NOT_FOUND";
      break;
    }
    case "code": {
      const m = repo.find("repo_mirrors", spaceId, anchor.repoId);
      if (!m?.commitSha) {
        reason = "MIRROR_NOT_FOUND";
        break;
      }
      if (!safeGitPath(anchor.path)) {
        reason = "UNSAFE_PATH";
        break;
      }
      const path = mirrorPath(repo.dataDir, spaceId, m.repoId);
      if (!existsSync(join(path, "HEAD"))) {
        reason = "MIRROR_NOT_FOUND";
        break;
      }
      let sha = anchor.commitSha.toLowerCase();
      if (!/^[a-f0-9]{7,64}$/.test(sha)) {
        reason = "INVALID_COMMIT";
        break;
      }
      if (sha.length !== m.commitSha.length) {
        try {
          const resolved = gitBytes(path, ["rev-parse", "--verify", sha + "^{commit}"])
            .toString("ascii")
            .trim();
          if (!resolved.startsWith(sha)) {
            reason = "INVALID_COMMIT";
            break;
          }
          sha = resolved;
        } catch {
          reason = "INVALID_COMMIT";
          break;
        }
      }
      let lineCount: number | undefined;
      if (sha === m.commitSha) {
        const file = repo.db
          .prepare("SELECT kind,lineCount FROM v30_index_files WHERE spaceId=? AND repoId=? AND path=?")
          .get(spaceId, m.repoId, anchor.path);
        if (file?.kind !== "file") {
          reason = "FILE_NOT_FOUND";
          break;
        }
        if (typeof file.lineCount === "number") lineCount = file.lineCount;
      }
      if (lineCount === undefined) {
        try {
          if (
            sha !== m.commitSha &&
            !gitBytes(path, [
              "for-each-ref",
              "--count=1",
              "--format=%(refname)",
              "--contains=" + sha,
              "refs/v30/baselines"
            ]).length
          ) {
            reason = "COMMIT_NOT_IN_BASELINE";
            break;
          }
          const entry = gitBytes(path, ["ls-tree", "-z", sha, "--", anchor.path]).toString("utf8");
          const match = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry);
          if (!match) {
            reason = "FILE_NOT_FOUND";
            break;
          }
          const bytes = gitBytes(path, ["cat-file", "blob", match[1]!]);
          if (bytes.includes(0)) {
            reason = "NOT_TEXT";
            break;
          }
          lineCount = lines(new TextDecoder("utf8", { fatal: true }).decode(bytes)).length;
        } catch {
          reason = "COMMIT_OR_TEXT_UNAVAILABLE";
          break;
        }
      }
      if (anchor.startLine < 1 || anchor.endLine < anchor.startLine || anchor.endLine > lineCount)
        reason = "LINE_RANGE";
      break;
    }
  }
  return reason ? { valid: false, anchor, reason } : { valid: true, anchor };
}
export function requireAnchor(repo: Repository, run: V.Run, anchor: V.FactAnchor) {
  const result = validateFactAnchor(repo, run.spaceId, anchor, run.id);
  if (!result.valid) throw badRequest("事实锚点无效：" + result.reason, result);
}
