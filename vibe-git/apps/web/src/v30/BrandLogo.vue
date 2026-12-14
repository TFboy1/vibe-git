<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { buildCatSilhouettePath, pulseBlink, pulseEarTwitch, subscribeBreath, type BreathFrame } from "./breathBus";

const props = withDefaults(defineProps<{ variant?: "mark" | "lockup" | "stage" }>(), { variant: "mark" });
const cat = import.meta.env.BASE_URL + "favicon.svg#terminal-cat";

const isStage = computed(() => props.variant === "stage");
const silhouetteEl = ref<SVGPathElement>();
const faceExprEl = ref<SVGGElement>();
const eyesEl = ref<SVGGElement>();
const curLEl = ref<SVGPathElement>();
const curREl = ref<SVGPathElement>();
const haloEl = ref<HTMLElement>();

const restPath = buildCatSilhouettePath(0);
let lastTwitch = 0;
let unsub: (() => void) | undefined;

function onFrame(frame: BreathFrame) {
  // 1. Right-ear-only micro-twitch (body & left ear stay 100% rock-solid grounded)
  if (silhouetteEl.value && Math.abs(frame.earTwitch - lastTwitch) > 0.002) {
    silhouetteEl.value.setAttribute("d", buildCatSilhouettePath(frame.earTwitch));
    lastTwitch = frame.earTwitch;
  }

  // 2. Subtle inner gaze shift inside the static head (stage variant)
  if (isStage.value && faceExprEl.value) {
    const gx = (frame.nx * 8.5).toFixed(2);
    const gy = (frame.ny * 6.0).toFixed(2);
    faceExprEl.value.setAttribute("transform", `translate(${gx}, ${gy})`);
  }

  // 3. Natural randomized micro-blink on > < terminal eyes
  if (eyesEl.value) {
    eyesEl.value.style.transform = `scaleY(${frame.eyeScaleY.toFixed(3)})`;
  }

  // 4. Bottom terminal underscores `_ _` synced to room breath, or alternating when typing/thinking
  if (curLEl.value && curREl.value) {
    if (frame.busy) {
      const aL = (0.4 + 0.6 * (0.5 + 0.5 * Math.sin(frame.t * 7.2))).toFixed(2);
      const aR = (0.4 + 0.6 * (0.5 + 0.5 * Math.sin(frame.t * 7.2 + Math.PI))).toFixed(2);
      const col = frame.tone === "thinking" ? "#7be0ff" : "#a4e5d3";
      curLEl.value.style.opacity = aL;
      curREl.value.style.opacity = aR;
      curLEl.value.style.stroke = col;
      curREl.value.style.stroke = col;
    } else {
      const op = (0.45 + frame.breath * 0.55).toFixed(2);
      curLEl.value.style.opacity = op;
      curREl.value.style.opacity = op;
      curLEl.value.style.stroke = "#a4e5d3";
      curREl.value.style.stroke = "#a4e5d3";
    }
  }

  // 5. Soft breathing halo behind the stage Cat ("the lung of the room")
  if (haloEl.value) {
    haloEl.value.style.transform = `scale(${(0.86 + frame.breath * 0.22).toFixed(3)})`;
    haloEl.value.style.opacity = (0.22 + frame.breath * 0.34).toFixed(3);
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
      <svg class="vn-logo-svg" viewBox="92 56 376 404" aria-hidden="true" focusable="false">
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
  transform-origin: 280px 283px;
  will-change: transform;
}
.vn-wordmark {
  color: #eff6f4;
  font: 600 15px/1 var(--body);
  letter-spacing: -0.04em;
}

/* Stage variant: embedded directly in space (NO clunky box!), still bone + living soul */
.vn-logo--stage {
  position: relative;
  isolation: isolate;
  justify-content: center;
  width: var(--vn-stage-size, 136px);
  max-width: 100%;
  aspect-ratio: 1;
  cursor: pointer;
}
.vn-logo-halo {
  position: absolute;
  inset: -16%;
  z-index: 0;
  border-radius: 50%;
  pointer-events: none;
  background: radial-gradient(circle, rgba(164, 229, 211, 0.2), rgba(123, 224, 255, 0.05) 48%, transparent 72%);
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
  color: rgba(214, 234, 229, 0.42);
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
