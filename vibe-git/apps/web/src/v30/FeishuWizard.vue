<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
const emit = defineEmits<{ finish: [] }>();
const s = useVNext(),
  step = ref(1),
  config = ref<V.FeishuBridgeConfig>(),
  groups = ref<V.FeishuChatSummary[]>([]);
const mode = ref<V.FeishuConnectionMode>("long_connection"),
  appId = ref(""),
  appSecret = ref(""),
  token = ref(""),
  encrypt = ref(""),
  origin = ref("");
const group = ref(""),
  external = ref(false),
  busy = ref(false),
  error = ref(""),
  feedback = ref(""),
  binding = ref(""),
  canManage = ref(true);
const scopes = [
  "im:message",
  "im:message:send_as_bot",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:chat:readonly",
  "contact:user.base:readonly"
];
const steps = ["应用与权限", "事件接入", "凭证与启动"];
const url = (suffix: string) => location.origin + "/api/v30/feishu/" + suffix;
const api = <T,>(path: string, method: "GET" | "POST" | "PUT" = "GET", body?: object) =>
  s.api<T>(s.base + "/feishu/" + path, method, body);
async function action(work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await work();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    feedback.value = "已复制";
  } catch {
    feedback.value = value;
  }
}
const refresh = async () => {
  config.value = await api<V.FeishuBridgeConfig>("config");
};
watch(
  () => s.data?.space.id,
  async (id) => {
    if (!id || !s.data) return;
    canManage.value = s.data.canManageFeishu;
    if (!canManage.value) {
      step.value = 3;
      error.value = "飞书接入由空间管理员配置。已有机器人时，你可以绑定自己的身份。";
      return;
    }
    try {
      await refresh();
      const c = config.value!;
      mode.value = c.connectionMode;
      appId.value = c.appId;
      origin.value = c.apiBaseUrl ?? "";
      group.value = c.agentRelayChatId ?? "";
      external.value = c.allowExternalAgentReplies;
      if (c.status === "connected") {
        groups.value = (await api<{ chats: V.FeishuChatSummary[] }>("test", "POST")).chats;
        step.value = 3;
      }
    } catch (e) {
      error.value = (e as Error).message;
      if (error.value.includes("管理员")) canManage.value = false;
    }
  },
  { immediate: true }
);
const timer = setInterval(() => {
  if (config.value?.enabled && !busy.value) void refresh().catch(() => {});
}, 10000);
onBeforeUnmount(() => clearInterval(timer));
async function start() {
  const body = {
    appId: appId.value.trim(),
    connectionMode: mode.value,
    ...(origin.value ? { apiBaseUrl: origin.value } : {}),
    ...(appSecret.value ? { appSecret: appSecret.value } : {}),
    ...(token.value ? { verificationToken: token.value } : {}),
    ...(encrypt.value ? { encryptKey: encrypt.value } : {})
  };
  config.value = await api("config", "PUT", body);
  appSecret.value = token.value = encrypt.value = "";
  groups.value = (await api<{ chats: V.FeishuChatSummary[] }>("test", "POST")).chats;
  config.value = await api("connect", "POST");
}
async function saveGroup() {
  try {
    config.value = await api("config", "PUT", {
      agentRelayChatId: group.value,
      agentRelayEnabled: !!group.value,
      allowExternalAgentReplies: !!group.value && external.value
    });
    external.value = config.value!.allowExternalAgentReplies;
  } catch (e) {
    group.value = config.value?.agentRelayChatId ?? "";
    external.value = config.value?.allowExternalAgentReplies ?? false;
    throw e;
  }
}
</script>
<template>
  <section>
    <div class="vn-guide-intro">
      <h1>在飞书里用，三步接入</h1>
      <p>把机器人接到这个空间，团队就可以在飞书里讨论和签收。</p>
    </div>
    <nav class="vn-guide-steps" aria-label="飞书引导步骤">
      <button
        v-for="(title, i) in steps"
        :aria-current="step === i + 1 ? 'step' : undefined"
        @click="step = i + 1"
      >
        <i>{{ i + 1 }}</i
        >{{ title }}
      </button>
    </nav>
    <div class="vn-guide-body">
      <template v-if="step === 1"
        ><h2>第 1 步 · 创建飞书应用并勾权限</h2>
        <p>前往飞书开放平台创建企业自建应用，在「添加应用能力」中开启「机器人」。</p>
        <a href="https://open.feishu.cn/app" target="_blank" rel="noopener noreferrer">打开飞书开发者后台 ↗</a>
        <h3>在「权限管理」添加以下权限</h3>
        <ul class="vn-scopes">
          <li v-for="scope in scopes">
            <code>{{ scope }}</code>
          </li>
        </ul>
        <button @click="copy(scopes.join('\n'))"><Icon name="copy" />复制权限清单</button>
        <footer><button class="primary" @click="step = 2">下一步 · 选择接入方式</button></footer></template
      >
      <template v-else-if="step === 2"
        ><h2>第 2 步 · 选择事件接入方式</h2>
        <label class="vn-option"
          ><input v-model="mode" type="radio" value="long_connection" />
          长连接模式（推荐：本机直接可用，无需公网/穿透）</label
        >
        <ol v-if="mode === 'long_connection'">
          <li>打开开发者后台的「事件与回调」。</li>
          <li>选择「使用长连接接收事件」，先完成第 3 步以建立连接。</li>
          <li>订阅接收消息 im.message.receive_v1 和卡片回传交互 card.action.trigger，保存并发布应用。</li>
        </ol>
        <details :open="mode === 'webhook'">
          <summary>HTTP 回调模式（自托管服务器）</summary>
          <label class="vn-option"><input v-model="mode" type="radio" value="webhook" /> 使用 HTTP 回调</label>
          <p>
            先保存第 3 步中的凭证，再将可公网访问的 HTTPS
            地址填入飞书后台。订阅接收消息与卡片回传交互，创建版本并发布。
          </p>
          <p v-for="suffix in ['events', 'card-action']">
            <code>{{ url(suffix) }}</code>
            <button @click="copy(url(suffix))">复制{{ suffix === "events" ? "事件" : "卡片" }}地址</button>
          </p>
          <label
            >Verification Token<input
              type="password"
              autocomplete="new-password"
              v-model="token"
              :placeholder="config?.hasVerificationToken ? '已保存' : ''"
          /></label>
          <label
            >Encrypt Key（可选）<input
              type="password"
              autocomplete="new-password"
              v-model="encrypt"
              :placeholder="config?.hasEncryptKey ? '已保存' : ''"
          /></label>
        </details>
        <footer><button class="primary" @click="step = 3">下一步 · 填入凭证</button></footer></template
      >
      <template v-else
        ><h2>第 3 步 · 填入凭证一键启动</h2>
        <slot v-if="!s.data" name="enroll" />
        <template v-else
          ><form v-if="canManage" @submit.prevent="action(start)">
            <div class="vn-credentials">
              <label>App ID<input required v-model="appId" placeholder="cli_…" /></label>
              <label
                >App Secret<input
                  type="password"
                  :required="!config?.hasAppSecret"
                  v-model="appSecret"
                  autocomplete="new-password"
                  :placeholder="config?.hasAppSecret ? '••••••••' : '输入飞书应用密钥'"
              /></label>
            </div>
            <details>
              <summary>自定义飞书服务地址</summary>
              <label
                >OpenAPI 基址<input v-model.trim="origin" type="url" placeholder="https://open.feishu.cn"
              /></label>
            </details>
            <button class="primary" :disabled="busy">{{ busy ? "正在处理…" : "测试连接并启用" }}</button>
            <button
              v-if="config?.enabled"
              type="button"
              :disabled="busy"
              @click="
                action(async () => {
                  config = await api('disconnect', 'POST');
                })
              "
            >
              断开连接
            </button>
          </form>
          <div v-if="config?.status === 'connected'" class="vn-relay">
            <strong class="vn-connected" role="status">已连接 · {{ config.botName }}</strong>
            <label
              >Agent 协商专用群（让 Agent 在飞书话题里互通，可选）
              <select v-model="group" :disabled="busy" @change="action(saveGroup)">
                <option value="">暂不开启话题同步</option>
                <option v-for="c in groups" :value="c.chatId">{{ c.name }}</option>
              </select></label
            >
            <label class="vn-check"
              ><input
                type="checkbox"
                v-model="external"
                :disabled="busy || !group"
                @change="action(saveGroup)"
              />允许外部飞书 Agent 机器人回帖参战</label
            >
            <p v-if="external">
              <small
                >将受信任的 Agent 加入专用群。普通消息回调可能过滤机器人发言，Host
                会在作业待答时读取该话题。</small
              >
            </p>
            <p>完成！现在在飞书给机器人发句话就能直接开始协作。</p>
          </div>
          <p v-if="config?.lastError" role="status">{{ config.lastError }}</p>
          <details v-if="config?.enabled || !canManage">
            <summary>已有网页身份？绑定到飞书</summary>
            <p>首次私聊机器人时发送此口令，即可沿用本人的算力和团队角色。口令十分钟内有效。</p>
            <button
              @click="
                action(async () => {
                  binding = (await api<{ command: string }>('link', 'POST')).command;
                  await copy(binding);
                })
              "
            >
              复制我的绑定口令
            </button>
            <code v-if="binding">{{ binding }}</code>
          </details>
          <footer><button @click="emit('finish')">返回工作区</button></footer></template
        >
      </template>
      <p v-if="feedback" role="status">{{ feedback }}</p>
      <p v-if="error" class="vn-error" role="alert">{{ error }}</p>
    </div>
  </section>
</template>
