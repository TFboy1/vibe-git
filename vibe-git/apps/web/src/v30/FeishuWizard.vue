<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import BrandLogo from "./BrandLogo.vue";
import { useVNext } from "./store";
const emit = defineEmits<{ finish: []; connect: [] }>();
defineProps<{ aiReady: boolean }>();
const s = useVNext(),
  step = ref(1),
  stepDir = ref<"vn-step-forward" | "vn-step-back">("vn-step-forward"),
  config = ref<V.FeishuBridgeConfig>(),
  groups = ref<V.FeishuChatSummary[]>([]);
watch(step, (next, prev) => {
  stepDir.value = next >= prev ? "vn-step-forward" : "vn-step-back";
});
const mode = ref<V.FeishuConnectionMode>("long_connection"),
  appId = ref(""),
  appSecret = ref(""),
  token = ref(""),
  encrypt = ref(""),
  origin = ref("");
const group = ref(""),
  external = ref(false),
  busy = computed(() => s.busy),
  error = ref(""),
  feedback = ref(""),
  binding = ref("");
const botApp = ref(""), botOpen = ref(""), botOwner = ref("");
async function createGroup() {
  config.value = await api<V.FeishuBridgeConfig>("relay-group", "POST", {});
  group.value = config.value.agentRelayChatId ?? "";
  if (group.value && !groups.value.some(g => g.chatId === group.value)) groups.value.push({ chatId: group.value, name: "团队 Agent 协商群" });
}
async function inviteBot() {
  await api("external-bots", "POST", { memberId: botOwner.value, appId: botApp.value, ...(botOpen.value ? { openId: botOpen.value } : {}) });
  botApp.value = botOpen.value = "";
  external.value = true;
  await refresh();
}
async function releaseBot() {
  if (!window.confirm("释放当前机器人并清除本空间的飞书凭据、成员绑定和协商群设置？")) return;
  config.value = await api("unbind", "POST");
  session.value = undefined; groups.value = [];
  group.value = appId.value = binding.value = feedback.value = botApp.value = botOpen.value = "";
  external.value = false;
  await s.refresh();
}
const canManage = computed(() => !s.data || s.data.canManageFeishu);
const sameApp = computed(() => config.value?.appId === appId.value && (config.value.apiBaseUrl ?? "") === origin.value);
const session = ref<V.FeishuRegisterSession>();
// The generated SVG viewBox counts QR modules, including its quiet zone.
const qrGrid = computed(() => Number(session.value?.qrSvg?.match(/\bviewBox="0 0 (\d+) \d+"/)?.[1]) || 1);
const domain = ref<V.FeishuRegisterSession["domain"]>("feishu");
const pending = computed(() => !!session.value && ["starting", "awaiting_scan", "polling", "slow_down"].includes(session.value.status));
const clock = ref(Date.now());
const remaining = computed(() => {
  const seconds = Math.max(0, Math.ceil((Date.parse(session.value?.expiresAt ?? "") - clock.value) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
});
let disposed = false, reading = false;
const steps = ["应用与权限", "事件接入", "凭证与启动"];
const url = (suffix: string) => (s.network?.publicOrigin ?? location.origin) + "/api/v30/feishu/" + suffix;
const api = <T,>(path: string, method: "GET" | "POST" | "PUT" = "GET", body?: object) =>
  s.api<T>(s.base + "/feishu/" + path, method, body);
function action(work: () => Promise<void>) {
  return s.act(async () => {
    feedback.value = error.value = "";
    try { await work(); }
    catch (e) { error.value = (e as Error).message; }
  }, { reload: false });
}
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    feedback.value = "已复制";
  } catch {
    feedback.value = value;
  }
}
let configRequest = 0;
const refresh = async () => {
  const request = ++configRequest;
  const c = await api<V.FeishuBridgeConfig>("config");
  if (disposed || request !== configRequest || c.spaceId !== s.spaceId || !canManage.value) return;
  config.value = c;
  return c;
};
async function loadConfig(fetchGroups: boolean) {
  const c = await refresh();
  if (!c) return;
  mode.value = c.connectionMode;
  appId.value = c.appId;
  origin.value = c.apiBaseUrl ?? "";
  group.value = c.agentRelayChatId ?? "";
  external.value = c.allowExternalAgentReplies;
  if (fetchGroups && c.status === "connected") {
    const result = await api<{ chats: V.FeishuChatSummary[] }>("test", "POST");
    if (!disposed && c.spaceId === s.spaceId && c.appId === config.value?.appId) groups.value = result.chats;
  }
}
watch(
  [() => s.spaceId, canManage],
  async ([id]) => {
    configRequest++;
    session.value = config.value = undefined;
    groups.value = [];
    appId.value = group.value = botOwner.value = botApp.value = botOpen.value = origin.value = "";
    external.value = false;
    appSecret.value = token.value = encrypt.value = binding.value = error.value = feedback.value = "";
    if (!id) return;
    if (!canManage.value) return;
    try {
      await loadConfig(true);
    } catch (e) {
      if (id === s.spaceId) error.value = (e as Error).message;
    }
  },
  { immediate: true }
);
async function accept(state: V.FeishuRegisterSession) {
  if (disposed || state.spaceId !== s.spaceId) return;
  clock.value = Date.now();
  session.value = state;
  if (state.status === "completed") {
    groups.value = state.chats ?? [];
    await loadConfig(false);
  } else if (state.status === "failed") await loadConfig(false);
}
async function register() {
  if (!s.data) {
    const { space } = await s.api<{ space: V.Space }>("/spaces", "POST", {
      name: "我的协作空间",
      profile: { displayName: "空间管理员", kind: "stakeholder", roles: ["pm"], ownedModuleIds: [], defaultDelegationMode: "tiered" }
    });
    await s.init(space.id);
  }
  if (disposed || !canManage.value || !s.spaceId) return;
  await accept(await api("register/start", "POST", { domain: domain.value }));
}
async function poll() {
  const current = session.value;
  if (!current || !pending.value || reading || busy.value || document.hidden || disposed) return;
  reading = true;
  try {
    const state = await api<V.FeishuRegisterSession>("register/" + current.sessionId);
    if (session.value === current && !busy.value) {
      error.value = "";
      await accept(state);
    }
  } catch (e) {
    if (session.value === current) error.value = (e as Error).message;
  } finally {
    reading = false;
  }
}
watch(() => s.feishuConnected, (event) => {
  if (!event || event.spaceId !== s.spaceId || !canManage.value) return;
  if (session.value?.sessionId === event.sessionId) void poll();
  else if (!busy.value) void loadConfig(true).catch(e => { error.value = e.message; });
});
let timer: ReturnType<typeof setTimeout> | undefined;
function schedule() {
  clearTimeout(timer);
  if (disposed || document.hidden || !canManage.value || !(pending.value || config.value?.enabled)) return;
  timer = setTimeout(async () => {
    if (pending.value) {
      clock.value = Date.now();
      await poll();
    } else if (!busy.value) await refresh().catch(() => {});
    schedule();
  }, pending.value ? 1000 : 10000);
}
watch([pending, () => config.value?.enabled], schedule);
onMounted(() => document.addEventListener("visibilitychange", schedule));
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  document.removeEventListener("visibilitychange", schedule);
});
async function start() {
  if (mode.value === "webhook" && !token.value && !encrypt.value && !(sameApp.value && (config.value?.hasVerificationToken || config.value?.hasEncryptKey))) {
    step.value = 2;
    throw new Error("HTTP 回调需要填写 Verification Token 或 Encrypt Key。");
  }
  if (!sameApp.value && config.value?.hasAppSecret && !window.confirm("切换飞书应用或服务地址会重置原有机器人连接与相关配置。确定继续？")) return;
  configRequest++;
  const body = {
    appId: appId.value.trim(),
    connectionMode: mode.value,
    ...(origin.value ? { apiBaseUrl: origin.value } : {}),
    ...(appSecret.value ? { appSecret: appSecret.value } : {}),
    ...(mode.value === "webhook" && token.value ? { verificationToken: token.value } : {}),
    ...(mode.value === "webhook" && encrypt.value ? { encryptKey: encrypt.value } : {})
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
    <template v-if="canManage && config?.status === 'connected' && !pending">
      <div class="vn-guide-body fs-connected">
        <div class="vn-brand-intro">
          <div>
            <div class="fs-success"><Icon name="check" :size="26" /></div>
            <h1 role="status">已连接 · {{ config.botName }}</h1>
            <p>完成！现在直接在飞书里给机器人发句话就能开始协作。</p>
            <p v-if="session?.boundOpenId || s.data?.member.imHandles?.feishu" class="fs-bound"><Icon name="link" :size="16" />已自动绑定你的飞书账号</p>
          </div>
          <BrandLogo variant="stage" />
        </div>
        <footer><button class="primary" :disabled="busy" @click="aiReady ? emit('finish') : emit('connect')">{{ aiReady ? '进入工作区 →' : '下一步：连接 AI 助手 →' }}</button></footer>
      </div>
      <details class="fs-details fs-relay">
        <summary>高级（可选）：把 AI 内部协商过程直播到飞书群</summary>
        <p>不开启完全不影响你在飞书私聊问答、拍板和签收。开启后，每个需求会在你指定的群里建一条话题，展示各 AI 互相核对代码的过程。</p>
        <label for="fs-relay-group">选择直播群</label>
        <select id="fs-relay-group" v-model="group" :disabled="busy" @change="action(saveGroup)">
          <option value="">暂不开启（仅在后台自动对齐）</option>
          <option v-for="c in groups" :key="c.chatId" :value="c.chatId">{{ c.name }}</option>
        </select>
        <label class="vn-check"><input type="checkbox" v-model="external" :disabled="busy || !group" aria-describedby="relay-hint"
          @change="action(saveGroup)" />允许群里其他外部 AI 机器人直接回复参与协商</label>
        <p><small id="relay-hint">仅在团队成员有自己独立部署的飞书机器人时才需要勾选</small></p>
        <button :disabled="busy || !!group" @click="action(createGroup)">自动建协商群</button>
        <form v-if="group" class="vn-setting-form" :inert="busy" @submit.prevent="action(inviteBot)">
          <h3>邀请同租户机器人</h3><label>所属队友<select required v-model="botOwner"><option value="">选择成员</option>
            <option v-for="m in s.data?.members" :value="m.id">{{ m.displayName }}</option></select></label>
          <label>外部机器人 App ID<input required v-model.trim="botApp" placeholder="cli_xxx" /></label>
          <label>机器人 Open ID（选填，用于 @）<input v-model.trim="botOpen" placeholder="ou_xxx" /></label>
          <button :disabled="busy">邀请机器人入群</button>
          <small v-for="bot in config.externalBots" :key="bot.appId">{{ s.name(bot.memberId) }} · {{ bot.appId }} · {{ bot.openId ? '提问时自动 @' : '待识别，请让机器人在群里发言，或补充 Open ID' }}</small>
        </form>
      </details>
    </template>
    <template v-else-if="canManage">
      <div class="vn-guide-intro vn-brand-intro">
        <div>
          <p class="fs-method">扫码接入 · 推荐</p>
          <h1>手机飞书扫一扫，自动创建并接入</h1>
          <p>自动开启机器人、预填全部所需权限与事件，扫码确认后自动连接长连接，无需手动复制 App ID / Secret。</p>
        </div>
        <BrandLogo variant="stage" />
      </div>
      <div class="vn-guide-body">
        <template v-if="pending && session">
          <div class="fs-scan">
            <div v-if="session.qrSvg" class="fs-qr" role="img" aria-label="飞书扫码授权二维码" :style="{ '--fs-qr-grid': qrGrid + 'px' }" v-html="session.qrSvg"></div>
            <div>
              <h2 role="status">{{ session.url ? '等待飞书扫码确认…' : session.status === 'starting' ? '正在获取授权码…' : '正在连接机器人…' }}</h2>
              <p v-if="session.url && session.expiresAt">二维码将在 <strong class="fs-countdown">{{ remaining }}</strong> 后过期</p>
              <p v-if="session.status === 'slow_down'">飞书已延长确认间隔，正在等待授权结果。</p>
              <a v-if="session.url" class="fs-open" :href="session.url" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
                在浏览器中打开确认页 <Icon name="external" :size="16" />
              </a>
              <div class="fs-actions">
                <button class="vn-danger" :disabled="busy" @click="action(async () => accept(await api('register/' + session!.sessionId + '/cancel', 'POST')))">取消</button>
                <button :disabled="busy" @click="action(register)">重新生成</button>
              </div>
            </div>
          </div>
        </template>
        <template v-else>
          <label class="fs-domain">授权平台
            <select v-model="domain" :disabled="busy"><option value="feishu">飞书（国内）</option><option value="lark">Lark（海外）</option></select>
          </label>
          <p v-if="!s.data">接入后，你将在「我的协作空间」中使用机器人。</p>
          <p v-if="session?.status === 'expired'" role="status">二维码已过期，请重新生成。</p>
          <p v-else-if="session?.status === 'cancelled'" role="status">已取消本次扫码授权。</p>
          <p v-else-if="session?.error" class="vn-error" role="alert">{{ session.error }}</p>
          <button class="primary" :disabled="busy" @click="action(register)">
            <Icon name="send" :size="17" />{{ busy ? '正在处理…' : session ? '重新生成' : '生成飞书扫码授权' }}
          </button>
        </template>
      </div>
    </template>
    <p v-else>飞书接入由空间管理员配置。{{ s.readOnly ? "当前身份仅可查看议题。" : "已有机器人时，你可以绑定自己的身份。" }}</p>
    <details v-if="!s.readOnly && (config?.enabled || !canManage)" class="fs-details">
      <summary>已有网页身份？绑定到飞书</summary>
      <p>首次私聊机器人时发送此口令，即可沿用本人的算力和团队角色。口令十分钟内有效。</p>
      <button :disabled="busy" @click="action(async () => {
        binding = (await api<{ command: string }>('link', 'POST')).command;
        await copy(binding);
      })">复制我的绑定口令</button>
      <code v-if="binding">{{ binding }}</code>
    </details>
    <details v-if="canManage && !pending" class="fs-details">
    <summary>已有飞书应用或需要 HTTP 回调？手动配置</summary>
    <nav class="vn-guide-steps" aria-label="飞书引导步骤">
      <button
        v-for="(title, i) in steps"
        :key="title"
        :disabled="busy"
        :aria-current="step === i + 1 ? 'step' : undefined"
        @click="step = i + 1"
      >
        <i>{{ i + 1 }}</i
        >{{ title }}
      </button>
    </nav>
    <div class="vn-guide-body">
      <div v-if="step === 1" key="fs1" :class="stepDir + '-in'"
        ><h2>第 1 步 · 创建飞书应用并勾权限</h2>
        <p>前往飞书开放平台创建企业自建应用，在「添加应用能力」中开启「机器人」。</p>
        <a href="https://open.feishu.cn/app" target="_blank" rel="noopener noreferrer">打开飞书开发者后台 ↗</a>
        <h3>在「权限管理」添加以下权限</h3>
        <ul class="vn-scopes">
          <li v-for="scope in V.feishuTenantScopes" :key="scope">
            <code>{{ scope }}</code>
          </li>
        </ul>
        <button @click="copy(V.feishuTenantScopes.join('\n'))"><Icon name="copy" />复制权限清单</button>
        <footer><button class="primary" @click="step = 2">下一步 · 选择接入方式</button></footer></div
      >
      <div v-else-if="step === 2" key="fs2" :class="stepDir + '-in'"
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
        <footer><button class="primary" @click="step = 3">下一步 · 填入凭证</button></footer></div
      >
      <div v-else key="fs3" :class="stepDir + '-in'"
        ><h2>第 3 步 · 填入凭证一键启动</h2>
        <slot v-if="!s.data" name="enroll" />
        <template v-else
          ><form v-if="canManage" :inert="busy" @submit.prevent="action(start)">
            <div class="vn-credentials">
              <label>App ID<input required v-model.trim="appId" placeholder="cli_…" /></label>
              <label
                >App Secret<input
                  type="password"
                  :required="!sameApp || !config?.hasAppSecret"
                  v-model="appSecret"
                  autocomplete="new-password"
                  :placeholder="sameApp && config?.hasAppSecret ? '已保存，留空沿用' : '输入飞书应用密钥'"
              /></label>
            </div>
            <details>
              <summary>自定义飞书服务地址</summary>
              <label
                >OpenAPI 基址<input v-model.trim="origin" type="url" placeholder="https://open.feishu.cn"
              /></label>
            </details>
            <button class="primary" :disabled="busy || !appId">{{ busy ? "正在处理…" : "测试连接并启用" }}</button>
            <button
              v-if="config?.enabled"
              class="vn-danger"
              type="button"
              :disabled="busy"
              @click="
                action(async () => {
                  config = await api('disconnect', 'POST');
                  session = undefined;
                })
              "
            >
              断开连接
            </button>
          </form>
          <p v-if="config?.lastError" role="status">{{ config.lastError }}</p>
          <footer><button :disabled="busy" @click="emit('finish')">返回工作区</button></footer></template
        >
      </div>
    </div>
    </details>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="error" class="vn-error" role="alert">{{ error }}</p>
    <button v-if="canManage && config?.appId && !pending" class="vn-danger" :disabled="busy" @click="action(releaseBot)">解绑并释放机器人</button>
  </section>
