import type { DeliveryEvent, GateEvent, LaunchEvent, PerfEvent } from "../perf/journal.js";
import {
  CANCELLED_REASON, CHANGED_REASON, DEFAULT_GATE_RETRIES, DIRTY_REASON, NO_REPOS_REASON, OVERRIDE_REASON,
  PROVISION_FAILED_REASON, TIMEOUT_REASON, UNREADABLE_HEADS_REASON,
} from "../verify-driver.js";

/**
 * Modelo de una corrida (una sesión de workflow) reconstruido del diario de performance, y su
 * veredicto. Puro: recibe eventos, devuelve datos. El reporte nunca miente: un gate agotado dice
 * bloqueado aunque la sesión siga abierta, un fallo corregido se ve como reintento, un override
 * se ve como intervención y lo que no se registró se queda sin registrar.
 */

export interface StageMeta { key: string; label: string; executor?: string; gate: boolean; maxRetries?: number; summary?: string }
export type AttemptResult = "pass" | "fail" | "technical" | "cached" | "override" | "no-gate";
export interface GateAttempt { result: AttemptResult; at: number; durationMs?: number; verdict?: string; reason?: string; by?: string }
/** `no-gate`: el gate no tenía qué revisar; no es un pase (aunque, como un pase, despeja un bloqueo). */
export type StageState = "passed" | "no-gate" | "failed" | "blocked" | "reached" | "not-reached";
export interface RunStage extends StageMeta {
  firstAt?: number;
  lastAt?: number;
  state: StageState;
  attempts: GateAttempt[];
  /** Corrida sin foto: etapa actual posterior a la más lejana alcanzada que el diario no menciona; quizá no existía. */
  uncertain?: true;
}
export type RunOutcome = "delivered" | "delivered-intervention" | "blocked" | "done-no-pr" | "running" | "closed-unfinished";
export interface Delivery { prs: string[]; summary?: string; at: number }
export interface RunSummary {
  session: string;
  repo: string;
  workflowId?: string;
  workflowName?: string;
  ticket?: string;
  startedAt: number;
  endedAt?: number;
  closed: boolean;
  outcome: RunOutcome;
  blockedAt?: string;
  blockedLabel?: string;
}
export interface RunDetail extends RunSummary { stages: RunStage[]; delivery?: Delivery; legacyStages: boolean }

// Alias de los eventos del diario (se conservan por los llamadores existentes).
export type RunGateEvent = GateEvent;
export type RunLaunchEvent = LaunchEvent;
export type { DeliveryEvent };
/** Lo que el modelo acepta: los eventos del diario. */
export type RunEvent = PerfEvent;

export const OUTCOME_LABEL: Record<RunOutcome, string> = {
  blocked: "Bloqueado en",
  "delivered-intervention": "Entregado con intervención humana",
  delivered: "Entregado",
  "done-no-pr": "Terminado sin PR registrado",
  running: "En curso",
  "closed-unfinished": "Cerrado sin terminar",
};

/** Causas que no son el código: re-ejecución técnica, no un ✗ de calidad. */
const TECHNICAL_REASONS: readonly string[] = [
  TIMEOUT_REASON, CANCELLED_REASON, CHANGED_REASON, DIRTY_REASON, UNREADABLE_HEADS_REASON, NO_REPOS_REASON, PROVISION_FAILED_REASON,
];
const CACHE_REASON = "caché";
const NO_GATE = "sin-gate";
const PASSING: readonly AttemptResult[] = ["pass", "cached", "override", "no-gate"];

/** Intento con el contador del driver: hace falta para saber si agotó los reintentos. */
interface Classified { attempt: GateAttempt; count: number }

function classify(g: RunGateEvent): Classified | null {
  const base = {
    at: g.override?.at ?? g.endedAt,
    ...(g.startedAt !== undefined ? { durationMs: g.endedAt - g.startedAt } : {}),
    ...(g.verdict !== undefined ? { verdict: g.verdict } : {}),
    ...(g.reason !== undefined ? { reason: g.reason } : {}),
  };
  const make = (result: AttemptResult, extra: Partial<GateAttempt> = {}): Classified => ({ attempt: { result, ...base, ...extra }, count: g.attempts });
  if (g.reason !== undefined && TECHNICAL_REASONS.includes(g.reason)) return make("technical");
  if (g.override || g.reason === OVERRIDE_REASON) return make("override", g.override ? { by: g.override.by } : {});
  if (g.reason === CACHE_REASON || (!g.ran && g.status === "passed")) return make("cached");
  if (g.reason === NO_GATE || g.status === NO_GATE) return make("no-gate");
  if (g.status === "passed") return make("pass");
  if (g.status === "failed" || (g.status === "pending" && g.attempts > 0)) return make("fail");
  return null; // pending sin intentos ni razón: el gate sólo se armó
}

