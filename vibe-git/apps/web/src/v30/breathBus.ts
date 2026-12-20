/** One animation clock for the ambient background and all visible logos. */
export type AmbientTone = "calm" | "thinking" | "attention";

export interface BreathFrame {
  t: number;
  breath: number; // 0..1 asymmetric biological inhale/exhale
  nx: number; // -1..1 smooth pointer X
  ny: number; // -1..1 smooth pointer Y
  earTwitch: number;
  typing: number; // 0..1, eased glance towards the composer
  eyeScaleY: number; // 0.09..1 micro-blink scale
  busy: boolean;
  tone: AmbientTone;
}

type Listener = (frame: BreathFrame) => void;
type VaporListener = (x: number, y: number) => void;

const PERIOD = 9.2; // ~4.0s gentle inhale, ~5.2s slow exhale
const listeners = new Set<Listener>();
const vaporListeners = new Set<VaporListener>();

let raf = 0;
let startTime = 0;
let lastFrame = -1;
let reducedMotion = false;
let covered = false;
let finePointer = false;
let mediaMotion: MediaQueryList | undefined;
let mediaPointer: MediaQueryList | undefined;
let initialized = false;

let targetNx = 0;
let targetNy = 0;
let curNx = 0;
let curNy = 0;
let earTwitchStart = -10;
let blinkStart = -10;
let nextBlinkAt = 3.8;
let doubleBlinkPending = false;
let typingUntil = 0;
let typing = 0;
let thinkingFlag = false;
let currentTone: AmbientTone = "calm";

function nowSec(): number {
  return (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001 - startTime;
}

function biologicalBreath(t: number) {
  const p = ((t % PERIOD) + PERIOD) % PERIOD / PERIOD;
  if (p < 0.43) {
    const u = p / 0.43;
    return 0.5 - 0.5 * Math.cos(u * Math.PI);
  }
  const u = (p - 0.43) / 0.57;
  return 0.5 + 0.5 * Math.cos(u * Math.PI);
}

function buildStaticFrame(): BreathFrame {
  return {
    t: 0,
    breath: 0.45,
    nx: 0,
    ny: 0,
    earTwitch: 0,
    typing: 0,
    eyeScaleY: 1,
    busy: false,
    tone: currentTone
  };
}

function emit(frame: BreathFrame) {
  for (const fn of listeners) fn(frame);
}

function onPointerMove(e: PointerEvent) {
  if (!finePointer || reducedMotion || covered || e.pointerType !== "mouse") return;
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  targetNx = Math.max(-1, Math.min(1, (e.clientX / w) * 2 - 1));
  targetNy = Math.max(-1, Math.min(1, (e.clientY / h) * 2 - 1));
  for (const fn of vaporListeners) fn(e.clientX, e.clientY);
}

function onPointerLeave() {
  targetNx = 0;
  targetNy = 0;
}

function syncCaps() {
  reducedMotion = mediaMotion?.matches ?? false;
  finePointer = mediaPointer?.matches ?? false;
  if (!finePointer || reducedMotion || document.hidden || covered) {
    onPointerLeave();
    curNx = curNy = 0;
  }
  if (reducedMotion || document.hidden || covered) {
    typingUntil = typing = 0;
    stopLoop();
    if (!document.hidden && !covered) emit(buildStaticFrame());
  } else if (listeners.size > 0) {
    startLoop();
  }
}

function ensureInit() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  startTime = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
  blinkStart = earTwitchStart = -10;
  nextBlinkAt = 3.8;
  typingUntil = typing = 0;
  if (typeof window.matchMedia === "function") {
    mediaMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    mediaPointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    mediaMotion.addEventListener("change", syncCaps);
    mediaPointer.addEventListener("change", syncCaps);
  }
  reducedMotion = mediaMotion?.matches ?? false;
  finePointer = mediaPointer?.matches ?? false;
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerleave", onPointerLeave, { passive: true });
  document.addEventListener("visibilitychange", syncCaps);
}

function releaseIfIdle() {
  if (listeners.size || vaporListeners.size || !initialized) return;
  stopLoop();
  window.removeEventListener("pointermove", onPointerMove);
  document.removeEventListener("pointerleave", onPointerLeave);
  document.removeEventListener("visibilitychange", syncCaps);
  mediaMotion?.removeEventListener("change", syncCaps);
  mediaPointer?.removeEventListener("change", syncCaps);
  targetNx = targetNy = curNx = curNy = 0;
  initialized = false;
}

