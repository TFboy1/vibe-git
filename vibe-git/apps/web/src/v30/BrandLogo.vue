<script setup lang="ts">
withDefaults(defineProps<{ variant?: "mark" | "lockup" | "stage" }>(), { variant: "mark" });
const cat = import.meta.env.BASE_URL + "favicon.svg#terminal-cat";
</script>

<template>
  <span class="vn-logo" :class="'vn-logo--' + variant" role="img" aria-label="vibe-git 猫头终端标志">
    <span v-if="variant === 'stage'" class="vn-logo-orbit"></span>
    <span class="vn-logo-face">
      <svg viewBox="92 56 376 404" aria-hidden="true" focusable="false"><use :href="cat" /></svg>
      <span v-if="variant !== 'mark'" class="vn-wordmark">vibe-git</span>
    </span>
  </span>
</template>

<style scoped>
.vn-logo, .vn-logo-face { display: inline-flex; align-items: center; }
.vn-logo { flex: none; vertical-align: middle; }
.vn-logo-face { gap: 9px; }
.vn-logo svg { display: block; width: auto; height: 30px; }
.vn-wordmark { color: #eaf0ef; font: 600 22px/1 var(--body); letter-spacing: -.06em; }
.vn-logo--stage {
  position: relative;
  isolation: isolate;
  container-type: inline-size;
  width: var(--vn-stage-size, 160px);
  max-width: 100%;
  aspect-ratio: 1;
}
.vn-logo--stage::before {
  content: ""; position: absolute; inset: 8%; z-index: -1; border-radius: 50%;
  background: radial-gradient(ellipse, rgba(115, 177, 158, .22), rgba(60, 91, 91, .06) 50%, transparent 72%);
  filter: blur(12px);
}
.vn-logo-orbit { position: absolute; inset: 0; overflow: clip; }
.vn-logo-orbit::before, .vn-logo-orbit::after {
  content: ""; position: absolute; inset: 5%; border: 1px solid rgba(171, 202, 195, .1);
  border-radius: 50%; transform: rotate(-30deg) scaleY(.93);
}
.vn-logo-orbit::after { inset: 0; border-color: rgba(171, 202, 195, .055); transform: rotate(20deg) scaleY(.92); }
.vn-logo--stage::after, .vn-logo--stage .vn-logo-face { position: absolute; inset: 14%; border-radius: 9%; }
.vn-logo--stage::after {
  content: ""; z-index: -1; transform: rotate(-10deg) translate(-5%, -3%);
  background: linear-gradient(135deg, rgba(160, 213, 199, .07), rgba(16, 27, 31, .18));
  border: 1px solid rgba(192, 222, 216, .14); box-shadow: inset 0 1px 0 rgba(239, 255, 250, .06);
}
.vn-logo--stage .vn-logo-face {
  isolation: isolate; flex-direction: column; justify-content: center; gap: 4%;
}
.vn-logo--stage .vn-logo-face::before {
  content: ""; position: absolute; inset: 0; z-index: -1; border-radius: inherit; transform: rotate(4deg);
  background: linear-gradient(126deg, rgba(231, 255, 245, .08), transparent 28%, transparent 61%, rgba(231, 255, 245, .025)),
    radial-gradient(ellipse at 50% 50%, rgba(180, 226, 209, .11), transparent 72%), rgba(25, 38, 42, .55);
  border: 1px solid rgba(203, 237, 223, .26);
  backdrop-filter: blur(20px);
  box-shadow: 0 12px 34px rgba(1, 10, 14, .45), inset 0 1px 0 rgba(231, 255, 246, .2), inset 0 -1px 0 rgba(137, 175, 166, .07);
}
.vn-logo--stage svg { height: 54%; filter: drop-shadow(0 4px 12px rgba(205, 250, 232, .13)); }
.vn-logo--stage .vn-wordmark { font-size: 10cqi; }
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .vn-logo--stage .vn-logo-face::before { transition: transform .55s var(--vn-ease); }
  .vn-logo--stage:hover .vn-logo-face::before { transform: perspective(600px) rotateY(-5deg) rotate(3deg); }
}
</style>
