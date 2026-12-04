<script setup lang="ts">
import { ref } from "vue";
import type { VNextRun, VNextContract } from "@vibe-git/protocol";
import { errorText, nextApi } from "../alignment";
const props = defineProps<{ run: VNextRun; me: string; name: (id: string) => string }>();
const emit = defineEmits<{ changed: [VNextRun]; anchor: [string] }>();
const id = ref(""),
  title = ref(""),
  signature = ref(""),
  errors = ref(""),
  examples = ref(""),
  commands = ref(""),
  anchors = ref(""),
  consumers = ref<string[]>([]);
const error = ref(""),
  busy = ref(false),
  request = ref(""),
  status = ref("");
function lines(text: string) {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}
async function draft() {
  if (busy.value) return;
  error.value = "";
  status.value = "";
  busy.value = true;
  try {
    const contract = await nextApi<VNextContract>("/runs/" + encodeURIComponent(props.run.id) + "/contracts/draft", {
      request: request.value.trim(),
      consumerMemberIds: consumers.value,
      anchors: lines(anchors.value)
    });
    id.value = contract.id;
    title.value = contract.title;
    signature.value = contract.signature;
    errors.value = contract.errors.join("\n");
    examples.value = contract.examples.join("\n");
    commands.value = contract.verificationCommands.join("\n");
    anchors.value = contract.anchors.join("\n");
    status.value = "草案已填入下方，核对后保存。";
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
async function submit() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const r = await nextApi<VNextRun>("/runs/" + encodeURIComponent(props.run.id) + "/contracts", {
      id: id.value.trim(),
      title: title.value.trim(),
      providerMemberId: props.me,
      consumerMemberIds: consumers.value,
      signature: signature.value.trim(),
      errors: lines(errors.value),
      examples: lines(examples.value),
      verificationCommands: lines(commands.value),
      anchors: lines(anchors.value)
    });
    emit("changed", r);
    id.value = "";
    title.value = "";
    signature.value = "";
    errors.value = "";
    examples.value = "";
    commands.value = "";
    anchors.value = "";
    consumers.value = [];
    request.value = "";
    status.value = "契约已保存。";
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="al-section">
    <h3>接口契约</h3>
    <p v-if="!run.contracts.length" class="muted">尚未登记提供方和消费方之间的接口契约。</p>
    <article
      v-for="c in run.contracts"
      :key="c.id"
      class="al-item"
      :class="{ 'al-mine': c.providerMemberId === me || c.consumerMemberIds.includes(me) }"
    >
      <div class="al-split">
        <b>{{ c.title }}</b
        ><span class="tag">{{
          c.providerMemberId === me ? "我提供" : c.consumerMemberIds.includes(me) ? "我依赖" : "团队契约"
        }}</span>
      </div>
      <small>{{ name(c.providerMemberId) }} → {{ c.consumerMemberIds.map(name).join("、") }}</small>
      <pre class="al-text">{{ c.signature }}</pre>
      <p v-if="c.errors.length">错误 · {{ c.errors.join(" / ") }}</p>
      <p v-if="c.examples.length">示例 · {{ c.examples.join(" / ") }}</p>
      <p v-if="c.verificationCommands.length">验证命令</p>
      <pre v-if="c.verificationCommands.length" class="al-text">{{ c.verificationCommands.join("\n") }}</pre>
      <button v-for="a in c.anchors" :key="a" class="al-link" @click="emit('anchor', a)">{{ a }}</button>
    </article>
    <details
      v-if="run.participants.some((p) => p.memberId === me) && ['GRILLING', 'AWAITING_SIGNOFF'].includes(run.status)"
      class="al-details"
    >
      <summary>登记我提供的接口</summary>
      <form class="al-form" @submit.prevent="submit">
        <fieldset>
          <legend>消费方</legend>
          <label v-for="p in run.participants.filter((p) => p.memberId !== me)" :key="p.memberId" class="al-choice"
            ><input v-model="consumers" type="checkbox" :value="p.memberId" />{{ name(p.memberId) }}</label
          >
        </fieldset>
        <label>事实锚点（每行一个）<textarea v-model="anchors" rows="2" required /></label>
        <label>希望接口满足什么要求？<textarea v-model.trim="request" rows="2" /></label>
        <button type="button" class="btn" :disabled="busy || !consumers.length || !request" @click="draft">
          让个人代理检索并起草契约
        </button>
        <p v-if="status" role="status">{{ status }}</p>
        <label>契约标识<input v-model.trim="id" required /></label
        ><label>接口名称<input v-model.trim="title" required /></label>
        <label>接口签名<textarea v-model.trim="signature" rows="2" required /></label
        ><label>错误码（每行一个）<textarea v-model="errors" rows="2" /></label>
        <label>调用示例（每行一个）<textarea v-model="examples" rows="2" required /></label
        ><label>验证命令（每行一个）<textarea v-model="commands" rows="2" required /></label>
        <p class="muted">更新接口后，成员需要重新签收。</p>
        <button class="btn" :disabled="busy || !consumers.length">保存契约</button>
      </form>
    </details>
    <p v-if="error" role="alert" class="al-error">{{ error }}</p>
  </section>
</template>
