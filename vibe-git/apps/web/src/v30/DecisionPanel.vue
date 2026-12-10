<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import EvidenceLink from "./EvidenceLink.vue";
const p = defineProps<{ card: V.DecisionCard }>(),
  s = useVNext(),
  statement = ref(""),
  rationale = ref(""),
  selected = ref(p.card.recommendedOptionId);
const id = computed(() => s.data!.member.id),
  voters = computed(() => [...p.card.approverMemberIds, ...p.card.cosignerMemberIds]);
const allowed = computed(
  () => voters.value.includes(id.value) || (p.card.asyncBounceCount >= 2 && p.card.tieBreakerMemberId === id.value)
);
const base = computed(() => s.runBase + "/cards/" + p.card.id);
function action(action: string, text?: string) {
  void s.act(() => s.api(base.value + "/decision", "POST", { action, text, rationale: rationale.value || undefined }));
}
</script>
<template>
  <section class="vn-panel">
    <small>领域决策卡 · {{ card.domain }} · {{ card.status }}</small>
    <h3>{{ card.title }}</h3>
    <p class="vn-verbatim">{{ card.summary }}</p>
    <p>
      主责 {{ card.approverMemberIds.map(s.name).join("、") || "共同裁决" }} · 共签
      {{ card.cosignerMemberIds.map(s.name).join("、") || "无" }} · 仲裁 {{ s.name(card.tieBreakerMemberId) }}
    </p>
    <details>
      <summary>原始证据</summary>
      <p v-for="a in card.evidenceAnchors"><EvidenceLink :anchor="a" /></p>
    </details>
    <fieldset>
      <legend>备选方案</legend>
      <label v-for="o in card.options"
        ><span
          ><input
            type="radio"
            :name="card.id"
            :value="o.id"
            v-model="selected"
            :disabled="!allowed || card.status !== 'OPEN'"
          />
          {{ o.id }} · {{ o.label }}</span
        ><small>{{ o.tradeOffs }}</small></label
      >
    </fieldset>
    <pre v-if="card.microSyncBriefMarkdown" class="vn-verbatim">{{ card.microSyncBriefMarkdown }}</pre>
    <article v-if="card.customOptionD">
      <strong>方案 D · {{ card.customOptionD.checkStatus }}</strong>
      <p>{{ card.customOptionD.statement }}</p>
      <p>{{ card.customOptionD.ambiguityNotes }}</p>
    </article>
    <article v-if="card.selectedOutcome">
      <strong>当前决议</strong>
      <p>{{ card.selectedOutcome.finalStatement }}</p>
      <small>已确认 {{ card.selectedOutcome.decidedByMemberIds.map(s.name).join("、") }}</small>
    </article>
    <template v-if="allowed && card.status !== 'RESOLVED'"
      ><label>决策或反提理由<textarea v-model="rationale" /></label>
      <button
        v-if="card.status === 'OPEN' && (card.approverMemberIds.length ? card.approverMemberIds : voters).includes(id)"
        :disabled="s.busy || !rationale.trim()"
        @click="action('preset', selected)"
      >
        采纳所选方案
      </button>
      <form
        v-if="
          card.status === 'OPEN' ||
          (card.status === 'VALIDATING_CUSTOM_OPTION' &&
            id === card.customOptionD?.authorMemberId &&
            card.customOptionD.checkStatus !== 'checking')
        "
        @submit.prevent="s.act(() => s.api(base + '/custom', 'POST', { statement, rationale }))"
      >
        <label>自定义方案 D<textarea required v-model="statement" /></label
        ><button :disabled="s.busy || !rationale.trim()">检查方案歧义</button>
      </form>
      <button
        v-if="card.customOptionD?.checkStatus === 'clear' && card.customOptionD.authorMemberId === id"
        :disabled="s.busy"
        @click="action('confirm_d')"
      >
        确认方案 D 并通知影响方
      </button>
      <button
        v-if="
          card.status === 'VALIDATING_CUSTOM_OPTION' &&
          card.customOptionD?.authorMemberId === id &&
          card.customOptionD.checkStatus !== 'checking'
        "
        :disabled="s.busy"
        @click="action('withdraw_d')"
      >
        撤回方案 D
      </button>
      <div
        v-if="
          card.status === 'AWAITING_COSIGN' &&
          voters.includes(id) &&
          !card.selectedOutcome?.decidedByMemberIds.includes(id)
        "
        class="vn-actions"
      >
        <button :disabled="s.busy" @click="action('agree')">共签此决议</button
        ><button :disabled="s.busy || !rationale.trim()" @click="action('bounce')">驳回并说明理由</button>
      </div>
      <form v-if="card.status === 'MICRO_SYNC_RECOMMENDED'" @submit.prevent="action('micro_sync', statement)">
        <label>微对齐最终条款<textarea required v-model="statement" /></label
        ><button :disabled="s.busy || !rationale.trim()">回录结论并请求确认</button>
      </form></template
    >
  </section>
</template>