</template>
<style scoped>
.vn-guide-intro .fs-method { color: var(--vn-green); font-weight: 650; }
.fs-domain { max-width: 210px; margin-bottom: 18px; }
.fs-scan { display: flex; align-items: center; gap: clamp(16px, 4vw, 42px); flex-wrap: wrap; }
.fs-qr {
  flex: none; max-width: 100%; width: min(332px, 100%);
  width: calc(24px + round(down, min(100% - 24px, 308px), var(--fs-qr-grid)));
  padding: 12px; border-radius: 14px; background: #ffffff;
}
.fs-qr :deep(svg) { display: block; width: 100%; height: auto; }
.fs-countdown { font-variant-numeric: tabular-nums; }
.fs-open, .fs-bound { display: inline-flex; gap: 6px; align-items: center; color: var(--vn-green); }
.fs-open { padding: 7px 0; text-underline-offset: 3px; }
.fs-actions { display: flex; gap: 8px; margin-top: 14px; }
.fs-connected { margin-top: 30px; border-color: var(--vn-mint-line); }
.fs-success { display: grid; place-items: center; width: 46px; height: 46px; margin-bottom: 12px; border-radius: 50%; background: var(--vn-tint); color: var(--vn-green); }
.fs-relay { border-bottom: 1px solid var(--vn-line); padding-bottom: 12px; }
.fs-relay select { display: block; width: min(100%, 520px); margin-bottom: 12px; }
.fs-details { margin-top: 18px; }
.fs-details > summary { padding: 6px 0; cursor: pointer; color: var(--vn-green); }
</style>
