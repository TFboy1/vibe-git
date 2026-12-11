<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { deliveries, platforms, permissions, formatTime, shortSha } from "./labels";
import { useVNext } from "./store";
const s = useVNext();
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
const admin = computed(() => data.value?.policy.roles[s.data!.member.id] === "space_admin");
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
    accessToken.value = "";
    signingSecret.value = "";
  },
  { immediate: true, flush: "sync" }
);
function showConfig(c?: V.ImWebhookConfig) {
  recipient.value = c?.recipient ?? "";
  appId.value = c?.appId ?? "";
  platform.value = c?.platform ?? "feishu";
  url.value = c?.webhookUrl ?? endpoints[platform.value];
  enabled.value = c?.enabled ?? true;
  accessToken.value = "";
  signingSecret.value = "";
}
watch(target, () => showConfig(data.value?.webhooks.find((x) => x.memberId === target.value)));
let latest = 0;
async function load() {
  const n = ++latest,
    base = s.base;
  const [g, a] = await Promise.all([
    s.api<Governance>(base + "/governance"),
    s.api<Archive[]>(base + "/migrations/v20-archive")
  ]);
  if (n === latest && base === s.base) {
    if (!data.value) showConfig(g.webhooks.find((x) => x.memberId === target.value));
    data.value = g;
    archives.value = a;
  }
}
watch(
  () => s.data,
  () => load().catch(s.fail),
  { immediate: true }
);
async function save() {
  const saved = await s.api<V.ImWebhookConfig>(s.base + "/im/webhooks/" + encodeURIComponent(target.value), "PUT", {
    platform: platform.value,
    recipient: recipient.value,
    webhookUrl: url.value,
    enabled: enabled.value,
    ...(appId.value ? { appId: appId.value } : {}),
    ...(accessToken.value ? { accessToken: accessToken.value } : {}),
    ...(signingSecret.value ? { signingSecret: signingSecret.value } : {})
  });
  showConfig(saved);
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
  <div v-if="data && s.data" class="vn-grid">
    <section class="vn-panel">
      <h2>响应闭环</h2>
      <p>{{ data.report.closure.activeRuns }} 个进行中议题 · {{ data.report.closure.completedRuns }} 个已完成</p>
      <p>
        闭环率 {{ percent(data.report.closure.closureRate) }} · 平均耗时
        {{ (data.report.closure.averageClosureMs / 60000).toFixed(1) }} 分钟
      </p>
      <table>
        <thead>
          <tr>
            <th>待办</th>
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
    <section class="vn-panel">
      <h2>Token 用量与预算</h2>
      <p v-for="m in data.report.members" :key="m.memberId">
        {{ s.name(m.memberId) }} · 输入 {{ m.input }} / 输出 {{ m.output }}
      </p>
      <table>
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
      <details>
        <summary>供应商与模型</summary>
        <p v-for="p in data.report.providers">{{ p.provider }} / {{ p.model }} · {{ p.total }}</p>
      </details>
      <details>
        <summary>回合用量审计</summary>
        <p v-for="t in data.report.turns" :key="t.turnId">
          {{ runName(t.runId) }} · {{ s.name(t.memberId) }} · {{ t.provider }} / {{ t.model }} · {{ t.total }} tokens ·
          {{ t.status.endsWith("_estimated") ? "估算" : "实报" }} · {{ formatTime(t.createdAt) }}
        </p>
      </details>
      <h3>预算审计</h3>
      <p v-for="a in data.report.audit">
        {{ runName(a.runId) }} · {{ a.threshold === 80 ? "80% 预警" : "100% 硬上限止损" }} · {{ a.usedTokens }} /
        {{ a.tokenBudget }} · {{ formatTime(a.createdAt) }}
      </p>
      <p v-if="!data.report.audit.length">暂无预算告警。</p>
    </section>
    <section class="vn-panel">
      <h2>私聊投递</h2>
      <p>{{ data.report.closure.suppressedMessages }} 条协商过程消息已静默处理。</p>
      <article v-for="d in data.deliveries" :key="d.id">
        {{ s.name(d.memberId) }} · {{ platforms[d.platform] }} · {{ d.items.length }} 项 ·
        <span class="vn-badge" :class="{ success: d.status === 'sent', warning: d.status === 'unconfirmed', failure: d.status === 'failed' }">{{ deliveries[d.status] }}</span>
        <small>{{ runName(d.runId) }} · {{ formatTime(d.createdAt) }}</small>
        <details>
          <summary>待办摘要</summary>
          <p v-for="i in d.items">{{ i.summary }}</p>
        </details>
      </article>
      <p v-if="!data.deliveries.length">暂无私聊投递。</p>
      <form v-if="admin" @submit.prevent="s.act(save)">
        <h3>成员私聊设置</h3>
        <p v-for="c in data.webhooks">
          {{ s.name(c.memberId) }} · {{ platforms[c.platform] }} · {{ c.recipient }} · {{ c.enabled ? "已启用" : "已停用" }}
        </p>
        <label
          >成员<select v-model="target">
            <option v-for="m in s.data.members" :value="m.id">{{ m.displayName }}</option>
          </select></label
        >
        <label
          >平台<select v-model="platform">
            <option v-for="(name, id) in platforms" :value="id">{{ name }}</option>
          </select></label
        >
        <label>单用户 ID<input required v-model.trim="recipient" /></label>
        <label>应用消息 API<input required type="url" v-model.trim="url" /></label>
        <label v-if="platform === 'wecom' || platform === 'dingtalk'"
          >{{ platform === "wecom" ? "AgentID" : "RobotCode" }}<input required v-model.trim="appId"
        /></label>
        <label
          >应用访问令牌（同地址留空沿用）<input type="password" autocomplete="off" v-model.trim="accessToken"
        /></label>
        <label>签名密钥（选填）<input type="password" autocomplete="off" v-model="signingSecret" /></label>
        <label class="vn-check"><input type="checkbox" v-model="enabled" />启用私聊</label
        ><button :disabled="s.busy">保存私聊设置</button>
      </form>
    </section>
    <section class="vn-panel">
      <h2>空间权限</h2>
      <label class="vn-check"
        ><input
          type="checkbox"
          :checked="data.policy.rbacEnabled"
          :disabled="!admin || s.busy"
          @change="s.act(() => s.api(s.base + '/rbac', 'PUT', { rbacEnabled: !data!.policy.rbacEnabled }))"
        />启用角色权限</label
      >
      <label v-for="m in s.data.members"
        >{{ m.displayName
        }}<select
          :value="data.policy.roles[m.id]"
          :disabled="!admin || s.busy"
          @change="
            s.act(() =>
              s.api(s.base + '/rbac/' + encodeURIComponent(m.id), 'PUT', {
                role: ($event.target as HTMLSelectElement).value
              })
            )
          "
        >
          <option v-for="(name, role) in permissions" :value="role">{{ name }}</option>
        </select></label
      >
    </section>
    <section v-if="s.hasLegacyV20 || archives.length" class="vn-panel">
      <h2>旧版归档</h2>
      <RouterLink v-if="s.hasLegacyV20" to="/">打开 v0.20 工作台 ↗</RouterLink>
      <form v-if="admin && s.hasLegacyV20" @submit.prevent="s.act(migrate)">
        <label>源房间队长凭证<input type="password" required autocomplete="off" v-model="captain" /></label>
        <button :disabled="s.busy">创建房间快照</button>
      </form>
      <p v-if="!archives.length">暂无归档。</p>
      <button
        v-for="a in archives"
        @click="
          s.act(async () => {
            selected = await s.api<V.LegacyV20Archive>(s.base + '/migrations/v20-archive/' + a.id);
          })
        "
      >
        {{ a.sourceRoomId }} · {{ formatTime(a.createdAt) }}
      </button>
      <template v-if="selected"
        ><small>SHA-256 · <span :title="selected.sha256">{{ shortSha(selected.sha256) }}</span></small>
        <pre class="vn-verbatim">{{ JSON.stringify(selected.content, null, 2) }}</pre>
      </template>
    </section>
  </div>
</template>
