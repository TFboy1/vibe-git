<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext, modes, roles, tiers, statuses, type Exchange } from "./store";
import DecisionPanel from "./DecisionPanel.vue";
import ExecutionPanel from "./ExecutionPanel.vue";
import SpecPanel from "./SpecPanel.vue";
import EvidenceLink from "./EvidenceLink.vue";
const s = useVNext(),
  d = computed(() => s.detail!),
  m = computed(() => s.data!.member),
  run = computed(() => d.value.run);
const mine = computed(() => d.value.trees.find((t) => t.ownerMemberId === m.value.id));
const input = ref(""),
  quick = ref<"fast" | "full">("fast"),
  mode = ref<V.DelegationMode>(m.value.defaultDelegationMode);
const nodes = ref<V.BoundaryNode[]>(JSON.parse(JSON.stringify(d.value.context.exchanges.at(-1)?.nodes ?? [])));
const facts = computed(() => [
  ...new Map(
    d.value.trees
      .flatMap((t) => t.nodes.flatMap((n) => n.supportingAnchors))
      .concat(d.value.messages.flatMap((m) => m.anchors))
      .filter((a) => a.kind !== "grill")
      .map((a) => [JSON.stringify(a, Object.keys(a).sort()), a])
  ).values()
]);
const reply = ref<Record<string, string>>({});
function add() {
  nodes.value.push({
    id: crypto.randomUUID?.() ?? "node-" + Date.now(),
    parentId: null,
    domain: m.value.roles[0]!,
    tier: "FLEXIBLE",
    statement: "",
    clauseId: "",
    moduleId: "",
    supportingAnchors: []
  });
}
async function ask() {
  const result = await s.api<Exchange>(s.runBase + "/grill", "POST", { input: input.value, mode: quick.value });
  nodes.value = result.nodes;
  input.value = "";
}
function anchors(n: V.BoundaryNode, e: Event) {
  try {
    const a = JSON.parse((e.target as HTMLTextAreaElement).value);
    if (!Array.isArray(a)) throw Error();
    n.supportingAnchors = a;
    s.error = "";
  } catch {
    s.error = "证据必须是合法的 JSON 锚点数组";
  }
}
</script>
<template>
  <div class="vn-run">
    <header class="vn-head">
      <div>
        <small>{{ statuses[run.status] }}</small>
        <h2>{{ run.title }}</h2>
        <p>{{ run.objective }}</p>
      </div>
      <small
        >协商 {{ run.currentRound }} / {{ run.negotiationConfig.maxRounds }} 轮<br />{{ run.budget.usedTokens }} /
        {{ run.negotiationConfig.tokenBudget }} tokens</small
      >
    </header>
    <div v-if="run.status === 'GRILLING'" class="vn-grid vn-interview">
      <aside class="vn-panel">
        <h3>事实先查</h3>
        <p v-if="!d.context.clauses.length && !d.context.adrs.length">本空间尚无生效条款或 ADR。</p>
        <article v-for="c in d.context.clauses">
          <strong>{{ c.clauseId }} · r{{ c.revision }}</strong>
          <p class="vn-verbatim">{{ c.canonicalText }}</p>
        </article>
        <details v-for="a in d.context.adrs">
          <summary>{{ a.id }} · {{ a.title }}</summary>
          <p>{{ a.decision }}</p>
        </details>
        <p v-for="p in d.context.publicBoundaries">{{ p.statement }}</p>
      </aside>
      <section v-if="!mine" class="vn-panel">
        <h3>我的 grill-me 访谈</h3>
        <p>{{ m.roles.join(" / ") }} · {{ m.displayName }}</p>
        <article v-for="(x, i) in d.context.exchanges">
          <small>第 {{ i + 1 }} 轮</small>
          <p>{{ x.input }}</p>
          <strong>{{ x.question }}</strong>
        </article>
        <form @submit.prevent="s.act(ask)">
          <label
            >模式<select v-model="quick">
              <option value="fast">快速 · 最多两轮</option>
              <option value="full">完整访谈</option>
            </select></label
          ><label>目标、约束或对问题的回答<textarea required v-model="input" /></label
          ><button :disabled="s.busy">发送给个人助手</button>
        </form>
        <form
          v-if="d.context.exchanges.length"
          @submit.prevent="s.act(() => s.api(s.runBase + '/grill/freeze', 'POST', { nodes, delegationMode: mode }))"
        >
          <h3>确认边界树</h3>
          <fieldset v-for="(n, i) in nodes" :key="i">
            <legend>边界 {{ i + 1 }}</legend>
            <div class="vn-row">
              <label>节点 ID<input required v-model="n.id" /></label
              ><label
                >父节点<select v-model="n.parentId">
                  <option :value="null">根节点</option>
                  <option v-for="o in nodes.filter((o) => o !== n)" :value="o.id">{{ o.id }}</option>
                </select></label
              >
            </div>
            <div class="vn-row">
              <label>稳定条款 ID<input required v-model="n.clauseId" /></label
              ><label>模块<input required v-model="n.moduleId" /></label>
            </div>
            <div class="vn-row">
              <label
                >边界级别<select v-model="n.tier">
                  <option v-for="t in tiers">{{ t }}</option>
                </select></label
              ><label
                >所属领域<select v-model="n.domain">
                  <option v-for="r in roles">{{ r }}</option>
                </select></label
              ><label v-if="n.tier === 'OPEN_Q'"
                >待答领域<select required v-model="n.targetDomain">
                  <option v-for="r in roles">{{ r }}</option>
                </select></label
              >
            </div>
            <label>原始边界<textarea required v-model="n.statement" /></label
            ><label>理由<input v-model="n.rationale" @change="!n.rationale && delete n.rationale" /></label>
            <details>
              <summary>事实锚点</summary>
              <textarea
                aria-label="事实锚点 JSON"
                :value="JSON.stringify(n.supportingAnchors, null, 2)"
                @change="anchors(n, $event)"
              />
            </details>
            <button type="button" @click="nodes.splice(i, 1)">移除此边界</button>
          </fieldset>
          <button type="button" @click="add">添加边界</button
          ><label
            >本轮授权<select v-model="mode">
              <option v-for="v in modes">{{ v }}</option>
            </select></label
          ><button class="primary" :disabled="s.busy || !nodes.length">冻结并提交我的边界</button>
        </form>
      </section>
      <section v-else class="vn-panel">
        <h3>我的冻结边界</h3>
        <article v-for="n in mine.nodes">
          <strong>{{ n.tier }} · {{ n.clauseId }}</strong>
          <p>{{ n.statement }}</p>
        </article>
        <small>SHA-256</small><code>{{ mine.sha256 }}</code>
      </section>
    </div>
    <section class="vn-panel">
      <h3>协商时间线</h3>
      <p>已冻结 {{ d.trees.length }} / {{ run.participantMemberIds.length }} 份边界树。</p>
      <div class="vn-row">
        <span v-for="id in run.participantMemberIds"
          >{{ s.name(id) }} · {{ d.trees.some((t) => t.ownerMemberId === id) ? "已提交" : "待提交" }}</span
        >
      </div>
      <article v-for="r in run.rounds">
        <strong>第 {{ r.round }} 轮 · {{ r.phase }}</strong
        ><small
          >新增实证 {{ r.addedFacts }} · 关闭问题 {{ r.closedQuestions }} · 消解冲突 {{ r.reducedConflicts }}</small
        >
      </article>
      <article v-for="msg in d.messages" :key="msg.id" :id="'vn-ask-'+msg.id">
        <small
          >第 {{ msg.round }} 轮 · {{ msg.kind }} ·
          {{ msg.fromActor.memberId ? s.name(msg.fromActor.memberId) : "主持人" }}</small
        >
        <p>{{ msg.subject }} · {{ msg.body }}</p>
        <form
          v-if="
            run.status === 'NEGOTIATING' &&
            msg.kind === 'ASK_HUMAN' &&
            msg.toActors.some((a) => a.memberId === m.id) &&
            !d.messages.some((a) => a.inReplyToId === msg.id)
          "
          @submit.prevent="s.act(() => s.api(s.runBase + '/reply', 'POST', { askId: msg.id, answer: reply[msg.id] }))"
        >
          <label>本人答复<input required v-model="reply[msg.id]" /></label
          ><button :disabled="s.busy">答复并继续</button>
        </form>
      </article>
      <p v-if="run.budget.warned">已达到预算预警线。</p>
      <p v-if="run.budget.stopReason">协商结束 · {{ run.budget.stopReason }}</p>
      <button
        v-if="(run.status === 'GRILLING' && m.id === run.sponsorMemberId) || run.status === 'NEGOTIATING'"
        :disabled="s.busy || d.trees.length !== run.participantMemberIds.length"
        @click="s.act(() => s.api(s.runBase + '/negotiate', 'POST'))"
      >
        {{ run.status === "GRILLING" ? "开始有界协商" : "继续协商" }}
      </button>
    </section>
    <details v-if="d.trees.length" class="vn-panel">
      <summary>冻结边界与事实来源</summary>
      <article v-for="t in d.trees">
        <strong>{{ s.name(t.ownerMemberId) }} · {{ t.delegationMode }}</strong>
        <div v-for="n in t.nodes">
          <EvidenceLink :anchor="{ kind: 'grill', grillTreeId: t.id, nodeId: n.id }" source />
          <p>{{ n.tier }} · {{ n.statement }}</p>
        </div>
      </article>
      <div v-for="a in facts"><EvidenceLink :anchor="a" source /></div>
    </details>
    <DecisionPanel v-for="card in d.cards" :key="card.id" :card="card" :id="'vn-decision-'+card.id" /><SpecPanel v-if="d.spec" :spec="d.spec" :id="'vn-signoff-'+d.spec.specHash" />
    <ExecutionPanel />
    <button
      v-if="run.status === 'FROZEN_EXECUTING' && !d.tasks.length && run.sponsorMemberId === m.id"
      @click="s.act(() => s.api(s.runBase + '/close', 'POST', { status: 'COMPLETED' }))"
    >
      标记执行完成
    </button>
  </div>
</template>
