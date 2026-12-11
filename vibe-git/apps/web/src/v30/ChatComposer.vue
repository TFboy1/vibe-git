<script setup lang="ts">
import { computed, ref } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
const p = defineProps<{ send?: (text: string) => Promise<unknown>; placeholder: string; disabled?: boolean }>();
const s = useVNext(),
  text = ref("");
const useAssistant = computed(() => s.assistantOpen || !p.send || V.isSettingsMessage(text.value));
const locked = computed(() => s.busy || (p.disabled && !useAssistant.value));
async function submit() {
  if (locked.value || !text.value.trim()) return;
  await s.act(async () => {
    if (useAssistant.value) await s.askAssistant(text.value.trim());
    else await p.send!(text.value.trim());
    text.value = "";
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
  <form class="vn-composer" @submit.prevent="submit">
    <textarea v-model="text" :placeholder="s.assistantOpen || !send ? '询问空间设置，或输入 /status 查看进度…' : placeholder" aria-label="对话消息" rows="2" @keydown="key" />
    <div class="vn-compose-foot">
      <div class="vn-compose-tools"><button type="button" class="vn-help-chip" :disabled="s.busy" @click="s.act(() => s.askAssistant('/help'))">/help</button>
        <button type="button" :aria-pressed="s.assistantOpen" @click="s.assistantOpen = !s.assistantOpen">空间助手</button>
        <small>Shift + Enter 换行</small></div>
      <button class="primary" aria-label="发送" :disabled="locked || !text.trim()">
        <Icon name="send" :size="16" />发送
      </button>
    </div>
  </form>
</template>
