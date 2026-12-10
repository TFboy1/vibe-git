import { computed, nextTick, ref } from "vue";
import { defineStore } from "pinia";
import type { v30 as V } from "@vibe-git/protocol";

export const roles: V.DomainRole[] = ["pm", "design", "frontend", "backend", "mobile", "infra", "qa", "lead"];
export const modes: V.DelegationMode[] = ["tiered", "strict", "autonomous_ratify"];
export const tiers: V.EpistemicTier[] = ["HARD", "FLEXIBLE", "DELEGATED", "OPEN_Q"];
export const statuses: Record<V.Run["status"], string> = {
  GRILLING: "边界访谈",
  NEGOTIATING: "协商中",
  AWAITING_DECISIONS: "待拍板",
  AWAITING_SIGNOFF: "待签收",
  OVERLAP_BLOCKED: "重叠阻塞",
  FROZEN_EXECUTING: "已冻结 · 执行中",
  COMPLETED: "已完成",
  ABORTED: "已中止"
};
type Verb = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
async function api<T>(path: string, method: Verb = "GET", body?: unknown, bearer?: string): Promise<T> {
  const res = await fetch("/api/v30" + path, {
    method,
    credentials: "same-origin",
    headers:{...(bearer?{authorization:"Bearer "+bearer}:{}),...(body===undefined?{}:{"content-type":"application/json"})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "请求失败");
  return data;
}
export interface SpaceData {
  ownershipReviews: {runId:string;taskId:string;title:string;headSha:string;paths:string[]}[];
  space: V.Space;
  member: V.Member;
  members: V.Member[];
  runs: V.Run[];
  ledger: V.DecisionLedgerEntry[];
  clauses: V.CanonicalClause[];
}
export interface Exchange {
  question: string;
  nodes: V.BoundaryNode[];
  input: string;
}
export interface RunData {
  confirmableTaskIds: string[];
  jobs: Pick<V.NegotiationDispatchJob,"id"|"targetMemberId"|"billingMemberId"|"status"|"updatedAt">[];
  tasks: V.WorkstreamTask[];
  signals: V.TaskSignal[];
  run: V.Run;
  trees: V.GrillTree[];
  messages: V.NegotiationMessage[];
  cards: V.DecisionCard[];
  spec: V.ZeroTranslationSpecView | null;
  context: {
    clauses: V.CanonicalClause[];
    adrs: V.DecisionLedgerEntry[];
    exchanges: Exchange[];
    publicBoundaries: { statement: string }[];
  };
}
export const useVNext = defineStore("v30", () => {
  const spaces = ref<V.Space[]>([]),
    spaceId = ref(""),
    runId = ref(""),
    data = ref<SpaceData>(),
    detail = ref<RunData>(),
    error = ref(""),
    busy = ref(false),
    live = ref(false);
  const pendingLink = ref(""), linkedDelivery = ref<V.ImDeliveryRecord>();
  const base = computed(() => "/spaces/" + encodeURIComponent(spaceId.value)),
    runBase = computed(() => base.value + "/runs/" + encodeURIComponent(runId.value));
  let socket: WebSocket | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    seq = 0,
    position = 0;
  async function refresh() {
    const n = ++seq;
    if (!spaceId.value) return;
    const [s, r] = await Promise.all([
      api<SpaceData>(base.value),
      runId.value ? api<RunData>(runBase.value) : undefined
    ]);
    if (n === seq) {
      data.value = s;
      detail.value = r;
    }
  }
  function stop() {
    ++seq;
    clearTimeout(timer);
    if (socket) {
      socket.onclose = null;
      socket.onmessage = socket.onopen = null;
      socket.close();
      socket = undefined;
    }
    live.value = false;
  }
  function connect() {
    const id = spaceId.value,
      ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/v30" +
          base.value +
          "/ws?cursor=" +
          position
      );
    socket = ws;
    ws.onopen = () => {
      live.value = true;
    };
    ws.onmessage = (e) => {
      const event = JSON.parse(e.data);
      if (spaceId.value !== id || event.spaceId !== id || event.cursor <= position) return;
      position = event.cursor;
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void refresh().catch(fail);
        }, 50);
    };
    ws.onclose = () => {
      live.value = false;
      if (spaceId.value === id) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void refresh().catch(fail);
          connect();
        }, 1200);
      }
    };
  }
  async function enter(id: string) {
    stop();
    timer = undefined;
    position = 0;
    spaceId.value = id;
    runId.value = "";
    linkedDelivery.value=undefined;
    detail.value = undefined;
    data.value = undefined;
    if (id) {
      await refresh();
      connect();
    }
  }
  async function selectRun(id: string) {
    runId.value = id;
    detail.value = undefined;
    await refresh();
  }
  function fail(e: unknown) {
    error.value = e instanceof Error ? e.message : String(e);
  }
  async function act(work: () => Promise<unknown>) {
    if (busy.value) return;
    busy.value = true;
    error.value = "";
    try {
      await work();
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      busy.value = false;
    }
  }
  function focusTarget(kind: string, id: string) {
    const el = document.getElementById("vn-" + kind + "-" + id);
    if (!el) {
      error.value = "此待办已更新，请查看当前 Run。";
      return;
    }
    el.scrollIntoView({ block: "center" });
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  }
  async function openTarget(target: V.DeepLinkTarget) {
    await enter(target.spaceId);
    await selectRun(target.runId);
    if (target.targetKind === "delivery")
      linkedDelivery.value = await api<V.ImDeliveryRecord>(
        base.value + "/im/deliveries/" + encodeURIComponent(target.targetId)
      );
    await nextTick();
    focusTarget(target.targetKind, target.targetId);
  }
  async function unlockLink(credential?: string) {
    if (!pendingLink.value) return;
    const target = await api<V.DeepLinkTarget | { status: "gone" | "login_required"; message: string }>(
      "/tickets/redeem", "POST", { ticket: pendingLink.value, interactive: true }, credential
    );
    if ("status" in target) {
      if (target.status === "gone") pendingLink.value = "";
      if (target.status === "gone" || credential) error.value = target.message;
      return;
    }
    pendingLink.value = "";
    spaces.value = await api<V.Space[]>("/spaces");
    await openTarget(target);
  }
  async function init(preferredSpaceId?: string) {
    const url = new URL(location.href),
      ticket = url.searchParams.get("ticket");
    if (ticket) {
      url.searchParams.delete("ticket");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
      pendingLink.value = ticket;
      await unlockLink();
      return;
    }
    spaces.value = await api<V.Space[]>("/spaces");
    if (spaces.value.length) await enter(preferredSpaceId ?? spaces.value[0]!.id);
  }
  const name = (id: string) => data.value?.members.find((m) => m.id === id)?.displayName ?? id;
  return {
    pendingLink,linkedDelivery,unlockLink,focusTarget,
    spaces,
    spaceId,
    runId,
    data,
    detail,
    error,
    busy,
    live,
    base,
    runBase,
    refresh,
    stop,
    fail,
    enter,
    selectRun,
    act,
    init,
    name,
    api
  };
});
