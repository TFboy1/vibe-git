<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import AmbientBreath from "./AmbientBreath.vue";
import BrandLogo from "./BrandLogo.vue";
import { runDraftKey, useVNext } from "./store";
import { backends, kinds, modes, cardNeedsMe, roles, shortSha, statuses, anchorLabel, starterPrompts } from "./labels";
import AiSetupPage from "./AiSetupPage.vue";
import OnboardingGuide from "./OnboardingGuide.vue";
import ChatComposer from "./ChatComposer.vue";
import AssistantPanel from "./AssistantPanel.vue";
import MemberSettings from "./MemberSettings.vue";
import GovernancePanel from "./GovernancePanel.vue";
import RunWorkbench from "./RunWorkbench.vue";
import RunMenu from "./RunMenu.vue";
import KnowledgePanel from "./KnowledgePanel.vue";
import WorkspaceAlert from "./WorkspaceAlert.vue";
import MarkdownView from "./MarkdownView.vue";
import { pulseEarTwitch, setAmbientState } from "./breathBus";
import { usePointerLight } from "./usePointerLight";
import "./vnext.css";
const s = useVNext(),
  initialInvite = new URLSearchParams(location.hash.slice(1));
const fromInvite = ref(initialInvite.has("space") && initialInvite.has("invite"));
const directEntry = fromInvite.value || new URLSearchParams(location.search).has("ticket");
function preference(key: string, value?: boolean) {
  try {
    if (value === true) localStorage.setItem(key, "1");
    if (value === false) localStorage.removeItem(key);
    return localStorage.getItem(key) === "1";
  } catch { return false; }
}
const guide = ref<""|"choice"|"feishu"|"web">(!directEntry && !preference("vn-guide-seen") ? "choice" : "");
function guidePath(path:typeof guide.value) {
  guide.value=path;settings.value?.close();settingsOpen.value=false;
  if (!path) preference("vn-guide-seen", true);
}
const setup = ref(fromInvite.value),
  joining = ref(fromInvite.value),
  name = ref(""),
  spaceName = ref(""),
  inviteText = ref(fromInvite.value ? location.href : "");
const credential = ref(""),
  ready = ref(false),
  loadFailed = ref(false),
  invitation = ref(""),
  copied = ref(false);
const inviteParams = computed(() => {
  if (!joining.value) return;
  try {
    const url = new URL(inviteText.value);
    if (url.protocol === "https:" || url.protocol === "http:") return new URLSearchParams(url.hash.slice(1));
  } catch { /* The invitation may still be incomplete. */ }
});
const existingSpace = computed(() => s.spaces.find(x => x.id === inviteParams.value?.get("space")));
const settings = ref<HTMLDialogElement>(),
  drawerMain = ref<HTMLElement>(),
  settingsOpen = ref(false),
  section = ref<"member" | "knowledge" | "ledger" | "governance">("member");
