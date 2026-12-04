<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import type { VNextWorkspace, VNextRun } from "@vibe-git/protocol";
import { domains, states, errorText, inviteSecret, nextApi } from "../alignment";
import AlignmentCompute from "../components/AlignmentCompute.vue";
import AlignmentFacts from "../components/AlignmentFacts.vue";
import AlignmentCreate from "../components/AlignmentCreate.vue";
import AlignmentRun from "../components/AlignmentRun.vue";
import "../alignment.css";

const route = useRoute(),
  router = useRouter(),
  workspace = ref<VNextWorkspace>();
const tabs = { runs: "议题", spec: "现行规范", ledger: "决议账本", facts: "事实索引", compute: "我的模型" };
type Tab = keyof typeof tabs;
const tab = ref<Tab>("runs"),
  creating = ref(false);
const reference = ref<{ title: string; text: string }>(),
  evidenceDialog = ref<HTMLDialogElement>();
let referenceRequest = 0;
const label = ref(""),
  invite = ref(typeof route.params.invite === "string" ? route.params.invite : ""),
  error = ref(""),
  busy = ref(false),
  ready = ref(false),
  joinNeeded = ref(false);
const current = computed(() => workspace.value?.runs.find((r) => r.id === route.query.run) ?? workspace.value?.runs[0]);
let generation = 0,
  disposed = false,
  cursor = 0,
  socket: WebSocket | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined, poll: ReturnType<typeof setInterval> | undefined;
