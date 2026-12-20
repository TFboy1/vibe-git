<script setup lang="ts">
import { computed } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { anchorLabel } from "./labels";
import { useVNext } from "./store";
const s = useVNext();
const p = defineProps<{ anchor: V.FactAnchor; source?: boolean }>();
const caption = computed(() => anchorLabel(p.anchor));
const id = computed(() => encodeURIComponent(JSON.stringify(p.anchor, Object.keys(p.anchor).sort())));
</script>
<template>
  <code v-if="source" :id="'vn-fact-' + id" :title="anchor.kind === 'code' ? anchor.commitSha : undefined" tabindex="-1">{{ caption }}</code
  ><a v-else :title="anchor.kind === 'code' ? anchor.commitSha : undefined" :href="'#vn-fact-' + id" @click.prevent="s.focusTarget('fact', id)">{{ caption }}</a>
</template>
