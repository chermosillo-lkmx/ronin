import { useEffect, useState } from "react";

/** Tema visual de la app de escritorio. "nocturne" es el de siempre; "eva" es el tema opcional
 *  inspirado en EVA-UI (https://www.ff.bio/ui/evangelion, MIT). Vive en theme-eva.css. */
export type RoninTheme = "nocturne" | "eva";

export const THEME_STORAGE_KEY = "ronin-theme";
const THEME_ATTRIBUTE = "data-ronin-theme";
const THEME_EVENT = "ronin-theme-change";

type ThemeStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
type ThemeRoot = { setAttribute(key: string, value: string): void; removeAttribute(key: string): void };

export function readRoninTheme(storage: ThemeStorage | undefined = globalThis.localStorage): RoninTheme {
  try {
    return storage?.getItem(THEME_STORAGE_KEY) === "eva" ? "eva" : "nocturne";
  } catch {
    return "nocturne";
  }
}

export function writeRoninTheme(storage: ThemeStorage | undefined, theme: RoninTheme): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Sin almacenamiento el tema sólo dura la sesión; no es motivo para romper la app.
  }
}

/** Sin atributo = Nocturne: apagar EVA deja el documento exactamente como antes del tema. */
export function applyRoninTheme(root: ThemeRoot, theme: RoninTheme): void {
  if (theme === "eva") root.setAttribute(THEME_ATTRIBUTE, "eva");
  else root.removeAttribute(THEME_ATTRIBUTE);
}

/** xterm no lee CSS: su paleta se pasa por JS y hay que cambiarla a mano con el tema. */
export function terminalThemeFor(theme: RoninTheme) {
  if (theme === "eva") {
    return {
      background: "#060405",
      foreground: "#f4e8dc",
      cursor: "#f08724",
      cursorAccent: "#060405",
      selectionBackground: "rgba(240, 135, 36, 0.38)",
      black: "#12090a", brightBlack: "#6b5a4d",
      red: "#e31c18", brightRed: "#ff4a3d",
      green: "#5ee39b", brightGreen: "#8ff2bb",
      yellow: "#f08724", brightYellow: "#ffb066",
      blue: "#4c96ff", brightBlue: "#7cc0ff",
      magenta: "#c86bd8", brightMagenta: "#e29aee",
      cyan: "#3fd6c8", brightCyan: "#7fece2",
      white: "#d8cbbd", brightWhite: "#fff6ec",
    };
  }
  return { background: "#0d1117", foreground: "#d7dee8", cursor: "#7ee787" };
}

/** Aplica el tema guardado antes del primer render, para que no parpadee Nocturne al abrir. */
export function bootRoninTheme(): void {
  if (typeof document !== "undefined") applyRoninTheme(document.documentElement, readRoninTheme());
}

export function setRoninTheme(theme: RoninTheme): void {
  writeRoninTheme(globalThis.localStorage, theme);
  if (typeof document !== "undefined") applyRoninTheme(document.documentElement, theme);
  globalThis.dispatchEvent?.(new CustomEvent<RoninTheme>(THEME_EVENT, { detail: theme }));
}

/** Tema actual + setter; todos los que lo usan se enteran del cambio (Ajustes, terminales). */
export function useRoninTheme(): [RoninTheme, (theme: RoninTheme) => void] {
  const [theme, setTheme] = useState<RoninTheme>(() => readRoninTheme());
  useEffect(() => {
    const onChange = (event: Event) => setTheme((event as CustomEvent<RoninTheme>).detail);
    globalThis.addEventListener(THEME_EVENT, onChange);
    return () => globalThis.removeEventListener(THEME_EVENT, onChange);
  }, []);
  return [theme, setRoninTheme];
}
