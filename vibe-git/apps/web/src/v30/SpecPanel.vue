<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { pulseEarTwitch } from "./breathBus";
import { tiers } from "./labels";
import EvidenceLink from "./EvidenceLink.vue";
import MarkdownView from "./MarkdownView.vue";
const p = defineProps<{ spec: V.ZeroTranslationSpecView }>(),
  s = useVNext(),
  highlight = ref(true),
  raw = ref(false);
const signed = computed(() => p.spec.signoffs.some((x) => x.memberId === s.data?.member.id));
const pending = computed(() => p.spec.requiredMemberIds.filter(id => !p.spec.signoffs.some(x => x.memberId === id)));
const waiting = computed(() => s.detail?.run.status === "OVERLAP_BLOCKED"
  ? s.data?.runs.filter(r => s.detail!.run.dependsOnRunIds.includes(r.id) && r.status !== "COMPLETED") ?? []
  : []);
async function signoff() {
  await s.api(s.runBase + "/signoff", "POST", { specHash: p.spec.specHash });
  pulseEarTwitch();
}
async function freeze() {
  const result = await s.api<{ status: string; gitExportError?: string }>(s.runBase + "/freeze", "POST", { specHash: p.spec.specHash });
  if (result.gitExportError) s.error = result.gitExportError;
  else if (result.status === "SIGNOFF_REFRESH_REQUIRED") s.error = "团队规范有更新，已生成新签收稿，请重新核对并签收。";
  else if (result.status === "FROZEN_EXECUTING") pulseEarTwitch();
}
</script>
<template>
  <section class="vn-panel">
    <header class="vn-head vn-spec-head">
      <h3>最终共识确认单</h3>
      <div class="vn-spec-tools">
        <label class="vn-check"><input type="checkbox" v-model="highlight" />高亮与我相关</label>
        <button type="button" :aria-pressed="raw" @click="raw = !raw">{{ raw ? "返回排版视图" : "查看纯文本原文" }}</button>
        <div v-if="s.detail && ['AWAITING_SIGNOFF', 'OVERLAP_BLOCKED'].includes(s.detail.run.status)" class="vn-actions">
          <button
            class="primary"
            v-if="!s.readOnly && spec.requiredMemberIds.includes(s.data!.member.id)"
            :disabled="s.busy || signed || s.detail.run.status !== 'AWAITING_SIGNOFF'"
            @click="s.act(signoff)"
          >
            {{ signed ? "本人已签收" : "我已确认，签收" }}</button
          ><button
            class="primary"
            v-if="
              s.canSponsor && s.detail.run.sponsorMemberId === s.data?.member.id && !pending.length
            "
            :disabled="s.busy || !!waiting.length"
            @click="s.act(freeze)"
          >
            {{ waiting.length ? "等待上游" : "冻结并开始执行" }}
          </button>
        </div>
      </div>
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
      <pre v-if="raw" class="vn-verbatim" v-text="c.canonicalText"></pre>
      <MarkdownView v-else :text="c.canonicalText" />
      <div class="vn-diff" v-for="d in spec.concessions.filter((x) => x.clauseId === c.clauseId)">
        <div>
          <strong>我的原边界 · {{ tiers[d.tier] }}</strong>
          <pre class="vn-verbatim" v-text="d.originalText"></pre>
          <EvidenceLink :anchor="d.anchor" />
        </div>
        <div>
          <strong>最终签收原文</strong>
          <pre class="vn-verbatim" v-text="d.canonicalText"></pre>
          <details>
            <summary>让步依据</summary>
            <p v-for="a in d.evidence"><EvidenceLink :anchor="a" /></p>
          </details>
        </div>
      </div>
    </article>
    <h3>我的契约与任务</h3>
    <div class="vn-contracts">
      <div v-for="side in ['give', 'get'] as const">
        <strong>{{ side === "give" ? "我交付" : "我依赖" }}</strong>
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
      签收 {{ spec.requiredMemberIds.length - pending.length }} / {{ spec.requiredMemberIds.length }} · 待签 {{ pending.map(s.name).join("、") || "无" }}
    </p>
    <p v-if="waiting.some(r => r.status === 'ABORTED')" role="status">有上游议题已中止，请发起人在下方「议题依赖」中核对是否解除。</p>
    <p v-else-if="waiting.length">上游完成后会自动重新检查冻结条件。</p>
    <p v-else-if="s.detail?.run.status === 'OVERLAP_BLOCKED'">请在下方检查重叠范围，声明依赖或调整任务边界。</p>
  </section>
</template>
