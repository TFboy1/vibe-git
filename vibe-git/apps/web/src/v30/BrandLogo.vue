<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { buildCatSilhouettePath, pulseBlink, pulseEarTwitch, subscribeBreath, type BreathFrame } from "./breathBus";

const props = withDefaults(defineProps<{ variant?: "mark" | "lockup" | "stage" }>(), { variant: "mark" });
const cat = import.meta.env.BASE_URL + "favicon.svg#terminal-cat";

const isStage = computed(() => props.variant === "stage");
const headEl = ref<SVGSVGElement>();
const silhouetteEl = ref<SVGPathElement>();
const faceExprEl = ref<SVGGElement>();
const eyesEl = ref<SVGGElement>();
const curLEl = ref<SVGPathElement>();
const curREl = ref<SVGPathElement>();
const haloEl = ref<HTMLElement>();

const restPath = buildCatSilhouettePath(0);
let lastTwitch = 0;
let lastGaze = "";
let lastBlink = "";
let lastTone = "";
let unsub: (() => void) | undefined;

function onFrame(frame: BreathFrame) {
  if (silhouetteEl.value && frame.earTwitch !== lastTwitch) {
    silhouetteEl.value.setAttribute("d", buildCatSilhouettePath(frame.earTwitch));
    lastTwitch = frame.earTwitch;
  }

  // The lockup stays still. The large mark follows the pointer and attends to typing.
  if (isStage.value && faceExprEl.value && headEl.value) {
    const gx = (frame.nx * 11 * (1 - frame.typing)).toFixed(1);
    const gy = (frame.ny * 8 * (1 - frame.typing) + frame.typing * 13).toFixed(1);
    const gaze = `translate(${gx}, ${gy})`;
    if (gaze !== lastGaze) {
      faceExprEl.value.setAttribute("transform", gaze);
      lastGaze = gaze;
    }
    const tilt = frame.nx * 2.4 * (1 - frame.typing) - frame.earTwitch * 1.8;
    const lift = (0.45 - frame.breath) * 2.4 + frame.typing * 1.9;
    headEl.value.style.transform = `translateY(${lift.toFixed(2)}%) rotate(${tilt.toFixed(2)}deg)`;
  }

  const blink = frame.eyeScaleY.toFixed(3);
  if (eyesEl.value && blink !== lastBlink) {
    eyesEl.value.style.transform = `scaleY(${blink})`;
    lastBlink = blink;
  }

  // 4. Bottom terminal underscores `_ _` synced to room breath, or alternating when typing/thinking
  if (curLEl.value && curREl.value) {
    if (frame.busy) {
      const phase = 0.3 * Math.sin(frame.t * 7.2);
      curLEl.value.style.opacity = (0.7 + phase).toFixed(2);
      curREl.value.style.opacity = (0.7 - phase).toFixed(2);
    } else {
      const op = (0.45 + frame.breath * 0.55).toFixed(2);
      curLEl.value.style.opacity = op;
      curREl.value.style.opacity = op;
    }
    if (lastTone !== frame.tone) {
      lastTone = frame.tone;
      const color = frame.tone === "thinking" ? "var(--vn-ice)" : frame.tone === "attention" ? "var(--vn-warn)" : "";
      curLEl.value.style.stroke = curREl.value.style.stroke = color;
    }
  }

  if (haloEl.value) {
    haloEl.value.style.transform = `scale(${(0.75 + frame.breath * 0.16 + frame.typing * .09).toFixed(3)})`;
    haloEl.value.style.opacity = (0.26 + frame.breath * 0.34 + frame.typing * .18).toFixed(3);
  }
}

function onEnter() {
  pulseEarTwitch();
}
function onClick() {
  pulseEarTwitch();
  pulseBlink();
}

onMounted(() => {
  if (typeof window === "undefined") return;
  unsub = subscribeBreath(onFrame);
});

onBeforeUnmount(() => {
  unsub?.();
});
</script>

