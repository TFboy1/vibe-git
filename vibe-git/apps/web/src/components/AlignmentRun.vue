<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { VNextRun, VNextWorkspace } from "@vibe-git/protocol";
import { domains, errorText, modes, nextApi, states, tiers } from "../alignment";
import AlignmentCard from "./AlignmentCard.vue";
import AlignmentGrill from "./AlignmentGrill.vue";
import AlignmentContracts from "./AlignmentContracts.vue";
const props = defineProps<{ run: VNextRun; workspace: VNextWorkspace }>();
const emit = defineEmits<{ changed: [VNextRun]; anchor: [string]; select: [string] }>();
const me = computed(() => props.workspace.me.id),
  participant = computed(() => props.run.participants.find((p) => p.memberId === me.value));
const sponsor = computed(() => props.run.sponsorMemberId === me.value),
  ownGrill = computed(() => props.run.grills.find((g) => g.ownerMemberId === me.value));
const isSigned = computed(() => props.run.signatures.includes(me.value));
const busy = ref(false),
  error = ref(""),
  summary = ref(""),
  signal = ref<"FLAG_FOLLOWUP" | "FATAL_BLOCKER">("FLAG_FOLLOWUP"),
  abortReason = ref("");
const signing = ref(false),
  objectionClause = ref(""),
  objectionReason = ref(""),
  proposedText = ref("");
