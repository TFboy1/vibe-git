import { computed, nextTick, ref } from "vue";
import { roles } from "./labels";
import { defineStore } from "pinia";
import { v30 as V } from "@vibe-git/protocol";

type Verb = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
async function request<T>(signal: AbortSignal, path: string, method: Verb = "GET", body?: unknown, bearer?: string): Promise<T> {
  const payload = JSON.stringify(body);
  if (payload && new TextEncoder().encode(payload).length > V.MAX_REQUEST_BYTES)
    throw new Error("请求内容超过 " + V.MAX_REQUEST_BYTES / 1024 + " KiB，请缩短内容或分篇上传。");
  const res = await fetch("/api/v30" + path, {
    signal,
    method,
    credentials: "same-origin",
    headers: {
      ...(bearer ? { authorization: "Bearer " + bearer } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(payload === undefined ? {} : { body: payload })
  }).catch(() => { signal.throwIfAborted(); throw new Error("无法连接协作服务，请检查网络后重试。"); });
  const data = await res.json().catch(() => { signal.throwIfAborted(); throw new Error("协作服务响应异常（" + res.status + "），请稍后重试。"); });
  signal.throwIfAborted();
  if (!res.ok) throw Object.assign(new Error(data.error ?? "请求失败"), { code: data.code });
  return data;
}
export interface SpaceData {
  eventCursor: number;
  formerMemberNames?: Record<string, string>;
  canEditRoles: boolean;
  rbacRole?: V.SpaceRbacRole;
  defaultParticipantIds?: string[];
  isSpaceAdmin: boolean;
  canManageFeishu: boolean;
  ownershipReviews: { runId: string; taskId: string; title: string; headSha: string; paths: string[] }[];
  space: V.Space;
  sharedComputeCandidate?: boolean;
  member: V.Member;
  profileRevision?: string;
  members: V.Member[];
  runs: V.Run[];
  ledger: V.DecisionLedgerEntry[];
  clauses: V.CanonicalClause[];
}
interface InboxItem {
  runId: string;
  blockers: V.TaskSignal[];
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
export const runDraftKey = (id: string, reply = "") => "run:" + id + ":" + reply;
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
  cardRevisions?: Record<string, string>;
  draftRevision?: string;
  spec: V.ZeroTranslationSpecView | null;
  context: {
    clauses: V.CanonicalClause[];
    adrs: V.DecisionLedgerEntry[];
    exchanges: Exchange[];
    publicBoundaries: { statement: string }[];
  };
}
export const useVNext = defineStore("v30", () => {
  let session = new AbortController();
  const api = <T>(path: string, method?: Verb, body?: unknown, bearer?: string) =>
    request<T>(session.signal, path, method, body, bearer);
  const spaces = ref<V.Space[]>([]),
    spaceId = ref(""),
    runId = ref(""),
    data = ref<SpaceData>(),
    detail = ref<RunData>(),
    error = ref(""),
    syncError = ref(""),
    working = ref(false),
    live = ref(false);
  const busy = computed(() => working.value || !!syncError.value);
  const selectedRun = computed(() => data.value?.runs.find(r => r.id === runId.value));
  function canOpen(run?: V.Run) {
    return !!run && !!data.value && (data.value.isSpaceAdmin || run.participantMemberIds.includes(data.value.member.id));
  }
  const participantIds = computed(() => data.value?.defaultParticipantIds ?? data.value?.members.map(m => m.id) ?? []);
  const readOnly = computed(() => data.value?.rbacRole === "viewer");
  const canSponsor = computed(() => !data.value?.rbacRole || data.value.isSpaceAdmin || data.value.rbacRole === "sponsor");
  const canDecide = computed(() => canSponsor.value || data.value?.rbacRole === "dri");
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
  const assistantOpen = ref(false);
  const historyItems = ref<(V.AssistantReply & { prompt: string; id: number; runId: string })[]>([]);
  const replies = computed(() => historyItems.value.filter(item => item.runId === runId.value));
  const drafts = ref<Record<string, string>>({});
  const spaceDrafts = new Map<string, Record<string, string>>();
  let replyId = 0;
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
    if (cursor === undefined || toast.value?.cursor === cursor) toast.value = undefined;
    saveFeed();
  }
  async function askAssistant(message: string) {
    const session = drafts.value, topic = runId.value;
    assistantOpen.value = true;
    const prompt = V.containsCredential(message) ? "已隐藏凭据" : message;
    await chatTurn("assistant", prompt, async () => {
      const result = await api<V.AssistantReply>(base.value + "/assistant", "POST", { message, ...(topic ? { runId: topic } : {}) });
      if (session === drafts.value)
        historyItems.value = [...historyItems.value.slice(-19), { ...result, prompt, id: ++replyId, runId: topic }];
    });
  }
  async function assistantAction(reply: V.AssistantReply, approve: boolean | Record<string, string>) {
    const confirming = typeof approve === "boolean";
    const result = await api<V.AssistantReply>(base.value + (confirming ? "/assistant/confirm" : "/assistant/settings"), "POST",
      confirming ? { pendingId: reply.pendingAction!.pendingId, approve } : { form: reply.form, fields: approve });
    historyItems.value = historyItems.value.map(r => r === reply ? { ...result, prompt: r.prompt, id: r.id, runId: r.runId } : r);
  }
  const feishuConnected = ref<{ spaceId: string; sessionId: string }>();
  const inbox = ref<InboxItem[]>([]),
    onlineIds = ref<string[]>([]);
  const pendingLink = ref(""),
    linkedDelivery = ref<V.ImDeliveryRecord>();
  const base = computed(() => "/spaces/" + encodeURIComponent(spaceId.value));
  const runPath = (id: string) => base.value + "/runs/" + encodeURIComponent(id);
  const runBase = computed(() => runPath(runId.value));
  let networkRequest = 0;
  async function loadNetwork(action?: "start" | "stop") {
    const request = ++networkRequest;
    const path = base.value;
    const info = action ? await api<V.InviteNetwork>(path + "/network/tunnel", "POST", { action })
      : await api<V.InviteNetwork>(path + "/network");
    if (base.value === path && request === networkRequest) network.value = info;
  }
  async function loadSpaces() {
    const request = ++seq;
    const list = await api<V.SpaceList>("/spaces");
    if (seq !== request) return false;
    spaces.value = list.spaces;
    hasLegacyV20.value = list.hasLegacyV20;
    return true;
  }
  let socket: WebSocket | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    refreshQueued = false,
    streamUpdates = false,
    seq = 0,
    position = 0;
  function readSpace(path: string) {
    return Promise.all([api<SpaceData>(path), api<InboxItem[]>(path + "/inbox")]);
  }
  async function refresh(target = runId.value) {
    const n = ++seq;
    if (!spaceId.value) return;
    const [s, items] = await readSpace(base.value);
    if (n !== seq) return;
    const selected = s.runs.find(r => r.id === target);
    const participant = selected?.participantMemberIds.includes(s.member.id);
    const r = participant ? await api<RunData>(runPath(target)) : undefined;
    if (n === seq) {
      if (data.value?.member.id !== s.member.id) {
        await enter(s.space.id);
        return;
      }
      if (target && target !== runId.value && (!selected || (!participant && !s.isSpaceAdmin)))
        throw new Error("议题不存在或你没有查看权限。");
      if (s.rbacRole !== data.value?.rbacRole || s.isSpaceAdmin !== data.value?.isSpaceAdmin)
        historyItems.value = historyItems.value.filter(r => !r.inviteUrl && !r.form && !r.pendingAction);
      runId.value = selected && (participant || s.isSpaceAdmin) ? target : "";
      inbox.value = items;
      data.value = s;
      detail.value = r;
      syncError.value = "";
    }
  }
  // A socket push must not supersede a user-initiated navigation or a pending send.
  function backgroundRefresh() {
    if (working.value && !streamUpdates) { refreshQueued = true; return; }
    const space = spaceId.value;
    void refresh().catch(e => { if (space === spaceId.value && !syncError.value) fail(e); });
  }
  function stop(switching = false) {
    ++seq;
    ++networkRequest;
    clearTimeout(timer);
    timer = undefined;
    refreshQueued = false;
    clearTimeout(toastTimer);
    toast.value = undefined;
    pendingChat.value = undefined;
    if (!switching) {
      session.abort();
      session = new AbortController();
      working.value = streamUpdates = false;
      pendingLink.value = error.value = "";
      spaces.value = [];
      spaceDrafts.clear();
    } else if (data.value) spaceDrafts.set(feedKey(), drafts.value);
    drafts.value = {};
    syncError.value = "";
    negotiationStep.value = "";
    if (socket) {
      socket.onclose = null;
      socket.onmessage = socket.onopen = null;
      socket.close();
      socket = undefined;
    }
    live.value = false;
    onlineIds.value = [];
    data.value = detail.value = undefined;
    spaceId.value = runId.value = "";
    inbox.value = [];
    linkedDelivery.value = feishuConnected.value = network.value = undefined;
    historyItems.value = [];
    notices.value = [];
    assistantOpen.value = false;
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
          backgroundRefresh();
        }, 50);
    };
    ws.onclose = (event) => {
      onlineIds.value = [];
      live.value = false;
      if (event.code === 1008) {
        stop();
        error.value = "此空间的登录已失效，请重新加入。";
        void init().catch(fail);
        return;
      }
      if (spaceId.value === id) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          backgroundRefresh();
          connect();
        }, 1200);
      }
    };
  }
  async function enter(id: string) {
    const request = ++seq;
    const [snapshot, items] = await readSpace("/spaces/" + encodeURIComponent(id));
    if (request !== seq) return;
    // Keep the previous space usable if fetching the next one fails.
    stop(true);
    position = snapshot.eventCursor;
    inbox.value = items;
    spaceId.value = id;
    data.value = snapshot;
    drafts.value = spaceDrafts.get(feedKey()) ?? {};
    spaceDrafts.delete(feedKey());
    try {
      const saved = JSON.parse(sessionStorage.getItem(feedKey()) ?? "null");
      if (saved && Array.isArray(saved.items) && Number.isSafeInteger(saved.position) && saved.position >= 0 && saved.position <= position) {
        notices.value = saved.items; position = saved.position;
      }
    } catch { /* Start at the current snapshot if the tab's feed was cleared. */ }
    connect();
    void loadNetwork().catch(e => { if (spaceId.value === id) fail(e); });
  }
  async function selectRun(id: string, created?: { carryDraft: boolean }) {
    if (created) {
      // The run exists even if loading it fails. Never turn a retry into a second creation.
      if (pendingChat.value) pendingChat.value.runId = id;
      const draft = drafts.value[runDraftKey("")];
      // Only move text typed after sending. A starter must leave an existing home draft untouched.
      if (draft && created.carryDraft) {
        drafts.value[runDraftKey(id)] = draft;
        delete drafts.value[runDraftKey("")];
      }
      runId.value = id;
      detail.value = undefined;
    }
    if (!id) {
      ++seq;
      runId.value = "";
      detail.value = undefined;
    } else if (id !== runId.value || !detail.value) {
      await refresh(id);
      if (runId.value !== id) throw new Error("议题不存在或你没有查看权限。");
    }
    assistantOpen.value = false;
    negotiationStep.value = "";
  }
  async function grill(input: string, mode: "fast" | "full") {
    const me = data.value!.member, path = runBase.value, id = runId.value, revision = detail.value?.draftRevision;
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
        revision: data.value!.profileRevision,
        displayName: me.displayName,
        roles: [role],
        kind: ["frontend", "backend", "mobile", "infra"].includes(role) ? "code" : me.kind,
        ownedModuleIds: me.ownedModuleIds,
        defaultDelegationMode: me.defaultDelegationMode
      });
    }
    const { draftRevision, ...exchange } = await api<Exchange & { draftRevision?: string }>(path + "/grill", "POST", { input, mode, revision });
    if (detail.value?.run.id === id && detail.value.context.exchanges.length === before) {
      detail.value.draftRevision = draftRevision;
      detail.value.context.exchanges.push(exchange);
    }
    return exchange;
  }
  function fail(e: unknown) {
    if (e instanceof Error && e.name === "AbortError") return;
    error.value = e instanceof Error ? e.message : String(e);
  }
  // A confirmed write must never be replayed when only the snapshot refresh failed.
  async function act(work?: () => Promise<unknown>, { reload = true, stream = false } = {}) {
    if (working.value || (work && syncError.value)) return false;
    const { signal } = session;
    working.value = true;
    streamUpdates = stream;
    error.value = "";
    let completed = false;
    try {
      await work?.();
      if (signal.aborted) return false;
      streamUpdates = false;
      completed = true;
      if (reload && data.value) {
        refreshQueued = false;
        await refresh();
      }
    } catch (e) {
      if (signal.aborted) return false;
      if (completed) syncError.value = "操作已完成，但同步失败。无需重复提交。" + (e instanceof Error ? e.message : String(e));
      else fail(e);
      if (e instanceof Error && "code" in e && e.code === "REVISION_CONFLICT") refreshQueued = true;
    } finally {
      if (!signal.aborted) {
        streamUpdates = false;
        working.value = false;
        if (refreshQueued) {
          refreshQueued = false;
          backgroundRefresh();
        }
      }
    }
    return completed;
  }
  async function focusTarget(kind: string, id: string) {
    if (kind !== "ledger") assistantOpen.value = false;
    await nextTick();
    const el = document.getElementById(kind === "ledger" ? id : "vn-" + kind + "-" + id);
    if (!el) {
      error.value = kind === "fact" || kind === "ledger" ? "找不到此引用的原文，请刷新后重试。" : "这项待办已更新，请查看当前议题。";
      return;
    }
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement && !parent.open) {
        parent.classList.add("vn-reveal");
        parent.open = true;
        const opened = parent;
        requestAnimationFrame(() => opened.classList.remove("vn-reveal"));
      }
    }
    const scroller = el.closest(".vn-scroll, .vn-drawer-content");
    el.scrollIntoView({ block: scroller && el.offsetHeight >= scroller.clientHeight * .75 ? "start" : "center" });
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.classList.remove("vn-focus-pulse");
      void el.offsetWidth;
      el.classList.add("vn-focus-pulse");
      el.onanimationend = event => {
        if (event.target !== el || event.animationName !== "vn-focus-flash") return;
        el.classList.remove("vn-focus-pulse");
        el.onanimationend = null;
      };
    }
  }
  async function openTarget(target: V.DeepLinkTarget) {
    await enter(target.spaceId);
    await selectRun(target.runId);
    if (target.targetKind === "delivery")
      linkedDelivery.value = await api<V.ImDeliveryRecord>(
        base.value + "/im/deliveries/" + encodeURIComponent(target.targetId)
      );
    await focusTarget(target.targetKind, target.targetId);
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
      if (target.status === "gone") {
        pendingLink.value = "";
        await init();
      }
      if (target.status === "gone" || credential) error.value = target.message;
      return;
    }
    pendingLink.value = "";
    if (await loadSpaces()) await openTarget(target);
  }
  async function init(preferredSpaceId?: string) {
    const url = new URL(location.href),
      ticket = url.searchParams.get("ticket");
    if (ticket) {
      url.searchParams.delete("ticket");
      history.replaceState(history.state, "", url.pathname + url.search + url.hash);
      pendingLink.value = ticket;
      await unlockLink();
      return;
    }
    if (!await loadSpaces()) return;
    if (spaces.value.length) await enter(preferredSpaceId ?? spaces.value[0]!.id);
    else if (spaceId.value) stop();
  }
  const name = (id: string) => data.value?.members.find((m) => m.id === id)?.displayName ?? data.value?.formerMemberNames?.[id] ?? id;
  return {
    hasLegacyV20, network, inviteOrigin, inviteBadge, loadNetwork,
    notices, unread, toast, markRead, assistantOpen, replies, drafts, askAssistant, assistantAction,
    feishuConnected,
    pendingChat, negotiationStep, chatTurn, selectedRun, canOpen, participantIds, sharedCompute, readOnly, canSponsor, canDecide,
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
    syncError,
    working,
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