async function refresh() {
  const tick = ++generation;
  try {
    const value = await nextApi<VNextWorkspace>("/workspace");
    if (disposed || tick !== generation) return;
    workspace.value = value;
    joinNeeded.value = false;
    ready.value = true;
    error.value = "";
  } catch (e) {
    if (disposed || tick !== generation) return;
    const status = (e as { status?: number }).status;
    joinNeeded.value = status === 401 || status === 403;
    if (joinNeeded.value) {
      workspace.value = undefined;
      stopUpdates();
    }
    error.value = joinNeeded.value ? "" : errorText(e);
    ready.value = true;
  }
}
function schedule() {
  if (!refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void refresh();
    }, 120);
}
function stream() {
  if (disposed || socket || !workspace.value) return;
  const url = new URL("/api/vnext/stream", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("after", String(cursor));
  const ws = new WebSocket(url);
  socket = ws;
  ws.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data) as { seq?: number };
      if (typeof message.seq === "number" && message.seq > cursor) {
        cursor = message.seq;
        schedule();
      }
    } catch {
      /* Snapshot refresh also covers an interrupted stream. */
    }
  };
  ws.onclose = () => {
    if (socket === ws) socket = undefined;
  };
  ws.onerror = () => ws.close();
}
function stopUpdates() {
  clearInterval(poll);
  poll = undefined;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  if (socket) {
    socket.close();
    socket = undefined;
  }
}
function startUpdates() {
  if (!workspace.value || poll) return;
  stream();
  poll = setInterval(() => {
    if (!document.hidden && socket?.readyState !== WebSocket.OPEN) {
      void refresh();
      stream();
    }
  }, 10_000);
}
async function open() {
  await refresh();
  startUpdates();
}
async function join() {
  if (busy.value) return;
  const token = inviteSecret(invite.value);
  if (!token) {
    error.value = "请输入邀请密钥或 /join/ 邀请链接。";
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    await nextApi("/join", { invite: token, label: label.value.trim() });
    await router.replace({ path: "/alignment" });
    invite.value = "";
    await open();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
function choose(id: string) {
  creating.value = false;
  tab.value = "runs";
  void router.replace({ path: "/alignment", query: { run: id } });
}
function setTab(key: Tab) {
  tab.value = key;
  creating.value = false;
}
async function inspect(a: string) {
  const request = ++referenceRequest;
  reference.value = { title: a, text: "正在读取原文…" };
  evidenceDialog.value?.showModal();
  try {
    const result = await nextApi<{ anchor: string; source: string; text: string }>(
      "/reference?anchor=" + encodeURIComponent(a)
    );
    if (referenceRequest === request)
      reference.value = { title: result.source + " · " + result.anchor, text: result.text };
  } catch (e) {
    if (referenceRequest === request) reference.value = { title: a, text: errorText(e) };
  }
}
function changed(run: VNextRun) {
  const w = workspace.value;
  if (!w) return;
  generation++;
  const old = w.runs.findIndex((r) => r.id === run.id);
  if (old === -1) w.runs.unshift(run);
  else w.runs.splice(old, 1, run);
  choose(run.id);
  void refresh();
}
function name(id: string) {
  return workspace.value?.members.find((m) => m.id === id)?.label ?? id;
}
onMounted(() => {
  void open();
  document.addEventListener("visibilitychange", visibility);
});
function visibility() {
  if (!document.hidden && workspace.value) void refresh();
}
onBeforeUnmount(() => {
  disposed = true;
  stopUpdates();
  document.removeEventListener("visibilitychange", visibility);
});
</script>
<template>
  <div class="alignment">
    <header class="al-heading">
      <div>
        <h1>对齐空间</h1>
        <p v-if="workspace" class="muted">{{ workspace.me.label }} · {{ workspace.members.length }} 位成员</p>
      </div>
      <button v-if="workspace" class="btn" @click="refresh">刷新</button>
    </header>
    <p v-if="error" role="alert" class="al-error">
      {{ error }} <button class="al-link" @click="open">重新加载</button>
    </p>
    <p v-if="!ready" role="status">正在连接对齐空间…</p>
    <section v-else-if="joinNeeded" class="paper al-panel al-narrow">
      <h2>加入团队</h2>
      <p class="muted">使用团队发来的邀请，直接在浏览器提交边界和签收规范。</p>
      <form class="al-form" @submit.prevent="join">
        <label>邀请链接或密钥<input v-model.trim="invite" type="password" required autocomplete="off" /></label>
        <label>团队显示名称<input v-model.trim="label" required maxlength="80" autocomplete="name" /></label
        ><button class="btn primary" :disabled="busy">加入对齐空间</button>
      </form>
    </section>
    <template v-else-if="workspace">
      <nav class="al-tabs" aria-label="对齐工作台">
        <button
          v-for="(name, key) in tabs"
          :key="key"
          :class="{ active: tab === key }"
          :aria-current="tab === key ? 'page' : undefined"
          @click="setTab(key)"
        >
          {{ name }}
        </button>
      </nav>
      <dialog ref="evidenceDialog" class="al-reference" aria-label="引用原文">
        <div class="al-split">
          <strong>{{ reference?.title }}</strong>
          <form method="dialog"><button class="btn small">关闭原文</button></form>
        </div>
        <pre class="al-text">{{ reference?.text }}</pre>
      </dialog>
      <div v-if="tab === 'runs'" class="al-columns">
        <aside class="paper al-sidebar">
          <div class="al-split">
            <h2>
              议题 <small>{{ workspace.runs.length }}</small>
            </h2>
            <button class="btn small" @click="creating = true">发起议题</button>
          </div>
          <button
            v-for="r in workspace.runs"
            :key="r.id"
            class="al-runlink"
            :class="{ active: !creating && r.id === current?.id }"
            @click="choose(r.id)"
          >
            <b>{{ r.title }}</b
            ><small>{{ states[r.status] }} · {{ name(r.sponsorMemberId) }}</small>
          </button>
          <p v-if="!workspace.runs.length" class="muted">暂无议题。</p>
        </aside>
        <AlignmentCreate v-if="creating" :workspace="workspace" @created="changed" @cancel="creating = false" />
        <AlignmentRun
          v-else-if="current"
          :key="current.id"
          :workspace="workspace"
          :run="current"
          @changed="changed"
          @anchor="inspect"
          @select="choose"
        />
        <section v-else class="paper al-panel">
          <h2>发起第一个对齐议题</h2>
          <p class="muted">确定目标并邀请各领域负责人，随后由每位成员确认自己的边界。</p>
          <button class="btn primary" @click="creating = true">发起议题</button>
        </section>
      </div>
      <section v-if="tab === 'spec'" class="paper al-panel">
        <h2>现行规范</h2>
        <p v-if="!workspace.clauses.length" class="muted">首个议题冻结后，这里会出现已生效的条款。</p>
        <article
          v-for="c in workspace.clauses"
          :key="c.clauseId"
          class="al-item"
          :class="{ 'al-mine': c.ownerMemberIds.includes(workspace.me.id) }"
        >
          <div class="al-split">
            <b>{{ c.clauseId }}</b
            ><small>{{ domains[c.domain] }} · 修订 {{ c.revision }}</small>
          </div>
          <pre class="al-text">{{ c.canonicalText }}</pre>
          <button v-if="c.lastDecisionId" class="al-link" @click="inspect('adr:' + c.lastDecisionId)">
            {{ c.lastDecisionId }}
          </button>
        </article>
      </section>
      <section v-if="tab === 'ledger'" class="paper al-panel">
        <h2>决议账本</h2>
        <p v-if="!workspace.ledger.length" class="muted">尚无生效决议。</p>
        <article v-for="entry in workspace.ledger" :key="entry.id" class="al-item">
          <div class="al-split">
            <b>{{ entry.clauseId }}</b
            ><small>修订 {{ entry.revision }} · {{ new Date(entry.createdAt).toLocaleDateString() }}</small>
          </div>
          <small
            >{{ entry.id }}<span v-if="entry.supersedes"> · 前序 {{ entry.supersedes }}</span></small
          >
          <pre class="al-text">{{ entry.decision }}</pre>
          <p v-if="entry.rationale">依据 · {{ entry.rationale }}</p>
          <p v-if="entry.rejectedAlternatives.length">未采纳方案 · {{ entry.rejectedAlternatives.join(" / ") }}</p>
          <p>签收人 · {{ entry.decidedByMemberIds.map(name).join("、") }}</p>
          <div class="al-actions">
            <button class="al-link" @click="choose(entry.runId)">查看来源议题</button
            ><button v-for="a in entry.anchors" :key="a" class="al-link" @click="inspect(a)">{{ a }}</button>
          </div>
        </article>
      </section>
      <AlignmentFacts v-if="tab === 'facts'" :captain="workspace.me.role === 'captain'" />
      <AlignmentCompute v-if="tab === 'compute'" />
    </template>
  </div>
</template>
