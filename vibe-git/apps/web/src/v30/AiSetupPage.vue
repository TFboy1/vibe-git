<script setup lang="ts">
import AiConnection from "./AiConnection.vue";
defineEmits<{ skip: [] }>();
</script>
<template>
  <main class="ai-setup" aria-labelledby="ai-setup-title">
    <header><button @click="$emit('skip')">稍后再配，先逛工作区 →</button></header>
    <div class="vn-guide-intro">
      <h1 id="ai-setup-title">连接你的 AI 助手</h1>
      <p>选一种方式连好 AI 后，就可以直接进入对话工作区。</p>
    </div>
    <AiConnection setup-page />
  </main>
</template>
<style scoped>
.ai-setup { width: min(720px, calc(100% - 36px)); margin: 0 auto; padding: clamp(22px, 5vh, 58px) 0 48px; }
.ai-setup header { display: flex; justify-content: flex-end; }
.ai-setup header button { background: transparent; border-color: transparent; color: var(--vn-muted); font-size: 13px; }
.ai-setup .vn-guide-intro { margin: clamp(26px, 6vh, 64px) 0 24px; }
</style>
