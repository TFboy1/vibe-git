<script setup lang="ts">
import { computed } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { anchorLabel } from "./labels";
const p = defineProps<{ anchor: V.FactAnchor; source?: boolean }>();
const caption = computed(() => anchorLabel(p.anchor));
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
  <code v-if="source" :id="id" :title="anchor.kind === 'code' ? anchor.commitSha : undefined" tabindex="-1">{{ caption }}</code
  ><a v-else :title="anchor.kind === 'code' ? anchor.commitSha : undefined" :href="'#' + id" @click.prevent="locate">{{ caption }}</a>
</template>
