<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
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
const settingsSections = {
  member: "我的资料与 AI 算力",
  knowledge: "代码仓与文档",
  ledger: "生效规范与历史决议",
  governance: "通知与团队治理"
} as const;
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
  () => {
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
watch(() => s.inviteOrigin, () => { invitation.value = ""; copied.value = false; });
onMounted(async () => {
  viewport.addEventListener("change", resizeSidebar);
  await s.act(() => s.init());
  ready.value = true;
});
onBeforeUnmount(() => {
  viewport.removeEventListener("change", resizeSidebar);
  clearTimeout(feedbackTimer);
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
</script>
<template>
  <section class="vnext">
    <Teleport to="#vn-legacy-entry" v-if="s.hasLegacyV20"><RouterLink class="vn-legacy" to="/">旧版工作台 ↗</RouterLink></Teleport>
    <p v-if="s.error && !settingsOpen" class="vn-error" role="alert">
      {{ s.error }} <button @click="s.error = ''">关闭</button>
    </p>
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
    <div v-else class="vn-layout">
      <Teleport to="#vn-notifications">
        <details ref="bell" class="vn-bell vnext" @keydown.esc="bell && (bell.open = false)" @focusout="!bell?.contains(($event.relatedTarget as Node)) && bell && (bell.open = false)">
          <summary aria-label="团队通知" title="团队通知"><Icon name="bell" :size="19" /><b v-if="s.unread">{{ s.unread > 99 ? '99+' : s.unread }}</b></summary>
          <section class="vn-notice-pop"><header class="vn-head"><h3>团队通知</h3><button :aria-disabled="!s.unread" @click="s.unread && s.markRead()">全部已读</button></header>
            <p v-if="!s.notices.length" class="vn-muted">暂时没有新的团队动态。</p>
            <button v-for="item in s.notices" :key="item.cursor" class="vn-notice-item" :class="{ unread: !item.read }" @click="s.act(() => openNotice(item))">
              <span>{{ item.text }}<small v-if="item.runId">{{ runName(item.runId) }} ↗</small></span>
            </button>
          </section>
        </details>
      </Teleport>
      <div v-if="s.toast" class="vn-live-toast" role="status"><Icon name="bell" :size="16" />
        <button @click="s.act(() => openNotice(s.toast!))">{{ s.toast.text }}</button><button aria-label="关闭通知提示" @click="s.toast = undefined">×</button>
      </div>
      <Teleport v-if="narrow" to="#vn-navigation"><button type="button" class="vn-menu-toggle"
        aria-controls="vn-sidebar" aria-haspopup="dialog" :aria-expanded="sidebarOpen" @click="openSidebar">☰ 议题与成员</button></Teleport>
      <component :is="narrow ? 'dialog' : 'aside'" ref="sidebar" id="vn-sidebar" class="vn-sidebar" aria-label="议题与成员"
        @close="sidebarOpen = false" @click="$event.target === sidebar && closeSidebar()">
        <div class="vn-sidebar-body">
        <header class="vn-sidebar-brand">
          <RouterLink to="/vnext" aria-label="Vibe-Git 首页"><BrandLogo variant="lockup" /></RouterLink>
          <i class="vn-brand-dot" aria-hidden="true"></i>
          <button v-if="narrow" class="vn-sidebar-close" aria-label="关闭议题与成员" @click="closeSidebar"><Icon name="close" /></button>
        </header>
        <div class="vn-space">
          <span class="vn-space-icon"><Icon name="room" /></span
          ><select
            aria-label="切换空间"
            :value="s.spaceId"
            @change="closeSidebar(); s.act(() => s.enter(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="x in s.spaces" :value="x.id">{{ x.name }}</option></select
          ><button aria-label="新建或加入空间" title="新建或加入空间" @click="openSetup">
            <Icon name="plus" :size="15" />
          </button>
        </div>
        <button class="vn-new primary" :disabled="s.busy" @click="s.act(() => pickRun(''))"><Icon name="plus" />新议题</button>
        <nav class="vn-topics" aria-label="协作议题">
          <h2>协作议题</h2>
          <p v-if="!s.data.runs.length" class="vn-muted">还没有议题</p>
          <button
            v-for="r in topics.active"
            :key="r.id"
            :aria-pressed="s.runId === r.id"
            :disabled="s.busy || (!s.data.isSpaceAdmin && !r.participantMemberIds.includes(s.data.member.id))"
            @click="s.act(() => pickRun(r.id))"
          >
            <span>{{ r.title }}</span
            ><small><i class="vn-dot" :class="r.status.toLowerCase()"></i>{{ statuses[r.status] }}</small>
          </button>
          <details v-if="topics.history.length" class="vn-history"><summary>历史议题（{{ topics.history.length }}）</summary>
            <button v-for="r in topics.history" :key="r.id" :aria-pressed="s.runId === r.id"
              :disabled="s.busy || (!s.data.isSpaceAdmin && !r.participantMemberIds.includes(s.data.member.id))"
              @click="s.act(() => pickRun(r.id))"><span>{{ r.title }}</span><small>{{ statuses[r.status] }}</small></button>
          </details>
        </nav>
        <section class="vn-members">
          <h2>
            空间成员 <small>{{ s.onlineIds.length }} 人在线</small>
          </h2>
          <div v-for="m in s.data.members" :key="m.id" class="vn-member">
            <span class="vn-avatar">{{ Array.from(m.displayName.split("·").at(-1)!.trim())[0] }}</span>
            <span>{{ m.displayName }}<small v-if="m.id === s.data.member.id">我</small></span
            ><i
              class="vn-dot"
              :class="{ offline: !s.onlineIds.includes(m.id) }"
              :title="s.onlineIds.includes(m.id) ? '在线' : '离线'"
            ></i>
          </div>
          <button class="vn-invite" :disabled="s.busy || !s.data.canEditRoles" @click="s.act(copyInvite)">
            <Icon name="copy" :size="15" />{{ copied ? "邀请链接已复制" : "邀请队友（复制链接）" }}
          </button>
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
        <button class="vn-settings-btn" @click="closeSidebar(); guidePath('choice')"><Icon name="book" />使用引导 / 飞书接入</button>
        <button class="vn-settings-btn" @click="openSettings"><Icon name="settings" />更多与设置</button>
        </div>
      </component>
      <section class="vn-chat" aria-label="协作对话">
        <button v-if="!connected" class="vn-ai-pill" @click="openAi">未连接 AI · 去连接 →</button>
        <div v-if="todos.length" class="vn-todo">
          <strong>轮到你了 · {{ todos.length }} 项待办</strong>
          <button @click="s.act(() => handle(todos[0]!))">{{ todos[0]!.text }} →</button>
          <details v-if="todos.length > 1">
            <summary>查看全部</summary>
            <button v-for="t in todos" @click="s.act(() => handle(t))">{{ runName(t.runId) }} · {{ t.text }}</button>
          </details>
        </div>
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
        <RunWorkbench v-if="s.detail" :key="s.detail.run.id" />
        <div v-else-if="s.selectedRun && s.data.isSpaceAdmin && !s.selectedRun.participantMemberIds.includes(s.data.member.id)" class="vn-run">
          <header class="vn-topic-head"><small>{{ statuses[s.selectedRun.status] }}</small><div class="vn-head">
            <h2>{{ s.selectedRun.title }}</h2><RunMenu :run="s.selectedRun" /></div><p>{{ s.selectedRun.objective }}</p></header>
          <AssistantPanel v-if="s.assistantOpen" /><ChatComposer placeholder="询问空间助手…" />
        </div>
        <div v-else-if="!s.runId || s.pendingChat" class="vn-new-chat">
          <AssistantPanel v-if="s.assistantOpen" />
          <template v-else-if="!s.pendingChat">
          <div class="vn-chat-label"><BrandLogo /> 协作助手</div>
          <div class="vn-welcome">
            <BrandLogo variant="stage" />
            <h1>想和团队对齐什么？</h1>
            <p>发一句话开启议题。我会整理你的要求，再和队友的助手核对。</p>
            <div class="vn-starters">
              <button v-for="prompt in starterPrompts" :disabled="!connected || s.busy" @click="s.act(()=>start(prompt))">{{prompt}}<Icon name="arrow" :size="16" /></button>
            </div>
          </div>
          </template>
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
        <div v-if="settingsOpen" class="vn-drawer-body">
          <header class="vn-head">
            <h2 id="vn-settings-title">更多与设置</h2>
            <button aria-label="关闭设置" @click="settings?.close()"><Icon name="close" /></button>
          </header>
          <button @click="guidePath('choice')">使用引导 / 飞书接入</button>
          <nav class="vn-segment" aria-label="设置分类">
            <button v-for="(name, id) in settingsSections" :aria-pressed="section === id" @click="section = id">
              {{ name }}
            </button>
          </nav>
          <p v-if="s.error" role="alert" class="vn-error">{{ s.error }}</p>
          <template v-if="section === 'member'"
            ><MemberSettings :key="s.spaceId" />
            <details class="vn-panel">
              <summary>查看团队成员资料（{{ s.data.members.length }} 人）</summary>
              <article v-for="m in s.data.members" :key="m.id">
                <strong>{{ m.displayName }} · {{ m.roles.map((r) => roles[r]).join(" / ") }}</strong>
                <p>
                  {{ kinds[m.kind] }} · {{ modes[m.defaultDelegationMode] }} ·
                  {{ backends[m.computeBackend.primary.kind] }}
                </p>
                <div v-if="s.data.canEditRoles" class="vn-actions">
                  <button v-if="m.imHandles?.feishu" class="vn-danger" :disabled="s.busy" @click="manageMember(m.id, true)">解绑成员飞书</button>
                  <button class="vn-danger" :disabled="s.busy" @click="manageMember(m.id, false)">移出成员</button>
                </div>
              </article>
            </details>
            <details class="vn-panel">
              <summary>下一议题的参与人、预算与关联</summary>
              <label>议题标题（默认使用首条消息）<input v-model.trim="options.title" /></label>
              <label class="vn-check"
                ><input
                  type="checkbox"
                  :checked="options.members === null"
                  @change="options.members = options.members === null ? s.data!.members.map((m) => m.id) : null"
                />邀请空间全员</label
              >
              <fieldset v-if="options.members">
                <legend>参与成员</legend>
                <label v-for="m in s.data.members" class="vn-chip"
                  ><input
                    type="checkbox"
                    :disabled="m.id === s.data.member.id"
                    v-model="options.members"
                    :value="m.id"
                  />{{ m.displayName }}</label
                >
              </fieldset>
              <label>最多轮数<input type="number" min="1" max="3" v-model.number="options.rounds" /></label
              ><label>词元预算<input type="number" min="1" v-model.number="options.tokens" /></label
              ><label>时间预算（毫秒）<input type="number" min="1" v-model.number="options.time" /></label>
              <label
                >上级议题<select v-model="options.parent">
                  <option value="">无</option>
                  <option v-for="r in s.data.runs" :value="r.id">{{ r.title }}</option>
                </select></label
              >
              <fieldset v-if="s.data.runs.length">
                <legend>须先完成的上游议题</legend>
                <label v-for="r in s.data.runs" class="vn-check"
                  ><input type="checkbox" :value="r.id" v-model="options.depends" />{{ r.title }}</label
                >
              </fieldset>
            </details>
          </template>
          <KnowledgePanel v-else-if="section === 'knowledge'" :key="s.spaceId" /><GovernancePanel
            v-else-if="section === 'governance'"
            :key="s.spaceId"
          />
          <div v-else class="vn-grid">
            <section class="vn-panel">
              <h3>生效规范</h3>
              <p v-if="!s.data.clauses.length">首个议题冻结后，这里会出现团队规范。</p>
              <article v-for="c in s.data.clauses.filter((c) => c.status === 'ACTIVE')">
                <strong>{{ c.title }}</strong
                ><small>{{ c.moduleId }} · 第 {{ c.revision }} 版</small>
                <MarkdownView :text="c.canonicalText" />
                <a v-for="id in c.historyDecisionIds" :href="'#' + id">{{ id }} </a>
              </article>
            </section>
            <section class="vn-panel">
              <h3>历史决议</h3>
              <p v-if="!s.data.ledger.length">暂无决议。</p>
              <article v-for="a in [...s.data.ledger].reverse()" :id="a.id">
                <strong>{{ a.id }} · {{ a.title }}</strong>
                <MarkdownView :text="a.decision" />
                <small>{{ a.rationale }} · {{ a.decidedByMemberIds.map(s.name).join("、") }}</small>
                <details>
                  <summary>理由与来源</summary>
                  <MarkdownView :text="a.context" />
                  <p v-for="r in a.rejectedAlternatives">舍弃 {{ r.option }} · {{ r.reason }}</p>
                  <p>{{ a.revisitCondition }}</p>
                  <p v-for="e in a.evidenceAnchors" :title="JSON.stringify(e)">{{ anchorLabel(e) }}</p>
                </details>
              </article>
            </section>
          </div>
        </div>
      </dialog>
    </div>
  </section>
</template>
