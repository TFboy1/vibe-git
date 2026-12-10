<script setup lang="ts">
import { computed } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
const p = defineProps<{ anchor: V.FactAnchor; source?: boolean }>();
const caption = computed(() => {
  const a = p.anchor;
  switch (a.kind) {
    case "grill":
      return "Grill · " + a.nodeId + " / " + a.grillTreeId.slice(0, 8);
    case "clause":
      return a.clauseId + " · r" + a.revision;
    case "code":
      return a.repoId + "@" + a.commitSha + ":" + a.path + ":L" + a.startLine + "–L" + a.endLine;
    case "doc":
      return a.docId + " · r" + a.revision + " / " + a.sectionId;
  }
});
const id = computed(() => "vn-fact-" + encodeURIComponent(JSON.stringify(p.anchor, Object.keys(p.anchor).sort())));
function locate() {
  const el = document.getElementById(id.value);
  if (!el) return;
  for (let parent = el.parentElement; parent; parent = parent.parentElement)
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  el.scrollIntoView({ block: "center" });
  el.focus();
}
</script>
<template>
  <code v-if="source" :id="id" tabindex="-1">{{ caption }}</code
  ><a v-else :href="'#' + id" @click.prevent="locate">{{ caption }}</a>
</template>
