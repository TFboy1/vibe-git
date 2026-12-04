<script setup lang="ts">
import { computed, ref } from "vue";
import type { VNextCard, VNextRun } from "@vibe-git/protocol";
import { domains, errorText, nextApi } from "../alignment";
const props = defineProps<{ card: VNextCard; run: VNextRun; me: string; name: (id: string) => string }>();
const emit = defineEmits<{ changed: [VNextRun]; anchor: [string] }>();
const option = ref(""),
  custom = ref(""),
  reason = ref(""),
  error = ref(""),
  busy = ref(false);
const route = computed(
  () => "/runs/" + encodeURIComponent(props.run.id) + "/cards/" + encodeURIComponent(props.card.id)
);
const approver = computed(
  () =>
    props.card.approverMemberId === props.me ||
    (props.card.status === "MICRO_SYNC_RECOMMENDED" && props.run.sponsorMemberId === props.me)
);
const labels = {
  OPEN: "待拍板",
  AWAITING_COSIGN: "等待共签",
  MICRO_SYNC_RECOMMENDED: "建议微对齐",
  RESOLVED: "已解决"
};
async function submit(decision: "decide" | "accept" | "reject") {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const body =
      decision === "decide"
        ? {
            ...(option.value === "custom" ? { customText: custom.value.trim() } : { optionId: option.value }),
            rationale: reason.value.trim()
          }
        : { accept: decision === "accept", reason: reason.value.trim() };
    const run = await nextApi<VNextRun>(route.value + (decision === "decide" ? "/decide" : "/cosign"), body);
    reason.value = "";
    emit("changed", run);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <article class="al-item">
    <div class="al-split">
      <h4>{{ card.question }}</h4>
      <span class="tag">{{ labels[card.status] }}</span>
    </div>
    <p class="muted">
      {{ domains[card.domain] }} · 负责人 {{ name(card.approverMemberId)
      }}<span v-if="card.cosignerMemberIds.length"> · 共签 {{ card.cosignerMemberIds.map(name).join("、") }}</span>
    </p>
    <ul>
      <li v-for="o in card.options" :key="o.id">
        {{ o.text }}<small v-if="o.tradeOffs">{{ o.tradeOffs }}</small>
      </li>
    </ul>
    <p v-if="card.selectedText" class="al-callout al-text">
      {{ card.selectedText }}<small>{{ card.rationale }}</small>
    </p>
    <div v-if="card.anchors.length" class="al-actions">
      <button v-for="a in card.anchors" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
    </div>
    <section v-if="card.brief" class="al-callout">
      <h4>5 分钟微对齐简报</h4>
      <pre class="al-text">{{ card.brief }}</pre>
    </section>
    <form
      v-if="approver && ['OPEN', 'MICRO_SYNC_RECOMMENDED'].includes(card.status)"
      class="al-form"
      @submit.prevent="submit('decide')"
    >
      <label
        >决策方案<select v-model="option" required>
          <option disabled value="">选择方案</option>
          <option v-for="o in card.options" :key="o.id" :value="o.id">{{ o.text }}</option>
          <option value="custom">自定义方案 D</option>
        </select></label
      >
      <label v-if="option === 'custom'">自定义方案原文<textarea v-model.trim="custom" rows="2" required /></label>
      <label>理由<textarea v-model.trim="reason" required rows="2" /></label
      ><button class="btn primary" :disabled="busy">
        {{ option === "custom" ? "校验自定义方案并提交" : "提交决策" }}
      </button>
    </form>
    <div
      v-if="
        card.status === 'AWAITING_COSIGN' &&
        (card.cosignerMemberIds.includes(me) || card.approverMemberId === me) &&
        !card.confirmations.includes(me)
      "
      class="al-form"
    >
      <label>复核意见<textarea v-model.trim="reason" rows="2" /></label>
      <div class="al-actions">
        <button class="btn primary" :disabled="busy" @click="submit('accept')">确认共签</button
        ><button class="btn" :disabled="busy || !reason" @click="submit('reject')">附理由打回</button>
      </div>
    </div>
    <p v-if="error" role="alert" class="al-error">{{ error }}</p>
  </article>
</template>
