import { computed, onBeforeUnmount, onMounted, ref, type Ref } from "vue";

export interface StagePointer {
  active: boolean;
  nx: number;
  ny: number;
}

/**
 * Tracks mouse coordinates on a surface container and updates CSS custom properties
 * (--px, --py, --nx, --ny, --pointer-active) at display refresh rate without Vue re-renders.
 * Also supports per-card local spotlight (--cx, --cy) via event delegation on [data-spotlight].
 */
export function usePointerLight(root: Ref<HTMLElement | undefined>) {
  const enabled = ref(false);
  const pointer = ref<StagePointer>({ active: false, nx: 0, ny: 0 });
  let media: MediaQueryList | undefined;
  let frame = 0;
  let lastEvent: PointerEvent | null = null;
  let activeCard: HTMLElement | null = null;

  function sync() {
    enabled.value = (media?.matches ?? false) && (typeof document === "undefined" || !document.hidden);
    if (!enabled.value) clear();
  }

  function clearCard() {
    if (activeCard) {
      activeCard.style.setProperty("--card-active", "0");
      activeCard = null;
    }
  }

  function clear() {
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    lastEvent = null;
    clearCard();
    const el = root.value;
    if (el) {
      el.style.setProperty("--pointer-active", "0");
      el.style.setProperty("--nx", "0");
      el.style.setProperty("--ny", "0");
    }
    pointer.value = { active: false, nx: 0, ny: 0 };
  }

  function flush() {
    frame = 0;
    const event = lastEvent;
    const el = root.value;
    if (!event || !el || !enabled.value) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const nx = Math.max(-1, Math.min(1, (x / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, (y / rect.height) * 2 - 1));
    el.style.setProperty("--px", `${x.toFixed(1)}px`);
    el.style.setProperty("--py", `${y.toFixed(1)}px`);
    el.style.setProperty("--nx", nx.toFixed(3));
    el.style.setProperty("--ny", ny.toFixed(3));
    el.style.setProperty("--pointer-active", "1");
    pointer.value = { active: true, nx, ny };

    const card = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-spotlight]");
    if (card !== activeCard) clearCard();
    if (card) {
      const cr = card.getBoundingClientRect();
      card.style.setProperty("--cx", `${(event.clientX - cr.left).toFixed(1)}px`);
      card.style.setProperty("--cy", `${(event.clientY - cr.top).toFixed(1)}px`);
      card.style.setProperty("--card-active", "1");
      activeCard = card;
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (!enabled.value || event.pointerType !== "mouse") return;
    lastEvent = event;
    if (!frame) frame = requestAnimationFrame(flush);
  }

  function onPointerLeave() {
    clear();
  }

  onMounted(() => {
    if (typeof window === "undefined") return;
    if (typeof window.matchMedia === "function") {
      media = window.matchMedia("(prefers-reduced-motion: no-preference) and (hover: hover) and (pointer: fine)");
      media.addEventListener("change", sync);
    }
    sync();
    document.addEventListener("visibilitychange", sync);
  });

  onBeforeUnmount(() => {
    clear();
    media?.removeEventListener("change", sync);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", sync);
  });

  return {
    enabled: computed(() => enabled.value),
    pointer,
    onPointerMove,
    onPointerLeave
  };
}
