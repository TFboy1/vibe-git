<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import EvidenceLink from "./EvidenceLink.vue";
const p = defineProps<{ spec: V.ZeroTranslationSpecView }>(),
  s = useVNext(),
  highlight = ref(true);
const signed = computed(() => p.spec.signoffs.some((x) => x.memberId === s.data?.member.id));
async function freeze() {
  const result = await s.api<{ gitExportError?: string }>(s.runBase + "/freeze", "POST");
  if (result.gitExportError) s.error = result.gitExportError;
}
</script>
<template>
  <section class="vn-panel">
    <header class="vn-head">
      <h3>权威规范与签收</h3>
      <label class="vn-check"><input type="checkbox" v-model="highlight" />高亮与我相关</label>
    </header>
    <article
      v-for="c in spec.clauses"
      :key="c.clauseId"
      :class="{ 'vn-relevant': highlight && spec.relevantClauseIds.includes(c.clauseId) }"
    >
      <small
        >{{ c.moduleId }} / {{ c.clauseId }} ·
        {{ spec.deltaClauseIds.includes(c.clauseId) ? "本轮变更" : "现行条款" }}</small
      >
      <p class="vn-verbatim">{{ c.canonicalText }}</p>
      <div class="vn-diff" v-for="d in spec.concessions.filter((x) => x.clauseId === c.clauseId)">
        <div>
          <strong>原边界 · {{ d.tier }}</strong>
          <p>{{ d.originalText }}</p>
          <EvidenceLink :anchor="d.anchor" />
        </div>
        <div>
          <strong>签收文本</strong>
          <p>{{ d.canonicalText }}</p>
          <details>
            <summary>让步依据</summary>
            <p v-for="a in d.evidence"><EvidenceLink :anchor="a" /></p>
          </details>
        </div>
      </div>
    </article>
    <h3>我的契约与任务</h3>
    <div class="vn-row">
      <div v-for="side in ['give', 'get'] as const">
        <strong>{{ side === "give" ? "Give · 我交付" : "Get · 我依赖" }}</strong>
        <p v-if="!spec[side].length">无</p>
        <details v-for="c in spec[side]">
          <summary>{{ c.title }}</summary>
          <code>{{ c.signature }}</code>
          <p>提供 {{ s.name(c.providerMemberId) }} · 消费 {{ c.consumerMemberIds.map(s.name).join("、") }}</p>
          <p>{{ c.verificationCommands.join(" / ") }}</p>
        </details>
      </div>
    </div>
    <p v-for="t in spec.tasks">{{ t.title }} · {{ t.clauseIds.join("、") }}</p>
    <p>
      签收 {{ spec.signoffs.length }} / {{ spec.requiredMemberIds.length }} · 待签
      {{
        spec.requiredMemberIds
          .filter((id) => !spec.signoffs.some((x) => x.memberId === id))
          .map(s.name)
          .join("、") || "无"
      }}
    </p>
    <p v-if="s.detail?.run.status === 'OVERLAP_BLOCKED'">等待上游 Run 完成后，可再次冻结。</p>
    <div v-if="s.detail && ['AWAITING_SIGNOFF', 'OVERLAP_BLOCKED'].includes(s.detail.run.status)" class="vn-actions">
      <button
        :disabled="s.busy || signed"
        @click="s.act(() => s.api(s.runBase + '/signoff', 'POST', { specHash: spec.specHash }))"
      >
        {{ signed ? "本人已签收" : "我已核对原文、让步和契约，显式签收" }}</button><button
        v-if="s.detail.run.sponsorMemberId === s.data?.member.id"
        :disabled="s.busy || spec.signoffs.length !== spec.requiredMemberIds.length"
        @click="s.act(freeze)"
      >
        冻结 Run 并写入 ADR
      </button>
    </div>
  </section>
</template>
