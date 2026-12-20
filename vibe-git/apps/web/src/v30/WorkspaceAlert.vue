<script setup lang="ts">
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
const s = useVNext();
</script>
<template>
  <p class="vn-error" role="alert">
    <span>{{ s.syncError || s.error }}</span>
    <button v-if="s.syncError" :disabled="s.working" @click="s.act()">{{ s.working ? "同步中…" : "重新同步" }}</button>
    <button v-else aria-label="关闭错误提示" @click="s.error = ''"><Icon name="close" :size="16" /></button>
  </p>
</template>
