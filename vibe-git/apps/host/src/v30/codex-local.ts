import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { Type as T } from "@sinclair/typebox";
import { codexInvocation } from "@vibe-git/protocol/codex-command";
import { v30 as V } from "@vibe-git/protocol";
import type { FastifyRequest } from "fastify";
import { forbidden, invalidState } from "../domain/errors.js";

type Probe = { status: "available" | "login_required" | "unavailable"; defaultModel?: string };
export interface CodexHooks {
  probe?: () => Promise<Probe>;
  login?: () => ChildProcess;
  exec?: (prompt: string, schema: V.ComputeTurnRequest["outputSchema"], model: string | undefined, signal: AbortSignal) => Promise<unknown>;
}

// A tunnel or reverse proxy can connect to the Host over a loopback socket too.
export function localHostAllowed(q: FastifyRequest) {
  const loopback = (address = "") => address === "::1" || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address);
  const localHost = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?$/i;
  const h = q.headers;
  if (!loopback(q.raw.socket.remoteAddress) || !localHost.test(h.host ?? "") ||
      h.forwarded !== undefined || h["cf-connecting-ip"] !== undefined || h["x-real-ip"] !== undefined) return false;
  if (!Object.keys(h).some(key => key.startsWith("x-forwarded-"))) return true;
  return typeof h["x-forwarded-for"] === "string" && h["x-forwarded-for"].split(",").every(ip => loopback(ip.trim())) &&
    (!h["x-forwarded-host"] || localHost.test(String(h["x-forwarded-host"])));
}

const run = promisify(execFile);
const oauthEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_BASE_URL)$/i.test(key)));
async function probe(): Promise<Probe> {
  const dir = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const config = await readFile(join(dir, "config.toml"), "utf8").catch(() => "");
  // Only the root model applies; provider and profile tables can have their own model.
  const root = config.split(/^\s*\[/m, 1)[0] ?? "";
  const defaultModel = root.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m)?.[1];
  const model = defaultModel ? { defaultModel } : {};
  try {
    const { file, prefixArgs } = codexInvocation();
    const options = { windowsHide: true, timeout: 5000, env: oauthEnv() };
    await run(file, [...prefixArgs, "--version"], options);
    const available = await run(file, [...prefixArgs, "login", "status"], options)
      .then(({ stdout, stderr }) => !/api[ _-]?key/i.test(stdout + stderr), () => false);
    return { status: available ? "available" : "login_required", ...model };
  } catch { return { status: "unavailable", ...model }; }
}
function startLogin() {
  const { file, prefixArgs } = codexInvocation();
  return spawn(file, [...prefixArgs, "login", "--device-auth"], { windowsHide: true, env: oauthEnv(), stdio: ["ignore", "pipe", "pipe"] });
}

// The npm launcher may own a native child. Stop both when cancelling on Windows.
function stop(child: ChildProcess) {
  if (!child.pid || process.platform !== "win32") { child.kill(); return; }
  execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => {
    if (error && child.exitCode === null && child.signalCode === null) child.kill();
  });
}

// Codex strict output requires a root object and a fixed set of required keys.
// The original v30 schema (including optional fields and freely keyed tool arguments)
// remains the contract checked by HostCompute before the result can affect the Run.
interface Shape {
  type?: string;
  anyOf?: Shape[];
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  patternProperties?: unknown;
  uniqueItems?: boolean;
  [key: string]: unknown;
}
function strictShape({ uniqueItems: _unique, ...schema }: Shape): Shape {
  if (schema.patternProperties) return { type: "string", description: "Encode the tool arguments object as a JSON string." };
  if (schema.anyOf) return { anyOf: schema.anyOf.map(strictShape) };
  if (schema.items) return { ...schema, items: strictShape(schema.items) };
  if (!schema.properties) return schema;
  const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, field]) =>
    [key, schema.required?.includes(key) ? strictShape(field) : { anyOf: [strictShape(field), { type: "null" }] }]));
  return { ...schema, properties, required: Object.keys(properties), additionalProperties: false };
}
function unpack(schema: Shape, value: unknown): unknown {
  if (schema.patternProperties) {
    const parsed = JSON.parse(String(value));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).filter(([, item]) => item !== null && item !== undefined));
    }
    return parsed;
  }
  if (schema.anyOf) {
    const branch = schema.anyOf.find(s => V.conforms(T.Unsafe(strictShape(s)), value));
    if (!branch) throw Error("Codex 输出与协议不符");
    return unpack(branch, value);
  }
  if (schema.items && Array.isArray(value)) return value.map(item => unpack(schema.items!, item));
  if (schema.properties && value && typeof value === "object")
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => item !== null || schema.required?.includes(key))
      .map(([key, item]) => [key, unpack(schema.properties![key]!, item)]));
  return value;
}

