<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";

const props = defineProps<{ setupPage?: boolean }>();
const s = useVNext();
const config = computed(() => s.data!.member.computeBackend);
const saved = computed(() => config.value.primary.kind === "api_key" ? config.value.primary : config.value.fallback);
const mode = ref<"codex" | "key" | undefined>(config.value.primary.kind === "api_key" && saved.value?.credentialVaultRef ? "key" : undefined);
const state = ref<V.CodexStatus>(), checking = ref(false), error = ref(""), copyMessage = ref("");
const codexModel = ref<string | undefined>(config.value.primary.kind === "codex_local" ? config.value.primary.model : undefined);
const modelChoice = computed({
  get: () => codexModel.value ?? state.value?.defaultModel ?? "",
  set: (value: string) => { codexModel.value = value; }
});
const presets = [
  { name: "OpenAI", type: "openai", model: "gpt-4o-mini", url: "" },
  { name: "DeepSeek", type: "openai_compatible", model: "deepseek-v4-flash", url: "https://api.deepseek.com/v1" },
  { name: "Claude", type: "anthropic", model: "claude-sonnet-4-6", url: "" },
  { name: "Gemini", type: "google", model: "gemini-3.6-flash", url: "" },
  { name: "自定义兼容接口", type: "openai_compatible", model: "", url: "" }
] as const;
const savedPreset = computed(() => presets.find(p => p.type === saved.value?.provider &&
  (p.type !== "openai_compatible" || p.url === saved.value?.baseUrl || !p.url)));
const preset = ref(savedPreset.value ?? presets[0]);
const model = ref(saved.value?.model ?? preset.value.model);
const baseUrl = ref(saved.value?.baseUrl ?? ""), key = ref(""), advanced = ref(false);
function select(p: (typeof presets)[number]) {
  if (preset.value.name === p.name) return;
  key.value = "";
  preset.value = p;
  const existing = savedPreset.value?.name === p.name ? saved.value : undefined;
  model.value = existing?.model ?? p.model;
  baseUrl.value = existing?.baseUrl ?? p.url;
  advanced.value = !p.model;
}
const diagnostic = ref<{ ok: boolean; text: string }>(), testing = ref(false);
const activated = ref(false);
const fields = computed(() => ({ provider: preset.value.type, model: model.value, apiKey: key.value,
  ...(preset.value.type === "openai_compatible" ? { baseUrl: baseUrl.value } : {}) }));
const savedSelected = computed(() => saved.value?.credentialVaultRef && preset.value.type === saved.value.provider
  && model.value === saved.value.model && (preset.value.type !== "openai_compatible" || baseUrl.value === saved.value.baseUrl));
