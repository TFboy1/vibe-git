<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { subscribeBreath, subscribeVapor, type AmbientTone, type BreathFrame } from "./breathBus";

const canvas = ref<HTMLCanvasElement>();
let ctx: CanvasRenderingContext2D | null = null;
let width = 1280;
let height = 800;
let unsubBreath: (() => void) | undefined;
let unsubVapor: (() => void) | undefined;

interface Mote {
  x: number;
  y: number;
  r: number;
  phase: number;
  speed: number;
}
interface Vapor {
  x: number;
  y: number;
  a: number;
  r: number;
}

const motes: Mote[] = Array.from({ length: 13 }, (_, i) => ({
  x: 0.07 + ((i * 0.076) % 0.88),
  y: 0.1 + ((i * 0.29) % 0.8),
  r: 1.5 + (i % 3) * 1.15,
  phase: i * 0.72,
  speed: 0.0036 + (i % 4) * 0.0014
}));

const vapors: Vapor[] = [];
const toneRgb: Record<AmbientTone, { deep: [number, number, number]; mist: [number, number, number] }> = {
  calm: { deep: [28, 134, 116], mist: [134, 232, 206] },
  thinking: { deep: [32, 128, 178], mist: [118, 214, 248] },
  attention: { deep: [118, 108, 62], mist: [224, 204, 148] }
};
const curDeep: [number, number, number] = [28, 134, 116];
const curMist: [number, number, number] = [134, 232, 206];

let lastVaporAt = 0;
let lastFrame: BreathFrame | undefined;

function resize() {
  const el = canvas.value;
  if (!el || typeof window === "undefined") return;
  width = Math.max(1, window.innerWidth);
  height = Math.max(1, window.innerHeight);
  // The background is diffuse. Bound the fill cost even on a 4K screen.
  const scale = Math.min(window.devicePixelRatio || 1, 1, Math.sqrt(720000 / (width * height)));
  el.width = Math.max(1, Math.floor(width * scale));
  el.height = Math.max(1, Math.floor(height * scale));
  ctx = el.getContext("2d", { alpha: false });
  ctx?.setTransform(scale, 0, 0, scale, 0, 0);
  // Resizing clears the canvas. Reduced motion has no next animation frame.
  if (lastFrame) draw(lastFrame);
}