function step() {
  raf = 0;
  if (listeners.size === 0 || reducedMotion || (typeof document !== "undefined" && document.hidden)) return;
  const t = nowSec();
  const elapsed = t - lastFrame;
  const typingTarget = Number(t < typingUntil);
  const active = t >= nextBlinkAt || t - blinkStart < .4 || t - earTwitchStart < .5 || Math.abs(typingTarget - typing) > .01 ||
    Math.abs(targetNx - curNx) + Math.abs(targetNy - curNy) > .01;
  if (elapsed < 1 / (active ? 60 : 30) - .001) { startLoop(); return; }
  lastFrame = t;
  const follow = 1 - Math.exp(-Math.min(elapsed, .1) * 8);
  curNx += (targetNx - curNx) * follow;
  curNy += (targetNy - curNy) * follow;
  typing += (typingTarget - typing) * follow;

  if (t >= nextBlinkAt) {
    blinkStart = t;
    doubleBlinkPending = Math.random() < 0.26;
    nextBlinkAt = t + 5.6 + Math.random() * 5.4;
  }
  const ba = t - blinkStart;
  let eyeScaleY = 1;
  if (ba >= 0 && ba < 0.145) {
    eyeScaleY = 1 - Math.sin((ba / 0.145) * Math.PI) * 0.91;
  } else if (doubleBlinkPending && ba >= 0.22 && ba < 0.355) {
    eyeScaleY = 1 - Math.sin(((ba - 0.22) / 0.135) * Math.PI) * 0.88;
  } else if (ba >= 0.36) {
    doubleBlinkPending = false;
  }

  const ea = t - earTwitchStart;
  // A quick flick and one smaller rebound. The resting path stays identical to the favicon.
  const earTwitch = ea >= 0 && ea < .46 ? Math.sin(ea * Math.PI * 2 / .46) * Math.exp(-ea * 5.6) * 1.7 : 0;

  emit({
    t,
    breath: biologicalBreath(t),
    nx: curNx,
    ny: curNy,
    earTwitch,
    typing,
    eyeScaleY,
    busy: thinkingFlag || t < typingUntil,
    tone: currentTone
  });

  if (listeners.size) startLoop();
}

function startLoop() {
  if (raf || reducedMotion || covered || typeof requestAnimationFrame !== "function") return;
  if (typeof document !== "undefined" && document.hidden) return;
  raf = requestAnimationFrame(step);
}

function stopLoop() {
  lastFrame = -1;
  if (raf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

export function subscribeBreath(fn: Listener): () => void {
  ensureInit();
  listeners.add(fn);
  if (reducedMotion) fn(buildStaticFrame());
  else startLoop();
  return () => {
    listeners.delete(fn);
    releaseIfIdle();
  };
}

export function subscribeVapor(fn: VaporListener): () => void {
  ensureInit();
  vaporListeners.add(fn);
  return () => {
    vaporListeners.delete(fn);
    releaseIfIdle();
  };
}

export function pulseEarTwitch() {
  if (!listeners.size || reducedMotion) return;
  earTwitchStart = nowSec();
}

export function pulseBlink() {
  if (!listeners.size || reducedMotion) return;
  const t = nowSec();
  blinkStart = t;
  doubleBlinkPending = false;
  nextBlinkAt = t + 5.6 + Math.random() * 5.4;
}

export function notifyTyping() {
  if (!listeners.size || reducedMotion) return;
  const t = nowSec();
  if (t > typingUntil) earTwitchStart = t;
  typingUntil = t + 1.15;
}

export function setAmbientState(tone: AmbientTone, thinking: boolean, modalOpen = false) {
  currentTone = tone;
  thinkingFlag = thinking;
  if (covered !== modalOpen) {
    covered = modalOpen;
    if (initialized) syncCaps();
  } else if (reducedMotion && !covered && listeners.size) emit(buildStaticFrame());
}

/** Exact docs/assets/vibe-git-logo-vector.svg silhouette with independent right-ear micro-twitch. */
export function buildCatSilhouettePath(tw: number): string {
  const x1 = (410 + 13 * tw).toFixed(1);
  const y1 = (74 + 12 * tw).toFixed(1);
  const cx = (422 + 14 * tw).toFixed(1);
  const cy = (66 + 13 * tw).toFixed(1);
  const x2 = (422 + 11 * tw).toFixed(1);
  const y2 = (80 + 13 * tw).toFixed(1);
  return `M138 204 138 80Q138 66 150 74L204 120Q280 90 356 120L${x1} ${y1}Q${cx} ${cy} ${x2} ${y2}L422 204Q450 238 450 287C450 382 374 442 280 442S110 382 110 287Q110 238 138 204ZM156 286C156 356 211 398 280 398S404 356 404 286C404 220 355 185 280 191 205 185 156 220 156 286Z`;
}
