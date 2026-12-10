<script setup lang="ts">
import { ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { providers } from "./labels";
const props = defineProps<{ compact?: boolean }>();
const s = useVNext(),
  config = s.data!.member.computeBackend;
const saved = config.primary.kind === "api_key" ? config.primary : config.fallback;
const provider = ref<NonNullable<V.ComputeBackendSpec["provider"]>>(saved?.provider ?? "openai");
const model = ref(saved?.model ?? "gpt-4o-mini"),
  baseUrl = ref(saved?.baseUrl ?? ""),
  key = ref("");
const presets = [
  { name: "OpenAI", type: "openai", model: "gpt-4o-mini", url: "" },
  { name: "DeepSeek", type: "openai_compatible", model: "deepseek-v4-flash", url: "https://api.deepseek.com/v1" },
  { name: "Claude", type: "anthropic", model: "claude-sonnet-4-6", url: "" },
  { name: "Gemini", type: "google", model: "gemini-3.6-flash", url: "" },
  { name: "自定义兼容接口", type: "openai_compatible", model: "", url: "" }
] as const;
const advanced = ref(false);
function select(p: (typeof presets)[number]) {
  provider.value = p.type;
  model.value = p.model;
  baseUrl.value = p.url;
  advanced.value = !p.model;
}
async function bind() {
  await s.api(s.base + "/me/credential", "PUT", {
    provider: provider.value,
    model: model.value,
    apiKey: key.value,
    ...(provider.value === "openai_compatible" ? { baseUrl: baseUrl.value } : {})
  });
  key.value = "";
}
</script>
<template>
  <form class="vn-panel vn-connect" @submit.prevent="s.act(bind)">
    <h3>{{ props.compact ? "连接你的 AI 助手即可对话" : "我的 AI 助手" }}</h3>
    <div class="vn-presets">
      <button
        v-for="p in presets"
        type="button"
        :aria-pressed="
          provider === p.type && (p.type !== 'openai_compatible' || (p.url ? p.url === baseUrl : !baseUrl))
        "
        @click="select(p)"
      >
        {{ p.name }}
      </button>
    </div>
    <label
      >个人 API Key<input
        required
        v-model.trim="key"
        type="password"
        autocomplete="new-password"
        :placeholder="saved?.credentialVaultRef ? '••••••••' : '输入你的密钥'"
    /></label>
    <details :open="advanced">
      <summary>服务与模型 · {{ providers[provider] }}</summary>
      <label
        >供应商<select v-model="provider">
          <option v-for="(name, id) in providers" :value="id">{{ name }}</option>
        </select></label
      >
      <label>模型<input v-model.trim="model" required /></label>
      <label v-if="provider === 'openai_compatible'"
        >API 基址<input required type="url" v-model.trim="baseUrl"
      /></label>
    </details>
    <button class="primary" :disabled="s.busy">{{ saved?.credentialVaultRef ? "更新密钥" : "连接助手" }}</button>
  </form>
</template>
