<script setup lang="ts">
import { ref } from "vue";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
const p = defineProps<{ send: (text: string) => Promise<unknown>; placeholder: string; disabled?: boolean }>();
const s = useVNext(),
  text = ref("");
async function submit() {
  if (s.busy || p.disabled || !text.value.trim()) return;
  await s.act(async () => {
    await p.send(text.value.trim());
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
    <textarea v-model="text" :placeholder="placeholder" aria-label="对话消息" rows="2" @keydown="key" />
    <div class="vn-compose-foot">
      <small>Enter 发送 · Shift + Enter 换行</small>
      <button class="primary" aria-label="发送" :disabled="disabled || s.busy || !text.trim()">
        <Icon name="send" :size="16" />发送
      </button>
    </div>
  </form>
</template>
