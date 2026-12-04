import { createHash } from "node:crypto";
import MarkdownIt from "markdown-it";
import ts from "typescript";

export interface FactHit {
  anchor: string;
  source: string;
  text: string;
}
export interface FactChunk extends FactHit {
  label: string;
}
const markdown = new MarkdownIt();
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

export function documentChunks(id: string, revision: number, title: string, body: string): FactChunk[] {
  const lines = body.split(/\r?\n/);
  const tokens = markdown.parse(body, {});
  const headings: Array<{ start: number; key: string; title: string }> = [];
  const parents: string[] = [];
  const seen = new Map<string, number>();
  for (const [i, token] of tokens.entries()) {
    if (token.type !== "heading_open" || !token.map) continue;
    const level = Number(token.tag.slice(1));
    const name = tokens[i + 1]?.content || title;
    parents.length = level - 1;
    parents.push(name);
    const path = JSON.stringify(parents);
    const n = seen.get(path) ?? 0;
    seen.set(path, n + 1);
    headings.push({ start: token.map[0], key: digest(path + "#" + n), title: name });
  }
  if (!headings.length || headings[0]!.start > 0) headings.unshift({ start: 0, key: "intro", title });
  const blocks = tokens.flatMap((token) => token.level === 0 && token.map ? [token.map] : []);
  let blockIndex = 0;
  return headings.flatMap((section, i) => {
    const result: FactChunk[] = [];
    const end = headings[i + 1]?.start ?? lines.length;
    // Use top-level block boundaries so a long table, paragraph or code fence remains a single piece of evidence.
    const starts = [section.start];
    while (blockIndex < blocks.length && blocks[blockIndex]![0] < end) {
      const [line, blockEnd] = blocks[blockIndex++]!;
      const start = starts[starts.length - 1]!;
      if (line > start && blockEnd - start > 48) starts.push(line);
    }
    for (const [part, start] of starts.entries()) {
      const text = lines.slice(start, starts[part + 1] ?? end).join("\n");
      if (!text.trim()) continue;
      result.push({
        anchor: `doc:${id}@${revision}#${section.key}${start === section.start ? "" : "." + (start - section.start)}`,
        source: id,
        label: title + " " + section.title,
        text
      });
    }
    return result;
  });
}

export function codeChunks(repo: string, sha: string, path: string, body: string): FactChunk[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const boundaries = new Map<number, string>([[0, path]]);
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    const file = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement) || statement.kind === ts.SyntaxKind.EmptyStatement) continue;
      const name =
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)
          ? statement.name?.getText(file)
          : undefined;
      const offset = file.getLineAndCharacterOfPosition(statement.getStart(file)).line;
      boundaries.set(offset, name ?? lines[offset]?.trim().slice(0, 180) ?? path);
    }
  }
  const starts = [...boundaries].sort(([a], [b]) => a - b);
  return starts.flatMap(([offset, label], i) => {
    const result: FactChunk[] = [];
    const end = starts[i + 1]?.[0] ?? lines.length;
    for (let line = offset; line < end; line += 48) {
      const last = Math.min(line + 48, end);
      const text = lines.slice(line, last).join("\n");
      if (text.trim())
        result.push({
          anchor: `${repo}@${sha}:${path}:L${line + 1}-L${last}`,
          source: repo,
          text,
          label: path + " " + label
        });
    }
    return result;
  });
}

// Identifier pieces and CJK bigrams share a vocabulary between questions, docs and code.
export function terms(text: string): string[] {
  const words =
    text
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? [];
  return words.flatMap((word) =>
    /^\p{Script=Han}+$/u.test(word) && word.length > 1
      ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
      : [word]
  );
}
