import { computed, nextTick, ref } from "vue";
import { roles } from "./labels";
import { defineStore } from "pinia";
import type { v30 as V } from "@vibe-git/protocol";

type Verb = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
async function api<T>(path: string, method: Verb = "GET", body?: unknown, bearer?: string): Promise<T> {
  const res = await fetch("/api/v30" + path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(bearer ? { authorization: "Bearer " + bearer } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "请求失败");
  return data;
}
export interface SpaceData {
  canEditRoles: boolean;
  canManageFeishu: boolean;
  ownershipReviews: { runId: string; taskId: string; title: string; headSha: string; paths: string[] }[];
  space: V.Space;
  member: V.Member;
  members: V.Member[];
  runs: V.Run[];
  ledger: V.DecisionLedgerEntry[];
  clauses: V.CanonicalClause[];
}
interface InboxItem {
  runId: string;
  asks: V.NegotiationMessage[];
  cards: V.DecisionCard[];
  signoff: string | null;
  confirmableTaskIds: string[];
}
export interface Exchange {
  question: string;
  nodes: V.BoundaryNode[];
  input: string;
}
export interface RunData {
  feishuThread?: V.FeishuRunThread;
  confirmableTaskIds: string[];
  jobs: Pick<V.NegotiationDispatchJob, "id" | "targetMemberId" | "billingMemberId" | "status" | "updatedAt">[];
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
  const grilling = ref(false);
  const feishuConnected = ref<{ spaceId: string; sessionId: string }>();
  const inbox = ref<InboxItem[]>([]),
    onlineIds = ref<string[]>([]);
  const pendingLink = ref(""),
    linkedDelivery = ref<V.ImDeliveryRecord>();
  const base = computed(() => "/spaces/" + encodeURIComponent(spaceId.value)),
    runBase = computed(() => base.value + "/runs/" + encodeURIComponent(runId.value));
  let socket: WebSocket | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    seq = 0,
    position = 0;
  async function refresh() {
    const n = ++seq;
    if (!spaceId.value) return;
    const [s, r, items] = await Promise.all([
      api<SpaceData>(base.value),
      runId.value ? api<RunData>(runBase.value) : undefined,
      api<InboxItem[]>(base.value + "/inbox")
    ]);
    if (n === seq) {
      inbox.value = items;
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
    onlineIds.value = [];
  }
  function connect() {
    const id = spaceId.value,
      ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/v30" +
          base.value +
          "/ws?cursor=" +
          position +
          "&presence=1"
      );
    socket = ws;
    ws.onopen = () => {
      live.value = true;
    };
    ws.onmessage = (e) => {
      const event = JSON.parse(e.data);
      if (spaceId.value !== id || event.spaceId !== id) return;
      if (event.kind === "presence") {
        onlineIds.value = event.memberIds;
        return;
      }
      if (event.cursor <= position) return;
      position = event.cursor;
      if (event.kind === "feishu.connected") feishuConnected.value = { spaceId: id, sessionId: event.entityId };
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void refresh().catch(fail);
        }, 50);
    };
    ws.onclose = () => {
      onlineIds.value = [];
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
    inbox.value = [];
    spaceId.value = id;
    runId.value = "";
    linkedDelivery.value = undefined;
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
  async function grill(input: string, mode: "fast" | "full") {
    const me = data.value!.member;
    // Only interpret an explicit self-introduction on the untouched default profile.
    const introduced = input.match(
      /^(?:我是|我负责)(产品|设计|前端|后端|移动端|基建|测试|负责人)(?:开发|工程师|设计师)?(?=[，。！、,：:\s]|$)/
    )?.[1];
    const role = (Object.keys(roles) as V.DomainRole[]).find((key) => roles[key] === introduced);
    if (
      data.value!.canEditRoles &&
      role &&
      role !== "pm" &&
      me.kind === "stakeholder" &&
      me.roles.length === 1 &&
      me.roles[0] === "pm" &&
      !me.ownedModuleIds.length
    ) {
      await api(base.value + "/me", "PATCH", {
        displayName: me.displayName,
        roles: [role],
        kind: ["frontend", "backend", "mobile", "infra"].includes(role) ? "code" : me.kind,
        ownedModuleIds: me.ownedModuleIds,
        defaultDelegationMode: me.defaultDelegationMode
      });
    }
    grilling.value = true;
    try {
      return await api<Exchange>(runBase.value + "/grill", "POST", { input, mode });
    } finally {
      grilling.value = false;
    }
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
      error.value = "这项待办已更新，请查看当前议题。";
      return;
    }
    for (let parent = el.parentElement; parent; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true;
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
      "/tickets/redeem",
      "POST",
      { ticket: pendingLink.value, interactive: true },
      credential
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
    feishuConnected,
    grilling,
    grill,
    inbox,
    onlineIds,
    pendingLink,
    linkedDelivery,
    unlockLink,
    focusTarget,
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
