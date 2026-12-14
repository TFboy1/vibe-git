import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Type as T, type Static, type TSchema } from "@sinclair/typebox";
import { v30 as V } from "@vibe-git/protocol";
import { vibeHome } from "./config.js";
import { segment, V30Client } from "./v30-client.js";
import { head, verifyTask } from "./v30-verify.js";

type Detail = {
  run: V.Run;
  context: unknown;
  centralFacts: unknown;
  spec: V.ZeroTranslationSpecView | null;
  tasks: V.WorkstreamTask[];
};
const runArg = { runId: V.str },
  taskArg = { ...runArg, taskId: V.str },
  signalArg = { ...taskArg, summary: V.str, anchors: T.Array(V.FactAnchor) };
const base = (id: string) => "/runs/" + segment(id);
const taskPath = (a: { runId: string; taskId: string }) => base(a.runId) + "/tasks/" + segment(a.taskId);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function tool<S extends TSchema>(
  name: string,
  description: string,
  inputSchema: S,
  execute: (a: Static<S>) => Promise<unknown>
) {
  return {
    name,
    description,
    inputSchema,
    call: (a: unknown) => {
      if (!V.conforms(inputSchema, a)) throw Error("工具参数不符合输入 schema");
      return execute(a);
    }
  };
}
export function mcp(client?: V30Client, cwd = process.cwd(), cache = join(vibeHome(), "v30")) {
  const host = () => (client ??= new V30Client());
  const detail = (id: string) => host().call<Detail>(base(id));
  function drafts<R>(fn: (db: DatabaseSync) => R) {
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(cache, "grill-drafts.sqlite"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS drafts(scope TEXT,id TEXT,data TEXT NOT NULL,PRIMARY KEY(scope,id))");
      return fn(db);
    } finally {
      db.close();
    }
  }
  const tools = [
    tool("vibe_run_context", "读取目标、本人角色、现行条款、ADR 和索引事实", V.object(runArg), async (a) => {
      const [d, m] = await Promise.all([detail(a.runId), host().member()]);
      return { run: d.run, member: m, context: d.context, centralFacts: d.centralFacts };
    }),
    tool(
      "vibe_grill_prepare",
      "冻结本地访谈草稿，展示可确认的提交回执",
      V.object({ ...runArg, ...V.GrillDraft.properties }),
      async (a) => {
        const { runId, ...preview } = a;
        const [m, d] = await Promise.all([host().member(), detail(runId)]);
        if (d.run.status !== "GRILLING") throw Error("Run 已结束访谈");
        const digest = sha(V.grillSubmissionBytes(runId, m.id, preview)),
          submissionId = "grill-" + digest;
        const receipt: V.GrillPrepareReceipt = { submissionId, sha256: digest, preview };
        drafts((db) =>
          db
            .prepare("INSERT OR IGNORE INTO drafts VALUES(?,?,?)")
            .run(host().base, submissionId, JSON.stringify(receipt))
        );
        return { ...receipt, submission_id: submissionId };
      }
    ),
    tool(
      "vibe_grill_submit",
      "本人确认后按回执提交冻结边界和授权策略",
      V.object({ ...runArg, submission_id: V.str, sha256: V.GrillTree.properties.sha256, confirmed: T.Literal(true) }),
      async (a) => {
        const row = drafts((db) =>
          db.prepare("SELECT data FROM drafts WHERE scope=? AND id=?").get(host().base, a.submission_id)
        );
        if (!row) throw Error("本机缺少此准备回执");
        const receipt: unknown = JSON.parse(String(row.data));
        if (!V.conforms(V.GrillPrepareReceipt, receipt) || receipt.sha256 !== a.sha256) throw Error("回执摘要不一致");
        return host().call(base(a.runId) + "/grill/submit", { ...receipt, confirmed: true });
      }
    ),
    tool("vibe_inbox_list", "读取本人待答、决策、签收和阻塞提醒", V.object({}), () => host().call("/inbox")),
    tool("vibe_spec_read", "读取签收原文、相关条款、让步差异和 Give/Get 契约", V.object(runArg), async (a) => {
      const d = await detail(a.runId);
      if (!d.spec) throw Error("尚未生成签收稿");
      return d.spec;
    }),
    tool(
      "vibe_task_pull",
      "列出本人冻结任务，指定任务时领取并固定 Git 基线",
      V.object({ ...runArg, taskId: T.Optional(V.str), baseSha: T.Optional(V.str) }),
      async (a) => {
        if (!a.taskId) {
          const [d, m] = await Promise.all([detail(a.runId), host().member()]);
          return d.run.status === "FROZEN_EXECUTING" ? d.tasks.filter((t) => t.assigneeMemberId === m.id) : [];
        }
        return host().call(taskPath({ runId: a.runId, taskId: a.taskId }) + "/pull", {
          baseSha: a.baseSha ?? (await head(cwd))
        });
      }
    ),
    tool("vibe_task_flag_followup", "将非致命发现送入后续 Run 草案", V.object(signalArg), (a) =>
      host().call(taskPath(a) + "/signals", { kind: "FLAG_FOLLOWUP", summary: a.summary, anchors: a.anchors })
    ),
    tool("vibe_task_report_blocker", "通知负责人处理致命阻塞及其事实锚点", V.object(signalArg), (a) =>
      host().call(taskPath(a) + "/signals", { kind: "FATAL_BLOCKER", summary: a.summary, anchors: a.anchors })
    ),
    tool(
      "vibe_task_verify_and_done",
      "执行声明的验收命令、检查提交路径并上传证据，等待本人确认 DONE",
      V.object(taskArg),
      async (a) => {
        const path = taskPath(a);
        const { task, verificationCommands } = await host().call<{
          task: V.WorkstreamTask;
          verificationCommands: string[];
        }>(path + "/pull", {});
        const evidence = await verifyTask(cwd, task, verificationCommands);
        return host().call(path + "/evidence", evidence);
      }
    )
  ];
  const request = V.object({
    jsonrpc: T.Literal("2.0"),
    id: T.Optional(T.Union([T.String(), T.Number(), T.Null()])),
    method: V.str,
    params: T.Optional(T.Record(T.String(), T.Unknown()))
  });
  return async (raw: unknown) => {
    const error = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (!V.conforms(request, raw)) return error(null, -32600, "Invalid request");
    if (raw.id === undefined) return undefined;
    const { id, method, params } = raw;
    let result: unknown;
    if (method === "initialize")
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "vibe-git", version: "0.30.0" }
      };
    else if (method === "ping") result = {};
    else if (method === "tools/list")
      result = { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    else if (method === "tools/call") {
      const t = tools.find((t) => t.name === params?.name);
      if (!t) return error(id, -32602, "未知工具");
      try {
        const data = await t.call(params?.arguments ?? {});
        result = {
          content: [{ type: "text", text: JSON.stringify(data) }],
          ...(t.name === "vibe_task_verify_and_done" && (data as V.WorkstreamTask).status === "BLOCKED"
            ? { isError: true }
            : {})
        };
      } catch (e) {
        result = { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
      }
    } else return error(id, -32601, "Method not found");
    return { jsonrpc: "2.0", id, result };
  };
}
export async function serveMcp(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  handler = mcp()
) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      output.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"
      );
      continue;
    }
    const reply = await handler(request);
    if (reply !== undefined) output.write(JSON.stringify(reply) + "\n");
  }
}
