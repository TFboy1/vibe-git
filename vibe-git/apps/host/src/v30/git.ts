import { execFile, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { badRequest, invalidState } from "../domain/errors.js";

const exec = promisify(execFile);
// Git for Windows recognizes /dev/null through its POSIX compatibility layer.
const devNull = "/dev/null";
// Network credentials are scoped to one subprocess. Never expose Git stderr to API clients.
const defaults = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "https:ssh:file",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"
};
const options = ["-c", "core.hooksPath=" + devNull, "-c", "credential.helper=", "-c", "http.followRedirects=false"];
export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  try {
    return (
      await exec("git", [...options, ...args], {
        cwd,
        env: { ...process.env, ...defaults, ...env },
        timeout: 90000,
        windowsHide: true,
        maxBuffer: 16 << 20
      })
    ).stdout.trim();
  } catch {
    throw invalidState("Git " + args[0] + " 失败，请核对仓库、分支和凭据");
  }
}
export function gitBytes(cwd: string, args: string[], input?: Buffer | string) {
  const r = spawnSync("git", [...options, ...args], {
    cwd,
    input,
    env: { ...process.env, ...defaults },
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 32 << 20
  });
  if (r.error || r.status !== 0) throw invalidState("Git 对象读取失败");
  return r.stdout;
}
export function validBranch(branch: string) {
  if (
    !/^[\w][\w./-]{0,199}$/.test(branch) ||
    branch.includes("..") ||
    branch.split("/").some((p) => !p || p.startsWith(".") || p.endsWith(".") || p.endsWith(".lock"))
  )
    throw badRequest("Git 分支名无效");
  return branch;
}
export function safeId(id: string) {
  if (
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/.test(id) ||
    id.endsWith(".") ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
  )
    throw badRequest("标识符不可用于文件名");
  return id;
}
export function validRemote(remote: string, dataDir: string) {
  if (/[\x00-\x1f]/.test(remote)) throw badRequest("Git 地址无效");
  if (isAbsolute(remote)) {
    const root = process.env.VIBE_GIT_LOCAL_GIT_ROOT || join(dataDir, "git-remotes");
    if (existsSync(root) && existsSync(remote)) {
      const actual = realpathSync(remote);
      const rel = relative(realpathSync(root), actual);
      if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return actual;
    }
    throw badRequest("本地仓库须位于宿主机配置的 VIBE_GIT_LOCAL_GIT_ROOT（默认数据目录/git-remotes）内");
  }
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    throw badRequest("请输入 HTTPS、ssh:// 或本地仓库绝对路径");
  }
  if (
    !["https:", "ssh:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.password ||
    (url.protocol === "https:" && url.username) ||
    !/^[\w.-]*$/.test(url.username) ||
    !url.hostname
  )
    throw badRequest("Git 远程地址不能内嵌凭据或参数");
  return url.href;
}
export function mirrorPath(dataDir: string, space: string, id: string) {
  return join(dataDir, "v30-mirrors", safeId(space), safeId(id));
}
export function safeGitPath(path: string) {
  return (
    !!path &&
    !/[\\:\x00-\x1f]/.test(path) &&
    path.split("/").every((p) => p && p !== "." && p !== ".." && p.toLowerCase() !== ".git")
  );
}
export function lines(text: string) {
  if (!text) return [];
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.replace(/\r$/, ""));
}