const validService = computed(() => !!model.value && (preset.value.type !== "openai_compatible" || !!baseUrl.value));
watch(fields, () => { diagnostic.value = undefined; }, { flush: "sync" });
watch(modelChoice, () => { activated.value = false; });
watch(mode, () => { key.value = ""; diagnostic.value = undefined; activated.value = false; });
async function testKey() {
  if (testing.value || s.busy || !validService.value || (!key.value && !savedSelected.value)) return;
  testing.value = true;
  diagnostic.value = undefined;
  try {
    const result = await s.api<{ latencyMs: number }>(s.base + "/me/credential/test", "POST", key.value ? fields.value : {});
    diagnostic.value = { ok: true, text: "连接成功 · 延迟 " + result.latencyMs + "ms" };
  } catch (e) { diagnostic.value = { ok: false, text: (e as Error).message }; }
  finally { testing.value = false; }
}
async function bind(verify: boolean) {
  if (testing.value || !key.value || !validService.value) return;
  testing.value = verify;
  try {
    await s.api(s.base + "/me/credential", "PUT", { ...fields.value, makePrimary: true, verify });
    key.value = "";
    diagnostic.value = { ok: true, text: verify ? "连接成功，已启用个人 API Key。" : "已保存个人 API Key，尚未验证连接。" };
  } catch (e) { diagnostic.value = { ok: false, text: (e as Error).message }; }
  finally { testing.value = false; }
}
let generation = 0, poll: ReturnType<typeof setTimeout> | undefined;
async function refresh(action: "status" | "login" | "cancel" = "status") {
  clearTimeout(poll);
  const current = ++generation;
  checking.value = true;
  error.value = "";
  try {
    const data = await s.api<V.CodexStatus>(s.base + "/me/codex/" + action, action === "status" ? "GET" : "POST");
    if (current !== generation) return;
    state.value = data;
    mode.value ??= data.localHostAllowed ? "codex" : "key";
    if (data.status !== "connecting") copyMessage.value = "";
  } catch (e) {
    if (current === generation) { error.value = (e as Error).message; mode.value ??= "key"; }
  } finally {
    if (current === generation) {
      checking.value = false;
      if (state.value?.status === "connecting") poll = setTimeout(() => void refresh(), 1500);
    }
  }
}
onMounted(() => void refresh());
onBeforeUnmount(() => { generation++; clearTimeout(poll); });
async function copyCode() {
  if (!state.value?.userCode) return;
  try { await navigator.clipboard.writeText(state.value.userCode); copyMessage.value = "已复制"; }
  catch { copyMessage.value = "请选择授权码并手动复制"; }
}
async function activate() {
  const choice = modelChoice.value.trim();
  await s.api(s.base + "/me/codex/activate", "POST", choice ? { model: choice } : {});
  activated.value = true;
}
</script>
<template>
  <section class="vn-panel vn-connect vn-setting-section" aria-label="AI 连接方式">
    <div v-if="!props.setupPage" class="ai-head">
      <h3>我的 AI 助手</h3>
      <p class="vn-field-hint">用于帮你梳理需求、查证代码并代表你参与团队自动协商。推荐使用本机 Codex，免配密钥。</p>
    </div>
    <div class="ai-modes" role="group" aria-label="选择连接方式">
      <button :disabled="s.busy || testing" :aria-pressed="mode === 'codex'" @click="mode = 'codex'">
        <Icon name="code" /> Codex <small>OAuth 订阅登录 · 推荐</small>
      </button>
      <button :disabled="s.busy || testing" :aria-pressed="mode === 'key'" @click="mode = 'key'"><Icon name="link" /> 个人 API Key</button>
    </div>
    <p v-if="error && mode !== 'key'" role="alert" class="vn-error">{{ error }} <button :disabled="checking" @click="refresh()">重新检测</button></p>
      <form v-if="mode === 'key'" key="key" class="ai-body vn-view-enter" @submit.prevent="s.act(() => bind(true))">
        <fieldset class="ai-key-fields" :disabled="testing || s.busy">
        <div class="vn-presets" role="group" aria-label="AI 服务">
          <button v-for="p in presets" :key="p.name" type="button" :aria-pressed="preset.name === p.name" @click="select(p)">{{ p.name }}</button>
        </div>
        <label>个人 API Key<input required v-model.trim="key" type="password" autocomplete="new-password"
          :placeholder="savedSelected ? '已保存，输入新密钥可替换' : '输入你的密钥'" /></label>
        <p class="vn-field-hint">密钥仅保存在本空间加密保险箱中，不会向其他队友暴露。</p>
        <details :open="advanced">
          <summary>服务与模型 · {{ preset.name }}</summary>
          <label>模型<input v-model.trim="model" required /></label>
          <label v-if="preset.type === 'openai_compatible'">API 基址<input required type="url" v-model.trim="baseUrl" /></label>
        </details>
        <p v-if="testing || diagnostic" role="status" :class="['ai-diagnostic', { success: diagnostic?.ok, failure: diagnostic?.ok === false }]">
          {{ testing ? '正在测试连接…' : diagnostic?.text }}</p>
        <div class="ai-actions">
          <button type="button" :disabled="(!key && !savedSelected) || !validService" @click="testKey">测试连接</button>
          <button class="primary" :disabled="!key || !validService">{{ props.setupPage ? '连接并进入工作区' : '使用个人 API Key' }}</button>
          <button v-if="diagnostic?.ok === false && key" type="button" @click="s.act(() => bind(false))">仍要保存</button>
        </div>
        </fieldset>
      </form>
      <div v-else-if="state" key="codex" class="ai-body vn-view-enter">
        <template v-if="!state.localHostAllowed || state.status === 'unavailable'">
          <p>{{ state.localHostAllowed ? '未检测到本机 Codex CLI。' : '远端成员请使用个人 API Key 或在自己电脑运行本机 Runner。' }}</p>
          <button @click="mode = 'key'">使用个人 API Key</button>
          <button v-if="state.localHostAllowed" :disabled="checking" @click="refresh()">重新检测</button>
        </template>
        <form v-else-if="state.status === 'available'" @submit.prevent="s.act(activate)">
          <div class="ai-status available" role="status"><Icon name="check" />
            <span>本机 Codex 已登录，可直接使用你的订阅，无需 API Key</span></div>
          <label>模型（可选）<input v-model.trim="modelChoice" :readonly="s.busy" placeholder="自动使用本机默认" maxlength="150" /></label>
          <p v-if="saved?.credentialVaultRef"><small>本机 Codex 离线时，将使用你已连接的个人 API Key。</small></p>
          <button class="primary" :disabled="s.busy">{{ props.setupPage ? '使用本机 Codex，进入工作区' : '使用本机 Codex' }}</button>
          <p v-if="activated" class="ai-diagnostic success" role="status">已启用本机 Codex。</p>
        </form>
        <template v-else-if="state.status === 'connecting'">
          <div class="ai-status" role="status"><Icon name="clock" />{{ state.reason || '等待 OpenAI 授权' }}</div>
          <template v-if="!state.reason">
            <p>在授权页输入下方设备码。确认后，此页面会自动更新。</p>
            <div v-if="state.userCode" class="ai-code"><code>{{ state.userCode }}</code>
              <button @click="copyCode"><Icon name="copy" :size="15" />复制</button><small role="status">{{ copyMessage }}</small></div>
            <div class="ai-actions">
              <a v-if="state.verificationUrl" class="ai-authorize" :href="state.verificationUrl" target="_blank" rel="noopener noreferrer">打开 OpenAI 授权页 ↗</a>
              <button class="vn-danger" :disabled="checking" @click="refresh('cancel')">取消登录</button>
            </div>
          </template>
        </template>
        <template v-else>
          <div class="ai-status"><Icon name="agent" />在这台电脑上使用你的 Codex 订阅</div>
          <p>登录 OpenAI 账号后，即可用本机 Codex 对话和协商，无需 API Key。</p>
          <button class="primary" :disabled="checking" @click="refresh('login')">使用 OpenAI OAuth 登录</button>
        </template>
      </div>
      <div v-else key="loading" class="ai-body ai-loading vn-view-enter" role="status">
        <span class="vn-thinking">正在检测本机 Codex…</span>
        <div class="ai-skeleton" aria-hidden="true"><span></span><span></span></div>
      </div>
  </section>
