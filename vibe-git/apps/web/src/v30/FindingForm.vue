<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { anchorLabel } from "./labels";
const s = useVNext(),
  p = defineProps<{ task: V.WorkstreamTask }>();
const summary = ref(""),
  selected = ref<string[]>([]),
  manual = ref<V.FactAnchor[]>([]);
const custom = ref<V.FactAnchor>({ kind: "doc", docId: "", revision: 1, sectionId: "" });
function changeKind(kind: string) {
  if (kind === "code") custom.value = { kind, repoId: "", commitSha: "", path: "", startLine: 1, endLine: 1 };
  else if (kind === "grill") custom.value = { kind, grillTreeId: "", nodeId: "" };
  else if (kind === "clause") custom.value = { kind, clauseId: "", revision: 1 };
  else custom.value = { kind: "doc", docId: "", revision: 1, sectionId: "" };
}
const options = computed(() => {
  const d = s.detail!,
    spec = d.spec;
  if (!spec) return [];
  const clauses = spec.clauses
    .map((c) => ({
      id: c.clauseId,
      text: c.canonicalText,
      anchor: {
        kind: "clause" as const,
        clauseId: c.clauseId,
        revision: c.baseRevision + Number(spec.deltaClauseIds.includes(c.clauseId))
      }
    }))
    .filter((c) => c.anchor.revision > 0);
  return [
    ...clauses.map((c) => ({ key: "c-" + c.id, label: c.text, anchors: [c.anchor] as V.FactAnchor[] })),
    ...d.tasks
      .map((t) => ({
        key: "t-" + t.id,
        label: "任务 · " + t.title,
        anchors: clauses.filter((c) => t.clauseIds.includes(c.id)).map((c) => c.anchor)
      }))
      .filter((t) => t.anchors.length),
    ...manual.value.map((a, i) => ({ key: "m-" + i, label: anchorLabel(a), anchors: [a] }))
  ];
});
function add() {
  const a = { ...custom.value };
  selected.value.push("m-" + manual.value.length);
  manual.value.push(a);
}
function send(kind: V.TaskSignal["kind"]) {
  return s.act(async () => {
    const anchors = options.value.filter((o) => selected.value.includes(o.key)).flatMap((o) => o.anchors);
    await s.api(s.runBase + "/tasks/" + encodeURIComponent(p.task.id) + "/signals", "POST", {
      kind,
      summary: summary.value,
      anchors: [...new Map(anchors.map((a) => [JSON.stringify(a), a])).values()]
    });
    summary.value = "";
    selected.value = [];
    manual.value = [];
  });
}
</script>
<template>
  <details>
    <summary>记录新发现或反馈阻塞</summary>
    <label>你的发现<textarea v-model.trim="summary" :readonly="s.busy" placeholder="发生了什么？对交付有什么影响？" /></label>
    <fieldset v-if="options.length" :disabled="s.busy">
      <legend>关联依据（报告阻塞至少选一项）</legend>
      <label v-for="o in options" :key="o.key" class="vn-check vn-line"
        ><input type="checkbox" :value="o.key" v-model="selected" />{{ o.label }}</label
      >
    </fieldset>
    <details>
      <summary>引用其他来源</summary>
      <form @submit.prevent="add">
        <label
          >来源<select :value="custom.kind" @change="changeKind(($event.target as HTMLSelectElement).value)">
            <option value="doc">文档</option>
            <option value="code">代码</option>
            <option value="clause">条款</option>
            <option value="grill">访谈</option>
          </select></label
        >
        <template v-if="custom.kind === 'code'"
          ><label>仓库<input required v-model.trim="custom.repoId" /></label
          ><label>提交版本<input required pattern="[a-fA-F0-9]{7,64}" v-model.trim="custom.commitSha" /></label
          ><label>文件路径<input required v-model.trim="custom.path" /></label
          ><label>起始行<input required type="number" min="1" v-model.number="custom.startLine" /></label
          ><label>结束行<input required type="number" :min="custom.startLine" v-model.number="custom.endLine" /></label
        ></template>
        <template v-if="custom.kind === 'doc'"
          ><label>文档标识<input required v-model.trim="custom.docId" /></label
          ><label>章节<input required v-model.trim="custom.sectionId" /></label
        ></template>
        <label v-if="custom.kind === 'clause'">条款标识<input required v-model.trim="custom.clauseId" /></label>
        <label v-if="custom.kind === 'clause' || custom.kind === 'doc'"
          >版本<input required type="number" min="1" v-model.number="custom.revision"
        /></label>
        <template v-if="custom.kind === 'grill'"
          ><label>访谈记录<input required v-model.trim="custom.grillTreeId" /></label
          ><label>边界编号<input required v-model.trim="custom.nodeId" /></label
        ></template>
        <button :disabled="s.busy">选用来源</button>
      </form>
    </details>
    <div class="vn-actions">
      <button :disabled="s.busy || !summary" @click="send('FLAG_FOLLOWUP')">记入后续议题</button
      ><button :disabled="s.busy || !summary || !selected.length" @click="send('FATAL_BLOCKER')">报告交付阻塞</button>
    </div>
  </details>
</template>
