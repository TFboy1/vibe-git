import { computed, nextTick, ref } from "vue";
import { roles } from "./labels";
import { defineStore } from "pinia";
import { v30 as V } from "@vibe-git/protocol";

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
  eventCursor: number;
  formerMemberNames?: Record<string, string>;
  canEditRoles: boolean;
  isSpaceAdmin: boolean;
  canManageFeishu: boolean;
  ownershipReviews: { runId: string; taskId: string; title: string; headSha: string; paths: string[] }[];
  space: V.Space;
  sharedComputeCandidate?: boolean;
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
  questions?: { id: string; title: string; body: string; options?: string[]; recommendedAnswer: string }[];
  pendingBranches?: string[];
  frontierEmpty?: boolean;
  acceptanceText?: string;
  nodes: V.BoundaryNode[];
  input: string;
}
export interface RunData {
  sharedComputeCandidate?: boolean;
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
  const selectedRun = computed(() => data.value?.runs.find(r => r.id === runId.value));
  const sharedCompute = computed(() => {
    const backend = data.value?.member.computeBackend;
    return !!(detail.value?.sharedComputeCandidate ?? data.value?.sharedComputeCandidate) &&
      ![backend?.primary, backend?.fallback].some(spec => spec && V.canRunOnHost(spec));
  });
  const hasLegacyV20 = ref(false), network = ref<V.InviteNetwork>();
  const inviteOrigin = computed(() => network.value?.publicOrigin ?? network.value?.lanOrigins[0] ?? location.origin);
  const inviteBadge = computed(() => {
    const info = network.value;
    if (info?.publicOrigin) return info.publicOrigin === info.tunnelStatus.url ? "公网临时链接 · 跨网络队友可打开" : "团队链接 · 使用已配置地址";
    return info?.lanOrigins.length ? "局域网链接 · 同 Wi-Fi 队友可直接打开" : "当前页面地址 · 请确认队友可访问";
  });
  const assistantOpen = ref(false), replies = ref<(V.AssistantReply & { prompt: string })[]>([]);
  const pendingChat = ref<{ channel: "run" | "assistant"; runId: string; input: string; step: string }>();
  const negotiationStep = ref("");
  async function chatTurn(channel: "run" | "assistant", input: string, work: () => Promise<unknown>) {
    pendingChat.value = { channel, runId: runId.value, input, step: "助手正在思考..." };
    const turn = pendingChat.value;
    try { return await work(); }
    finally { if (pendingChat.value === turn) pendingChat.value = undefined; }
  }
  type Notice = { cursor: number; runId: string | null; text: string; read: boolean };
  const notices = ref<Notice[]>([]), toast = ref<Notice>(), unread = computed(() => notices.value.filter(n => !n.read).length);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const feedKey = () => "vn-feed:" + spaceId.value + ":" + data.value?.member.id;
  function saveFeed() {
    try { sessionStorage.setItem(feedKey(), JSON.stringify({ position, items: notices.value })); } catch { /* In-memory feed stays usable. */ }
  }
  function markRead(cursor?: number) {
    for (const item of notices.value) if (cursor === undefined || item.cursor === cursor) item.read = true;
    saveFeed();
  }
  async function askAssistant(message: string) {
    const space = spaceId.value;
    assistantOpen.value = true;
    const prompt = V.containsCredential(message) ? "已隐藏凭据" : message;
    await chatTurn("assistant", prompt, async () => {
      const result = await api<V.AssistantReply>(base.value + "/assistant", "POST", { message, ...(runId.value ? { runId: runId.value } : {}) });
      if (space === spaceId.value) replies.value = [...replies.value.slice(-19), { ...result, prompt }];
    });
  }
  async function assistantAction(reply: V.AssistantReply, approve: boolean | Record<string, string>) {
    const space = spaceId.value;
    const confirming = typeof approve === "boolean";
    const result = await api<V.AssistantReply>(base.value + (confirming ? "/assistant/confirm" : "/assistant/settings"), "POST",
      confirming ? { pendingId: reply.pendingAction!.pendingId, approve } : { form: reply.form, fields: approve });
    if (space === spaceId.value) replies.value = replies.value.map(r => r === reply ? { ...result, prompt: r.prompt } : r);
  }
  const feishuConnected = ref<{ spaceId: string; sessionId: string }>();
  const inbox = ref<InboxItem[]>([]),
    onlineIds = ref<string[]>([]);
  const pendingLink = ref(""),
    linkedDelivery = ref<V.ImDeliveryRecord>();
  const base = computed(() => "/spaces/" + encodeURIComponent(spaceId.value)),
    runBase = computed(() => base.value + "/runs/" + encodeURIComponent(runId.value));
  async function loadNetwork(action?: "start" | "stop") {
    const path = base.value;
    const info = action ? await api<V.InviteNetwork>(path + "/network/tunnel", "POST", { action })
      : await api<V.InviteNetwork>(path + "/network");
    if (base.value === path) network.value = info;
  }
  async function loadSpaces() {
    const list = await api<V.SpaceList>("/spaces");
    spaces.value = list.spaces;
    hasLegacyV20.value = list.hasLegacyV20;
  }
  let socket: WebSocket | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    seq = 0,
    position = 0;
  async function refresh() {
    const n = ++seq;
    if (!spaceId.value) return;
    const [s, items] = await Promise.all([
      api<SpaceData>(base.value),
      api<InboxItem[]>(base.value + "/inbox")
    ]);
    if (n !== seq) return;
    const selected = s.runs.find(r => r.id === runId.value);
    const participant = selected?.participantMemberIds.includes(s.member.id);
    const r = participant ? await api<RunData>(runBase.value) : undefined;
    if (n === seq) {
      if (!selected || (!participant && !s.isSpaceAdmin)) runId.value = "";
      inbox.value = items;
      data.value = s;
      detail.value = r;
    }
  }
  function stop() {
    ++seq;
    clearTimeout(timer);
    clearTimeout(toastTimer);
    toast.value = undefined;
    pendingChat.value = undefined;
    negotiationStep.value = "";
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
      if (event.runId && event.runId === runId.value) {
        const steps: Record<string, string> = { "index.lookup": "正在查证代码仓与历史规范…",
          CLARIFY_QUERY: "正在向队友助手核对事实…", CONTRACT_DRAFT: "正在起草接口契约…" };
        const step = steps[event.kind];
        if (step) {
          negotiationStep.value = step;
          if (pendingChat.value?.runId === event.runId) pendingChat.value!.step = step;
        } else if (event.kind === "negotiation.started" || event.kind === "run.aborted") negotiationStep.value = "";
      }
      if (event.notice && event.notice.actorId !== data.value?.member.id) {
        const item = { cursor: position, runId: event.runId, text: event.notice.text, read: false };
        notices.value = [item, ...notices.value].slice(0, 60);
        toast.value = item;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toast.value = undefined; }, 5000);
        saveFeed();
      }
      if (event.kind === "feishu.connected") feishuConnected.value = { spaceId: id, sessionId: event.entityId };
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void refresh().catch(fail);
        }, 50);
    };
    ws.onclose = (event) => {
      onlineIds.value = [];
      live.value = false;
      if (event.code === 1008) {
        stop();
        data.value = detail.value = undefined;
        replies.value = []; notices.value = []; assistantOpen.value = false;
        error.value = "此空间的登录已失效，请重新加入。";
        return;
      }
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
    assistantOpen.value = false; replies.value = []; notices.value = [];
    inbox.value = [];
    network.value = undefined;
    spaceId.value = id;
    runId.value = "";
    linkedDelivery.value = undefined;
    detail.value = undefined;
    data.value = undefined;
    if (id) {
      await Promise.all([refresh(), loadNetwork().catch(fail)]);
      if (spaceId.value !== id || !data.value) return;
      const snapshot = data.value as SpaceData;
      position = snapshot.eventCursor;
      try {
        const saved = JSON.parse(sessionStorage.getItem(feedKey()) ?? "null");
        if (saved && Array.isArray(saved.items) && Number.isSafeInteger(saved.position) && saved.position <= position) {
          notices.value = saved.items; position = saved.position;
        }
      } catch { /* Start at the current snapshot if the tab's feed was cleared. */ }
      connect();
    }
  }
  async function selectRun(id: string) {
    assistantOpen.value = false;
    negotiationStep.value = "";
    runId.value = id;
    detail.value = undefined;
    await refresh();
  }
  async function grill(input: string, mode: "fast" | "full") {
    const me = data.value!.member, path = runBase.value, id = runId.value;
    const before = detail.value?.context.exchanges.length ?? 0;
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
    const exchange = await api<Exchange>(path + "/grill", "POST", { input, mode });
    if (detail.value?.run.id === id && detail.value.context.exchanges.length === before) detail.value.context.exchanges.push(exchange);
    return exchange;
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
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
    el.classList.remove("vn-focus-pulse");
    void el.offsetWidth;
    el.classList.add("vn-focus-pulse");
    el.addEventListener("animationend", () => el.classList.remove("vn-focus-pulse"), { once: true });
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
    await loadSpaces();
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
    await loadSpaces();
    if (spaces.value.length) await enter(preferredSpaceId ?? spaces.value[0]!.id);
  }
  const name = (id: string) => data.value?.members.find((m) => m.id === id)?.displayName ?? data.value?.formerMemberNames?.[id] ?? id;
  return {
    hasLegacyV20, network, inviteOrigin, inviteBadge, loadNetwork,
    notices, unread, toast, markRead, assistantOpen, replies, askAssistant, assistantAction,
    feishuConnected,
    pendingChat, negotiationStep, chatTurn, selectedRun, sharedCompute,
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
