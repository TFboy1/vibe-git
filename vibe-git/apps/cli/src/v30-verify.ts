import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";
import { v30 as V } from "@vibe-git/protocol";

const exec = promisify(execFile);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout;
}
export async function head(cwd: string) {
  return (await git(cwd, "rev-parse", "--verify", "HEAD^{commit}")).trim();
}

// JSON argv preserves every byte. The short form accepts shell-style quoting but invokes no shell.
export function argv(command: string): string[] {
  if (command.trimStart().startsWith("[")) {
    const args: unknown = JSON.parse(command);
    if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === "string") || !args[0])
      throw Error("无效命令参数数组");
    return args;
  }
  const args: string[] = [];
  let quote = "",
    word = "",
    started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (
      c === "\\" &&
      command[i + 1] &&
      ((quote === '"' && command[i + 1] === '"') || (!quote && /[\s"']/.test(command[i + 1]!)))
    ) {
      word += command[++i];
      started = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) {
        args.push(word);
        word = "";
        started = false;
      }
    } else {
      word += c;
      started = true;
    }
  }
  if (quote) throw Error("命令引号未闭合");
  if (started) args.push(word);
  if (!args[0]) throw Error("验证命令为空");
  return args;
}
async function checkCommand(cwd: string, command: string) {
  const sha256 = digest(command);
  try {
    let [file, ...args] = argv(command);
    if (process.platform === "win32" && /^(npm|npx)(\.cmd)?$/i.test(file!)) {
      const script = join(
        dirname(process.execPath),
        "node_modules",
        "npm",
        "bin",
        file!.slice(0, 3).toLowerCase() + "-cli.js"
      );
      if (existsSync(script)) {
        args = [script, ...args];
        file = process.execPath;
      }
    }
    const env = { ...process.env };
    delete env.VIBE_GIT_TOKEN;
    const { stdout, stderr } = await exec(file!, args, {
      cwd,
      env,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 1024 * 1024
    });
    return { command, sha256, exitCode: 0, summary: (stdout + stderr).slice(-4000) };
  } catch (err) {
    const e = err as Error & { code?: number; stderr?: string; stdout?: string };
    return {
      command,
      sha256,
      exitCode: typeof e.code === "number" && e.code !== 0 ? e.code : 1,
      summary: (String(e.stdout ?? "") + String(e.stderr ?? "") + "\n" + e.message).slice(-4000)
    };
  }
}
async function committedLinks(cwd: string, ref: string) {
  const links = new Map<string, string>();
  for (const row of (await git(cwd, "ls-tree", "-r", "-z", ref)).split("\0")) {
    if (!row.startsWith("120000 blob ")) continue;
    const tab = row.indexOf("\t");
    links.set(row.slice(tab + 1), row.slice(12, tab));
  }
  return links;
}
// Git can materialize a symlink as an ordinary text file on Windows. Inspect the committed link blob too.
async function committedPath(cwd: string, path: string, links: Map<string, string>) {
  const seen = new Set<string>();
  let name = V.normalizeOwnershipPath(path);
  for (;;) {
    const parts = name.split("/");
    let link: string | undefined;
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (links.has(prefix)) {
        link = prefix;
        break;
      }
    }
    if (!link) return name;
    if (seen.has(link)) throw Error("循环符号链接");
    seen.add(link);
    const target = (await git(cwd, "cat-file", "blob", links.get(link)!)).replaceAll("\\", "/");
    if (!target || target.startsWith("/") || target.includes(":")) throw Error("链接离开仓库");
    name = V.normalizeOwnershipPath(posix.join(posix.dirname(link), target, name.slice(link.length + 1)));
  }
}
export async function verifyTask(
  cwd: string,
  task: V.WorkstreamTask,
  commands: string[]
): Promise<V.CompletionEvidence> {
  if (!task.baseSha || !/^([a-f0-9]{40}|[a-f0-9]{64})$/i.test(task.baseSha)) throw Error("任务缺少有效 Git 基线");
  const root = (await git(cwd, "rev-parse", "--show-toplevel")).trim(),
    baseSha = task.baseSha,
    headSha = await head(root);
  const changedPaths = (await git(root, "diff", "--name-only", "--no-renames", "-z", baseSha + "..." + headSha, "--"))
    .split("\0")
    .filter(Boolean);
  const resolvedViolations: NonNullable<V.CompletionEvidence["resolvedViolations"]> = [];
  const resolved = (path: string, target: string | null) => {
    if (!resolvedViolations.some((v) => v.path === path && v.target === target))
      resolvedViolations.push({ path, target });
  };
  const violations = new Set(V.checkPathOwnership(root, changedPaths, task.ownedPaths, task.excludedPaths, resolved));
  const mergeBase = (await git(root, "merge-base", baseSha, headSha)).trim();
  const trees = await Promise.all([committedLinks(root, mergeBase), committedLinks(root, headSha)]);
  for (const p of changedPaths) {
    try {
      if (process.platform !== "win32" && p.includes("\\")) throw Error("文件名包含路径分隔歧义");
      for (const links of trees) {
        const actual = await committedPath(root, p, links);
        if (!V.ownsPath(actual, task.ownedPaths) || V.ownsPath(actual, task.excludedPaths)) {
          violations.add(p);
          if (actual !== p) resolved(p, actual);
        }
      }
    } catch {
      violations.add(p);
      resolved(p, null);
    }
  }
  const clean = async () => {
    if ((await head(root)) !== headSha || (await git(root, "status", "--porcelain", "--untracked-files=no")).length)
      throw Error("验收需要已提交的工作区，HEAD 与跟踪文件在验证期间必须一致");
  };
  await clean();
  const commandResults: V.CompletionEvidence["commandResults"] = [];
  for (const command of commands) commandResults.push(await checkCommand(root, command));
  await clean();
  return {
    baseSha,
    headSha,
    changedPaths,
    ownershipViolations: [...violations],
    resolvedViolations,
    commandResults,
    verifiedAt: new Date().toISOString()
  };
}