const execute: NonNullable<CodexHooks["exec"]> = async (prompt, schema, model, signal) => {
  const { file, prefixArgs } = codexInvocation();
  const dir = await mkdtemp(join(tmpdir(), "v30-codex-"));
  try {
    const format = V.object({ result: T.Unsafe(strictShape(schema)) });
    const formatPath = join(dir, "schema.json"), outputPath = join(dir, "result.json");
    await writeFile(formatPath, JSON.stringify(format), "utf8");
    signal.throwIfAborted();
    const child = spawn(file, [...prefixArgs, "exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check",
      "--ignore-user-config", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "apps", "--disable", "plugins",
      "-c", 'web_search="disabled"', "-c", 'forced_login_method="chatgpt"', ...(model ? ["--model", model] : []),
      "--output-schema", formatPath, "--output-last-message", outputPath, "-"],
      { cwd: dir, windowsHide: true, env: oauthEnv(), stdio: ["pipe", "ignore", "ignore"] });
    const abort = () => stop(child);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const closed = once(child, "close");
      child.stdin.on("error", () => {}); // Early CLI exit closes stdin before the prompt has been written.
      child.stdin.end("把结果放在 result 字段。未填写的可选字段用 null；工具参数 JSON 字符串中省略未填字段，不要传 null。\n" + prompt, "utf8");
      const [code] = await closed;
      signal.throwIfAborted();
      if (code !== 0) throw Error("本机 Codex 执行失败");
    } finally { signal.removeEventListener("abort", abort); }
    const answer = JSON.parse(await readFile(outputPath, "utf8"));
    if (!V.conforms(format, answer)) throw Error("本机 Codex 返回格式无效");
    return unpack(schema, answer.result);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
};

export class LocalCodex {
  private active?: { memberId: string; child: ChildProcess; state: V.CodexStatus; done: Promise<void> };
  private readonly shutdown = new AbortController();
  constructor(private readonly hooks: CodexHooks = {}) {}

  async status(memberId: string): Promise<V.CodexStatus> {
    if (this.active) return this.active.memberId === memberId ? { ...this.active.state } :
      { localHostAllowed: true, status: "connecting", reason: "另一位本机成员正在授权。" };
    return { ...await (this.hooks.probe ?? probe)(), localHostAllowed: true };
  }
  async login(memberId: string): Promise<V.CodexStatus> {
    const current = await this.status(memberId);
    if (this.active) {
      if (this.active.memberId !== memberId) throw invalidState("另一位本机成员正在授权");
      return { ...this.active.state };
    }
    if (current.status !== "login_required") return current;
    this.shutdown.signal.throwIfAborted();
    let child: ChildProcess;
    try { child = (this.hooks.login ?? startLogin)(); }
    catch { return { ...current, status: "unavailable", reason: "无法启动本机 Codex CLI。" }; }
    const state: V.CodexStatus = { ...current, status: "connecting" };
    let output = "";
    const parse = (chunk: string) => {
      output = (output + chunk).slice(-8192);
      const clean = stripVTControlCharacters(output);
      const url = clean.match(/https:\/\/auth\.openai\.com\/[\w/?=&.-]+/)?.[0];
      const code = clean.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/)?.[0];
      if (url) state.verificationUrl = url;
      if (code) state.userCode = code;
    };
    child.stdout?.setEncoding("utf8").on("data", parse);
    child.stderr?.setEncoding("utf8").on("data", parse);
    const timer = setTimeout(() => stop(child), 10 * 60_000).unref();
    const done = new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        child.off("close", finish).off("error", finish);
        if (this.active?.child === child) delete this.active;
        resolve();
      };
      child.once("close", finish).once("error", finish);
    });
    this.active = { memberId, child, state, done };
    return { ...state };
  }
  async cancel(memberId: string) {
    const active = this.active;
    if (active && active.memberId !== memberId) throw forbidden("只能取消本人发起的授权");
    if (active) { stop(active.child); await active.done; }
    return this.status(memberId);
  }
  exec(prompt: string, schema: Shape, model: string | undefined, signal: AbortSignal) {
    return (this.hooks.exec ?? execute)(prompt, schema, model, AbortSignal.any([signal, this.shutdown.signal]));
  }
  async close() {
    this.shutdown.abort();
    const active = this.active;
    if (active) { stop(active.child); await active.done; }
  }
}
