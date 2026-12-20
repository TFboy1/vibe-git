<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { roles, cardStatuses, checks, stops, cardNeedsMe, tiers } from "./labels";
import EvidenceLink from "./EvidenceLink.vue";
import MarkdownView from "./MarkdownView.vue";
const p = defineProps<{ card: V.DecisionCard }>(),
  s = useVNext();
const id = computed(() => s.data!.member.id),
  base = computed(() => s.runBase + "/cards/" + encodeURIComponent(p.card.id)),
  revision = computed(() => s.detail?.cardRevisions?.[p.card.id]);
const canAct = computed(() => !s.readOnly && (s.canDecide || p.card.status === "AWAITING_COSIGN") &&
  s.detail?.run.status === "AWAITING_DECISIONS" && cardNeedsMe(p.card, id.value));
const canChoose = computed(() => !p.card.approverMemberIds.length || p.card.approverMemberIds.includes(id.value));
const statement = ref(""), rationale = ref(""), rejection = ref(""), consensus = ref(""),
  selected = ref(p.card.recommendedOptionId);
const defaultReason = "提出折中方案，未另填理由。";
const customReason = computed(() => rationale.value.trim() || defaultReason);
const changed = computed(() => p.card.customOptionD?.statement !== statement.value.trim() ||
  p.card.customOptionD.rationale !== customReason.value);