const visited = reactive(new Set<typeof section.value>());
watch([settingsOpen, section], ([open, id]) => {
  if (open) visited.add(id);
  else visited.clear();
  if (drawerMain.value) drawerMain.value.scrollTop = 0;
});
const viewport = window.matchMedia("(width < 768px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const visibleHeight = ref<string>();
function fitViewport() {
  const view = window.visualViewport;
  // A software keyboard can shrink only the visual viewport. Let pinch zoom pan normally.
  visibleHeight.value = view && view.scale === 1 && view.height > 0 && view.height < window.innerHeight - 1
    ? view.height + "px" : undefined;
}
const narrow = ref(viewport.matches), sidebar = ref<HTMLElement>(), sidebarOpen = ref(false);
const homeStage = ref<HTMLElement>();
const homeLight = usePointerLight(homeStage);
const chat = ref<HTMLElement>();
// Follow the same input between the centered welcome view and the bottom of a conversation.
let glide: Animation | undefined;
function stopGlide() {
  glide?.cancel();
  glide = undefined;
}
watch([() => !!s.runId || !!s.pendingChat || s.assistantOpen, () => s.detail?.run.id], async () => {
  const before = chat.value?.querySelector(".vn-composer");
  if (!before) return;
  const focused = document.activeElement === before.querySelector("textarea");
  const bottom = before.getBoundingClientRect().bottom;
  await nextTick();
  stopGlide();
  const after = chat.value?.querySelector<HTMLElement>(".vn-composer");
  if (!after) return;
  if (focused && document.activeElement === document.body) after.querySelector("textarea")?.focus({ preventScroll: true });
  const shift = bottom - after.getBoundingClientRect().bottom;
  if (Math.abs(shift) > 12 && !reducedMotion.matches) {
    glide = after.animate?.([{ transform: `translateY(${shift}px)` }, { transform: "none" }],
      { duration: 325, easing: "cubic-bezier(.28,.75,.26,1)" });
  }
});
function closeSidebar() {
  if (sidebar.value instanceof HTMLDialogElement && sidebar.value.open) sidebar.value.close();
  sidebarOpen.value = false;
}
function openSidebar() {
  if (sidebar.value instanceof HTMLDialogElement) {
    sidebar.value.showModal();
    sidebarOpen.value = true;
  }
}
function resizeSidebar() {
  closeSidebar();
  narrow.value = viewport.matches;
}
const settingsMeta = {
  member: {
    aria: "我的资料与 AI 算力",
    label: "个人与 AI",
    icon: "agent",
    title: "个人资料与 AI 助手",
    desc: "管理你的协作身份、AI 连接方式，以及队友加入链接。"
  },
  knowledge: {
    aria: "代码仓与文档",
    label: "代码与文档",
    icon: "folder",
    title: "代码仓库与需求文档",
    desc: "关联只读仓库和需求文档，供 AI 核对代码、接口与验收条件。"
  },
  ledger: {
    aria: "生效规范与历史决议",
    label: "规范与决议",
    icon: "document",
    title: "团队规范与历史决议",
    desc: "查看生效的团队约定，追溯每项决议的理由和依据。"
  },
  governance: {
    aria: "通知与团队治理",
    label: "通知与治理",
    icon: "shield",
    title: "协作效率、私聊与权限",
    desc: "查看闭环效率与 AI 用量，配置成员私聊提醒和空间权限。"
  }
} as const;
const settingsIndex = computed(() => Object.keys(settingsMeta).indexOf(section.value));
const railCollapsed = ref(false);
const todoList = ref<HTMLDetailsElement>();
const orbPalette = ["#9bf0d9", "#7be0ff", "#f7ce84", "#fb8ca3", "#b8a8ff"] as const;
const memberOrbColor = (index: number) => orbPalette[index % orbPalette.length];
const connected = computed(() => {
  const primary = s.data?.member.computeBackend.primary;
  return s.sharedCompute || primary?.kind === "codex_local" || (primary?.kind === "orca_orchestration" && !!primary.orcaAgentId) ||
    (primary?.kind === "api_key" && !!primary.credentialVaultRef);
});
const skipKey = computed(() => s.data ? "vn-ai-skip:" + s.data.space.id + ":" + s.data.member.id : "");
const aiSkipped = ref(false), aiRequested = ref(false);
watch(skipKey, key => {
  aiSkipped.value = !!key && preference(key);
  aiRequested.value = false;
  settings.value?.close();
  settingsOpen.value = false;
  sidebarOpen.value = false;
}, { immediate: true });
watch(connected, value => { if (value) aiRequested.value = false; });
function skipAi() {
  preference(skipKey.value, true);
  aiRequested.value = false;
  aiSkipped.value = true;
}
function openAi() {
  aiRequested.value = true;
  setup.value = false;
  guidePath("");
}
const nextRunOptions = () => ({
  title: "",
  members: null as string[] | null,
  parent: "",
  depends: [] as string[],
  rounds: 3,
  tokens: 100000,
  time: 300000
});
const options = reactive(nextRunOptions());
const showOwnership = ref(""),
  approval = ref(""),
  retry = ref<{ runId: string; text: string }>();
let feedbackTimer: ReturnType<typeof setTimeout>;
const bell = ref<HTMLDetailsElement>();
function dismissMenus(event: Event) {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>(".vn-bell[open], .vn-run-menu[open]"))
    if (!menu.contains(event.target as Node)) menu.open = false;
}
async function openNotice(item: (typeof s.notices)[number]) {
  if (bell.value) bell.value.open = false;
  if (item.runId) await pickRun(item.runId);
  s.markRead(item.cursor);
}
async function manageMember(id: string, unlink: boolean) {
  if (!window.confirm((unlink ? "解绑" : "移出") + "「" + s.name(id) + "」" + (unlink ? "的飞书身份？" : "并撤销其登录？历史决议保留署名。"))) return;
  await s.act(() => s.api(s.base + "/members/" + encodeURIComponent(id) + (unlink ? "/feishu" : ""), "DELETE"));
}
watch(
  () => s.spaceId,
  (next, prev) => {
    if (prev && next && next !== prev) pulseEarTwitch();
    invitation.value = "";
    copied.value = false;
    showOwnership.value = "";
    retry.value = undefined;
    Object.assign(options, nextRunOptions());
  }
);
watch(
  () => s.notices[0]?.cursor,
  (next, prev) => {
    if (next && next > (prev ?? 0) && s.toast) pulseEarTwitch();
  }
);
watch([() => s.inviteOrigin, () => s.data?.canEditRoles], () => { invitation.value = ""; copied.value = false; });
function onGlobalKey(e: KeyboardEvent) {
  if (e.key === "Escape" && !e.isComposing) {
    const menu = document.querySelector<HTMLDetailsElement>(".vn-bell[open], .vn-run-menu[open]");
    if (menu) {
      e.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "," && settings.value && !e.isComposing && !e.repeat) {
    e.preventDefault();
    if (settings.value.open) settings.value.close();
    else openSettings();
  }
}
async function boot() {
  ready.value = false;
  loadFailed.value = !await s.act(() => s.init(), { reload: false });
  ready.value = true;
}
onMounted(() => {
  fitViewport();
  window.visualViewport?.addEventListener("resize", fitViewport);
  viewport.addEventListener("change", resizeSidebar);
  reducedMotion.addEventListener("change", stopGlide);
  window.addEventListener("keydown", onGlobalKey);
  document.addEventListener("pointerdown", dismissMenus);
  document.addEventListener("focusin", dismissMenus);
  void boot();
});
onBeforeUnmount(() => {
  window.visualViewport?.removeEventListener("resize", fitViewport);
  viewport.removeEventListener("change", resizeSidebar);
  reducedMotion.removeEventListener("change", stopGlide);
  window.removeEventListener("keydown", onGlobalKey);
  document.removeEventListener("pointerdown", dismissMenus);
  document.removeEventListener("focusin", dismissMenus);
  clearTimeout(feedbackTimer);
  stopGlide();
  setAmbientState("calm", false);
  s.stop();
});
async function openSettings() {
  closeSidebar();
  settingsOpen.value = true;
  await nextTick();
  if (settingsOpen.value && !settings.value?.open) settings.value?.showModal();
  void s.loadNetwork().catch(s.fail);
}
function openSetup() {
  closeSidebar();
  fromInvite.value = false;
  setup.value = true;
  joining.value = false;
  inviteText.value = "";
  name.value = "";
  spaceName.value = "";
}
function exitSetup() {
  if (fromInvite.value) history.replaceState(history.state, "", location.pathname + location.search);
  setup.value = false;
  fromInvite.value = false;
  inviteText.value = "";
  joining.value = false;
  guidePath("");
}
async function enroll() {
  if (existingSpace.value) {
    if (existingSpace.value.id !== s.spaceId) await s.enter(existingSpace.value.id);
    exitSetup();
    return;
  }
  const profile = {
    displayName: name.value.trim(),
    kind: "stakeholder",
    roles: ["pm"],
    ownedModuleIds: [],
    defaultDelegationMode: "tiered"
  };
  let path = "/spaces",
    body: object = { name: spaceName.value.trim() || "我的协作空间", profile };
  if (joining.value) {
    const params = inviteParams.value;
    if (!params) throw Error("请粘贴完整的邀请链接");
    const space = params.get("space"),
      token = params.get("invite");
    if (!space || !token) throw Error("邀请链接缺少空间或邀请码");
    path += "/" + encodeURIComponent(space) + "/join";
    body = { profile, invite: token };
  }
  const result = await s.api<{ space: V.Space }>(path, "POST", body);
  if (!s.spaces.some(x => x.id === result.space.id)) s.spaces.push(result.space);
  try {
    await s.enter(result.space.id);
  } catch (e) {
    loadFailed.value = !s.data;
    throw e;
  } finally {
    if (guide.value !== "feishu") exitSetup();
  }
}
async function copyInvite() {
  await s.loadNetwork();
  const { invite } = await s.api<{ invite: string }>(s.base + "/invites", "POST");
  const url = new URL("/vnext", s.inviteOrigin);
  url.hash = new URLSearchParams({ space: s.spaceId, invite }).toString();
  try {
    await navigator.clipboard.writeText(url.href);
    copied.value = true;
    invitation.value = "";
  } catch {
    copied.value = false;
    invitation.value = url.href;
    await nextTick();
    document.querySelector<HTMLInputElement>("#vn-invite")?.select();
  }
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    copied.value = false;
  }, 3500);
}
async function pickRun(id: string) {
  closeSidebar();
  if (todoList.value) todoList.value.open = false;
  showOwnership.value = "";
  await s.selectRun(id);
}
async function resend() {
  if (!retry.value || retry.value.runId !== s.runId) return;
  const { text } = retry.value;
  s.assistantOpen = false;
  await s.chatTurn("run", text, () => s.grill(text, "fast"));
  retry.value = undefined;
}
function start(text: string) {
  return s.chatTurn("run", text, () => startRun(text));
}
async function startRun(text: string) {
  if (!s.canSponsor || !s.data) throw new Error("当前身份无法发起议题，请联系空间管理员。");
  const carryDraft = !s.drafts[runDraftKey("")];
  if (![options.rounds, options.tokens, options.time].every(n => Number.isSafeInteger(n) && n > 0) || options.rounds > 3)
    throw new Error("请在「个人与 AI」检查下一议题的预算。轮数应为 1 到 3，词元和时间预算须为正整数。");
  const run = await s.api<V.Run>(s.base + "/runs", "POST", {
    title: options.title.trim() || Array.from(text.split("\n")[0]!).slice(0, 38).join(""),
    objective: text,
    participantMemberIds: s.participantIds.filter(id => !options.members || options.members.includes(id)),
    dependsOnRunIds: options.depends,
    ...(options.parent ? { parentRunId: options.parent } : {}),
    negotiationConfig: { tokenBudget: options.tokens, maxRounds: options.rounds, timeBudgetMs: options.time }
  });
  Object.assign(options, nextRunOptions());
  retry.value = { runId: run.id, text };
  await s.selectRun(run.id, { carryDraft });
  await s.grill(text, "fast");
  retry.value = undefined;
}
const todos = computed(() => {
  if (!s.data || s.readOnly) return [];
  const result = (s.canDecide ? s.data.ownershipReviews : []).map((r) => ({
    runId: r.runId,
    id: r.taskId,
    kind: "owner",
    text: "确认变更路径"
  }));
  for (const group of s.inbox) {
    const add = (kind: string, id: string, text: string) => result.push({ runId: group.runId, kind, id, text });
    group.blockers?.forEach(b => add("blocker", b.id, "查看交付阻塞"));
    group.asks.forEach((a) => add("ask", a.id, "回答助手提问"));
    group.cards.filter((c) => (s.canDecide || c.status === "AWAITING_COSIGN") && cardNeedsMe(c, s.data!.member.id)).forEach((c) => add("decision", c.id, "处理决策"));
    if (group.signoff) add("signoff", group.signoff, "签收最终共识");
    group.confirmableTaskIds.forEach((id) => add("task", id, "验收任务"));
  }
  return result;
});
const review = computed(() => s.canDecide ? s.data?.ownershipReviews.find((r) => r.runId + "/" + r.taskId === showOwnership.value) : undefined);
watch(() => review.value?.headSha, () => { approval.value = ""; });
async function handle(item: (typeof todos.value)[number]) {
  if (todoList.value) todoList.value.open = false;
  if (item.kind === "owner") {
    showOwnership.value = item.runId + "/" + item.id;
    approval.value = "";
    await nextTick();
    document.getElementById("vn-owner-review")?.focus();
    return;
  }
  await pickRun(item.runId);
  await s.focusTarget(item.kind, item.id);
}
const runName = (id: string) => s.data?.runs.find((r) => r.id === id)?.title ?? "议题";
const topics = computed(() => {
  const active: V.Run[] = [], history: V.Run[] = [];
  for (const run of [...s.data?.runs ?? []].reverse())
    (["COMPLETED", "ABORTED"].includes(run.status) ? history : active).push(run);
  return { active, history };
});
watch(
  [() => s.working, () => !!s.pendingChat, () => s.detail?.run.status, () => todos.value.length, settingsOpen, sidebarOpen],
  ([isBusy, hasPending, runStatus, todoCount, settings, sidebar]) => {
    const thinking = Boolean(isBusy || hasPending || runStatus === "NEGOTIATING");
    const tone = runStatus === "NEGOTIATING" || hasPending ? "thinking" : todoCount > 0 ? "attention" : "calm";
    setAmbientState(tone, thinking, settings || sidebar);
  },
  { immediate: true }
);
</script>
<template>
  <section class="vnext">
    <AmbientBreath />
    <Teleport to="#vn-legacy-entry" v-if="s.hasLegacyV20"><RouterLink class="vn-legacy" to="/">旧版工作台 ↗</RouterLink></Teleport>
    <Transition name="vn-slide-down">
      <WorkspaceAlert v-if="!settingsOpen && !sidebarOpen && (s.syncError || s.error)" />
    </Transition>
    <div v-if="!ready && !s.data" class="vn-enroll vn-thinking" role="status">正在连接协作空间…</div>
    <div v-else-if="loadFailed && !s.data && !s.pendingLink" class="vn-panel vn-enroll">
      <h2>暂时无法打开协作空间</h2>
      <p>请检查网络和协作服务，连接恢复后即可继续。</p>
      <button class="primary" :disabled="s.busy" @click="boot">重新连接</button>
    </div>
    <form
      v-else-if="s.pendingLink"
      class="vn-panel vn-enroll"
      @submit.prevent="
        s.act(async () => {
          await s.unlockLink(credential);
          credential = '';
        }, { reload: false })
      "
    >
      <div class="vn-brand-intro"><h1>打开我的待办</h1><BrandLogo variant="stage" /></div>
      <label>本人空间 API 凭证<input required type="password" autocomplete="off" v-model="credential" /></label
      ><button class="primary" :disabled="s.busy || !credential.trim()">打开待办</button>
      <button type="button" :disabled="s.busy" @click="s.pendingLink = ''; credential = ''; boot()">返回工作区</button>
    </form>
    <OnboardingGuide v-else-if="guide || setup || !s.data" :path="guide" :connected="connected" :copied="copied" :invitation="invitation"
      @path="guidePath" @connect="openAi" @invite="s.act(copyInvite, { reload: false })"
      @compose="guidePath(''); pickRun('')" @start="text => s.act(async () => { guidePath(''); await pickRun(''); await start(text); })">
      <template #enroll><form class="vn-panel vn-enroll" @submit.prevent="s.act(enroll, { reload: false })">
      <div class="vn-brand-intro">
        <div><h1>{{ joining ? "加入协作空间" : "创建协作空间" }}</h1><p>和队友在同一个空间里，把需求聊清楚。</p></div>
        <BrandLogo v-if="!guide" variant="stage" />
      </div>
      <div v-if="!fromInvite" class="vn-segment">
        <button type="button" :aria-pressed="!joining" @click="joining = false">创建新空间</button
        ><button type="button" :aria-pressed="joining" @click="joining = true">用邀请链接加入</button>
      </div>
      <label v-if="!existingSpace">你的名字<input required autofocus autocomplete="name" v-model.trim="name" /></label>
      <label v-if="joining && (!fromInvite || !inviteText)"
        >邀请链接<input type="url" required v-model.trim="inviteText"
      /></label>
      <label v-if="!joining">团队或项目名（选填）<input v-model.trim="spaceName" placeholder="我的协作空间" /></label>
      <p v-if="existingSpace" class="vn-connected">你已加入「{{ existingSpace.name }}」，可以直接使用当前身份进入。</p>
      <div class="vn-actions">
        <button class="primary" :disabled="s.busy || (!existingSpace && !name)">{{ existingSpace ? "进入已有空间" : joining ? "加入" : "创建并进入" }}</button>
        <button v-if="s.data || fromInvite" type="button" :disabled="s.busy" @click="exitSetup">{{ s.data ? "返回对话" : "不用此邀请" }}</button>
      </div>
    </form></template></OnboardingGuide>
    <AiSetupPage v-else-if="!s.readOnly && !connected && (aiRequested || (!aiSkipped && !s.runId))" :key="skipKey" @skip="skipAi" />
    <div v-else class="vn-layout" :class="{ 'is-rail-collapsed': railCollapsed && !narrow }" :style="{ '--vn-viewport': visibleHeight }">
      <Teleport to="#vn-notifications">
        <details ref="bell" class="vn-bell vnext">
          <summary aria-label="团队通知" :aria-description="s.unread ? s.unread + ' 条未读通知' : '没有未读通知'" title="团队通知">
            <span v-if="narrow && s.toast" class="vn-notice-new" role="status" :key="s.toast.cursor">新通知</span>
            <Icon :key="s.notices[0]?.cursor" name="bell" :class="{ 'vn-bell-ring': s.toast }" :size="17" />
            <b v-if="s.unread" :key="'count-'+s.unread">{{ s.unread > 99 ? '99+' : s.unread }}</b>
          </summary>
          <section class="vn-notice-pop"><header class="vn-head"><h3>团队通知</h3><button :disabled="!s.unread" @click="s.markRead()">全部已读</button></header>
            <p v-if="!s.notices.length" class="vn-muted">暂时没有新的团队动态。</p>
            <button v-for="item in s.notices" :key="item.cursor" class="vn-notice-item" :class="{ unread: !item.read }" :disabled="s.busy" @click="s.act(() => openNotice(item), { reload: false })">
              <span>{{ item.text }}<small v-if="item.runId">{{ runName(item.runId) }} ↗</small></span>
            </button>
          </section>
        </details>
        <Transition name="vn-toast">
          <div v-if="s.toast && !narrow" :key="s.toast.cursor" class="vnext vn-live-toast" role="status">
            <button :disabled="s.busy" :title="s.toast.text" @click="s.toast && s.act(() => openNotice(s.toast!), { reload: false })">{{ s.toast.text }}</button>
            <button aria-label="关闭通知提示" @click="s.toast = undefined"><Icon name="close" :size="14" /></button>
          </div>
        </Transition>
      </Teleport>
      <Teleport to="#vn-navigation">
        <button v-if="narrow" type="button" class="vn-menu-toggle"
          aria-controls="vn-sidebar" aria-haspopup="dialog" :aria-expanded="sidebarOpen" @click="openSidebar">☰ 议题与成员</button>
        <button v-else type="button" class="vn-rail-toggle"
          :aria-label="railCollapsed ? '展开侧栏' : '折叠侧栏'" :title="railCollapsed ? '展开侧栏' : '折叠侧栏'"
          aria-controls="vn-sidebar" :aria-expanded="!railCollapsed" @click="railCollapsed = !railCollapsed">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2.5"/><path d="M6 2.5v11"/>
          </svg>
        </button>
      </Teleport>
      <component :is="narrow ? 'dialog' : 'aside'" ref="sidebar" id="vn-sidebar" class="vn-sidebar" aria-label="议题与成员"
        :inert="!narrow && railCollapsed"
        @close="sidebarOpen = false" @click="$event.target === sidebar && closeSidebar()">
        <div class="vn-sidebar-body">
        <header class="vn-sidebar-brand">
          <RouterLink to="/vnext" aria-label="Vibe-Git 首页" @click.exact="!s.busy && pickRun('')"><BrandLogo variant="lockup" /></RouterLink>
          <button v-if="narrow" class="vn-sidebar-close" aria-label="关闭议题与成员" @click="closeSidebar"><Icon name="close" /></button>
        </header>
        <WorkspaceAlert v-if="sidebarOpen && (s.syncError || s.error)" />
        <div class="vn-space">
          <div class="vn-space-select-wrap">
            <span class="vn-space-icon" aria-hidden="true"><Icon name="room" :size="14" /></span>
            <select
              aria-label="切换空间"
              title="切换项目空间"
              :value="s.spaceId"
              :disabled="s.busy"
              @change="closeSidebar(); s.act(() => s.enter(($event.target as HTMLSelectElement).value), { reload: false })"
            >
              <option v-for="x in s.spaces" :key="x.id" :value="x.id">{{ x.name }}</option>
            </select>
            <svg class="vn-space-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>
            </svg>
          </div>
          <button class="vn-space-add" aria-label="新建或加入空间" title="新建或加入项目空间" :disabled="s.busy" @click="openSetup">
            <Icon name="plus" :size="14" />
          </button>
        </div>
        <button class="vn-new" :disabled="s.busy" @click="s.act(() => pickRun(''), { reload: false })"><Icon :name="s.canSponsor ? 'plus' : 'room'" :size="15" />{{ s.canSponsor ? "新议题" : "空间首页" }}</button>
        <nav class="vn-topics" aria-label="协作议题">
          <h2>协作议题 <small v-if="topics.active.length">{{ topics.active.length }}</small></h2>
          <p v-if="!s.data.runs.length" class="vn-muted">还没有议题</p>
          <TransitionGroup name="vn-topic-list">
          <button
            v-for="r in topics.active"
            :key="r.id"
            :aria-pressed="s.runId === r.id"
            :disabled="s.busy || !s.canOpen(r)"
            :title="r.title + ' · ' + statuses[r.status]"
            @click="s.act(() => pickRun(r.id), { reload: false })"
          >
            <i class="vn-dot" :class="r.status.toLowerCase()"></i>
            <span>{{ r.title }}</span>
            <small>{{ statuses[r.status] }}</small>
          </button>
          </TransitionGroup>
          <details v-if="topics.history.length" class="vn-history"><summary>历史议题（{{ topics.history.length }}）</summary>
            <button v-for="r in topics.history" :key="r.id" :aria-pressed="s.runId === r.id"
              :disabled="s.busy || !s.canOpen(r)"
              :title="r.title + ' · ' + statuses[r.status]"
              @click="s.act(() => pickRun(r.id), { reload: false })"><i class="vn-dot" :class="r.status.toLowerCase()"></i><span>{{ r.title }}</span><small>{{ statuses[r.status] }}</small></button>
          </details>
        </nav>
        <div class="vn-rail-dock">
          <section class="vn-members" aria-label="空间成员">
            <div class="vn-dock-row">
              <div class="vn-orb-summary" :title="s.data.members.map(m => m.displayName).join(' · ')">
                <Icon name="people" :size="15" />
                <span class="vn-online-count" :class="{ reconnecting: !s.live }" role="status">{{ s.live ? s.onlineIds.length + " 人在线" : "正在重连…" }}</span>
              </div>
              <button
                class="vn-invite"
                :class="{ 'vn-copied': copied }"
                :aria-label="copied ? '邀请链接已复制' : '邀请队友（复制链接）'"
                :title="!s.data.canEditRoles ? '邀请队友需要空间管理员权限' : copied ? '邀请链接已复制' : '邀请队友（复制链接）'"
                :disabled="s.busy || !s.data.canEditRoles"
                @click="s.act(copyInvite, { reload: false })"
              >
                <Icon :name="copied ? 'check' : 'plus'" :size="13" />{{ copied ? "已复制" : "邀请" }}
              </button>
            </div>
            <div class="vn-member-pills">
              <span
                v-for="(m, idx) in s.data.members"
                :key="m.id"
                class="vn-member"
                :class="{ offline: !s.onlineIds.includes(m.id) }"
                :title="m.displayName + (s.onlineIds.includes(m.id) ? '（在线）' : '（离线）')"
              >
                <i
                  class="vn-dot"
                  :class="{ offline: !s.onlineIds.includes(m.id) }"
                  :style="{ background: s.onlineIds.includes(m.id) ? memberOrbColor(idx) : undefined }"
                ></i>
                <span>{{ m.displayName }}<em v-if="m.id === s.data.member.id">我</em></span>
              </span>
            </div>
            <small v-if="s.network && s.data.canEditRoles" class="vn-invite-badge">{{ s.inviteBadge }}</small>
            <input
              v-if="invitation && s.data.canEditRoles"
              id="vn-invite"
              aria-label="手动复制邀请链接"
              :value="invitation"
              readonly
              @focus="($event.target as HTMLInputElement).select()"
            />
          </section>
          <div class="vn-dock-actions">
              <button
                class="vn-dock-icon"
                aria-label="使用引导 / 飞书接入"
                title="使用引导 / 飞书接入"
                :disabled="s.busy" @click="closeSidebar(); guidePath('choice')"
              >
                <Icon name="book" :size="15" />使用引导
              </button>
              <button
                class="vn-dock-icon"
                aria-label="更多与设置"
                title="更多与设置 (Ctrl / ⌘ + ,)"
                @click="openSettings"
              >
                <Icon name="settings" :size="15" />设置
              </button>
          </div>
        </div>
        </div>
      </component>
      <section ref="chat" class="vn-chat" aria-label="协作对话">
        <Transition name="vn-fade">
          <div v-if="s.working && !s.pendingChat" class="vn-busy-bar" aria-hidden="true"></div>
        </Transition>
        <Transition name="vn-slide-up">
          <button v-if="!connected && !s.readOnly" class="vn-ai-pill" :disabled="s.busy" @click="openAi">未连接 AI · 去连接 →</button>
        </Transition>
        <Transition name="vn-slide-up">
          <div v-if="todos.length" class="vn-todo">
            <strong>轮到你了 · {{ todos.length }} 项待办</strong>
            <button :disabled="s.busy" @click="s.act(() => handle(todos[0]!), { reload: false })">{{ todos[0]!.text }} <Icon name="arrow" :size="14" /></button>
            <details v-if="todos.length > 1" ref="todoList">
              <summary>查看全部</summary>
              <button v-for="t in todos" :key="t.runId + t.kind + t.id" :disabled="s.busy" @click="s.act(() => handle(t), { reload: false })">{{ runName(t.runId) }} · {{ t.text }}</button>
            </details>
          </div>
        </Transition>
        <form
          v-if="review"
          class="vn-panel vn-review"
          tabindex="-1"
          id="vn-owner-review"
          @submit.prevent="
            s.act(() =>
              s.api(
                s.base +
                  '/runs/' +
                  encodeURIComponent(review!.runId) +
                  '/tasks/' +
                  encodeURIComponent(review!.taskId) +
                  '/approve-ownership',
                'POST',
                { headSha: review!.headSha, note: approval }
              )
            )
          "
        >
          <h3>确认变更路径 · {{ review.title }}</h3>
          <small :title="review.headSha">{{ shortSha(review.headSha) }} · {{ review.paths.join("、") }}</small>
          <label>核对说明<input required v-model.trim="approval" /></label>
          <div class="vn-actions">
            <button class="primary" :disabled="s.busy || !approval">确认这些路径</button>
            <button type="button" @click="showOwnership = ''">稍后处理</button>
          </div>
        </form>
        <div
          v-if="s.linkedDelivery && s.linkedDelivery.runId === s.runId"
          class="vn-panel"
          :id="'vn-delivery-' + s.linkedDelivery.id"
        >
          <header class="vn-head"><h3>本次私聊待办</h3><button @click="s.linkedDelivery = undefined" aria-label="关闭私聊待办"><Icon name="close" :size="15" /></button></header>
          <button
            v-for="item in s.linkedDelivery.items"
            :key="item.kind + item.targetId"
            @click="
              s.focusTarget(
                {
                  HUMAN_ASK_REQUIRED: 'ask',
                  DECISION_CARD_ASSIGNED: 'decision',
                  SIGNOFF_READY: 'signoff',
                  LOCAL_RUNNER_OFFLINE: 'runner'
                }[item.kind],
                item.targetId
              )
            "
          >
            {{
              {
                HUMAN_ASK_REQUIRED: "回答追问",
                DECISION_CARD_ASSIGNED: "处理决策",
                SIGNOFF_READY: "签收共识",
                LOCAL_RUNNER_OFFLINE: "处理本机离线"
              }[item.kind]
            }}
          </button>
        </div>
        <div v-if="retry?.runId === s.runId && s.detail?.run.status === 'GRILLING' && !s.detail.context.exchanges.length && !s.busy" class="vn-note">
          议题已创建，首条消息尚未送达。<button @click="s.act(resend)">重发首条消息</button>
        </div>
        <RunWorkbench v-if="s.detail" :key="'run-' + s.detail.run.id" :connected="connected" class="vn-view-enter" />
        <div v-else-if="s.selectedRun && s.data.isSpaceAdmin && !s.selectedRun.participantMemberIds.includes(s.data.member.id)" :key="'admin-' + s.selectedRun.id" class="vn-run vn-view-enter">
          <header class="vn-topic-head"><small>{{ statuses[s.selectedRun.status] }}</small><div class="vn-head">
            <h2>{{ s.selectedRun.title }}</h2><RunMenu :run="s.selectedRun" /></div><p>{{ s.selectedRun.objective }}</p></header>
          <AssistantPanel v-if="s.assistantOpen" key="assistant" class="vn-view-enter" />
          <ChatComposer placeholder="询问空间助手…" />
        </div>
        <div
          v-else-if="!s.runId || s.pendingChat"
          key="new-chat"
          ref="homeStage"
          class="vn-new-chat vn-stage-host vn-view-enter"
          @pointermove="homeLight.onPointerMove"
          @pointerleave="homeLight.onPointerLeave"
        >
          <div class="vn-stage-atmosphere" aria-hidden="true"></div>
          <AssistantPanel v-if="s.assistantOpen" key="assistant" class="vn-view-enter" />
          <div v-else-if="!s.pendingChat" key="welcome" class="vn-welcome">
              <BrandLogo variant="stage" />
              <h1 class="vn-hero-title">{{ s.canSponsor ? "想和团队对齐什么？" : s.data.space.name }}</h1>
              <p v-if="!s.canSponsor">{{ s.readOnly ? "当前为只读身份，可查看你参与的议题。" : "从议题列表继续讨论，或向空间助手询问团队进度。" }}</p>
              <p v-else-if="!connected">连接 AI 后即可发起议题。你也可以先输入 /status 查看团队进度。</p>
              <p v-else>发一句话开启议题。我会整理你的要求，再和队友的助手核对。</p>
          </div>
          <ChatComposer
            :send="s.canSponsor ? start : undefined"
            :disabled="!connected"
            placeholder="例如：登录自动续期，兼容老客户端…"
          />
          <div v-if="!s.assistantOpen && !s.pendingChat && s.canSponsor && connected" class="vn-starters">
            <small>或选择示例，直接创建议题</small>
            <button
              v-for="(prompt, i) in starterPrompts"
              :key="prompt"
              data-spotlight
              class="vn-starter-petal vn-spotlight-card"
              :disabled="s.busy"
              @click="s.act(()=>start(prompt))"
            ><Icon :name="['code', 'activity', 'shield'][i]!" :size="16" /><span>{{ prompt }}</span><Icon name="arrow" :size="15" /></button>
          </div>
        </div>
        <div v-else class="vn-run-state" role="status">
          <template v-if="s.busy">
            <span class="vn-thinking">正在打开议题…</span>
            <div class="vn-loading-lines" aria-hidden="true"><i></i><i></i><i></i></div>
          </template>
          <template v-else>
            <h3>议题暂时无法打开</h3>
            <p>可以重新加载，或从侧栏选择其他议题。</p>
            <div class="vn-actions">
              <button class="primary" @click="s.act(() => pickRun(s.runId), { reload: false })">重新加载</button>
              <button @click="pickRun('')">返回空间首页</button>
            </div>
          </template>
        </div>
      </section>
      <dialog
        ref="settings"
        class="vn-drawer"
        aria-labelledby="vn-settings-title"
        @close="settingsOpen = !!settings?.open"
        @click="$event.target === settings && settings?.close()"
      >
        <Transition name="vn-drawer-body">
        <div v-if="settingsOpen" class="vn-drawer-shell">
          <aside class="vn-drawer-nav" aria-label="设置导航">
            <div class="vn-drawer-nav-head">
              <h2 id="vn-settings-title">设置</h2>
              <button v-if="narrow" class="vn-drawer-close-mobile" aria-label="关闭设置" @click="settings?.close()"><Icon name="close" :size="16" /></button>
            </div>
            <nav class="vn-drawer-tabs" aria-label="设置分类" :style="{ '--tab-index': settingsIndex }">
              <button
                v-for="(meta, id) in settingsMeta"
                :key="id"
                :aria-label="meta.aria"
                :aria-pressed="section === id"
                @click="section = id"
              >
                <Icon :name="meta.icon" :size="15" />
                <span>{{ meta.label }}</span>
              </button>
            </nav>
            <div class="vn-drawer-nav-foot">
              <button class="vn-drawer-guide-btn" @click="guidePath('choice')">
                <Icon name="send" :size="14" />
                <span>使用引导 / 飞书接入</span>
              </button>
            </div>
          </aside>
          <div class="vn-drawer-main">
            <header class="vn-drawer-top">
              <div>
                <h3 :key="section" class="vn-drawer-pane-title vn-view-enter">{{ settingsMeta[section].title }}</h3>
                <p class="vn-drawer-pane-desc">{{ settingsMeta[section].desc }}</p>
              </div>
              <button v-if="!narrow" class="vn-drawer-close-desktop" aria-label="关闭设置" title="关闭设置 (Esc)" @click="settings?.close()">
                <Icon name="close" :size="16" />
              </button>
            </header>
            <WorkspaceAlert v-if="s.syncError || s.error" />
            <div class="vn-drawer-content" ref="drawerMain">
              <div v-if="visited.has('member')" v-show="section === 'member'" class="vn-settings-stack vn-view-enter">
                <MemberSettings :key="s.spaceId" />
                <section class="vn-settings-group">
                  <div class="vn-settings-group-head">
                    <h4>进阶与团队管理</h4>
                    <p>查看成员资料<span v-if="s.canSponsor">，或设置下一议题的参与人和预算</span>。</p>
                  </div>
                  <details class="vn-panel vn-disclosure">
                    <summary>查看团队成员资料（{{ s.data.members.length }} 人）</summary>
                    <div class="vn-member-directory">
                      <article v-for="m in s.data.members" :key="m.id" class="vn-dir-row">
                        <div class="vn-dir-info">
                          <strong>{{ m.displayName }} <span class="vn-dir-roles">{{ m.roles.map((r) => roles[r]).join(" / ") }}</span></strong>
                          <small>{{ kinds[m.kind] }} · {{ modes[m.defaultDelegationMode] }} · {{ backends[m.computeBackend.primary.kind] }}</small>
                        </div>
                        <div v-if="s.data.canEditRoles" class="vn-actions">
                          <button v-if="m.imHandles?.feishu" class="vn-danger" :disabled="s.busy" @click="manageMember(m.id, true)">解绑成员飞书</button>
                          <button class="vn-danger" :disabled="s.busy" @click="manageMember(m.id, false)">移出成员</button>
                        </div>
                      </article>
                    </div>
                  </details>
                  <details class="vn-panel vn-disclosure" v-if="s.canSponsor">
                    <summary>下一议题的参与人、预算与关联</summary>
                    <p class="vn-field-hint">默认邀请所有可参与的成员并使用标准预算。只读成员无需提交想法或签收。</p>
                    <label>议题标题（默认使用首条消息）<input v-model.trim="options.title" placeholder="留空则自动以第一句话为标题" /></label>
                    <label class="vn-check"
                      ><input
                        type="checkbox"
                        :checked="options.members === null"
                        @change="options.members = options.members === null ? [...s.participantIds] : null"
                      />邀请所有可参与的成员</label
                    >
                    <fieldset v-if="options.members" class="vn-chip-group">
                      <legend>参与成员</legend>
                      <label v-for="m in s.data.members" :key="m.id" class="vn-chip"
                        ><input
                          type="checkbox"
                          :disabled="m.id === s.data.member.id || !s.participantIds.includes(m.id)"
                          v-model="options.members"
                          :value="m.id"
                        />{{ m.displayName }}{{ s.participantIds.includes(m.id) ? "" : "（只读）" }}</label
                      >
                    </fieldset>
                    <div class="vn-form-row-3">
                      <label>最多轮数<input type="number" min="1" max="3" v-model.number="options.rounds" /></label>
                      <label>词元预算<input type="number" min="1" v-model.number="options.tokens" /></label>
                      <label>时间预算（毫秒）<input type="number" min="1" v-model.number="options.time" /></label>
                    </div>
                    <label
                      >上级议题<select v-model="options.parent">
                        <option value="">无</option>
                        <option v-for="r in s.data.runs" :key="r.id" :value="r.id">{{ r.title }}</option>
                      </select></label
                    >
                    <fieldset v-if="s.data.runs.length" class="vn-chip-group">
                      <legend>须先完成的上游议题</legend>
                      <label v-for="r in s.data.runs" :key="r.id" class="vn-check"
                        ><input type="checkbox" :value="r.id" :disabled="r.status === 'ABORTED' && !options.depends.includes(r.id)" v-model="options.depends" />{{ r.title }} · {{ statuses[r.status] }}</label
                      >
                    </fieldset>
                  </details>
                </section>
              </div>
              <KnowledgePanel v-if="visited.has('knowledge')" v-show="section === 'knowledge'" :key="'knowledge-' + s.spaceId" class="vn-settings-stack vn-view-enter" />
              <GovernancePanel v-if="visited.has('governance')" v-show="section === 'governance'" :active="section === 'governance'" :key="'governance-' + s.spaceId" class="vn-view-enter" />
              <div v-if="section === 'ledger'" key="ledger" class="vn-settings-stack vn-view-enter">
                <section class="vn-panel vn-setting-section">
                  <div class="vn-sec-head">
                    <h3>生效规范</h3>
                    <p class="vn-field-hint">团队已拍板并签收的正式约定，新议题讨论时会自动参考避免冲突。</p>
                  </div>
                  <p v-if="!s.data.clauses.some(c => c.status === 'ACTIVE')" class="vn-empty-hint">议题签收并冻结后，这里会列出当前生效的条款。</p>
                  <article v-for="c in s.data.clauses.filter((c) => c.status === 'ACTIVE')" :key="c.clauseId" class="vn-ledger-card">
                    <div class="vn-ledger-head">
                      <strong>{{ c.title }}</strong>
                      <small class="vn-pill-meta">{{ c.moduleId }} · 第 {{ c.revision }} 版</small>
                    </div>
                    <MarkdownView :text="c.canonicalText" />
                    <div v-if="c.historyDecisionIds.length" class="vn-ledger-refs">
                      <a v-for="id in c.historyDecisionIds" :key="id" :href="'#' + id" @click.prevent="s.focusTarget('ledger', id)">{{ id }}</a>
                    </div>
                  </article>
                </section>
                <section class="vn-panel vn-setting-section">
                  <div class="vn-sec-head">
                    <h3>历史决议</h3>
                    <p class="vn-field-hint">不可篡改的决策留痕，记录选了什么方案、为什么选以及排除了哪些备选。</p>
                  </div>
                  <p v-if="!s.data.ledger.length" class="vn-empty-hint">还没有历史决议记录。</p>
                  <article v-for="a in [...s.data.ledger].reverse()" :key="a.id" :id="a.id" class="vn-ledger-card">
                    <div class="vn-ledger-head">
                      <strong>{{ a.id }} · {{ a.title }}</strong>
                    </div>
                    <MarkdownView :text="a.decision" />
                    <small class="vn-ledger-meta">{{ a.rationale }} · 共签：{{ a.decidedByMemberIds.map(s.name).join("、") }}</small>
                    <details class="vn-sub-details">
                      <summary>理由与来源</summary>
                      <MarkdownView :text="a.context" />
                      <p v-for="r in a.rejectedAlternatives" :key="r.option">舍弃 {{ r.option }} · {{ r.reason }}</p>
                      <p>{{ a.revisitCondition }}</p>
                      <p v-for="e in a.evidenceAnchors" :key="anchorLabel(e)" :title="JSON.stringify(e)">{{ anchorLabel(e) }}</p>
                    </details>
                  </article>
                </section>
              </div>
            </div>
          </div>
        </div>
        </Transition>
      </dialog>
    </div>
  </section>
</template>
