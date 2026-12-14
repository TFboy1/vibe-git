<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import AmbientBreath from "./AmbientBreath.vue";
import BrandLogo from "./BrandLogo.vue";
import { useVNext } from "./store";
import { backends, kinds, modes, cardNeedsMe, roles, shortSha, statuses, anchorLabel } from "./labels";
import AiSetupPage from "./AiSetupPage.vue";
import OnboardingGuide from "./OnboardingGuide.vue";
import { starterPrompts } from "./labels";
import ChatComposer from "./ChatComposer.vue";
import AssistantPanel from "./AssistantPanel.vue";
import MemberSettings from "./MemberSettings.vue";
import GovernancePanel from "./GovernancePanel.vue";
import RunWorkbench from "./RunWorkbench.vue";
import RunMenu from "./RunMenu.vue";
import KnowledgePanel from "./KnowledgePanel.vue";
import MarkdownView from "./MarkdownView.vue";
import { pulseEarTwitch, setAmbientState } from "./breathBus";
import { usePointerLight } from "./usePointerLight";
import "./vnext.css";
const s = useVNext(),
  initialInvite = new URLSearchParams(location.hash.slice(1));
const fromInvite = ref(initialInvite.has("space") && initialInvite.has("invite"));
const directEntry = fromInvite.value || new URLSearchParams(location.search).has("ticket");
const guide = ref<""|"choice"|"feishu"|"web">(!directEntry && !localStorage.getItem("vn-guide-seen") ? "choice" : "");
function guidePath(path:typeof guide.value) {
  guide.value=path;settings.value?.close();settingsOpen.value=false;
  if (!path) localStorage.setItem("vn-guide-seen","1");
}
const setup = ref(fromInvite.value),
  joining = ref(fromInvite.value),
  name = ref(""),
  spaceName = ref(""),
  inviteText = ref(fromInvite.value ? location.href : "");
const credential = ref(""),
  ready = ref(false),
  invitation = ref(""),
  copied = ref(false);
const settings = ref<HTMLDialogElement>(),
  settingsOpen = ref(false),
  section = ref<"member" | "knowledge" | "ledger" | "governance">("member");
const viewport = window.matchMedia("(width < 768px)");
const narrow = ref(viewport.matches), sidebar = ref<HTMLElement>(), sidebarOpen = ref(false);
const homeStage = ref<HTMLElement>();
const homeLight = usePointerLight(homeStage);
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
    desc: "关联只读仓库和 PRD 原文，让 AI 讨论时直接查证事实，不再凭空猜测。"
  },
  ledger: {
    aria: "生效规范与历史决议",
    label: "规范与决议",
    icon: "document",
    title: "团队规范与历史决议",
    desc: "沉淀已签收生效的团队约定，以及每次分歧背后的决策留痕。"
  },
  governance: {
    aria: "通知与团队治理",
    label: "通知与治理",
    icon: "shield",
    title: "协作效率、私聊与权限",
    desc: "查看闭环效率与 AI 用量，配置成员私聊提醒和空间权限。"
  }
} as const;
const railCollapsed = ref(false);
const orbPalette = ["#9bf0d9", "#7be0ff", "#f7ce84", "#fb8ca3", "#b8a8ff"] as const;
const memberOrbColor = (index: number) => orbPalette[index % orbPalette.length];
const connected = computed(() => {
  const primary = s.data?.member.computeBackend.primary;
  return s.sharedCompute || primary?.kind === "codex_local" || (primary?.kind === "orca_orchestration" && !!primary.orcaAgentId) ||
    (primary?.kind === "api_key" && !!primary.credentialVaultRef);
});
const skipKey = computed(() => s.data ? "vn-ai-skip:" + s.data.space.id + ":" + s.data.member.id : "");
const aiSkipped = ref(false);
watch(skipKey, key => { aiSkipped.value = !!key && localStorage.getItem(key) === "1"; }, { immediate: true });
function skipAi() {
  localStorage.setItem(skipKey.value, "1");
  aiSkipped.value = true;
}
function openAi() {
  localStorage.removeItem(skipKey.value);
  aiSkipped.value = false;
  guidePath("");
}
const options = reactive({
  title: "",
  members: null as string[] | null,
  parent: "",
  depends: [] as string[],
  rounds: 3,
  tokens: 100000,
  time: 300000
});
const showOwnership = ref(""),
  approval = ref(""),
  retry = ref("");
