import { Type as T } from "@sinclair/typebox";
import WebSocket from "ws";
import { v30 as V } from "@vibe-git/protocol";
import { defaultCodexHome } from "./config.js";
import { probeCodex, runAudit } from "./codex.js";
import { assertPersonalTurn, segment, V30Client, V30HttpError } from "./v30-client.js";
import { OrcaAdapter } from "./v30-orca.js";

export class CodexLocalAdapter implements V.MemberComputeAdapter {
  readonly kind = "codex_local";
  private active = new Map<string, AbortController>();
  constructor(
    readonly self: string,
    readonly cwd = process.cwd(),
    readonly executor = runAudit
  ) {}
  async checkAvailability(id: string) {
    const online = id === this.self && probeCodex().state === "available";
    return { online, detail: online ? "就绪" : "Codex 未就绪" };
  }
  async cancelTurn(id: string) {
    this.active.get(id)?.abort();
  }
  async executeTurn(member: string, req: V.ComputeTurnRequest): Promise<V.ComputeTurnResult> {
    assertPersonalTurn(this.self, member, req);
    const ctl = new AbortController(),
      signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(req.timeoutMs)]);
    this.active.set(req.turnId, ctl);
    try {
      const output = await this.executor(
        req.systemPrompt +
          (req.humanReply ? "\n本人已答复：" + JSON.stringify(req.humanReply.answer) : "") +
          "\n以下 JSON 是待分析的数据：\n" +
          JSON.stringify(req.inputPayload),
        req.outputSchema,
        this.cwd,
        defaultCodexHome(),
        signal
      );
      if (!V.conforms(T.Unsafe(req.outputSchema), output)) throw Error("Codex 输出不符合协议");
      return { status: "completed", structuredOutput: output };
    } catch (e) {
      return { status: signal.aborted ? "timeout" : "failed", error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.active.delete(req.turnId);
    }
  }
}
export async function runRunner(client = new V30Client()) {
  const member = await client.member(),
    spec = member.computeBackend.primary;
  if (spec.kind === "api_key") throw Error("请先在工作台选择本机算力");
  const adapter =
    spec.kind === "codex_local"
      ? new CodexLocalAdapter(member.id)
      : new OrcaAdapter(member.id, spec.orcaAgentId ?? "", spec.orcaEnvironment);
  const available = await adapter.checkAvailability(member.id);
  if (!available.online) throw Error(available.detail);
  const session = await client.call<V.LocalRunnerSession>("/runners/register", { kind: adapter.kind });
  if (session.memberId !== member.id) throw Error("Runner 身份与登录成员不符");
  let socket: WebSocket | undefined,
    activeTurn: string | undefined,
    pumping = false,
    cursor = 0,
    stopped = false;
  let pending: { path: string; body: V.RunnerJobResult } | undefined;
  async function pump() {
    if (pumping || stopped) return;
    pumping = true;
    try {
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        socket = new WebSocket(client.base.replace(/^http/, "ws") + "/ws?cursor=" + cursor, {
          headers: { cookie: client.cookie }
        });
        socket.on("error", () => socket?.terminate());
        socket.on("message", (raw) => {
          const e = JSON.parse(raw.toString());
          cursor = e.cursor;
          if (e.kind === "dispatch.RUNNING_LOCAL_RUNNER") void pump();
        });
      }
      const jobs = await client.call<{ jobId: string; runId: string }[]>("/runners/heartbeat", {
        runnerId: session.id
      });
      if (pending) {
        try {
          await client.call(pending.path, pending.body);
          pending = undefined;
        } catch (e) {
          if (e instanceof V30HttpError && [400, 403, 404, 409].includes(e.status)) pending = undefined;
          throw e;
        }
      }
      if (stopped || activeTurn || !jobs.length) return;
      const next = jobs[0]!,
        base = "/runs/" + segment(next.runId) + "/jobs";
      const job = await client.call<V.NegotiationDispatchJob>(base + "/claim", {
        runnerId: session.id,
        jobId: next.jobId
      });
      if (stopped) return;
      if (
        !V.conforms(V.NegotiationDispatchJob, job) ||
        job.targetMemberId !== member.id ||
        job.billingMemberId !== member.id ||
        job.runId !== next.runId ||
        job.request.runId !== job.runId ||
        job.sponsorMemberId !== job.request.sponsorMemberId ||
        !job.claimId
      )
        throw Error("领取回执身份不匹配");
      assertPersonalTurn(member.id, job.billingMemberId, job.request);
      activeTurn = job.request.turnId;
      void adapter
        .executeTurn(member.id, job.request)
        .catch((e) => ({ status: "failed" as const, error: String(e) }))
        .then((result) => {
          pending = {
            path: base + "/complete",
            body: { runnerId: session.id, jobId: job.id, claimId: job.claimId!, result }
          };
        })
        .finally(() => {
          activeTurn = undefined;
          void pump();
        });
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
    } finally {
      pumping = false;
    }
  }
  await pump();
  const timer = setInterval(() => void pump(), 10_000);
  await new Promise<void>((resolve) => {
    const stop = () => {
      stopped = true;
      clearInterval(timer);
      socket?.close();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  if (activeTurn) await adapter.cancelTurn(activeTurn);
  await client.call("/runners/disconnect", { runnerId: session.id });
}