<template>
  <span
    class="vn-logo"
    :class="'vn-logo--' + variant"
    role="img"
    aria-label="vibe-git 猫头终端标志"
    @pointerenter="onEnter"
    @click="onClick"
  >
    <span v-if="variant === 'stage'" ref="haloEl" class="vn-logo-halo" aria-hidden="true"></span>
    <span class="vn-logo-content">
      <svg ref="headEl" class="vn-logo-svg" viewBox="92 56 376 404" aria-hidden="true" focusable="false">
        <use class="vn-logo-ref" :href="cat" />
        <g class="vn-cat-live">
          <path ref="silhouetteEl" class="vn-cat-body" fill-rule="evenodd" :d="restPath" />
          <g ref="faceExprEl">
            <g ref="eyesEl" class="vn-cat-eyes">
              <path class="vn-cat-stroke" d="m206 263 30 20-30 20m148-40-30 20 30 20" />
            </g>
            <path ref="curLEl" class="vn-cat-cursor" d="M247 310h15" />
            <path ref="curREl" class="vn-cat-cursor" d="M298 310h15" />
          </g>
        </g>
      </svg>
      <span v-if="variant !== 'mark'" class="vn-wordmark">vibe-git</span>
    </span>
  </span>
</template>

<style scoped>
.vn-logo,
.vn-logo-content {
  display: inline-flex;
  align-items: center;
}
.vn-logo {
  position: relative;
  flex: none;
  vertical-align: middle;
}
.vn-logo-content {
  position: relative;
  z-index: 1;
  gap: 8px;
}
.vn-logo-svg {
  display: block;
  width: auto;
  height: 22px;
  overflow: visible;
}
.vn-logo-ref {
  opacity: 0;
  pointer-events: none;
}
.vn-cat-body {
  fill: rgba(236, 247, 245, 0.92);
  transition: fill 220ms ease;
}
.vn-logo:hover .vn-cat-body {
  fill: #ffffff;
}
.vn-cat-stroke {
  fill: none;
  stroke: #f2f8f7;
  stroke-width: 12.5;
  stroke-linecap: square;
  stroke-linejoin: miter;
}
.vn-cat-cursor {
  fill: none;
  stroke: var(--vn-green, #a4e5d3);
  stroke-width: 12.5;
  stroke-linecap: square;
  transition: stroke 260ms ease;
}
.vn-cat-eyes {
  transform-box: fill-box;
  transform-origin: center;
  will-change: transform;
}
.vn-wordmark {
  color: #eff6f4;
  font: 600 15px/1 var(--body);
  letter-spacing: -0.04em;
}

.vn-logo--stage {
  position: relative;
  isolation: isolate;
  justify-content: center;
  width: var(--vn-stage-size, 136px);
  max-width: 100%;
  aspect-ratio: 1;
}
.vn-logo-halo {
  position: absolute;
  inset: 0;
  z-index: 0;
  border-radius: 50%;
  pointer-events: none;
  background: radial-gradient(circle, rgba(164, 229, 211, 0.26), rgba(123, 224, 255, 0.07) 50%, transparent 72%);
  will-change: transform, opacity;
}
.vn-logo--stage .vn-logo-content {
  width: 100%;
  height: 100%;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
}
.vn-logo--stage .vn-logo-svg {
  height: 68%;
  transform-origin: 50% 78%;
  will-change: transform;
  filter: drop-shadow(0 8px 26px rgba(164, 229, 211, 0.16));
  transition: filter 260ms ease;
}
.vn-logo--stage:hover .vn-logo-svg {
  filter: drop-shadow(0 10px 32px rgba(164, 229, 211, 0.28));
}
.vn-logo--stage .vn-wordmark {
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.02em;
  color: var(--vn-muted);
}

@media (prefers-reduced-motion: reduce) {
  .vn-logo-ref {
    opacity: 1;
  }
  .vn-cat-live {
    display: none;
  }
  .vn-logo-halo {
    opacity: 0.24 !important;
    transform: none !important;
  }
}
</style>
