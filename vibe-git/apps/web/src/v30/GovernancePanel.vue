<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { deliveries, platforms, permissions, formatTime, shortSha } from "./labels";
import { useVNext } from "./store";
const s = useVNext();
const props = defineProps<{ active: boolean }>();
type Archive = Omit<V.LegacyV20Archive, "content">;
type Governance = {
  policy: V.SpaceRbacPolicy;
  report: V.TokenAuditReport;
  webhooks: V.ImWebhookConfig[];
  deliveries: V.ImDeliveryRecord[];
};
const data = ref<Governance>(),
  archives = ref<Archive[]>([]),
  selected = ref<V.LegacyV20Archive>();
const admin = computed(() => !!s.data?.isSpaceAdmin && data.value?.policy.roles[s.data.member.id] === "space_admin");
const onlyAdmin = computed(() => Object.values(data.value?.policy.roles ?? {}).filter(r => r === "space_admin").length === 1);
const failed = ref(false), savedFor = ref("");
const target = ref(s.data!.member.id),
  platform = ref<V.ImPlatform>("feishu"),
  recipient = ref(""),
  appId = ref("");
const url = ref(""),
  accessToken = ref(""),
  signingSecret = ref(""),
  enabled = ref(true),
  captain = ref("");
const endpoints = {
  feishu: "https://open.feishu.cn/open-apis/im/v1/messages",
  wecom: "https://qyapi.weixin.qq.com/cgi-bin/message/send",
  dingtalk: "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
  slack: "https://slack.com/api/chat.postMessage"
};
watch(
  platform,
  () => {
    url.value = endpoints[platform.value];
    recipient.value = appId.value = "";
    accessToken.value = "";
    signingSecret.value = "";
  },
  { immediate: true, flush: "sync" }
);
function showConfig(c?: V.ImWebhookConfig) {
  platform.value = c?.platform ?? "feishu";
  recipient.value = c?.recipient ?? "";
  appId.value = c?.appId ?? "";
  url.value = c?.webhookUrl ?? endpoints[platform.value];
  enabled.value = c?.enabled ?? true;
  accessToken.value = "";
  signingSecret.value = "";
}
watch(target, () => {
  savedFor.value = "";
  showConfig(data.value?.webhooks.find((x) => x.memberId === target.value));
});
watch(admin, allowed => {
  if (!allowed) accessToken.value = signingSecret.value = captain.value = "";
});
let latest = 0;
async function load() {
  const n = ++latest;
  if (!props.active || !s.data) return;
  failed.value = false;
  try {
    const [g, a] = await Promise.all([
      s.api<Governance>(s.base + "/governance"),
      s.api<Archive[]>(s.base + "/migrations/v20-archive")
    ]);
    if (n !== latest || !s.data) return;
    if (!g.policy.roles[target.value]) target.value = s.data.member.id;
    if (!data.value) showConfig(g.webhooks.find((x) => x.memberId === target.value));
    data.value = g;
    archives.value = a;
  } catch (e) {
    if (n !== latest) return;
    failed.value = true;
    s.fail(e);
  }
}
watch([() => props.active, () => s.data], load, { immediate: true });
onBeforeUnmount(() => { latest++; });
function changePolicy(event: Event, memberId?: string) {
  const input = event.target as HTMLInputElement | HTMLSelectElement;
  const policy = data.value!.policy;
  const change = input instanceof HTMLInputElement ? { rbacEnabled: input.checked } : { role: input.value };
  // Keep the displayed policy in sync with the last server acknowledgement.
  if (input instanceof HTMLInputElement) input.checked = policy.rbacEnabled;
  else input.value = policy.roles[memberId!]!;
  if (memberId === s.data?.member.id && !window.confirm("更改自己的管理员角色后，将无法继续管理空间权限。确定继续？")) return;
  return s.act(async () => {
    latest++;
    data.value!.policy = await s.api(s.base + "/rbac" + (memberId ? "/" + encodeURIComponent(memberId) : ""), "PUT", change);
  });
}
async function save() {
  savedFor.value = "";
  const saved = await s.api<V.ImWebhookConfig>(s.base + "/im/webhooks/" + encodeURIComponent(target.value), "PUT", {
    platform: platform.value,
    recipient: recipient.value,
    webhookUrl: url.value,
    enabled: enabled.value,
    ...(appId.value ? { appId: appId.value } : {}),
    ...(accessToken.value ? { accessToken: accessToken.value } : {}),
    ...(signingSecret.value ? { signingSecret: signingSecret.value } : {})
  });
  if (saved.memberId === target.value) {
    showConfig(saved);
    savedFor.value = s.name(saved.memberId);
  }
}
async function migrate() {
  const r = await s.api<V.LegacyV20MigrationResult>(s.base + "/migrations/v20-archive", "POST", {
    captainToken: captain.value
  });
  captain.value = "";
  selected.value = r.archive;
}
const runName = (id: string) => s.data?.runs.find((r) => r.id === id)?.title ?? id;
const percent = (v: number) => (v * 100).toFixed(1) + "%";
</script>
<template>
  <div class="vn-settings-stack">
    <p v-if="failed" role="status">治理数据未更新。<button :disabled="s.busy" @click="load">重新加载</button></p>
    <p v-else-if="!data" class="vn-muted" role="status">正在读取用量和空间权限…</p>
    <template v-if="data && s.data">
    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>响应闭环</h2>
        <p class="vn-field-hint">追踪团队在人工提问、拍板决策与最终签收环节的处理速度。</p>
      </div>
      <div class="vn-kpi-strip">
        <div class="vn-kpi">
          <span>进行中议题</span>
          <strong>{{ data.report.closure.activeRuns }}</strong>
        </div>
        <div class="vn-kpi">
          <span>已完成议题</span>
          <strong>{{ data.report.closure.completedRuns }}</strong>
        </div>
        <div class="vn-kpi">
          <span>待办闭环率</span>
          <strong>{{ percent(data.report.closure.closureRate) }}</strong>
        </div>
        <div class="vn-kpi">
          <span>平均响应耗时</span>
          <strong>{{ (data.report.closure.averageClosureMs / 60000).toFixed(1) }} 分钟</strong>
        </div>
      </div>
      <table class="vn-clean-table">
        <thead>
          <tr>
            <th>待办环节</th>
            <th>未闭环</th>
            <th>已闭环</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(label, k) in { asks: '人工提问', decisions: '决策', signoffs: '签收' }" :key="k">
            <th>{{ label }}</th>
            <td>{{ data.report.closure[k].open }}</td>
            <td>{{ data.report.closure[k].closed }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>Token 用量与预算</h2>
        <p class="vn-field-hint">按成员和议题透明统计 AI 消耗；接近或达到单题预算时会自动告警或止损。</p>
      </div>
      <div v-if="data.report.members.length" class="vn-usage-chips">
        <span v-for="m in data.report.members" :key="m.memberId" class="vn-usage-chip">
          <strong>{{ s.name(m.memberId) }}</strong>
          <small>输入 {{ m.input }} / 输出 {{ m.output }}</small>
        </span>
      </div>
      <table v-if="data.report.runs.length" class="vn-clean-table">
        <thead>
          <tr>
            <th>议题</th>
            <th>总用量</th>
            <th>协商用量 / 上限</th>
            <th>闭环率</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in data.report.runs" :key="r.runId">
            <th>{{ runName(r.runId) }}</th>
            <td>{{ r.total }}</td>
            <td>{{ r.budgetedTokens }} / {{ r.tokenBudget }}</td>
            <td>{{ percent(r.closure.closureRate) }}</td>
          </tr>
        </tbody>
      </table>
      <div class="vn-inline-disclosures">
        <details class="vn-sub-details">
          <summary>供应商与模型</summary>
          <p v-for="p in data.report.providers" :key="p.provider + p.model" class="vn-field-hint">
            {{ p.provider }} / {{ p.model }} · {{ p.total }}
          </p>
        </details>
        <details class="vn-sub-details">
          <summary>回合用量审计</summary>
          <p v-for="t in data.report.turns" :key="t.turnId" class="vn-field-hint">
            {{ runName(t.runId) }} · {{ s.name(t.memberId) }} · {{ t.provider }} / {{ t.model }} · {{ t.total }} tokens ·
            {{ t.status.endsWith("_estimated") ? "估算" : "实报" }} · {{ formatTime(t.createdAt) }}
          </p>
        </details>
      </div>
      <div class="vn-sub-block">
        <h3>预算审计</h3>
        <p v-for="a in data.report.audit" :key="a.runId + a.createdAt" class="vn-field-hint">
          {{ runName(a.runId) }} · {{ a.threshold === 80 ? "80% 预警" : "100% 硬上限止损" }} · {{ a.usedTokens }} /
          {{ a.tokenBudget }} · {{ formatTime(a.createdAt) }}
        </p>
        <p v-if="!data.report.audit.length" class="vn-empty-hint">暂无预算告警，所有议题都在预算范围内。</p>
      </div>
    </section>

    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>私聊投递</h2>
        <p class="vn-field-hint">
          AI 协商中间过程自动静默（已静默 {{ data.report.closure.suppressedMessages }} 条），只在需要拍板或签收时汇总提醒成员。
        </p>
      </div>
      <div v-if="data.deliveries.length" class="vn-delivery-list">
        <article v-for="d in data.deliveries" :key="d.id" class="vn-delivery-row">
          <div class="vn-delivery-top">
            <div class="vn-delivery-title">
              <strong>{{ s.name(d.memberId) }}</strong>
              <span class="vn-pill-meta">{{ platforms[d.platform] }} · {{ d.items.length }} 项</span>
              <span class="vn-badge" :class="{ success: d.status === 'sent', warning: d.status === 'unconfirmed', failure: d.status === 'failed' }">{{ deliveries[d.status] }}</span>
            </div>
            <small>{{ runName(d.runId) }} · {{ formatTime(d.createdAt) }}</small>
          </div>
          <details class="vn-sub-details">
            <summary>待办摘要</summary>
            <p v-for="i in d.items" :key="i.summary" class="vn-field-hint">{{ i.summary }}</p>
          </details>
        </article>
      </div>
      <p v-else class="vn-empty-hint">还没有私聊投递记录。</p>

      <form v-if="admin" class="vn-sub-form vn-im-form" :inert="s.busy" @input="savedFor = ''" @submit.prevent="s.act(save)">
        <div class="vn-sec-head">
          <h3>成员私聊设置</h3>
          <p class="vn-field-hint">同一成员、平台与应用地址可留空令牌，沿用已保存的凭证。切换成员或平台会清空未保存的输入。</p>
        </div>
        <div v-if="data.webhooks.length" class="vn-usage-chips">
          <span v-for="c in data.webhooks" :key="c.memberId" class="vn-usage-chip">
            <strong>{{ s.name(c.memberId) }}</strong>
            <small>{{ platforms[c.platform] }} · {{ c.recipient }} · {{ c.enabled ? "已启用" : "已停用" }}</small>
          </span>
        </div>
        <div class="vn-form-row-2">
          <label
            >成员<select v-model="target">
              <option v-for="m in s.data.members" :key="m.id" :value="m.id">{{ m.displayName }}</option>
            </select></label
          >
          <label
            >平台<select v-model="platform">
              <option v-for="(name, id) in platforms" :key="id" :value="id">{{ name }}</option>
            </select></label
          >
        </div>
        <div class="vn-form-row-2">
          <label>单用户 ID<input required v-model.trim="recipient" placeholder="例如：ou_xxx 或成员 OpenID" /></label>
          <label>应用消息 API<input required type="url" v-model.trim="url" /></label>
        </div>
        <label v-if="platform === 'wecom' || platform === 'dingtalk'"
          >{{ platform === "wecom" ? "AgentID" : "RobotCode" }}<input required v-model.trim="appId"
        /></label>
        <div class="vn-form-row-2">
          <label
            >应用访问令牌（同地址留空沿用）<input type="password" autocomplete="off" v-model.trim="accessToken" placeholder="选填，未更换地址时留空"
          /></label>
          <label>签名密钥（选填）<input type="password" autocomplete="off" v-model="signingSecret" placeholder="选填" /></label>
        </div>
        <div class="vn-form-foot-between">
          <label class="vn-check"><input type="checkbox" v-model="enabled" />启用私聊</label>
          <span v-if="savedFor" class="vn-connected" role="status">已保存 {{ savedFor }} 的私聊设置</span>
          <button :disabled="s.busy || !target || !recipient || !url">保存私聊设置</button>
        </div>
      </form>
    </section>

    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>空间权限</h2>
        <p class="vn-field-hint">开启角色权限后，只有管理员可调整成员角色、仓库镜像与团队治理设置。</p>
      </div>
      <label class="vn-check"
        ><input
          type="checkbox"
          :checked="data.policy.rbacEnabled"
          :disabled="!admin || s.busy"
          @change="changePolicy($event)"
        />启用角色权限</label
      >
      <div class="vn-perm-list">
        <label v-for="m in s.data.members" :key="m.id" class="vn-perm-row">
          <span>{{ m.displayName }}</span>
          <select
            :value="data.policy.roles[m.id]"
            :disabled="!admin || s.busy || (onlyAdmin && data.policy.roles[m.id] === 'space_admin')"
            @change="changePolicy($event, m.id)"
          >
            <option v-for="(name, role) in permissions" :key="role" :value="role">{{ name }}</option>
          </select>
        </label>
      </div>
      <p v-if="admin && onlyAdmin" class="vn-field-hint">空间需要保留一位管理员。要移交权限，请先指定另一位管理员。</p>
    </section>

    <section v-if="s.hasLegacyV20 || archives.length" class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>旧版归档</h2>
        <p class="vn-field-hint">访问旧版工作台（v0.20）或将旧房间历史需求保存为只读快照。</p>
      </div>
      <RouterLink v-if="s.hasLegacyV20" to="/">打开 v0.20 工作台 ↗</RouterLink>
      <form v-if="admin && s.hasLegacyV20" class="vn-sub-form" @submit.prevent="s.act(migrate)">
        <label>源房间队长凭证<input type="password" required autocomplete="off" v-model="captain" placeholder="输入旧版房间队长密钥" /></label>
        <div class="vn-form-foot">
          <button :disabled="s.busy">创建房间快照</button>
        </div>
      </form>
      <p v-if="!archives.length" class="vn-empty-hint">暂无归档快照。</p>
      <div v-else class="vn-actions">
        <button
          v-for="a in archives"
          :key="a.id"
          :disabled="s.busy"
          :aria-pressed="selected?.id === a.id"
          @click="
            s.act(async () => {
              selected = await s.api<V.LegacyV20Archive>(s.base + '/migrations/v20-archive/' + a.id);
            }, { reload: false })
          "
        >
          {{ a.sourceRoomId }} · {{ formatTime(a.createdAt) }}
        </button>
      </div>
      <template v-if="selected">
        <small class="vn-field-hint">SHA-256 · <span :title="selected.sha256">{{ shortSha(selected.sha256) }}</span></small>
        <pre class="vn-verbatim">{{ JSON.stringify(selected.content, null, 2) }}</pre>
      </template>
    </section>
    </template>
  </div>
</template>
