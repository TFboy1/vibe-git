import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";

/**
 * Tracks mouse coordinates on a surface container and updates CSS custom properties
 * (--px, --py, --pointer-active) at display refresh rate without Vue re-renders.
 * Also supports per-card local spotlight (--cx, --cy) via event delegation on [data-spotlight].
 */
export function usePointerLight(root: Ref<HTMLElement | undefined>) {
  let enabled = false;
  let media: MediaQueryList | undefined;
  let frame = 0;
  let lastEvent: PointerEvent | null = null;
  let activeCard: HTMLElement | null = null;

  function sync() {
    enabled = !!media?.matches && !document.hidden;
    if (!enabled) clear();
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
    root.value?.style.setProperty("--pointer-active", "0");
  }

  function flush() {
    frame = 0;
    const event = lastEvent;
    const el = root.value;
    if (!event || !el || !enabled) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const card = (event.target as Element | null)?.closest<HTMLElement>("[data-spotlight]");
    const cr = card?.getBoundingClientRect();
    el.style.setProperty("--px", `${x.toFixed(1)}px`);
    el.style.setProperty("--py", `${y.toFixed(1)}px`);
    el.style.setProperty("--pointer-active", "1");

    if (card !== activeCard) clearCard();
    if (card && cr) {
      card.style.setProperty("--cx", `${(event.clientX - cr.left).toFixed(1)}px`);
      card.style.setProperty("--cy", `${(event.clientY - cr.top).toFixed(1)}px`);
      card.style.setProperty("--card-active", "1");
      activeCard = card;
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (!enabled || event.pointerType !== "mouse") return;
    lastEvent = event;
    if (!frame) frame = requestAnimationFrame(flush);
  }

  watch(root, clear);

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

  return { onPointerMove, onPointerLeave: clear };
}
