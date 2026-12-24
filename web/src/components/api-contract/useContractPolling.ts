import { useCallback, useEffect, useRef, useState } from "react";
import { BuilderRequestError, builderGet, getSessionContract } from "../../api";
import type { BuilderModule, SessionContract } from "../../types";

/** Lo que la sección pinta: el contrato de la sesión y, si publicó módulo, el módulo del builder. */
export interface ContractSnapshot {
  session: string;
  contract: SessionContract | null;
  module: BuilderModule | null;
  /** El builder no respondió al leer el módulo (o la ruta del contrato falló). */
  error: string | null;
  hint?: string;
}

export interface ContractDeps {
  getSessionContract: (session: string) => Promise<SessionContract | null>;
  builderGet: <T>(path: string) => Promise<T>;
}

const defaultDeps: ContractDeps = { getSessionContract, builderGet };

export async function loadContractSnapshot(session: string, deps: ContractDeps = defaultDeps): Promise<ContractSnapshot> {
  const contract = await deps.getSessionContract(session);
  if (!contract) return { session, contract: null, module: null, error: "No se pudo leer el contrato de la sesión" };
  if (contract.kind !== "module") return { session, contract, module: null, error: null };
  if (contract.builder.state === "failed") {
    return { session, contract, module: null, error: contract.builder.error ?? "El builder no arrancó", ...(contract.builder.hint ? { hint: contract.builder.hint } : {}) };
  }
  try {
    const module = await deps.builderGet<BuilderModule>(`api/modules/${encodeURIComponent(contract.module)}`);
    return { session, contract, module, error: null };
  } catch (failure) {
    const hint = failure instanceof BuilderRequestError ? failure.hint ?? contract.builder.hint : contract.builder.hint;
    return { session, contract, module: null, error: (failure as Error).message, ...(hint ? { hint } : {}) };
  }
}

/**
 * Une el resultado de un poll con lo último bueno: un poll fallido (contrato null o módulo sin leer)
 * no tira la vista. Conserva el contrato y el módulo anteriores de la misma sesión y deja `error`
 * para el aviso «No se pudo actualizar; mostrando lo último».
 */
export function mergeSnapshot(prev: ContractSnapshot | null, next: ContractSnapshot): ContractSnapshot {
  if (!next.error || !prev || prev.session !== next.session) return next;
  const contract = next.contract ?? prev.contract;
  const sameModule = contract?.kind === "module" && prev.contract?.kind === "module" && prev.contract.module === contract.module;
  const module = next.module ?? (sameModule ? prev.module : null);
  return { ...next, contract, module };
}

export interface PollTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: PollTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Poll en cadena (la siguiente carga se programa al terminar la anterior: nunca se solapan).
 * Sólo corre mientras es visible; al volverse visible carga de inmediato.
 */
export function createContractPoller<T>({ load, onResult, intervalMs, timers = realTimers }: {
  load: () => Promise<T>;
  onResult: (result: T) => void;
  intervalMs: number;
  timers?: PollTimers;
}) {
  let visible = false;
  let stopped = false;
  let timer: unknown = null;
  let inFlight = false;
  /** Un `refresh()` pedido durante una carga: se hace una carga más al terminar, no se pierde. */
  let again = false;

  const cancel = () => {
    if (timer !== null) timers.clear(timer);
    timer = null;
  };
  const run = async () => {
    if (stopped) return;
    if (inFlight) { again = true; return; }
    inFlight = true;
    cancel();
    try {
      const result = await load();
      if (!stopped) onResult(result);
    } catch {
      /* la siguiente vuelta reintenta */
    } finally {
      inFlight = false;
    }
    if (again && !stopped) { again = false; return run(); }
    if (!stopped && visible && timer === null) timer = timers.set(() => { timer = null; void run(); }, intervalMs);
  };

  return {
    setVisible(next: boolean) {
      if (next === visible) return;
      visible = next;
      if (visible) void run();
      else cancel();
    },
    refresh: run,
    stop() {
      stopped = true;
      cancel();
    },
  };
}

/** Visibilidad de la ventana (pestaña oculta o app minimizada = no se consulta al builder). */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/**
 * Contrato y módulo de la sesión cada `intervalMs` mientras `visible`. Al cambiar de sesión se
 * descarta lo de la anterior (el snapshot lleva su sesión).
 */
export function useContractPolling(session: string, { intervalMs = 3000, visible, initial, onSnapshot }: {
  intervalMs?: number;
  visible: boolean;
  initial?: ContractSnapshot;
  onSnapshot?: (snapshot: ContractSnapshot) => void;
}) {
  const [snapshot, setSnapshot] = useState<ContractSnapshot | null>(initial ?? null);
  const poller = useRef<ReturnType<typeof createContractPoller<ContractSnapshot>> | null>(null);
  const report = useRef(onSnapshot);
  report.current = onSnapshot;

  useEffect(() => {
    const current = createContractPoller({
      load: () => loadContractSnapshot(session),
      onResult: (next) => { setSnapshot((prev) => mergeSnapshot(prev, next)); report.current?.(next); },
      intervalMs,
    });
    poller.current = current;
    return () => { current.stop(); poller.current = null; };
  }, [session, intervalMs]);

  useEffect(() => { poller.current?.setVisible(visible); }, [visible, session, intervalMs]);

  const refresh = useCallback(async () => { await poller.current?.refresh(); }, []);
  return { snapshot: snapshot?.session === session ? snapshot : null, refresh };
}
