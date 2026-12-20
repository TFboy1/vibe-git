<script setup lang="ts">
import { computed, nextTick, ref, watch, watchEffect } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
const s = useVNext(), stream = ref<HTMLElement>(), copied = ref(""), manual = ref<{ source: string; url: string }>();
const suggestions = computed(() => [
  { icon: "activity", text: s.runId ? "查看议题进度" : "查看团队进度" },
  { icon: "tasks", text: "查看议题列表" },
  { icon: "book", text: "查看可用指令", command: "/help" }
]);
const now = ref(Date.now());
watchEffect(onCleanup => {
  const next = Math.min(...s.replies.flatMap(r => r.pendingAction ? [Date.parse(r.pendingAction.expiresAt)] : [])
    .filter(t => t > now.value));
  if (!Number.isFinite(next)) return;
  const timer = setTimeout(() => { now.value = Date.now(); }, Math.max(0, next - Date.now()));
  onCleanup(() => clearTimeout(timer));
});
watch(() => s.replies.at(-1), async () => {
  await nextTick();
  const el = stream.value?.lastElementChild;
  if (el && stream.value) el.scrollIntoView({ block: el.clientHeight >= stream.value.clientHeight ? "start" : "nearest" });
}, { immediate: true });
watch(() => s.inviteOrigin, () => { copied.value = ""; manual.value = undefined; });
async function copy(link: string) {
  await s.loadNetwork();
  const url = new URL("/vnext", s.inviteOrigin);
  url.hash = new URL(link).hash;
  manual.value = undefined;
  copied.value = "";
  try { await navigator.clipboard.writeText(url.href); copied.value = link; }
  catch {
    manual.value = { source: link, url: url.href };
    await nextTick();
    stream.value?.querySelector<HTMLInputElement>("input[readonly]")?.select();
  }
}
async function save(reply: V.AssistantReply, event: Event) {
  const form = event.currentTarget as HTMLFormElement;
  const fields = Object.fromEntries([...new FormData(form)].map(([k,v]) => [k, String(v)]));
  await s.act(() => s.assistantAction(reply, fields));
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) input.value = "";
}
</script>
<template>
  <section class="vn-assistant" aria-label="助手对话">
    <header class="vn-head"><h3>空间助手</h3><button type="button" :disabled="!!s.pendingChat" @click="s.assistantOpen = false">{{ s.runId ? "返回议题" : "返回首页" }}</button></header>
    <div class="vn-assistant-scroll" ref="stream" aria-live="polite">
      <div v-if="!s.replies.length && !s.pendingChat" class="vn-assistant-start vn-starters">
        <small>{{ s.selectedRun ? "当前议题 · " + s.selectedRun.title : "当前空间 · " + s.data?.space.name }}</small>
        <button v-for="item in suggestions" :key="item.text" class="vn-starter-petal" :disabled="s.busy"
          @click="s.act(() => s.askAssistant(item.command ?? item.text), { reload: false })">
          <Icon :name="item.icon" :size="16" />{{ item.text }}<Icon name="arrow" :size="15" />
        </button>
      </div>
      <template v-for="r in s.replies" :key="r.id">
      <p class="vn-bubble user">{{ r.prompt }}</p>
      <article class="vn-assistant-reply">
        <h3 v-if="r.sections">空间设置指南</h3>
        <p class="vn-response-text">{{ r.text }}</p>
        <div v-if="r.sections" class="vn-help-grid">
          <section v-for="x in r.sections" :key="x.title"><h4>{{ x.title }}</h4><p>{{ x.description }}</p><small>试试「{{ x.example }}」</small>
            <details v-if="x.more?.length"><summary>更多说法</summary><p v-for="example in x.more" :key="example">{{ example }}</p></details></section>
        </div>
        <small v-if="r.sections">/status 团队进度　<template v-if="s.data?.canEditRoles">/invite 邀请队友　</template>/config 设置请求</small>
        <p v-if="r.pendingAction && Date.parse(r.pendingAction.expiresAt) <= now" class="vn-muted">确认已过期。如需继续，请重新发送请求。</p>
        <div v-else-if="r.pendingAction && !s.readOnly" class="vn-actions">
          <button class="primary" :disabled="s.busy" @click="s.act(() => s.assistantAction(r, true))">确认执行</button>
          <button class="vn-danger" :disabled="s.busy" @click="s.act(() => s.assistantAction(r, false))">取消</button>
        </div>
        <template v-if="r.inviteUrl && s.data?.canEditRoles">
          <button :disabled="s.busy" @click="s.act(() => copy(r.inviteUrl!), { reload: false })">{{ copied === r.inviteUrl ? '邀请链接已复制' : '复制邀请链接' }}</button>
          <small v-if="s.network" class="vn-invite-badge">{{ s.inviteBadge }}</small>
          <input v-if="manual?.source === r.inviteUrl" aria-label="手动复制邀请链接" readonly :value="manual.url" @focus="($event.target as HTMLInputElement).select()" />
        </template>
        <form v-if="r.form && !s.readOnly" class="vn-setting-form" :inert="s.busy" @submit.prevent="save(r, $event)">
          <label v-for="f in V.assistantForms[r.form]" :key="f.name">{{ f.label }}
            <select v-if="f.options" :name="f.name"><option v-for="o in f.options" :key="o">{{ o }}</option></select>
            <input v-else :name="f.name" :required="!f.optional" :type="f.secret ? 'password' : 'text'" autocomplete="off" />
          </label><button class="primary" :disabled="s.busy">保存设置</button>
        </form>
      </article>
      </template>
    </div>
  </section>
</template>