function restoreDraft() {
  const draft = p.card.customOptionD;
  if (!draft) return;
  statement.value = draft.statement;
  rationale.value = draft.rationale === defaultReason ? "" : draft.rationale;
}
watch(() => p.card.status, status => {
  if (status === "VALIDATING_CUSTOM_OPTION" && !statement.value && p.card.customOptionD?.authorMemberId === id.value) restoreDraft();
  if (status !== "AWAITING_COSIGN") rejection.value = "";
  if (status === "MICRO_SYNC_RECOMMENDED") rationale.value = "";
}, { immediate: true });
const summary = computed(() =>
  p.card.summary
    .split("\n")
    .map((line) => stops[line as keyof typeof stops] ?? line)
    .join("\n")
);
const brief = computed(() =>
  p.card.microSyncBriefMarkdown
    ?.split("\n")
    .filter((line) => !line.startsWith("证据：") && !line.startsWith("参与人："))
    .map((line) =>
      line.replace(/^- (HARD|FLEXIBLE|DELEGATED|OPEN_Q) · /, (_, tier: V.EpistemicTier) => "- " + tiers[tier] + " · ")
        .replace(/^最新分歧：/, "\n最新分歧：")
    )
    .join("\n")
);
function action(action: string, text?: string) {
  const reason = action === "bounce" ? rejection.value.trim() :
    rationale.value.trim() || (action === "micro_sync" ? "提交讨论共识，未另填理由。" : "采纳所选方案，未另填理由。");
  return s.act(() => s.api(base.value + "/decision", "POST", { action, text, rationale: reason, revision: revision.value }));
}
</script>
<template>
  <section class="vn-panel vn-decision">
    <div class="vn-eyebrow">
      {{ roles[card.domain] }}决策 <span class="vn-badge" :class="{ success: card.status === 'RESOLVED', warning: ['OPEN', 'AWAITING_COSIGN', 'MICRO_SYNC_RECOMMENDED'].includes(card.status) }">{{ cardStatuses[card.status] }}</span>
    </div>
    <h3>{{ card.title === card.clauseId ? "这项分歧，采用哪个方案？" : card.title }}</h3>
    <p class="vn-verbatim">{{ summary }}</p>
    <small
      >主责 {{ card.approverMemberIds.map(s.name).join("、") || "共同裁决" }} · 共签
      {{ card.cosignerMemberIds.map(s.name).join("、") || "无" }}</small
    >
    <details :open="card.status === 'OPEN'">
      <summary>备选方案</summary>
      <fieldset class="vn-options" aria-label="备选方案">
        <label v-for="o in card.options" :key="o.id" class="vn-option">
          <input
            type="radio"
            :name="card.id"
            :value="o.id"
            :checked="card.selectedOutcome ? card.selectedOutcome.optionId === o.id : card.status === 'OPEN' && selected === o.id"
            @change="selected = o.id"
            :disabled="s.busy || !canAct || !canChoose || card.status !== 'OPEN'"
          />
          <span
            ><strong>{{ o.id }} · {{ o.label }}</strong
            ><small>{{ o.tradeOffs }}</small></span
          >
          <span v-if="o.id === card.recommendedOptionId" class="vn-badge success">推荐</span>
        </label>
      </fieldset>
    </details>
    <details>
      <summary>原始证据</summary>
      <small>{{ card.clauseId }} · 仲裁人 {{ s.name(card.tieBreakerMemberId) }}</small>
      <p v-for="a in card.evidenceAnchors"><EvidenceLink :anchor="a" /></p>
    </details>
    <div v-if="card.selectedOutcome" class="vn-note">
      <strong>当前决议</strong>
      <p class="vn-verbatim">{{ card.selectedOutcome.finalStatement }}</p>
      <p class="vn-muted">{{ card.selectedOutcome.rationale }}</p>
      <small>已确认 {{ card.selectedOutcome.decidedByMemberIds.map(s.name).join("、") }}</small>
    </div>
    <div v-if="card.status === 'OPEN' && card.rejectedProposals?.length" class="vn-note">
      <strong>上次驳回理由</strong>
      <p>{{ s.name(card.rejectedProposals.at(-1)!.memberId) }} · {{ card.rejectedProposals.at(-1)!.reason }}</p>
    </div>
    <template v-if="canAct">
      <label v-if="card.status === 'AWAITING_COSIGN'">反提理由（驳回时必填）<input v-model="rejection" /></label>
      <details v-else>
        <summary>补充决策理由（选填）</summary>
        <label>决策理由<input v-model="rationale" /></label>
      </details>
      <button
        v-if="canChoose && card.status === 'OPEN'"
        class="primary"
        :disabled="s.busy"
        @click="action('preset', selected)"
      >
        采纳此方案
      </button>
      <div v-if="card.status === 'AWAITING_COSIGN'" class="vn-actions">
        <button class="primary" :disabled="s.busy" @click="action('agree')">同意并共签</button>
        <button class="vn-danger" :disabled="s.busy || !rejection.trim()" @click="action('bounce')">驳回并说明理由</button>
      </div>
    </template>
    <details
      v-if="(card.status === 'OPEN' && canAct) || card.customOptionD"
      :open="card.status === 'VALIDATING_CUSTOM_OPTION'"
    >
      <summary>自定义折中方案（方案 D）</summary>
      <article v-if="card.customOptionD">
        <strong>{{ checks[card.customOptionD.checkStatus] }}</strong>
        <MarkdownView :text="card.customOptionD.statement" />
        <p>{{ card.customOptionD.ambiguityNotes }}</p>
      </article>
      <form
        v-if="canAct && ['OPEN', 'VALIDATING_CUSTOM_OPTION'].includes(card.status)"
        @submit.prevent="
          s.act(() =>
            s.api(base + '/custom', 'POST', {
              statement,
              rationale: customReason,
              revision
            })
          )
        "
      >
        <label
          >我的折中方案<textarea required v-model.trim="statement" placeholder="写下你建议的做法和验收条件…" />
        </label>
        <button :disabled="s.busy || !statement">检查方案歧义</button>
      </form>
      <div class="vn-actions" v-if="canAct && card.status === 'VALIDATING_CUSTOM_OPTION'">
        <p v-if="changed" class="vn-field-hint" role="status">方案或理由已修改，请重新检查后再确认。
          <button type="button" :disabled="s.busy" @click="restoreDraft">恢复已检查的内容</button>
        </p>
        <button v-if="card.customOptionD?.checkStatus === 'clear'" class="primary" :disabled="s.busy || changed" @click="action('confirm_d')">
          确认方案 D 并通知影响方
        </button>
        <button class="vn-danger" :disabled="s.busy" @click="action('withdraw_d')">撤回方案 D</button>
      </div>
    </details>
    <div v-if="brief" class="vn-note">
      <MarkdownView :text="brief" />
      <small
        >参与人 ·
        {{
          [...new Set([...card.approverMemberIds, ...card.cosignerMemberIds, card.tieBreakerMemberId])]
            .map(s.name)
            .join("、")
        }}</small
      >
      <form v-if="card.status === 'MICRO_SYNC_RECOMMENDED' && canAct" @submit.prevent="action('micro_sync', consensus)">
        <label>讨论后的共识<textarea required v-model.trim="consensus" /></label
        ><button class="primary" :disabled="s.busy || !consensus">回录共识</button>
      </form>
    </div>
  </section>
</template>
