import type { KeyboardEvent, PointerEvent } from "react";
import { useEffect, useRef } from "react";
import {
  INSPECTOR_KEY_STEP, INSPECTOR_MIN_WIDTH, INSPECTOR_RESERVED,
  clampInspectorWidth, inspectorMaxWidth,
} from "./useInspectorWidth";

const SSR_WINDOW_WIDTH = 1280;
const windowWidth = () => (typeof window === "undefined" ? SSR_WINDOW_WIDTH : window.innerWidth);

/** Tecla -> ancho nuevo (acotado) o null si la tecla no aplica. Izquierda ensancha. */
export function widthForKey(key: string, width: number, winWidth: number): number | null {
  const clamp = (value: number) => clampInspectorWidth(value, winWidth, INSPECTOR_RESERVED);
  if (key === "ArrowLeft") return clamp(width + INSPECTOR_KEY_STEP);
  if (key === "ArrowRight") return clamp(width - INSPECTOR_KEY_STEP);
  if (key === "Home") return INSPECTOR_MIN_WIDTH;
  if (key === "End") return inspectorMaxWidth(winWidth, INSPECTOR_RESERVED);
  return null;
}

/** Arrastre: mover el puntero a la izquierda (x menor) ensancha el inspector. */
export function widthForDrag(startWidth: number, startX: number, x: number, winWidth: number): number {
  return clampInspectorWidth(startWidth + (startX - x), winWidth, INSPECTOR_RESERVED);
}

export type DragState = { x: number; width: number; last: number };

/** Cierra el arrastre una sola vez: devuelve el ancho a persistir (o null si ya estaba cerrado). */
export function finishDrag(state: DragState | null): { state: null; commit: number | null } {
  return { state: null, commit: state ? state.last : null };
}

const RESIZING_ATTR = "data-resizing";

type Ref<T> = { current: T };

/**
 * Desmontar a media arrastre (cambio de vista, inspector oculto) no dispara pointerup: sin esto,
 * `.ronin-desktop` se quedaría con `data-resizing` (cursor y selección bloqueados).
 */
export function cleanupResizing(drag: Ref<DragState | null>, desktop: Ref<Pick<Element, "removeAttribute"> | null>): void {
  if (drag.current) desktop.current?.removeAttribute(RESIZING_ATTR);
  drag.current = null;
  desktop.current = null;
}

export function InspectorResizer({ width, onChange, onReset }: { width: number; onChange: (width: number, persist: boolean) => void; onReset: () => void }) {
  const drag = useRef<DragState | null>(null);
  const desktop = useRef<Element | null>(null);
  useEffect(() => () => cleanupResizing(drag, desktop), []);
  const max = Math.round(inspectorMaxWidth(windowWidth(), INSPECTOR_RESERVED));
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = widthForKey(event.key, width, windowWidth());
    if (next === null) return;
    event.preventDefault();
    onChange(next, true);
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    desktop.current = event.currentTarget.closest(".ronin-desktop");
    desktop.current?.setAttribute(RESIZING_ATTR, "");
    drag.current = { x: event.clientX, width, last: width };
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const next = widthForDrag(drag.current.width, drag.current.x, event.clientX, windowWidth());
    drag.current.last = next;
    onChange(next, false);
  }
  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const done = finishDrag(drag.current);
    drag.current = null;
    const el = event.currentTarget;
    el.closest(".ronin-desktop")?.removeAttribute(RESIZING_ATTR);
    desktop.current = null;
    if (el.hasPointerCapture?.(event.pointerId)) el.releasePointerCapture(event.pointerId);
    if (done.commit !== null) onChange(done.commit, true);
  }
  return <div className="ronin-inspector-resizer" role="separator" aria-orientation="vertical" aria-label="Ancho del inspector"
    aria-valuenow={width} aria-valuemin={INSPECTOR_MIN_WIDTH} aria-valuemax={max} tabIndex={0}
    onKeyDown={onKeyDown} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
    onLostPointerCapture={endDrag} onDoubleClick={onReset} />;
}
