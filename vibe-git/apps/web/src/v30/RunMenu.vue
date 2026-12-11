<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";

const props = defineProps<{ run: V.Run; trees?: V.GrillTree[] }>();
const s = useVNext(), menu = ref<HTMLDetailsElement>(), panel = ref<"title" | "people" | "cancel">();
const title = ref(""), people = ref<string[]>([]), saving = ref(false), note = ref("");
const available = computed(() => (s.data?.isSpaceAdmin || s.data?.member.id === props.run.sponsorMemberId)
  && !["FROZEN_EXECUTING", "COMPLETED", "ABORTED"].includes(props.run.status));
function openPanel(next: typeof panel.value) {
  title.value = props.run.title;
  people.value = [...props.run.participantMemberIds];
  panel.value = next;
  note.value = "";
}
watch(() => props.run.id, () => { if (menu.value) menu.value.open = false; });
function locked(id: string) { return id === props.run.sponsorMemberId || props.trees?.some(t => t.ownerMemberId === id); }
async function save() {
  if (saving.value) return;
  const path = s.base + "/runs/" + encodeURIComponent(props.run.id);
  const cancel = panel.value === "cancel";
  saving.value = true;
  try {
    const result = await s.api<V.Run>(path + (cancel ? "/cancel" : ""), cancel ? "POST" : "PATCH",
      cancel ? {} : panel.value === "title" ? { title: title.value } : { participantMemberIds: people.value });
    const kept = panel.value === "people" ? result.participantMemberIds.filter(id => !people.value.includes(id)) : [];
    if (kept.length) {
      people.value = result.participantMemberIds;
      note.value = "已保留提交过想法的成员：" + kept.map(s.name).join("、");
    } else if (menu.value) menu.value.open = false;
    await s.refresh();
  } catch (e) { note.value = (e as Error).message; }
  finally { saving.value = false; }
}
</script>
<template>
  <details v-if="available" class="vn-run-menu" ref="menu" @toggle="!menu?.open && openPanel(undefined)" @keydown.esc="menu && (menu.open = false)">
    <summary aria-label="管理议题" title="管理议题">···</summary>
    <div class="vn-run-pop">
      <template v-if="!panel">
        <button @click="openPanel('title')">修改标题</button>
        <button v-if="run.status === 'GRILLING'" @click="openPanel('people')">增减参与人</button>
        <button class="vn-danger" @click="openPanel('cancel')">取消此议题</button>
      </template>
      <form v-else @submit.prevent="save">
        <label v-if="panel === 'title'">议题标题<input v-model.trim="title" required /></label>
        <fieldset v-else-if="panel === 'people'">
          <legend>参与人</legend>
          <label v-for="m in s.data?.members" :key="m.id"><input type="checkbox" v-model="people" :value="m.id" :disabled="locked(m.id)" />
            {{ m.displayName }}<small v-if="locked(m.id)">{{ m.id === run.sponsorMemberId ? '发起人' : '已提交' }}</small></label>
        </fieldset>
        <p v-else>确认取消「{{ run.title }}」？取消后可在历史议题中查看。</p>
        <div class="vn-actions"><button type="button" @click="openPanel(undefined)">返回</button>
          <button class="primary" :class="{ 'vn-danger': panel === 'cancel' }" :disabled="saving">{{ panel === 'cancel' ? '确认取消议题' : '保存' }}</button></div>
      </form>
      <p v-if="note" role="status">{{ note }}</p>
    </div>
  </details>
</template>
