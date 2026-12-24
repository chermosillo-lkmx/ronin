import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Teclado de los diálogos modales (`aria-modal`): Escape cierra, Tab/Shift+Tab dan la vuelta dentro
 * del diálogo y, al cerrarse, el foco vuelve al botón que lo abrió. Sin estilos: sólo foco.
 */

export interface FocusTarget {
  focus(): void;
}

export interface DialogKey {
  key: string;
  shiftKey: boolean;
  preventDefault(): void;
}

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled]):not([type=\"hidden\"])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex=\"-1\"])",
].join(",");

/** Elementos enfocables del diálogo, en orden de documento. */
export function focusableIn(root: ParentNode | null): HTMLElement[] {
  return root ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)] : [];
}

/**
 * Decide qué hace una tecla dentro del diálogo. Pura: recibe los enfocables y el elemento activo.
 * Escape → `onClose`. Tab en el último (o fuera) → primero; Shift+Tab en el primero (o fuera) → último.
 */
export function dialogKeyDown(event: DialogKey, items: readonly FocusTarget[], active: unknown, onClose: () => void): void {
  if (event.key === "Escape") {
    event.preventDefault();
    onClose();
    return;
  }
  if (event.key !== "Tab" || items.length === 0) return;
  const index = items.indexOf(active as FocusTarget);
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault();
      items[items.length - 1]!.focus();
    }
    return;
  }
  if (index === -1 || index === items.length - 1) {
    event.preventDefault();
    items[0]!.focus();
  }
}

/** Guarda el elemento que tenía el foco al abrir; la función devuelta se lo regresa al cerrar. */
export function captureTrigger(active: unknown): () => void {
  const trigger = active && typeof (active as FocusTarget).focus === "function" ? active as FocusTarget & { isConnected?: boolean } : null;
  return () => {
    if (trigger && trigger.isConnected !== false) trigger.focus();
  };
}

/**
 * Hook para un diálogo modal: devuelve el `ref` del contenedor y su `onKeyDown`. Al montar captura
 * el disparador; al desmontar le devuelve el foco.
 */
export function useDialogFocus<T extends HTMLElement>(onClose: () => void) {
  const ref = useRef<T>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Se captura al renderizar: `autoFocus` mueve el foco al diálogo antes de que corra cualquier efecto.
  const [restore] = useState(() => captureTrigger(typeof document === "undefined" ? null : document.activeElement));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode desmonta y remonta en dev: sólo se devuelve el foco si el diálogo de verdad se fue.
      queueMicrotask(() => { if (!mounted.current) restore(); });
    };
  }, [restore]);
  const onKeyDown = (event: ReactKeyboardEvent<T>) =>
    dialogKeyDown(event, focusableIn(ref.current), document.activeElement, () => close.current());
  return { ref, onKeyDown };
}
