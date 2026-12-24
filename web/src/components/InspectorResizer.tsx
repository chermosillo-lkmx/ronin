import type { KeyboardEvent, PointerEvent } from "react";
import { useRef } from "react";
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

export function InspectorResizer({ width, onChange, onReset }: { width: number; onChange: (width: number) => void; onReset: () => void }) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const max = Math.round(inspectorMaxWidth(windowWidth(), INSPECTOR_RESERVED));
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = widthForKey(event.key, width, windowWidth());
    if (next === null) return;
    event.preventDefault();
    onChange(next);
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { x: event.clientX, width };
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    onChange(widthForDrag(drag.current.width, drag.current.x, event.clientX, windowWidth()));
  }
  function endDrag(event: PointerEvent<HTMLDivElement>) {
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }
  return <div className="ronin-inspector-resizer" role="separator" aria-orientation="vertical" aria-label="Ancho del inspector"
    aria-valuenow={width} aria-valuemin={INSPECTOR_MIN_WIDTH} aria-valuemax={max} tabIndex={0}
    onKeyDown={onKeyDown} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
    onDoubleClick={onReset} />;
}
