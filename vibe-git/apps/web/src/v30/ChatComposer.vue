<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { notifyTyping } from "./breathBus";
import { useVNext } from "./store";
const p = defineProps<{ send?: (text: string) => Promise<unknown>; placeholder: string; disabled?: boolean }>();
const s = useVNext(),
  text = ref(""),
  inputEl = ref<HTMLTextAreaElement>();
const useAssistant = computed(() => s.assistantOpen || !p.send || V.isSettingsMessage(text.value));
const locked = computed(() => s.busy || (p.disabled && !useAssistant.value));
function resize() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 156) + "px";
}
function onInput() {
  notifyTyping();
  resize();
}
watch(text, () => void nextTick(resize));
async function submit() {
  if (locked.value || !text.value.trim()) return;
  const input = text.value.trim(), assistant = useAssistant.value;
  text.value = "";
  await s.act(async () => {
    try {
      if (assistant) await s.askAssistant(input);
      else await p.send!(input);
    } catch (e) {
      if (!text.value) text.value = input;
      throw e;
    }
  });
}
function key(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    void submit();
  }
}
</script>
<template>
  <Transition name="vn-slide-up">
    <div v-if="s.pendingChat && s.pendingChat.runId === s.runId && (s.pendingChat.channel === 'assistant') === s.assistantOpen" class="vn-pending-chat">
      <p class="vn-bubble user">{{ s.pendingChat.input }}</p>
      <p class="vn-bubble agent vn-thinking" role="status">{{ s.pendingChat.step }}</p>
    </div>
  </Transition>
  <form data-spotlight class="vn-composer vn-spotlight-card" :class="{ 'is-busy': s.busy }" @submit.prevent="submit">
    <div class="vn-composer-inner">
      <textarea ref="inputEl" v-model="text" :placeholder="s.assistantOpen || !send ? '询问空间设置，或输入 /status 查看进度…' : placeholder" aria-label="对话消息" rows="2" @input="onInput" @keydown="key" />
      <div class="vn-compose-foot">
        <div class="vn-compose-tools"><button type="button" class="vn-help-chip" :disabled="s.busy" @click="s.act(() => s.askAssistant('/help'))">/help</button>
          <button type="button" :aria-pressed="s.assistantOpen" @click="s.assistantOpen = !s.assistantOpen">空间助手</button>
          <small>Shift + Enter 换行</small></div>
        <button class="primary" aria-label="发送" :disabled="locked || !text.trim()">
          <Icon name="send" :size="16" />发送
        </button>
      </div>
    </div>
  </form>
</template>