/**
 * Bloqueo: el último fallo agotó los reintentos y nada pasó después. Recuperado: algo pasó después
 * de CUALQUIER agotamiento previo, aunque entre medias hubiera fallos con el contador reiniciado.
 */
function gateBlocking(items: Classified[], maxRetries: number): { blocked: boolean; recovered: boolean } {
  let exhausted = false;
  let everExhausted = false;
  let recovered = false;
  for (const { attempt, count } of items) {
    if (attempt.result === "fail") {
      exhausted = count >= maxRetries;
      everExhausted ||= exhausted;
    } else if (PASSING.includes(attempt.result)) {
      exhausted = false;
      if (everExhausted) recovered = true;
    }
  }
  return { blocked: exhausted, recovered };
}

/** Recorder re-emite `stage` con el mismo `at` (y gates idénticos): cuentan una vez. */
function dedupe<T>(items: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Etapas sin foto en el `launch`: las del workflow actual que aparecen en el diario, más las
 * posteriores a la más lejana que apareció (no se alcanzaron). Las intermedias que no aparecen
 * quizá no existían entonces: se omiten; las posteriores que el diario no menciona van marcadas
 * `uncertain`. Claves del diario ajenas a `current` van al final.
 */
function legacyStages(journalKeys: string[], gateKeys: Set<string>, current: StageMeta[] | null | undefined): (StageMeta & { uncertain?: true })[] {
  const present = new Set(journalKeys);
  const cur = current ?? [];
  const furthest = cur.reduce((max, s, i) => (present.has(s.key) ? i : max), -1);
  const known = cur
    .filter((s, i) => present.has(s.key) || (furthest >= 0 && i > furthest))
    .map((s) => (present.has(s.key) ? s : { ...s, uncertain: true as const }));
  const knownKeys = new Set(cur.map((s) => s.key));
  const extra = journalKeys.filter((k) => !knownKeys.has(k)).map((k) => ({ key: k, label: k, gate: gateKeys.has(k) }));
  return [...known, ...extra];
}

export function buildRun(events: RunEvent[], session: string, current?: StageMeta[] | null, extraDelivery?: Delivery | null): RunDetail | null {
  return buildRunOf(events.filter((e) => "session" in e && e.session === session), session, current, extraDelivery);
}

/** `buildRun` sobre los eventos de la sesión ya separados. */
function buildRunOf(mine: RunEvent[], session: string, current?: StageMeta[] | null, extraDelivery?: Delivery | null): RunDetail | null {
  const launch = mine.filter((e): e is RunLaunchEvent => e.type === "launch").at(-1);
  if (!launch) return null;

  const stageEvs = dedupe(
    mine.filter((e) => e.type === "stage"),
    (e) => `${e.stage}\u0000${e.at}`,
  ).sort((a, b) => a.at - b.at);
  const gateEvs = dedupe(
    mine.filter((e): e is RunGateEvent => e.type === "gate"),
    (e) => `${e.stage}\u0000${e.status}\u0000${e.attempts}\u0000${e.endedAt}\u0000${e.reason ?? ""}`,
  ).sort((a, b) => a.endedAt - b.endedAt);
  const closeEv = mine.filter((e) => e.type === "close").at(-1);
  const deliveryEv = mine.filter((e): e is DeliveryEvent => e.type === "delivery").sort((a, b) => a.at - b.at).at(-1);
  const delivery: Delivery | undefined = deliveryEv
    ? { prs: deliveryEv.prs, ...(deliveryEv.summary !== undefined ? { summary: deliveryEv.summary } : {}), at: deliveryEv.at }
    : extraDelivery ?? undefined;

  const journalKeys = dedupe([...stageEvs.map((e) => e.stage), ...gateEvs.map((e) => e.stage)], (k) => k);
  const gateKeys = new Set(gateEvs.map((e) => e.stage));
  const snapshot = launch.stages && launch.stages.length > 0 ? launch.stages : undefined;
  const metas: (StageMeta & { uncertain?: true })[] = snapshot ?? legacyStages(journalKeys, gateKeys, current);

  const reachedIdx = metas.reduce((max, m, i) => (journalKeys.includes(m.key) ? i : max), -1);
  let blocked: StageMeta | undefined;
  let intervention = false;
  const stages: RunStage[] = metas.map((meta, i) => {
    const visits = stageEvs.filter((e) => e.stage === meta.key).map((e) => e.at);
    const classified = gateEvs.filter((e) => e.stage === meta.key).map(classify).filter((c): c is Classified => c !== null);
    const attempts = classified.map((c) => c.attempt);
    const times = [...visits, ...attempts.map((a) => a.at)];
    const reached = i <= reachedIdx && times.length > 0;
    const { blocked: isBlocked, recovered } = gateBlocking(classified, meta.maxRetries ?? DEFAULT_GATE_RETRIES);
    if (recovered || attempts.some((a) => a.result === "override")) intervention = true;
    if (isBlocked && !blocked) blocked = meta;
    const decisive = attempts.filter((a) => a.result !== "technical").at(-1);
    const state: StageState = !reached
      ? "not-reached"
      : isBlocked
        ? "blocked"
        : decisive?.result === "no-gate"
          ? "no-gate"
          : decisive && PASSING.includes(decisive.result)
          ? "passed"
          : decisive?.result === "fail"
            ? "failed"
            : "reached";
    return {
      ...meta,
      ...(visits.length ? { firstAt: Math.min(...visits) } : times.length ? { firstAt: Math.min(...times) } : {}),
      ...(times.length ? { lastAt: Math.max(...times) } : {}),
      state,
      attempts,
    };
  });

  const done = stageEvs.some((e) => e.stage === "done");
  const hasPr = (delivery?.prs.length ?? 0) > 0;
  const outcome: RunOutcome = blocked
    ? "blocked"
    : done && hasPr
      ? intervention ? "delivered-intervention" : "delivered"
      : done
        ? "done-no-pr"
        : closeEv
          ? "closed-unfinished"
          : "running";

  return {
    session,
    repo: launch.repo,
    ...(launch.workflowId !== undefined ? { workflowId: launch.workflowId } : {}),
    ...(launch.workflowName !== undefined ? { workflowName: launch.workflowName } : {}),
    ...(launch.ticket !== undefined ? { ticket: launch.ticket } : {}),
    startedAt: launch.createdAt,
    ...(closeEv ? { endedAt: closeEv.at } : {}),
    closed: closeEv !== undefined,
    outcome,
    ...(blocked ? { blockedAt: blocked.key, blockedLabel: blocked.label } : {}),
    stages,
    ...(delivery ? { delivery } : {}),
    legacyStages: snapshot === undefined,
  };
}

/** Lanzamiento de una corrida, para que la entrega heredada sólo tome evidencia propia. */
export interface RunLaunchContext { createdAt: number; ticket?: string }

/**
 * Resúmenes de las corridas (con `launch`) del workflow dado, la más reciente primero. `legacy` es
 * el mismo respaldo que usa la ruta del reporte: sólo se consulta para sesiones sin evento
 * `delivery`, así el veredicto de la lista coincide siempre con el de su reporte.
 */
export function listRuns(
  events: RunEvent[],
  workflowId?: string,
  current?: (id: string) => StageMeta[] | null,
  legacy?: (session: string, run: RunLaunchContext) => Delivery | null,
): RunSummary[] {
  const bySession = new Map<string, RunEvent[]>();
  for (const e of events) {
    if (!("session" in e)) continue;
    const list = bySession.get(e.session);
    if (list) list.push(e);
    else bySession.set(e.session, [e]);
  }
  const runs: RunSummary[] = [];
  for (const [session, mine] of bySession) {
    const launch = mine.filter((e): e is RunLaunchEvent => e.type === "launch").at(-1);
    if (!launch || (workflowId !== undefined && !mine.some((e) => e.type === "launch" && e.workflowId === workflowId))) continue;
    const hasDelivery = mine.some((e) => e.type === "delivery");
    const ctx: RunLaunchContext = { createdAt: launch.createdAt, ...(launch.ticket !== undefined ? { ticket: launch.ticket } : {}) };
    const extra = !hasDelivery && legacy ? legacy(session, ctx) : null;
    const firstLaunch = mine.find((e): e is RunLaunchEvent => e.type === "launch" && (workflowId === undefined || e.workflowId === workflowId))!;
    const r = buildRunOf(mine, session, firstLaunch.workflowId && current ? current(firstLaunch.workflowId) : null, extra);
    if (!r) continue;
    const { stages: _stages, delivery: _delivery, legacyStages: _legacy, ...summary } = r;
    runs.push(summary);
  }
  return runs.sort((a, b) => b.startedAt - a.startedAt);
}
