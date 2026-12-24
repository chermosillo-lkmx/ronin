import { useEffect, useSyncExternalStore } from "react";
import type { SessionFlow } from "../../types";
import { hasApiDesignStage, pendingForCesar } from "./contract-model";
import { loadContractSnapshot, useDocumentVisible, type ContractDeps } from "./useContractPolling";

/**
 * Pendientes de César por sesión (endpoints y tablas en `in_review`), para el badge de la etapa
 * «Definir API» y el de la sesión en la lista. Lo alimentan el poll de la sección (cada 3 s, la
 * sesión abierta) y un poll lento de la lista (las demás sesiones con «Definir API»).
 */
function createPendingStore() {
  const counts = new Map<string, number>();
  const listeners = new Set<() => void>();
  return {
    get: (session: string) => counts.get(session) ?? 0,
    set(session: string, count: number) {
      if ((counts.get(session) ?? 0) === count) return;
      if (count > 0) counts.set(session, count);
      else counts.delete(session);
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const contractPending = createPendingStore();

export function useContractPending(session: string): number {
  return useSyncExternalStore(contractPending.subscribe, () => contractPending.get(session), () => contractPending.get(session));
}

export function pendingBadgeText(count: number): string {
  return `${count} ${count === 1 ? "pendiente" : "pendientes"} de César en el contrato`;
}

/** Una vuelta del poll de la lista: sólo sesiones con «Definir API»; una sesión que falla queda como estaba. */
export async function pollPendingOnce(sessions: ReadonlyArray<{ name: string; flow?: SessionFlow }>, deps?: ContractDeps): Promise<void> {
  for (const session of sessions) {
    if (!hasApiDesignStage(session.flow)) continue;
    try {
      const snapshot = await loadContractSnapshot(session.name, deps);
      if (snapshot.error) continue;
      contractPending.set(session.name, pendingForCesar(snapshot.module));
    } catch {
      /* el builder o la sesión no respondieron: el badge se queda como estaba */
    }
  }
}

export const LIST_POLL_MS = 15_000;

/** Poll lento para el badge de la lista; sólo con la ventana visible. */
export function useContractPendingPoll(sessions: ReadonlyArray<{ name: string; flow?: SessionFlow }>): void {
  const visible = useDocumentVisible();
  const watched = sessions.filter((s) => hasApiDesignStage(s.flow)).map((s) => s.name).join("\n");
  useEffect(() => {
    if (!visible || !watched) return;
    const names = new Set(watched.split("\n"));
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const loop = async () => {
      await pollPendingOnce(sessions.filter((s) => names.has(s.name)));
      if (!cancelled) timer = setTimeout(() => void loop(), LIST_POLL_MS);
    };
    void loop();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
    // `sessions` cambia de identidad en cada inventario; lo que importa es qué sesiones se vigilan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, watched]);
}
