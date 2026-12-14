/**
 * Shared ultra-lightweight biological breath & cat-soul coordinator.
 * Keeps the ambient mist background and all BrandLogo instances in exact phase lock
 * with a single requestAnimationFrame loop, pausing completely when hidden or under reduced motion.
 */
export type AmbientTone = "calm" | "thinking" | "attention";

export interface BreathFrame {
  t: number;
  breath: number; // 0..1 asymmetric biological inhale/exhale
  inhaling: boolean;
  nx: number; // -1..1 smooth pointer X
  ny: number; // -1..1 smooth pointer Y
  earTwitch: number; // 0..1 right-ear flick amount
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
let reducedMotion = false;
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
let thinkingFlag = false;
let currentTone: AmbientTone = "calm";

function nowSec(): number {
  return (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001 - startTime;
}

function biologicalBreath(t: number): { val: number; inhaling: boolean } {
  const p = ((t % PERIOD) + PERIOD) % PERIOD / PERIOD;
  if (p < 0.43) {
    const u = p / 0.43;
    return { val: 0.5 - 0.5 * Math.cos(u * Math.PI), inhaling: true };
  }
  const u = (p - 0.43) / 0.57;
  return { val: 0.5 + 0.5 * Math.cos(u * Math.PI), inhaling: false };
}

function buildStaticFrame(): BreathFrame {
  return {
    t: 0,
    breath: 0.45,
    inhaling: true,
    nx: 0,
    ny: 0,
    earTwitch: 0,
    eyeScaleY: 1,
    busy: false,
    tone: currentTone
  };
}

function emit(frame: BreathFrame) {
  for (const fn of listeners) fn(frame);
}

function onPointerMove(e: PointerEvent) {
  if (!finePointer || reducedMotion || e.pointerType !== "mouse") return;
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
  if (reducedMotion || (typeof document !== "undefined" && document.hidden)) {
    stopLoop();
    emit(buildStaticFrame());
  } else if (listeners.size > 0) {
    startLoop();
  }
}

function ensureInit() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  startTime = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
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

function step() {
  raf = 0;
  if (listeners.size === 0 || reducedMotion || (typeof document !== "undefined" && document.hidden)) return;
  const t = nowSec();
  const br = biologicalBreath(t);

  curNx += (targetNx - curNx) * 0.08;
  curNy += (targetNy - curNy) * 0.08;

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
  const earTwitch =
    ea >= 0 && ea < 0.24 ? Math.sin((ea / 0.24) * Math.PI) * Math.pow(1 - (ea / 0.24) * 0.35, 1.2) : 0;

  emit({
    t,
    breath: br.val,
    inhaling: br.inhaling,
    nx: curNx,
    ny: curNy,
    earTwitch,
    eyeScaleY,
    busy: thinkingFlag || t < typingUntil,
    tone: currentTone
  });

  raf = requestAnimationFrame(step);
}

function startLoop() {
  if (raf || reducedMotion || typeof requestAnimationFrame !== "function") return;
  if (typeof document !== "undefined" && document.hidden) return;
  raf = requestAnimationFrame(step);
}

function stopLoop() {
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
    if (listeners.size === 0) stopLoop();
  };
}

export function subscribeVapor(fn: VaporListener): () => void {
  ensureInit();
  vaporListeners.add(fn);
  return () => {
    vaporListeners.delete(fn);
  };
}

export function pulseEarTwitch() {
  if (reducedMotion) return;
  ensureInit();
  earTwitchStart = nowSec();
}

export function pulseBlink() {
  if (reducedMotion) return;
  ensureInit();
  const t = nowSec();
  blinkStart = t;
  doubleBlinkPending = false;
  nextBlinkAt = t + 5.6 + Math.random() * 5.4;
}

export function notifyTyping() {
  if (reducedMotion) return;
  ensureInit();
  typingUntil = nowSec() + 1.35;
}

export function setAmbientState(tone: AmbientTone, thinking: boolean) {
  currentTone = tone;
  thinkingFlag = thinking;
  if (reducedMotion && listeners.size > 0) emit(buildStaticFrame());
}

/** Exact docs/assets/vibe-git-logo-vector.svg silhouette with independent right-ear micro-twitch. */
export function buildCatSilhouettePath(tw: number): string {
  const x1 = (410 + 6.5 * tw).toFixed(1);
  const y1 = (74 + 4.5 * tw).toFixed(1);
  const cx = (422 + 7.5 * tw).toFixed(1);
  const cy = (66 + 5.5 * tw).toFixed(1);
  const x2 = (422 + 5.5 * tw).toFixed(1);
  const y2 = (80 + 5.5 * tw).toFixed(1);
  return `M138 204 138 80Q138 66 150 74L204 120Q280 90 356 120L${x1} ${y1}Q${cx} ${cy} ${x2} ${y2}L422 204Q450 238 450 287C450 382 374 442 280 442S110 382 110 287Q110 238 138 204ZM156 286C156 356 211 398 280 398S404 356 404 286C404 220 355 185 280 191 205 185 156 220 156 286Z`;
}
