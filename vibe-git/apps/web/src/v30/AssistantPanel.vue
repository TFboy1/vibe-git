<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
const s = useVNext(), stream = ref<HTMLElement>(), copied = ref(""), manual = ref<{ source: string; url: string }>();
watch(() => s.replies.length, async () => { await nextTick(); stream.value?.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
async function copy(link: string) {
  await s.loadNetwork();
  const url = new URL("/vnext", s.inviteOrigin);
  url.hash = new URL(link).hash;
  manual.value = undefined;
  copied.value = "";
  try { await navigator.clipboard.writeText(url.href); copied.value = link; }
  catch { manual.value = { source: link, url: url.href }; }
}
async function save(reply: V.AssistantReply, event: Event) {
  const form = event.currentTarget as HTMLFormElement;
  const fields = Object.fromEntries([...new FormData(form)].map(([k,v]) => [k, String(v)]));
  await s.act(() => s.assistantAction(reply, fields));
}
</script>
<template>
  <section class="vn-assistant" aria-label="助手对话">
    <header class="vn-head"><h3>空间助手</h3><button type="button" @click="s.assistantOpen = false">返回议题</button></header>
    <div class="vn-assistant-scroll" ref="stream" aria-live="polite">
      <p v-if="!s.replies.length">输入设置请求，或点 /help 查看可用指令。</p>
      <template v-for="(r, i) in s.replies" :key="i">
      <p class="vn-bubble user">{{ r.prompt }}</p>
      <article class="vn-assistant-reply">
        <h3 v-if="r.sections">空间设置指南</h3>
        <p class="vn-response-text">{{ r.text }}</p>
        <div v-if="r.sections" class="vn-help-grid">
          <section v-for="x in r.sections" :key="x.title"><h4>{{ x.title }}</h4><p>{{ x.description }}</p><small>试试「{{ x.example }}」</small>
            <details v-if="x.more?.length"><summary>更多说法</summary><p v-for="example in x.more" :key="example">{{ example }}</p></details></section>
        </div>
        <small v-if="r.sections">/status 团队进度　 /invite 邀请队友　 /config 设置请求</small>
        <div v-if="r.pendingAction" class="vn-actions">
          <button class="primary" :disabled="s.busy" @click="s.act(() => s.assistantAction(r, true))">确认执行</button>
          <button class="vn-danger" :disabled="s.busy" @click="s.act(() => s.assistantAction(r, false))">取消</button>
        </div>
        <template v-if="r.inviteUrl">
          <button :disabled="s.busy" @click="s.act(() => copy(r.inviteUrl!))">{{ copied === r.inviteUrl ? '邀请链接已复制' : '复制邀请链接' }}</button>
          <small v-if="s.network" class="vn-invite-badge">{{ s.inviteBadge }}</small>
          <input v-if="manual?.source === r.inviteUrl" aria-label="手动复制邀请链接" readonly :value="manual.url" @focus="($event.target as HTMLInputElement).select()" />
        </template>
        <form v-if="r.form" class="vn-setting-form" @submit.prevent="save(r, $event)">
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
