<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";

const props = defineProps<{ run: V.Run; trees?: V.GrillTree[] }>();
const s = useVNext(), menu = ref<HTMLDetailsElement>(), panel = ref<"title" | "people" | "cancel">();
const title = ref(""), people = ref<string[]>([]), note = ref("");
const available = computed(() => !s.readOnly && (s.data?.isSpaceAdmin || s.data?.member.id === props.run.sponsorMemberId)
  && !["COMPLETED", "ABORTED"].includes(props.run.status));
const candidates = computed(() => [...new Set([...s.participantIds, ...props.run.participantMemberIds])]);
const original = shallowRef(props.run);
const stale = computed(() => {
  if (panel.value === "title") return original.value.title !== props.run.title;
  if (panel.value !== "people") return false;
  const before = original.value.participantMemberIds, current = props.run.participantMemberIds;
  return before.length !== current.length || before.some((id, i) => current[i] !== id);
});
function openPanel(next: typeof panel.value) {
  original.value = props.run;
  title.value = props.run.title;
  people.value = [...props.run.participantMemberIds];
  panel.value = next;
  note.value = "";
  if (menu.value?.open) void nextTick(() => menu.value?.querySelector<HTMLElement>("input:not(:disabled), button")?.focus());
}
watch([() => props.run.id, () => props.run.status], () => {
  if (menu.value) menu.value.open = false;
  panel.value = undefined;
});
function locked(id: string) { return id === props.run.sponsorMemberId || props.trees?.some(t => t.ownerMemberId === id); }
function save() {
  const editing = panel.value;
  if (!editing || !available.value || stale.value || (editing === "title" && !title.value)) return;
  const path = s.base + "/runs/" + encodeURIComponent(props.run.id);
  const cancel = editing === "cancel";
  return s.act(async () => {
    const result = await s.api<V.Run>(path + (cancel ? "/cancel" : ""), cancel ? "POST" : "PATCH",
      cancel ? {} : editing === "title" ? { title: title.value, expected: { title: original.value.title } }
        : { participantMemberIds: people.value, expected: { participantMemberIds: original.value.participantMemberIds } });
    if (!menu.value?.open || panel.value !== editing) return;
    const kept = editing === "people" ? result.participantMemberIds.filter(id => !people.value.includes(id)) : [];
    if (kept.length) {
      original.value = result;
      people.value = result.participantMemberIds;
      note.value = "已保留提交过想法的成员：" + kept.map(s.name).join("、");
    } else {
      menu.value.open = false;
      menu.value.querySelector("summary")?.focus();
    }
  });
}
</script>
<template>
  <details v-if="available" class="vn-run-menu" ref="menu" @toggle="!menu?.open && openPanel(undefined)">
    <summary aria-label="管理议题" title="管理议题">···</summary>
    <div class="vn-run-pop">
      <template v-if="!panel">
        <button :disabled="s.busy" @click="openPanel('title')">修改标题</button>
        <button v-if="run.status === 'GRILLING'" :disabled="s.busy" @click="openPanel('people')">增减参与人</button>
        <button v-if="run.status !== 'FROZEN_EXECUTING'" class="vn-danger" :disabled="s.busy" @click="openPanel('cancel')">取消此议题</button>
      </template>
      <form v-else @submit.prevent="save">
        <label v-if="panel === 'title'">议题标题<input v-model.trim="title" :readonly="s.busy" required /></label>
        <fieldset v-else-if="panel === 'people'" :disabled="s.busy">
          <legend>参与人</legend>
          <label class="vn-check" v-for="id in candidates" :key="id"><input type="checkbox" v-model="people" :value="id" :disabled="locked(id)" />
            {{ s.name(id) }}<small v-if="locked(id)">{{ id === run.sponsorMemberId ? '发起人' : '已提交' }}</small>
            <small v-else-if="!s.participantIds.includes(id)">无法提交，可移除</small>
          </label>
        </fieldset>
        <p v-else>确认取消「{{ run.title }}」？取消后可在历史议题中查看。</p>
        <p v-if="stale" role="alert" class="vn-note">{{ panel === 'title' ? '标题' : '参与人' }}已更新。载入最新内容会替换这里的编辑。</p>
        <div class="vn-actions"><button type="button" :disabled="s.busy" @click="openPanel(undefined)">返回</button>
          <button v-if="stale" type="button" :disabled="s.busy" @click="openPanel(panel)">载入最新</button>
          <button class="primary" :class="{ 'vn-danger': panel === 'cancel' }" :disabled="s.busy || stale || (panel === 'title' && !title)">{{ panel === 'cancel' ? '确认取消议题' : '保存' }}</button></div>
      </form>
      <p v-if="note" role="status">{{ note }}</p>
    </div>
  </details>
</template>
