import { useCallback, useEffect, useState } from "react";

export const INSPECTOR_STORAGE_KEY = "cowork-inspector-width";
export const INSPECTOR_DEFAULT_WIDTH = 320;
export const INSPECTOR_MIN_WIDTH = 280;
export const INSPECTOR_KEY_STEP = 16;
/** Riel (52) + lista de contexto (262): lo que el inspector no puede ocupar. */
export const INSPECTOR_RESERVED = 52 + 262;
const CENTER_MIN = 360;
const SSR_WINDOW_WIDTH = 1280;

export function inspectorMaxWidth(windowWidth: number, reserved: number): number {
  return Math.max(INSPECTOR_MIN_WIDTH, Math.min(0.7 * windowWidth, windowWidth - reserved - CENTER_MIN));
}

export function clampInspectorWidth(width: number, windowWidth: number, reserved: number): number {
  const safe = Number.isFinite(width) ? width : INSPECTOR_DEFAULT_WIDTH;
  return Math.round(Math.min(Math.max(safe, INSPECTOR_MIN_WIDTH), inspectorMaxWidth(windowWidth, reserved)));
}

export function parseStoredInspectorWidth(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === "") return INSPECTOR_DEFAULT_WIDTH;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : INSPECTOR_DEFAULT_WIDTH;
}

function readStored(): number {
  try {
    return parseStoredInspectorWidth(globalThis.localStorage?.getItem(INSPECTOR_STORAGE_KEY));
  } catch {
    return INSPECTOR_DEFAULT_WIDTH;
  }
}

export function persistInspectorWidth(width: number, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(INSPECTOR_STORAGE_KEY, String(width));
  } catch {
    // El ancho sigue funcionando aunque el almacenamiento no esté disponible.
  }
}

function currentWindowWidth(): number {
  return typeof window === "undefined" ? SSR_WINDOW_WIDTH : window.innerWidth;
}

export function useInspectorWidth() {
  const [preferred, setPreferred] = useState(readStored);
  const [windowWidth, setWindowWidth] = useState(currentWindowWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const width = clampInspectorWidth(preferred, windowWidth, INSPECTOR_RESERVED);
  const setWidth = useCallback((next: number, persist = true) => {
    const clamped = clampInspectorWidth(next, currentWindowWidth(), INSPECTOR_RESERVED);
    setPreferred(clamped);
    if (persist) persistInspectorWidth(clamped);
  }, []);
  const reset = useCallback(() => setWidth(INSPECTOR_DEFAULT_WIDTH, true), [setWidth]);
  return { width, setWidth, reset };
}