function draw(frame: BreathFrame) {
  if (!ctx) return;
  const elapsed = Math.max(0, Math.min(.1, frame.t - (lastFrame?.t ?? 0)));
  if (frame.t && elapsed > 0 && elapsed < 1 / 30 - .001) return;
  lastFrame = frame;
  if (!frame.t) vapors.length = 0;
  const target = toneRgb[frame.tone];
  const mix = frame.t ? 1 - Math.exp(-elapsed * 2.2) : 1;
  for (const i of [0, 1, 2] as const) {
    curDeep[i] += (target.deep[i] - curDeep[i]) * mix;
    curMist[i] += (target.mist[i] - curMist[i]) * mix;
  }
  const deepStr = `${Math.round(curDeep[0])},${Math.round(curDeep[1])},${Math.round(curDeep[2])}`;
  const mistStr = `${Math.round(curMist[0])},${Math.round(curMist[1])},${Math.round(curMist[2])}`;
  const b = frame.breath;

  // Deep matte obsidian ocean canvas
  ctx.fillStyle = "#060b0f";
  ctx.fillRect(0, 0, width, height);

  // Single wide breathing deep-teal mist tide (spans full viewport including behind sidebar!)
  const sidebarOffset = width >= 768 ? 118 : 0;
  const cx = width * 0.5 + sidebarOffset * 0.48 + frame.nx * 16;
  const cy = height * 0.44 - b * 18 + frame.ny * 10;
  const maxR = Math.hypot(width, height) * 0.68;

  const mainGlow = ctx.createRadialGradient(cx, cy, 12, cx, cy, maxR * (0.58 + b * 0.24));
  mainGlow.addColorStop(0, `rgba(${deepStr},${(0.115 + b * 0.105).toFixed(3)})`);
  mainGlow.addColorStop(0.48, `rgba(${deepStr},${(0.042 + b * 0.046).toFixed(3)})`);
  mainGlow.addColorStop(1, "rgba(6,11,15,0)");
  ctx.fillStyle = mainGlow;
  ctx.fillRect(0, 0, width, height);

  // Soft secondary upper-left mist so the frosted sidebar glass always breathes warmly too
  const railGlow = ctx.createRadialGradient(width * 0.12, height * 0.28 + b * 14, 0, width * 0.12, height * 0.3, maxR * 0.46);
  railGlow.addColorStop(0, `rgba(${deepStr},${(0.065 + b * 0.055).toFixed(3)})`);
  railGlow.addColorStop(1, "rgba(6,11,15,0)");
  ctx.fillStyle = railGlow;
  ctx.fillRect(0, 0, width, height);

  // Whisper-faint vapor trail following cursor across both sidebar and main canvas
  for (let i = vapors.length - 1; i >= 0; i--) {
    const v = vapors[i]!;
    v.a *= Math.exp(-elapsed * 3.6);
    v.r += elapsed * 32;
    if (v.a < 0.004) {
      vapors.splice(i, 1);
      continue;
    }
    const vg = ctx.createRadialGradient(v.x, v.y, 0, v.x, v.y, v.r);
    vg.addColorStop(0, `rgba(${mistStr},${v.a.toFixed(3)})`);
    vg.addColorStop(1, `rgba(${mistStr},0)`);
    ctx.fillStyle = vg;
    ctx.fillRect(v.x - v.r, v.y - v.r, v.r * 2, v.r * 2);
  }

  // 13 calm bokeh dust motes lifting gently on inhale and settling on exhale
  for (const m of motes) {
    m.y -= m.speed * elapsed * 3.5;
    if (m.y < -0.05) m.y = 1.05;
    const mx = m.x * width + Math.sin(frame.t * 0.34 + m.phase) * 11;
    const my = m.y * height - b * 5.5;
    const alpha = 0.055 + b * 0.08 + Math.sin(frame.t * 0.85 + m.phase) * 0.025;
    const rad = m.r * 3.4;
    const mg = ctx.createRadialGradient(mx, my, 0, mx, my, rad);
    mg.addColorStop(0, `rgba(${mistStr},${alpha.toFixed(3)})`);
    mg.addColorStop(1, `rgba(${mistStr},0)`);
    ctx.fillStyle = mg;
    ctx.beginPath();
    ctx.arc(mx, my, rad, 0, Math.PI * 2);
    ctx.fill();
  }
}

onMounted(() => {
  if (typeof window === "undefined") return;
  resize();
  window.addEventListener("resize", resize, { passive: true });
  unsubVapor = subscribeVapor((x, y) => {
    const now = performance.now();
    if (now - lastVaporAt < 42) return;
    lastVaporAt = now;
    vapors.push({ x, y, a: 0.055, r: 54 });
    if (vapors.length > 8) vapors.shift();
  });
  unsubBreath = subscribeBreath(draw);
});

onBeforeUnmount(() => {
  unsubBreath?.();
  unsubVapor?.();
  if (typeof window !== "undefined") window.removeEventListener("resize", resize);
});
</script>

<template>
  <div class="vn-ambient" aria-hidden="true">
    <canvas ref="canvas" class="vn-ambient-canvas"></canvas>
    <div class="vn-ambient-grain"></div>
  </div>
</template>

<style scoped>
.vn-ambient {
  position: fixed;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  overflow: hidden;
  background: #060b0f;
}
.vn-ambient-canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.vn-ambient-grain {
  position: absolute;
  inset: 0;
  opacity: 0.032;
  background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 160 160' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
}
</style>
