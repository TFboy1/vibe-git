<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { errorText, nextApi } from "../alignment";
type Provider = "openai" | "anthropic" | "gemini" | "compatible";
type Binding = { configured: boolean; provider?: Provider; model?: string; endpoint?: string; allowCloud?: boolean };
const provider = ref<Provider>("compatible"),
  consent = ref(false);
const binding = ref<Binding>(),
  model = ref(""),
  apiKey = ref(""),
  endpoint = ref("");
const busy = ref(false),
  error = ref(""),
  status = ref("");
const cloud = computed(() => {
  if (provider.value !== "compatible") return true;
  try {
    return new URL(endpoint.value).hostname !== "127.0.0.1";
  } catch {
    return false;
  }
});
watch([provider, endpoint], () => {
  consent.value = false;
});
function show(value: Binding) {
  binding.value = value;
  provider.value = value.provider ?? "compatible";
  consent.value = false;
  model.value = value.model ?? "";
  endpoint.value = value.endpoint ?? "http://127.0.0.1:8000/v1";
}
async function update(action: "load" | "save" | "clear") {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  status.value = "";
  try {
    if (action === "load") show(await nextApi<Binding>("/compute/me"));
    if (action === "save") {
      show(
        await nextApi<Binding>(
          "/compute/me",
          {
            provider: provider.value,
            model: model.value.trim(),
            apiKey: apiKey.value,
            consentCloud: consent.value,
            ...(provider.value === "compatible" ? { endpoint: endpoint.value.trim() } : {})
          },
          "PUT"
        )
      );
      apiKey.value = "";
      status.value = "个人凭据已保存。";
    }
    if (action === "clear") {
      await nextApi("/compute/me", undefined, "DELETE");
      show({ configured: false, allowCloud: binding.value?.allowCloud });
      apiKey.value = "";
      status.value = "个人凭据已移除。";
    }
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
onMounted(() => void update("load"));
</script>
<template>
  <section class="paper al-panel">
    <h2>我的模型连接</h2>
    <p class="muted">个人代理使用你的凭据。你发起议题时，协调代理也使用这份配置。</p>
    <p v-if="binding?.configured" class="al-callout">当前连接 · {{ binding.provider }} / {{ binding.model }}</p>
    <form class="al-form" @submit.prevent="update('save')">
      <label v-if="binding?.allowCloud"
        >服务商<select v-model="provider" @change="consent = false">
          <option value="compatible">OpenAI 兼容服务</option>
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
          <option value="gemini">Google Gemini</option>
        </select></label
      >
      <label v-if="provider === 'compatible'"
        >兼容服务地址<input v-model.trim="endpoint" type="url" placeholder="http://127.0.0.1:8000/v1" required
      /></label>
      <label v-if="binding?.allowCloud && cloud" class="al-choice"
        ><input
          v-model="consent"
          type="checkbox"
          required
        />我同意将本人的边界条款、协商材料与检索摘录发送至所选模型服务。</label
      >
      <label>模型名称<input v-model.trim="model" required /></label>
      <label
        >个人 API Key<input v-model="apiKey" type="password" autocomplete="new-password" spellcheck="false" required
      /></label>
      <div class="al-actions">
        <button class="btn primary" :disabled="busy">保存个人连接</button
        ><button v-if="binding?.configured" type="button" class="btn danger" :disabled="busy" @click="update('clear')">
          移除凭据
        </button>
      </div>
    </form>
    <p v-if="error" role="alert" class="al-error">{{ error }}</p>
    <p v-if="status" role="status">{{ status }}</p>
  </section>
</template>
