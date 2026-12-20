<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { notifyTyping } from "./breathBus";
import { runDraftKey, useVNext } from "./store";
const p = defineProps<{ send?: (text: string) => Promise<unknown>; placeholder: string; disabled?: boolean; replyId?: string }>();
const s = useVNext(), inputEl = ref<HTMLTextAreaElement>();
const assistantMode = computed(() => s.assistantOpen || !p.send);
const draftKey = computed(() => assistantMode.value ? "assistant:" + s.runId : runDraftKey(s.runId, p.replyId));
const text = computed({
  get: () => s.drafts[draftKey.value] ?? "",
  set: (value: string) => {
    if (value) s.drafts[draftKey.value] = value;
    else delete s.drafts[draftKey.value];
  }
});
const useAssistant = computed(() => assistantMode.value || V.isSettingsMessage(text.value));
const locked = computed(() => s.busy || (p.disabled && !useAssistant.value));
const pending = computed(() => s.pendingChat?.runId === s.runId &&
  (s.pendingChat.channel === "assistant") === s.assistantOpen ? s.pendingChat : undefined);
const ready = computed(() => !locked.value && !!text.value.trim());
const hint = computed(() => {
  if (p.disabled && !useAssistant.value && text.value.trim()) return "请先连接 AI";
  if (!assistantMode.value && useAssistant.value) return "将发送给空间助手";
  return "";
});
let resizeObserver: ResizeObserver | undefined;
function resize() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = "0px";
  el.style.height = el.scrollHeight + "px";
}
const nativeSizing = typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content");
onMounted(() => {
  if (nativeSizing || !inputEl.value) return;
  resize();
  if (typeof ResizeObserver === "undefined") return;
  let lastWidth = 0;
  resizeObserver = new ResizeObserver(([entry]) => {
    if (entry && lastWidth !== entry.contentRect.width) {
      lastWidth = entry.contentRect.width;
      resize();
    }
  });
  resizeObserver.observe(inputEl.value);
});
onBeforeUnmount(() => resizeObserver?.disconnect());
if (!nativeSizing) watch(text, resize, { flush: "post" });
watch(() => s.assistantOpen, () => inputEl.value?.focus({ preventScroll: true }), { flush: "post" });
async function submit() {
  if (!ready.value) return;
  const input = text.value.trim(), assistant = useAssistant.value, wasOpen = s.assistantOpen;
  const key = draftKey.value, run = s.runId, drafts = s.drafts;
  text.value = "";
  await s.act(async () => {
    try {
      if (assistant) await s.askAssistant(input);
      else await p.send!(input);
    } catch (e) {
      if (s.drafts === drafts && s.runId === run && !V.containsCredential(input)) {
        drafts[key] = drafts[key] ? input + "\n" + drafts[key] : input;
        if (!wasOpen && assistant) s.assistantOpen = false;
      }
      throw e;
    }
  });
  await nextTick();
  if (document.activeElement === document.body) inputEl.value?.focus({ preventScroll: true });
}
function key(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented) {
    e.preventDefault();
    void submit();
  }
}
</script>
<template>
  <div v-if="pending" class="vn-pending-chat">
    <p class="vn-bubble user">{{ pending.input }}</p>
    <p class="vn-bubble agent vn-thinking" role="status" aria-atomic="true">
      <span class="vn-thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span :key="pending.step" class="vn-thinking-step">{{ pending.step }}</span>
    </p>
  </div>
  <form data-spotlight class="vn-composer vn-spotlight-card" :class="{ 'is-busy': !!pending, 'is-ready': ready }" @submit.prevent="submit">
    <div class="vn-composer-inner">
      <textarea ref="inputEl" v-model="text" :placeholder="assistantMode || disabled ? '询问空间设置，或输入 /status 查看进度…' : placeholder"
        aria-label="对话消息" aria-describedby="vn-compose-hint" rows="2" enterkeyhint="send" @input="notifyTyping()" @keydown="key" />
      <div class="vn-compose-foot">
        <div class="vn-compose-tools"><button type="button" class="vn-help-chip" :disabled="s.busy" @click="s.act(() => s.askAssistant('/help'))">/help</button>
          <button type="button" :disabled="s.busy" :aria-pressed="s.assistantOpen" @click="s.assistantOpen = !s.assistantOpen"><Icon name="agent" :size="14" />空间助手</button>
          <small id="vn-compose-hint" :class="hint ? 'vn-send-hint' : 'vn-key-hint'" role="status">{{ hint || "Shift + Enter 换行" }}</small>
        </div>
        <button class="primary vn-send" aria-label="发送" :aria-busy="!!pending" :disabled="!ready">
          <span class="vn-plane" aria-hidden="true"><Icon name="send" :size="16" /></span>
          {{ pending ? "发送中" : "发送" }}
        </button>
      </div>
    </div>
  </form>
</template>