let feedbackTimer: ReturnType<typeof setTimeout>;
const bell = ref<HTMLDetailsElement>();
async function openNotice(item: (typeof s.notices)[number]) {
  s.markRead(item.cursor);
  if (bell.value) bell.value.open = false;
  s.toast = undefined;
  if (item.runId) { s.assistantOpen = false; await pickRun(item.runId); }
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
    retry.value = "";
    Object.assign(options, {
      title: "",
      members: null,
      parent: "",
      depends: [],
      rounds: 3,
      tokens: 100000,
      time: 300000
    });
  }
);
watch(
  () => s.notices.length,
  (next, prev) => {
    if (prev !== undefined && next > prev) pulseEarTwitch();
  }
);
watch(() => s.inviteOrigin, () => { invitation.value = ""; copied.value = false; });
function onGlobalKey(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === "," && s.data && !guide.value && !setup.value) {
    e.preventDefault();
    if (settingsOpen.value) settings.value?.close();
    else openSettings();
  }
}
onMounted(async () => {
  viewport.addEventListener("change", resizeSidebar);
  window.addEventListener("keydown", onGlobalKey);
  await s.act(() => s.init());
  ready.value = true;
});
onBeforeUnmount(() => {
  viewport.removeEventListener("change", resizeSidebar);
  window.removeEventListener("keydown", onGlobalKey);
  clearTimeout(feedbackTimer);
  setAmbientState("calm", false);
  s.stop();
});
function openSettings() {
  closeSidebar();
  settingsOpen.value = true;
  settings.value?.showModal();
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
async function enroll() {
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
    let params: URLSearchParams;
    try {
      params = new URLSearchParams(new URL(inviteText.value.trim()).hash.slice(1));
    } catch {
      throw Error("请粘贴完整的邀请链接");
    }
    const space = params.get("space"),
      token = params.get("invite");
    if (!space || !token) throw Error("邀请链接缺少空间或邀请码");
    path += "/" + encodeURIComponent(space) + "/join";
    body = { profile, invite: token };
  }
  const result = await s.api<{ space: V.Space }>(path, "POST", body);
  history.replaceState(null, "", location.pathname);
  setup.value = false;
  fromInvite.value = false;
  await s.init(result.space.id);
  if (guide.value !== "feishu") guidePath("");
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
  retry.value = "";
  showOwnership.value = "";
  if (s.runId !== id) await s.selectRun(id);
}
function start(text: string) {
  return s.chatTurn("run", text, () => startRun(text));
}
async function startRun(text: string) {
  const data = s.data!;
  const run = await s.api<V.Run>(s.base + "/runs", "POST", {
    title: options.title.trim() || Array.from(text.split("\n")[0]!).slice(0, 38).join(""),
    objective: text,
    participantMemberIds: options.members ?? data.members.map((m) => m.id),
    dependsOnRunIds: options.depends,
    ...(options.parent ? { parentRunId: options.parent } : {}),
    negotiationConfig: { tokenBudget: options.tokens, maxRounds: options.rounds, timeBudgetMs: options.time }
  });
  options.title = "";
  options.members = null;
  options.depends = [];
  options.parent = "";
  if (s.pendingChat) s.pendingChat.runId = run.id;
  await s.selectRun(run.id);
  retry.value = text;
  await s.grill(text, "fast");
  retry.value = "";
}
const todos = computed(() => {
  if (!s.data) return [];
  const result = s.data.ownershipReviews.map((r) => ({
    runId: r.runId,
    id: r.taskId,
    kind: "owner",
    text: "确认变更路径"
  }));
  for (const group of s.inbox) {
    const add = (kind: string, id: string, text: string) => result.push({ runId: group.runId, kind, id, text });
    group.asks.forEach((a) => add("ask", a.id, "回答助手提问"));
    group.cards.filter((c) => cardNeedsMe(c, s.data!.member.id)).forEach((c) => add("decision", c.id, "处理决策"));
    if (group.signoff) add("signoff", group.signoff, "签收最终共识");
    group.confirmableTaskIds.forEach((id) => add("task", id, "验收任务"));
  }
  return result;
});
const review = computed(() => s.data?.ownershipReviews.find((r) => r.runId + "/" + r.taskId === showOwnership.value));
async function handle(item: (typeof todos.value)[number]) {
  if (item.kind === "owner") {
    showOwnership.value = item.runId + "/" + item.id;
    approval.value = "";
    await nextTick();
    document.getElementById("vn-owner-review")?.focus();
    return;
  }
  await pickRun(item.runId);
  await nextTick();
  s.focusTarget(item.kind, item.id);
}
const runName = (id: string) => s.data?.runs.find((r) => r.id === id)?.title ?? "议题";
const topics = computed(() => {
  const active: V.Run[] = [], history: V.Run[] = [];
  for (const run of [...s.data?.runs ?? []].reverse())
    (["COMPLETED", "ABORTED"].includes(run.status) ? history : active).push(run);
  return { active, history };
});
watch(
  [() => s.busy, () => !!s.pendingChat, () => s.detail?.run.status, () => todos.value.length],
  ([isBusy, hasPending, runStatus, todoCount]) => {
    const thinking = Boolean(isBusy || hasPending || runStatus === "NEGOTIATING");
    const tone = runStatus === "NEGOTIATING" || hasPending ? "thinking" : todoCount > 0 ? "attention" : "calm";
    setAmbientState(tone, thinking);
  },
  { immediate: true }
);
</script>
<template>
  <section class="vnext">
    <AmbientBreath />
    <Teleport to="#vn-legacy-entry" v-if="s.hasLegacyV20"><RouterLink class="vn-legacy" to="/">旧版工作台 ↗</RouterLink></Teleport>
    <Transition name="vn-slide-down">
      <p v-if="s.error && !settingsOpen" class="vn-error" role="alert">
        {{ s.error }} <button @click="s.error = ''">关闭</button>
      </p>
    </Transition>
    <div v-if="!ready && !s.data && !s.pendingLink" class="vn-enroll">正在连接协作空间…</div>
    <form
      v-else-if="s.pendingLink"
      class="vn-panel vn-enroll"
      @submit.prevent="
        s.act(async () => {
          await s.unlockLink(credential);
          credential = '';
        })
      "
    >
      <div class="vn-brand-intro"><h1>打开我的待办</h1><BrandLogo variant="stage" /></div>
      <label>本人空间 API 凭证<input required type="password" autocomplete="off" v-model="credential" /></label
      ><button class="primary">打开待办</button>
    </form>
    <OnboardingGuide v-else-if="guide || setup || !s.data" :path="guide" :connected="connected" :copied="copied" :invitation="invitation"
      @path="guidePath" @connect="openAi" @invite="s.act(copyInvite)" @start="text=>{guidePath('');s.act(()=>start(text))}">
      <template #enroll><form class="vn-panel vn-enroll" @submit.prevent="s.act(enroll)">
      <div class="vn-brand-intro">
        <div><h1>{{ joining ? "加入协作空间" : "创建协作空间" }}</h1><p>和队友在同一个空间里，把需求聊清楚。</p></div>
        <BrandLogo v-if="!guide" variant="stage" />
      </div>
      <div v-if="!fromInvite" class="vn-segment">
        <button type="button" :aria-pressed="!joining" @click="joining = false">创建新空间</button
        ><button type="button" :aria-pressed="joining" @click="joining = true">用邀请链接加入</button>
      </div>
      <label>你的名字<input required autofocus autocomplete="name" v-model.trim="name" /></label>
      <label v-if="joining && (!fromInvite || !inviteText)"
        >邀请链接<input type="url" required v-model.trim="inviteText"
      /></label>
      <label v-if="!joining">团队或项目名（选填）<input v-model.trim="spaceName" placeholder="我的协作空间" /></label>
      <button class="primary" :disabled="s.busy">{{ joining ? "加入" : "创建并进入" }}</button>
      <button v-if="s.data" type="button" @click="setup = false">返回对话</button>
    </form></template></OnboardingGuide>
    <AiSetupPage v-else-if="!connected && !aiSkipped" :key="skipKey" @skip="skipAi" />
    <div v-else class="vn-layout" :class="{ 'is-rail-collapsed': railCollapsed && !narrow }">
      <Teleport to="#vn-notifications">
        <details ref="bell" class="vn-bell vnext" @keydown.esc="bell && (bell.open = false)" @focusout="!bell?.contains(($event.relatedTarget as Node)) && bell && (bell.open = false)">
          <summary aria-label="团队通知" title="团队通知"><Icon name="bell" :size="17" /><b v-if="s.unread" :key="s.unread">{{ s.unread > 99 ? '99+' : s.unread }}</b></summary>
          <section class="vn-notice-pop"><header class="vn-head"><h3>团队通知</h3><button :aria-disabled="!s.unread" @click="s.unread && s.markRead()">全部已读</button></header>
            <p v-if="!s.notices.length" class="vn-muted">暂时没有新的团队动态。</p>
            <button v-for="item in s.notices" :key="item.cursor" class="vn-notice-item" :class="{ unread: !item.read }" @click="s.act(() => openNotice(item))">
              <span>{{ item.text }}<small v-if="item.runId">{{ runName(item.runId) }} ↗</small></span>
            </button>
          </section>
        </details>
      </Teleport>
      <Transition name="vn-toast">
        <div v-if="s.toast" class="vn-live-toast" role="status"><Icon name="bell" :size="16" />
          <button @click="s.act(() => openNotice(s.toast!))">{{ s.toast.text }}</button><button aria-label="关闭通知提示" @click="s.toast = undefined">×</button>
        </div>
      </Transition>
      <Teleport to="#vn-navigation">
        <button v-if="narrow" type="button" class="vn-menu-toggle"
          aria-controls="vn-sidebar" aria-haspopup="dialog" :aria-expanded="sidebarOpen" @click="openSidebar">☰ 议题与成员</button>
        <button v-else type="button" class="vn-rail-toggle"
          :aria-label="railCollapsed ? '展开侧栏' : '折叠侧栏'" :title="railCollapsed ? '展开侧栏' : '折叠侧栏'"
          :aria-pressed="railCollapsed" @click="railCollapsed = !railCollapsed">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2.5"/><path d="M6 2.5v11"/>
          </svg>
        </button>
      </Teleport>
      <component :is="narrow ? 'dialog' : 'aside'" ref="sidebar" id="vn-sidebar" class="vn-sidebar" aria-label="议题与成员"
        @close="sidebarOpen = false" @click="$event.target === sidebar && closeSidebar()">
        <div class="vn-sidebar-body">
        <header class="vn-sidebar-brand">
          <RouterLink to="/vnext" aria-label="Vibe-Git 首页"><BrandLogo variant="lockup" /></RouterLink>
          <button v-if="narrow" class="vn-sidebar-close" aria-label="关闭议题与成员" @click="closeSidebar"><Icon name="close" /></button>
        </header>
        <div class="vn-space">
          <div class="vn-space-select-wrap">
            <span class="vn-space-icon" aria-hidden="true"><Icon name="room" :size="14" /></span>
            <select
              aria-label="切换空间"
              title="切换项目空间"
              :value="s.spaceId"
              @change="closeSidebar(); s.act(() => s.enter(($event.target as HTMLSelectElement).value))"
            >
              <option v-for="x in s.spaces" :key="x.id" :value="x.id">{{ x.name }}</option>
            </select>
            <svg class="vn-space-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>
            </svg>
          </div>
          <button class="vn-space-add" aria-label="新建或加入空间" title="新建或加入项目空间" @click="openSetup">
            <Icon name="plus" :size="14" />
          </button>
        </div>
        <button class="vn-new" :disabled="s.busy" @click="s.act(() => pickRun(''))"><Icon name="plus" :size="14" />新议题</button>
        <nav class="vn-topics" aria-label="协作议题">
          <h2>协作议题</h2>
          <p v-if="!s.data.runs.length" class="vn-muted">还没有议题</p>
          <button
            v-for="r in topics.active"
            :key="r.id"
            :aria-pressed="s.runId === r.id"
            :disabled="s.busy || (!s.data.isSpaceAdmin && !r.participantMemberIds.includes(s.data.member.id))"
            :title="r.title + ' · ' + statuses[r.status]"
            @click="s.act(() => pickRun(r.id))"
          >
            <i class="vn-dot" :class="r.status.toLowerCase()"></i>
            <span>{{ r.title }}</span>
            <small>{{ statuses[r.status] }}</small>
          </button>
          <details v-if="topics.history.length" class="vn-history"><summary>历史议题（{{ topics.history.length }}）</summary>
            <button v-for="r in topics.history" :key="r.id" :aria-pressed="s.runId === r.id"
              :disabled="s.busy || (!s.data.isSpaceAdmin && !r.participantMemberIds.includes(s.data.member.id))"
              :title="r.title + ' · ' + statuses[r.status]"
              @click="s.act(() => pickRun(r.id))"><i class="vn-dot" :class="r.status.toLowerCase()"></i><span>{{ r.title }}</span><small>{{ statuses[r.status] }}</small></button>
          </details>
        </nav>
        <div class="vn-rail-dock">
          <section class="vn-members" aria-label="空间成员">
            <div class="vn-dock-row">
              <div class="vn-orb-summary" :title="s.data.members.map(m => m.displayName).join(' · ')">
                <span class="vn-orb-dots" aria-hidden="true">
                  <i
                    v-for="(m, idx) in s.data.members.slice(0, 5)"
                    :key="m.id"
                    class="vn-orb-dot"
                    :class="{ offline: !s.onlineIds.includes(m.id) }"
                    :style="{ background: s.onlineIds.includes(m.id) ? memberOrbColor(idx) : undefined }"
                  ></i>
                </span>
                <span class="vn-online-count">{{ s.onlineIds.length }} 人在线</span>
              </div>
              <button
                class="vn-invite"
                :class="{ 'vn-copied': copied }"
                :aria-label="copied ? '邀请链接已复制' : '邀请队友（复制链接）'"
                :title="copied ? '邀请链接已复制' : '邀请队友（复制链接）'"
                :disabled="s.busy || !s.data.canEditRoles"
                @click="s.act(copyInvite)"
              >
                <Icon v-if="copied" name="check" :size="12" />{{ copied ? "已复制" : "+ 邀请" }}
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
            <small v-if="s.network" class="vn-invite-badge">{{ s.inviteBadge }}</small>
            <input
              v-if="invitation"
              id="vn-invite"
              aria-label="手动复制邀请链接"
              :value="invitation"
              readonly
              @focus="($event.target as HTMLInputElement).select()"
            />
          </section>
          <div class="vn-dock-row vn-dock-foot">
            <span class="vn-dock-caption">引导与设置</span>
            <div class="vn-dock-actions">
              <button
                class="vn-dock-icon"
                aria-label="使用引导 / 飞书接入"
                title="使用引导 / 飞书接入"
                @click="closeSidebar(); guidePath('choice')"
              >
                <Icon name="send" :size="14" />
              </button>
              <button
                class="vn-dock-icon"
                aria-label="更多与设置"
                title="更多与设置 (⌘,)"
                @click="openSettings"
              >
                <Icon name="settings" :size="14" />
              </button>
            </div>
          </div>
        </div>
        </div>
      </component>
      <section class="vn-chat" aria-label="协作对话">
        <Transition name="vn-fade">
          <div v-if="s.busy" class="vn-busy-bar" aria-hidden="true"></div>
        </Transition>
        <Transition name="vn-slide-up">
          <button v-if="!connected" class="vn-ai-pill" @click="openAi">未连接 AI · 去连接 →</button>
        </Transition>
        <Transition name="vn-slide-up">
          <div v-if="todos.length" class="vn-todo">
            <strong>轮到你了 · {{ todos.length }} 项待办</strong>
            <button @click="s.act(() => handle(todos[0]!))">{{ todos[0]!.text }} →</button>
            <details v-if="todos.length > 1">
              <summary>查看全部</summary>
              <button v-for="t in todos" @click="s.act(() => handle(t))">{{ runName(t.runId) }} · {{ t.text }}</button>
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
          <label>核对说明<input required v-model.trim="approval" /></label><button class="primary">确认这些路径</button>
        </form>
        <div
          v-if="s.linkedDelivery && s.linkedDelivery.runId === s.runId"
          class="vn-panel"
          :id="'vn-delivery-' + s.linkedDelivery.id"
        >
          <h3>本次私聊待办</h3>
          <button
            v-for="item in s.linkedDelivery.items"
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
        <div v-if="retry && s.detail && !s.detail.context.exchanges.length && !s.busy" class="vn-note">
          议题已创建，首条消息尚未送达。<button
            @click="
              s.act(async () => {
                await s.chatTurn('run', retry, () => s.grill(retry, 'fast'));
                retry = '';
              })
            "
          >
            重发首条消息
          </button>
        </div>
        <RunWorkbench v-if="s.detail" :key="'run-' + s.detail.run.id" class="vn-view-enter" />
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
          <div v-else-if="!s.pendingChat" key="welcome" class="vn-new-chat vn-view-enter">
            <div class="vn-welcome">
              <BrandLogo variant="stage" />
              <h1 class="vn-hero-title">想和团队对齐什么？</h1>
              <p>发一句话开启议题。我会整理你的要求，再和队友的助手核对。</p>
              <div class="vn-starters">
                <button
                  v-for="prompt in starterPrompts"
                  :key="prompt"
                  data-spotlight
                  class="vn-starter-petal vn-spotlight-card"
                  :disabled="!connected || s.busy"
                  @click="s.act(()=>start(prompt))"
                >{{ prompt }}</button>
              </div>
            </div>
          </div>
          <ChatComposer
            :send="start"
            :disabled="!connected"
            placeholder="例如：给登录加上自动续期，同时兼容老客户端…"
          />
        </div>
      </section>
      <dialog
        ref="settings"
        class="vn-drawer"
        aria-labelledby="vn-settings-title"
        @close="settingsOpen = false"
        @click="$event.target === settings && settings?.close()"
      >
        <div v-if="settingsOpen" class="vn-drawer-shell">
          <aside class="vn-drawer-nav" aria-label="设置导航">
            <div class="vn-drawer-nav-head">
              <h2 id="vn-settings-title">设置</h2>
              <button v-if="narrow" class="vn-drawer-close-mobile" aria-label="关闭设置" @click="settings?.close()"><Icon name="close" :size="16" /></button>
            </div>
            <nav class="vn-drawer-tabs" aria-label="设置分类">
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
                <h3 class="vn-drawer-pane-title">{{ settingsMeta[section].title }}</h3>
                <p class="vn-drawer-pane-desc">{{ settingsMeta[section].desc }}</p>
              </div>
              <button v-if="!narrow" class="vn-drawer-close-desktop" aria-label="关闭设置" title="关闭设置 (Esc)" @click="settings?.close()">
                <Icon name="close" :size="16" />
              </button>
            </header>
            <div class="vn-drawer-content">
              <p v-if="s.error" role="alert" class="vn-error">{{ s.error }}</p>
              <div v-if="section === 'member'" key="member" class="vn-settings-stack vn-view-enter">
                <MemberSettings :key="s.spaceId" />
                <section class="vn-settings-group">
                  <div class="vn-settings-group-head">
                    <h4>进阶与团队管理</h4>
                    <p>按需展开查看全员资料，或自定义下一个新议题的默认参与人与预算。</p>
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
                  <details class="vn-panel vn-disclosure">
                    <summary>下一议题的参与人、预算与关联</summary>
                    <p class="vn-field-hint">不填则默认邀请全员并使用标准预算，一般保持默认即可。</p>
                    <label>议题标题（默认使用首条消息）<input v-model.trim="options.title" placeholder="留空则自动以第一句话为标题" /></label>
                    <label class="vn-check"
                      ><input
                        type="checkbox"
                        :checked="options.members === null"
                        @change="options.members = options.members === null ? s.data!.members.map((m) => m.id) : null"
                      />邀请空间全员</label
                    >
                    <fieldset v-if="options.members" class="vn-chip-group">
                      <legend>参与成员</legend>
                      <label v-for="m in s.data.members" :key="m.id" class="vn-chip"
                        ><input
                          type="checkbox"
                          :disabled="m.id === s.data.member.id"
                          v-model="options.members"
                          :value="m.id"
                        />{{ m.displayName }}</label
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
                        ><input type="checkbox" :value="r.id" v-model="options.depends" />{{ r.title }}</label
                      >
                    </fieldset>
                  </details>
                </section>
              </div>
              <KnowledgePanel v-else-if="section === 'knowledge'" :key="'knowledge-' + s.spaceId" class="vn-settings-stack vn-view-enter" />
              <GovernancePanel v-else-if="section === 'governance'" :key="'governance-' + s.spaceId" class="vn-settings-stack vn-view-enter" />
              <div v-else key="ledger" class="vn-settings-stack vn-view-enter">
                <section class="vn-panel vn-setting-section">
                  <div class="vn-sec-head">
                    <h3>生效规范</h3>
                    <p class="vn-field-hint">团队已拍板并签收的正式约定，新议题讨论时会自动参考避免冲突。</p>
                  </div>
                  <p v-if="!s.data.clauses.length" class="vn-empty-hint">首个议题完成签收并冻结后，生效规范会自动沉淀在这里。</p>
                  <article v-for="c in s.data.clauses.filter((c) => c.status === 'ACTIVE')" :key="c.clauseId" class="vn-ledger-card">
                    <div class="vn-ledger-head">
                      <strong>{{ c.title }}</strong>
                      <small class="vn-pill-meta">{{ c.moduleId }} · 第 {{ c.revision }} 版</small>
                    </div>
                    <MarkdownView :text="c.canonicalText" />
                    <div v-if="c.historyDecisionIds.length" class="vn-ledger-refs">
                      <a v-for="id in c.historyDecisionIds" :key="id" :href="'#' + id">{{ id }}</a>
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
      </dialog>
    </div>
  </section>
</template>
