<script setup lang="ts">
import { computed, ref } from "vue";
import type { VNextBoundary, VNextDomain, VNextMode, VNextRun } from "@vibe-git/protocol";
import { domains, modes, tiers, nextApi, errorText } from "../alignment";
const props = defineProps<{ run: VNextRun; domain: VNextDomain }>();
const emit = defineEmits<{ changed: [VNextRun] }>();
const newNode = (): VNextBoundary => ({
  id: crypto.randomUUID?.() ?? "g-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
  tier: "HARD",
  statement: ""
});
const nodes = ref<Array<VNextBoundary & { anchors?: string[] }>>([newNode()]),
  mode = ref<VNextMode>("tiered");
const error = ref(""),
  busy = ref(false),
  pending = ref(false),
  answer = ref("");
const interview = ref<{ question: string; options: string[]; facts: string[] }>(),
  answers = ref<string[]>([]);
const questions: Record<VNextDomain, string> = {
  pm: "业务目标、非目标和验收条件有哪些？",
  design: "哪些交互、异常状态和体验边界必须保留？",
  frontend: "界面状态、客户端兼容与接口依赖有哪些限制？",
  backend: "接口、数据迁移和服务端兼容有哪些限制？",
  mobile: "移动端兼容范围、离线状态和发布节奏有什么要求？",
  infra: "容量、发布和回滚的边界是什么？",
  qa: "哪些回归风险和验收门槛影响放行？",
  lead: "跨团队契约、资源和交付范围如何划分？"
};
const targets = computed(() => [...new Set(props.run.participants.map((p) => p.domain))]);
async function ask() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const entries = nodes.value.filter((n) => n.statement.trim()).map((n) => n.tier + " · " + n.statement);
    interview.value = await nextApi("/compute/grill", {
      runId: props.run.id,
      domain: props.domain,
      goal: props.run.objective,
      answers: [...answers.value, ...entries].slice(-20).map((a) => a.slice(0, 1500))
    });
    answer.value = "";
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
function capture() {
  if (!interview.value || !answer.value.trim()) return;
  answers.value.push(interview.value.question + " " + answer.value.trim());
  const node: VNextBoundary & { anchors?: string[] } = nodes.value.find((n) => !n.statement.trim()) ?? newNode();
  node.statement = answer.value.trim();
  node.anchors = interview.value.facts;
  if (!nodes.value.includes(node)) nodes.value.push(node);
  interview.value = undefined;
  answer.value = "";
}
async function freeze() {
  if (busy.value || !pending.value) return;
  busy.value = true;
  error.value = "";
  try {
    const cleaned = nodes.value.map((n) => ({
      id: n.id,
      tier: n.tier,
      statement: n.statement.trim(),
      anchors: n.anchors ?? [],
      ...(n.clauseId?.trim() ? { clauseId: n.clauseId.trim() } : {}),
      ...(n.tier === "OPEN_Q" ? { targetDomain: n.targetDomain } : {})
    }));
    const result = await nextApi<VNextRun>("/runs/" + encodeURIComponent(props.run.id) + "/grill", {
      delegationMode: mode.value,
      nodes: cleaned
    });
    emit("changed", result);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="al-section">
    <h3>{{ domains[domain] }}边界访谈</h3>
    <p class="muted">{{ questions[domain] }}</p>
    <div class="al-callout">
      <button class="btn" :disabled="busy" @click="ask">{{ busy ? "处理中…" : "让个人代理查证并提问" }}</button>
      <template v-if="interview"
        ><p>{{ interview.question }}</p>
        <ul v-if="interview.facts.length">
          <li v-for="fact in interview.facts" :key="fact">{{ fact }}</li>
        </ul>
        <div class="al-actions">
          <button v-for="option in interview.options" :key="option" class="btn small" @click="answer = option">
            {{ option }}
          </button>
        </div>
        <label>我的答复<textarea v-model="answer" rows="2" /></label>
        <div class="al-actions">
          <button class="btn" :disabled="!answer.trim() || busy" @click="capture">记入边界草稿</button
          ><button class="btn quiet" :disabled="busy" @click="interview = undefined">结束提问</button>
        </div>
      </template>
    </div>
    <form class="al-form" @submit.prevent="freeze">
      <div v-for="(node, index) in nodes" :key="node.id" class="al-item">
        <label>边界 {{ index + 1 }}<textarea v-model="node.statement" required rows="2" /></label>
        <div class="al-row">
          <label
            >授权级别<select v-model="node.tier">
              <option v-for="(name, key) in tiers" :key="key" :value="key">{{ name }}</option>
            </select></label
          >
          <label v-if="node.tier === 'OPEN_Q'"
            >由哪个领域回答<select v-model="node.targetDomain" required>
              <option disabled value="">选择领域</option>
              <option v-for="key in targets" :key="key" :value="key">{{ domains[key] }}</option>
            </select></label
          >
          <label class="al-grow"
            >共享条款标识（选填）<input v-model.trim="node.clauseId" placeholder="AUTH.SESSION_TTL"
          /></label>
          <button v-if="nodes.length > 1" type="button" class="btn quiet" @click="nodes.splice(index, 1)">移除</button>
        </div>
      </div>
      <button type="button" class="btn" @click="nodes.push(newNode())">添加边界</button>
      <label
        >本次代理权限<select v-model="mode">
          <option v-for="(name, key) in modes" :key="key" :value="key">{{ name }}</option>
        </select></label
      >
      <label class="al-choice"
        ><input type="checkbox" v-model="pending" required />我已核对边界与授权，同意冻结后交给其他参与方协商。</label
      >
      <button class="btn primary" :disabled="busy || !!interview || !pending">冻结并提交边界</button>
    </form>
    <p v-if="error" class="al-error" role="alert">{{ error }}</p>
  </section>
</template>
