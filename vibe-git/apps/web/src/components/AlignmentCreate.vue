<script setup lang="ts">
import { ref, watch } from "vue";
import type { VNextDomain, VNextRun, VNextWorkspace } from "@vibe-git/protocol";
import { domains, errorText, nextApi } from "../alignment";
const props = defineProps<{ workspace: VNextWorkspace }>();
const emit = defineEmits<{ created: [VNextRun]; cancel: [] }>();
const title = ref(""),
  objective = ref(""),
  resources = ref(""),
  maxRounds = ref(3);
const dependencies = ref<string[]>([]),
  selected = ref([props.workspace.me.id]);
const roles = ref<Record<string, VNextDomain>>(Object.fromEntries(props.workspace.members.map((m) => [m.id, "pm"])));
watch(
  () => props.workspace.members,
  (members) => {
    const active = new Set(members.map((m) => m.id));
    selected.value = selected.value.filter((id) => active.has(id));
    for (const m of members) roles.value[m.id] ??= "pm";
  }
);
const error = ref(""),
  busy = ref(false);
async function create() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const run = await nextApi<VNextRun>("/runs", {
      title: title.value.trim(),
      objective: objective.value.trim(),
      participants: selected.value.map((memberId) => ({ memberId, domain: roles.value[memberId] })),
      dependsOnRunIds: dependencies.value,
      maxRounds: maxRounds.value,
      resourceKeys: resources.value
        .split("\n")
        .map((v) => v.trim())
        .filter(Boolean)
    });
    emit("created", run);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="paper al-panel">
    <h2>发起对齐议题</h2>
    <form class="al-form" @submit.prevent="create">
      <label>议题名称<input v-model.trim="title" required autofocus maxlength="160" /></label>
      <label>本次要达成的目标<textarea v-model.trim="objective" required rows="3" /></label>
      <fieldset>
        <legend>参与成员与负责领域</legend>
        <div v-for="member in workspace.members" :key="member.id" class="al-row">
          <label class="al-choice al-grow"
            ><input v-model="selected" :value="member.id" type="checkbox" :disabled="member.id === workspace.me.id" />{{
              member.label
            }}{{ member.id === workspace.me.id ? "（我）" : "" }}</label
          >
          <select
            v-if="selected.includes(member.id)"
            v-model="roles[member.id]"
            :aria-label="member.label + '负责领域'"
          >
            <option v-for="(name, key) in domains" :key="key" :value="key">{{ name }}</option>
          </select>
        </div>
      </fieldset>
      <details class="al-details">
        <summary>依赖、共享资源与协商轮数</summary>
        <div class="al-form">
          <label>共享资源标识（每行一个）<textarea v-model="resources" rows="2" placeholder="auth/session" /></label>
          <label>最多协商轮数<input v-model.number="maxRounds" type="number" min="1" max="3" required /></label>
          <fieldset v-if="workspace.runs.length">
            <legend>上游议题</legend>
            <label v-for="r in workspace.runs" :key="r.id" class="al-choice"
              ><input v-model="dependencies" type="checkbox" :value="r.id" />{{ r.title }}</label
            >
          </fieldset>
        </div>
      </details>
      <p v-if="error" class="al-error" role="alert">{{ error }}</p>
      <div class="al-actions">
        <button type="submit" class="btn primary" :disabled="busy">创建议题</button
        ><button type="button" class="btn" :disabled="busy" @click="emit('cancel')">取消</button>
      </div>
    </form>
  </section>
</template>