</template>
<style scoped>
.vn-connect { padding: 0; overflow: hidden; }
.ai-head { padding: 16px 20px 6px; display: grid; gap: 4px; }
.ai-head h3 { padding: 0; margin: 0; }
.ai-modes { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px; border-bottom: 1px solid var(--vn-line); }
.ai-modes button { flex: 1 1 auto; padding: 10px; border-color: transparent; }
.ai-modes button[aria-pressed="true"] { background: var(--vn-tint); color: var(--vn-green); border-color: var(--vn-mint-line); }
.ai-body { padding: clamp(16px, 3vw, 28px); }
.ai-key-fields { border: 0; padding: 0; margin: 0; min-width: 0; }
.ai-key-fields .ai-actions { margin-top: 14px; }
.ai-key-fields .ai-actions .primary { margin: 0; }
.ai-diagnostic { margin: 12px 0 0; }
.ai-diagnostic.success { color: var(--vn-green); }
.ai-diagnostic.failure { color: var(--vn-danger); }
.ai-body label { margin: 18px 0 12px; }
.ai-status, .ai-actions, .ai-code { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ai-status { font-weight: 650; }
.available { padding: 14px; border-radius: 8px; color: var(--vn-green); background: var(--vn-tint); }
.ai-code { margin: 18px 0; }
.ai-code code { font-size: 27px; font-weight: 700; letter-spacing: .08em; user-select: all; }
.ai-body .primary, .ai-authorize { min-height: 42px; margin-top: 14px; padding: 9px 18px; }
.ai-authorize { margin: 0; border-radius: 9px; font-weight: 600; text-decoration: none; }
.ai-loading { display: grid; gap: 14px; }
.ai-loading .vn-thinking { width: fit-content; padding: 5px 11px; border-radius: 99px; font-size: 12px; }
.ai-skeleton { display: grid; gap: 10px; }
.ai-skeleton span {
  display: block; height: 14px; border-radius: 7px;
  background: linear-gradient(90deg, rgba(193, 220, 219, .06) 25%, rgba(164, 229, 211, .12) 50%, rgba(193, 220, 219, .06) 75%);
  background-size: 200% 100%;
  animation: ai-skel 1.4s ease-in-out infinite;
}
.ai-skeleton span:first-child { width: 72%; }
.ai-skeleton span:last-child { width: 46%; }
@keyframes ai-skel { from { background-position: 200% 0; } to { background-position: -200% 0; } }
</style>