watch(
  () => props.run.canonicalHash,
  () => {
    signing.value = false;
    objectionClause.value = "";
  }
);
const name = (id: string) => props.workspace.members.find((m) => m.id === id)?.label ?? id;
function runTitle(id: string) {
  return props.workspace.runs.find((r) => r.id === id)?.title ?? id;
}
async function act(path: string, body: unknown = {}) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const run = await nextApi<VNextRun>("/runs/" + encodeURIComponent(props.run.id) + "/" + path, body);
    emit("changed", run);
    summary.value = "";
    signing.value = false;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="paper al-panel">
    <header>
      <div class="al-split">
        <h2>{{ run.title }}</h2>
        <span class="tag mint">{{ states[run.status] }}</span>
      </div>
      <p class="al-text">{{ run.objective }}</p>
      <p class="muted">
        发起人 {{ name(run.sponsorMemberId) }} · 已提交边界 {{ run.grills.length }} / {{ run.participants.length }} ·
        已签收 {{ run.signatures.length }} / {{ run.participants.length }}
      </p>
      <div v-if="run.parentRunId || run.dependsOnRunIds.length" class="al-actions">
        <button v-if="run.parentRunId" class="al-link" @click="emit('select', run.parentRunId)">
          来源 · {{ runTitle(run.parentRunId) }}</button
        ><button v-for="id in run.dependsOnRunIds" :key="id" class="al-link" @click="emit('select', id)">
          依赖 · {{ runTitle(id) }}
        </button>
      </div>
    </header>
    <details class="al-details">
      <summary>参与成员与已冻结边界</summary>
      <article v-for="p in run.participants" :key="p.memberId" class="al-item">
        <b>{{ name(p.memberId) }} · {{ domains[p.domain] }}</b>
        <template v-if="run.grills.some((g) => g.ownerMemberId === p.memberId)"
          ><div v-for="g in run.grills.filter((g) => g.ownerMemberId === p.memberId)" :key="g.hash">
            <small>{{ modes[g.delegationMode] }}</small>
            <ul>
              <li v-for="n in g.nodes" :key="n.id">
                <b>{{ tiers[n.tier] }}</b> · {{ n.statement }}
                <small v-if="n.targetDomain">{{ domains[n.targetDomain] }}</small
                ><code v-if="n.clauseId">{{ n.clauseId }}</code>
              </li>
            </ul>
          </div></template
        ><small v-else>等待提交</small>
      </article>
    </details>
    <AlignmentGrill
      v-if="participant && !ownGrill && run.status === 'GRILLING'"
      :run="run"
      :domain="participant.domain"
      @changed="emit('changed', $event)"
    />
    <section v-if="run.status === 'GRILLING' || run.status === 'NEGOTIATING'" class="al-section">
      <h3>协调代理</h3>
      <p class="muted">
        {{ run.grills.length === run.participants.length ? "全员已冻结边界。" : "等待所有参与者冻结边界。" }}最多
        {{ run.maxRounds }} 轮，预算 {{ run.tokenBudget }} tokens。
      </p>
      <button
        v-if="sponsor"
        class="btn primary"
        :disabled="busy || run.grills.length !== run.participants.length"
        @click="act('negotiate')"
      >
        {{ busy ? "正在协商…" : run.status === "NEGOTIATING" ? "恢复协商" : "启动协商" }}
      </button>
    </section>
    <details v-if="run.rounds?.length" class="al-details">
      <summary>协商记录 · {{ run.rounds.length }} 轮 · {{ run.tokensUsed }} tokens</summary>
      <article v-for="round in run.rounds" :key="round.number" class="al-item">
        <b>第 {{ round.number }} 轮 · {{ round.tokens }} tokens</b>
        <div v-for="(reply, i) in round.replies" :key="i">
          <small>{{ name(reply.memberId) }} · {{ reply.needsHuman ? "待本人确认" : "代理答复" }}</small>
          <p class="al-text">{{ reply.text }}</p>
          <button v-for="a in reply.anchors" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
        </div>
        <p v-for="c in round.conflicts" :key="c.question">{{ c.question }}</p>
        <button v-for="a in round.facts" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
      </article>
    </details>
    <section v-if="run.cards.length" class="al-section">
      <h3>待裁决与已决事项</h3>
      <AlignmentCard
        v-for="card in run.cards"
        :key="card.id"
        :card="card"
        :run="run"
        :me="me"
        :name="name"
        @changed="emit('changed', $event)"
        @anchor="emit('anchor', $event)"
      />
    </section>
    <details v-if="run.objections?.length" class="al-details">
      <summary>签收异议 · {{ run.objections.length }} 条</summary>
      <article v-for="o in run.objections" :key="o.hash + o.clauseId + o.memberId + o.at" class="al-item">
        <b>{{ o.clauseId }}</b> <small>{{ name(o.memberId) }} · {{ new Date(o.at).toLocaleString() }}</small>
        <p class="al-text">{{ o.reason }}</p>
        <p v-if="o.proposedText" class="al-text">建议原文 · {{ o.proposedText }}</p>
      </article>
    </details>
    <section v-if="run.canonicalHash" class="al-section">
      <h3>本议题权威规范</h3>
      <code class="al-hash">SHA-256 {{ run.canonicalHash }}</code>
      <article
        v-for="clause in run.clauses"
        :key="clause.clauseId"
        class="al-item"
        :class="{ 'al-mine': clause.ownerMemberIds.includes(me) }"
      >
        <div class="al-split">
          <code>{{ clause.clauseId }}</code
          ><span v-if="clause.ownerMemberIds.includes(me)" class="tag">与我相关</span>
        </div>
        <pre class="al-text">{{ clause.canonicalText }}</pre>
        <aside v-for="(note, i) in clause.annotations.filter((a) => a.memberId === me)" :key="i" class="al-callout">
          <strong
            >{{ note.kind === "PROPOSED_OVERRIDE" ? "待本人批准的红线变更" : "我的代理让步" }} ·
            {{ tiers[note.tier] }}</strong
          >
          <p class="al-text">原边界 · {{ note.original }}</p>
          <p class="al-text">提议 · {{ note.proposed }}</p>
          <button v-for="a in note.anchors" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
        </aside>
        <button v-for="a in clause.anchors" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
      </article>
    </section>
    <AlignmentContracts
      :run="run"
      :me="me"
      :name="name"
      @changed="emit('changed', $event)"
      @anchor="emit('anchor', $event)"
    />
    <section v-if="run.status === 'AWAITING_SIGNOFF' && participant" class="al-section">
      <p v-if="isSigned" class="al-callout">你已签收当前版本，等待其他成员。</p>
      <template v-else
        ><label class="al-choice"
          ><input type="checkbox" v-model="signing" />我已核对上述原文、让步批注和接口承诺。<span
            v-if="
              run.clauses.some((c) => c.annotations.some((a) => a.memberId === me && a.kind === 'PROPOSED_OVERRIDE'))
            "
            >我同意上面列出的本人红线变更。</span
          ></label
        >
        <button class="btn primary" :disabled="busy || !signing" @click="act('sign', { hash: run.canonicalHash })">
          签收当前版本
        </button></template
      >
      <details class="al-details">
        <summary>对条款提出异议</summary>
        <form
          class="al-form"
          @submit.prevent="
            act('reject', {
              hash: run.canonicalHash,
              clauseId: objectionClause,
              reason: objectionReason,
              ...(proposedText ? { proposedText } : {})
            })
          "
        >
          <label
            >需要重审的条款<select v-model="objectionClause" required>
              <option disabled value="">选择条款</option>
              <option v-for="c in run.clauses" :key="c.clauseId" :value="c.clauseId">
                {{ c.clauseId }} · {{ c.canonicalText }}
              </option>
            </select></label
          >
          <label>异议理由<textarea v-model.trim="objectionReason" rows="2" required /></label>
          <label>建议新原文（选填）<textarea v-model.trim="proposedText" rows="2" /></label>
          <p class="muted">提交异议会重新打开决策，已有签收需要更新。</p>
          <button class="btn" :disabled="busy">退回条款重审</button>
        </form>
      </details>
    </section>
    <section v-if="run.status === 'OVERLAP_BLOCKED'" class="al-section">
      <h3>冻结前检查</h3>
      <ul>
        <li v-for="b in run.blockers" :key="b">{{ runTitle(b) }}</li>
      </ul>
      <div v-if="sponsor" class="al-actions">
        <button class="btn" :disabled="busy" @click="act('retry-freeze')">重新检查并冻结</button
        ><button class="btn" :disabled="busy" @click="act('rebase')">基于现行规范重新签收</button>
      </div>
    </section>
    <section v-if="run.signals.length || run.status === 'FROZEN_EXECUTING'" class="al-section">
      <h3>执行记录</h3>
      <article v-for="(s, i) in run.signals" :key="i" class="al-item">
        <b>{{ s.kind === "FATAL_BLOCKER" ? "致命阻塞" : "后续议题" }}</b> · {{ name(s.memberId) }}
        <p>{{ s.summary }}</p>
        <button v-if="s.childRunId" class="al-link" @click="emit('select', s.childRunId)">打开关联议题</button>
      </article>
      <form
        v-if="participant && run.status === 'FROZEN_EXECUTING'"
        class="al-form"
        @submit.prevent="act('signal', { kind: signal, summary })"
      >
        <label
          >发现类型<select v-model="signal">
            <option value="FLAG_FOLLOWUP">留待后续议题</option>
            <option value="FATAL_BLOCKER">报告致命阻塞</option>
          </select></label
        ><label>发现与依据<textarea v-model.trim="summary" required rows="2" /></label
        ><button class="btn" :disabled="busy">记录发现</button>
      </form>
      <div v-if="sponsor && run.status === 'FROZEN_EXECUTING'" class="al-actions">
        <button class="btn primary" :disabled="busy" @click="act('complete')">确认执行完成</button>
      </div>
      <details
        v-if="sponsor && run.status === 'FROZEN_EXECUTING' && run.signals.some((s) => s.kind === 'FATAL_BLOCKER')"
        class="al-details"
      >
        <summary>中止并重新对齐</summary>
        <form class="al-form" @submit.prevent="act('abort', { reason: abortReason })">
          <label>裁决理由<textarea v-model.trim="abortReason" required /></label
          ><button class="btn danger" :disabled="busy">确认中止</button>
        </form>
      </details>
    </section>
    <p v-if="error" role="alert" class="al-error">{{ error }}</p>
  </section>
</template>
