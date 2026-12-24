import type { GateOutcome } from "./perf/recorder.js";
import { cacheHit, realGitPort, repoHeads, type RepoHead } from "./gate-cache.js";
import { readProvisionState, type ProvisionState } from "./provision.js";
import { DEFAULT_GATE_SETTINGS } from "./settings.js";
import { readVerifyState, sentinelMtime, writeVerifyLog, writeVerifyState, type VerifyState } from "./stages.js";
import { runVerify, verifyOutcome, verifyRunDecision, type VerifyResult } from "./verify.js";
import { basename } from "node:path";
import { createGatePanel, type GatePanel } from "./gate-panel.js";

/**
 * P2 — el bucle que faltaba. `verify.ts` traía el ejecutor (`runVerify`), la regla de desenlace
 * (`verifyOutcome`) y el ritmo (`verifyRunDecision`), y `stages.ts` el estado persistido; nada de
 * eso tenía llamador. Este módulo es ese llamador: por cada sesión de workflow mira hasta dónde
 * llegó el worker, busca la etapa con `verifyCmd` que aún se debe y la ejecuta cuando el worker
 * está ocioso.
 *
 * Gate de merge (`mergeGate`, el de unitarias previo al merge). Su riesgo es el VERDE FALSO: un
 * PASS para código que no se probó. Por eso, a diferencia de un gate normal:
 * - Lee los HEADs de cada sub-repo ANTES de correr y guarda ésos: si el worker commitea durante la
 *   corrida, el PASS no cubre el commit nuevo. Tras un PASS se vuelven a leer: si cambiaron (commit,
 *   edición, git ilegible) el veredicto es `failed` sin `shas`, nunca un verde dudoso.
 * - HEADs ilegibles o sin repos → `failed` con su razón, sin correr, sin gastar intento y sin `shas`
 *   (se avisa una vez); se re-arma solo cuando vuelvan a leerse.
 * - Árbol sucio → `failed` sin correr, sin gastar intento y sin `shas` (se mira ANTES que la caché:
 *   `cacheHit` no ve la suciedad).
 * - Un PASS guardado que cubre los HEADs actuales (mismos SHAs o commits sólo-e2e) se reusa sin correr.
 * - Un FAIL queda `failed` con sus SHAs: el mismo commit no se reintenta. Se re-arma cuando el árbol
 *   está limpio en SHAs distintos Y el worker re-tocó el sentinela después de la foto del veredicto
 *   (`retocadoTrasFoto`): `maxRetries` cuenta corridas PEDIDAS, no commits. Un `passed` también se
 *   re-considera con un commit nuevo y el sentinela re-tocado; ahí la caché decide si hace falta correr.
 * - Un FAIL con el árbol movido a media corrida (commit, paso de un rebase) no gasta intento ni
 *   guarda `shas`: no probó el HEAD vigente.
 * - El re-arme lo da el cambio de SHA, no el armado en memoria por ocupado/ocioso: sobrevive a un
 *   reinicio de Ronin sin repetir corridas.
 * Timeout y entorno salen de `gateConfig(repo)` para todos los gates, con o sin la bandera.
 *
 * Concurrencia. Con 6-8 sesiones, correr las suites una tras otra dentro del tick hacía cola de
 * horas. Ahora el tick DECIDE (HEADs, árbol sucio, caché, ritmo ocupado/ocioso) y LANZA: las
 * corridas viven fuera del tick, con un cupo global (`maxConcurrent`, releído en cada tick) que
 * comparten gates de merge y normales. Sólo una corrida real del comando ocupa cupo; una caché o
 * un árbol sucio se resuelven al momento y nunca esperan detrás de una suite.
 * - Sin cupo, el gate queda `queued: true` (una sola escritura, no una por tick). Si deja de tener
 *   que correr — sesión desaparecida o ya no de workflow, worker ocupado, caché — se le quita.
 * - Al lanzar se escribe `running: true, queued: false`; el desenlace reescribe el estado sin
 *   `running` y llama a `onReport` una vez. El desenlace sale de la foto del lanzamiento (intentos,
 *   HEADs previos del gate de merge), nunca de releer un estado más nuevo.
 * - `running: true` en disco sin corrida en vuelo es una huérfana (Ronin se reinició a media
 *   suite): se trata como lista para correr, sin esperar al armado y sin gastar intento. Un gate
 *   `queued` también conserva su autorización: sale de la cola en el primer tick con cupo.
 * - Una corrida por sesión: mientras un gate de la sesión corre, los demás de esa sesión esperan
 *   (mismo worktree).
 *
 * Este driver le escribe al worker el desenlace de los gates. Ronin observa el flujo, no lo ejecuta
 * — quien toca los sentinelas y avanza es el propio worker dentro de tmux —, pero el worker termina
 * su turno OCIOSO para que Ronin corra el gate y necesita el veredicto para poder continuar.
 * - El gate de merge entrega cada desenlace nuevo (PASS de corrida o caché, árbol sucio, HEADs
 *   ilegibles, árbol que cambió, FAIL) con `verdictMessage`.
 * - Un gate normal entrega PASS/FAIL/SIN-GATE en un tick posterior a la corrida, sólo si el worker
 *   sigue ocioso y ésa es la etapa más lejana alcanzada. El prefijo sale de la última línea
 *   `<X>-GATE` válida de la salida y, si falta, de la clave de etapa (`normalGateMessage`).
 * - Una vez por desenlace: escribir un desenlace deja el estado sin `notify`; al resolverse la
 *   entrega se anota `sent` o `failed`. Un desenlace ya avisado no se vuelve a escribir, así que no
 *   se repite; tras re-armar el desenlace nuevo se avisa otra vez.
 * - Fuera del tick: la entrega puede esperar ~30 s a la TUI y nunca retiene el tick ni el cupo.
 *   Al resolverse sólo marca el estado si sigue siendo el mismo desenlace que se avisó.
 * - Una entrega fallida queda `notify: "failed"` y NO se reintenta: escribir a ciegas en un pane
 *   que no responde es peor que avisar al operador, y `flow-progress` la marca como
 *   `gate-sin-entregar` para que el semáforo la muestre.
 * - Va al pane CONDUCTOR (el `%N` de la ventana 0, o el `driver` del arreglo de 4 panes), nunca a
 *   `-t <sesión>`: el conductor abre ventanas para delegar etapas y el pane activo puede ser otro
 *   agente. Sin un conductor inequívoco la entrega es `failed`, no un intento a ciegas.
 * - Una entrega perdida (Ronin se reinició con ella en curso) deja un desenlace sin `notify`.
 *   Pasado `NOTIFY_STALE_MS`, y si no se está entregando en este proceso, se marca `failed` sin
 *   reenviar: merge cuenta desde `at`/`notifiedAt`; un gate normal, sólo desde `notifiedAt`, pues
 *   sin esa marca puede estar esperando legítimamente a que el worker quede ocioso.
 *
 * Revisión final (reglas que cierran huecos del gate de merge):
 * - Re-arme acotado: un gate de merge resuelto sólo se re-considera mientras la etapa más lejana
 *   alcanzada es la del propio gate. Tocado el sentinela de la siguiente (pr/merge, curl…), el worker
 *   ya siguió: actualizar desde main tras el merge no vuelve a correr la suite ni manda otro aviso.
 *   Un gate de merge SIN resolver sí se sigue debiendo aunque el worker se haya adelantado.
 * - Vuelta al gate: pr/merge manda al worker de regreso a pre-merge si el HEAD cambió. Las plantillas
 *   tocan cada sentinela al empezar su etapa, así que `pr` ya existe y la etapa más lejana sigue
 *   siendo `pr`. Por eso el gate cuenta como "actual" también cuando su sentinela es al menos tan
 *   nuevo como el de TODAS las etapas que le siguen (`sentinelAt`): re-tocar pre-merge lo re-habilita;
 *   tocar después cualquier etapa posterior (pr otra vez, curl…) vuelve a la regla de arriba. Tras
 *   el merge el worker no re-toca pre-merge, así que un SHA nuevo ahí no re-arma nada.
 * - Re-entrega: si el worker volvió al gate (o lo re-tocó) y no hay nada que correr — mismo SHA
 *   aprobado, o intentos agotados — se le re-entrega UNA vez el veredicto vigente: está esperando.
 *   Con el árbol sucio se le escribe y avisa una vez el FAIL de árbol sucio (sin `shas`, sin gastar
 *   intento), que se re-arma en cuanto el árbol quede limpio.
 *   "Una vez" = el sentinela es más nuevo que el último aviso (`notifiedAt`, o `at` del desenlace).
 * - SIN-GATE: una etapa `pre-merge` sin `verifyCmd` (catálogo empaquetado, migraciones sin gate)
 *   dejaba al worker esperando un veredicto que nunca llegaría. Al alcanzarla, ocioso, se le avisa
 *   una vez `UNIT-GATE: SIN-GATE` y se anota `status: "sin-gate"` — nunca `passed`.
 * - Intentos agotados: el FAIL que gasta el último intento no manda "vuelve a tocar el sentinela"
 *   (el gate ya no se re-arma) sino que pide intervención humana; flow-progress lo marca `gate-agotado`.
 * - La salida de cada corrida queda en `<cycle>/verify-<etapa>.log` (`writeLog`) y un timeout se
 *   guarda con `reason: "timeout"` sin gastar intento.
 * - Entorno que no se pudo preparar con el worker ya en el gate de merge: `failed` con su razón, sin
 *   gastar intento y avisado una vez, en vez de un silencio que lo deja esperando.
 */

export const DEFAULT_GATE_RETRIES = 2;
/** Rutas cuyo cambio no invalida un PASS del gate de merge (ver `cacheHit`). */
export const MERGE_GATE_E2E_DIRS = ["e2e_dev/"];
export const DIRTY_REASON = "hay cambios sin commitear";
export const UNREADABLE_HEADS_REASON = "no se pudieron leer los HEADs del worktree";
export const NO_REPOS_REASON = "no encontré repos con tests en el worktree";
export const CHANGED_REASON = "el árbol cambió durante la corrida";
export const TIMEOUT_REASON = "timeout";
export const CANCELLED_REASON = "cancelado por el usuario";
export const OVERRIDE_REASON = "override manual";
/**
 * Prefijo de la razón que escribe el panel al rechazar el skip de «Definir API». El gate queda
 * `pending` (un `failed` normal nunca se re-corre) y, como un cancelado, sólo vuelve a correr
 * cuando el worker trabajó (ocupado → ocioso): correrlo antes gastaría un intento sin cambio.
 */
export const SKIP_REJECTED_PREFIX = "skip rechazado: ";
const esperaTrabajo = (reason: string | undefined): boolean =>
  reason === TIMEOUT_REASON || reason === CANCELLED_REASON || (reason?.startsWith(SKIP_REJECTED_PREFIX) ?? false);
export const PROVISION_FAILED_REASON = "el entorno del worktree no se pudo preparar";
export const INFRA_REASONS = [TIMEOUT_REASON, CANCELLED_REASON, PROVISION_FAILED_REASON, CHANGED_REASON] as const;
/** La etapa del gate de unitarias previo al merge; sin `verifyCmd` se avisa SIN-GATE. */
export const PRE_MERGE_KEY = "pre-merge";
/**
 * Plazo tras el cual un desenlace cuya entrega ya empezó y sigue sin `notify` se da por perdido. Una
 * entrega espera a la TUI hasta 30 s (TUI_READY_ATTEMPTS × TUI_READY_INTERVAL_MS en engine.ts),
 * más el paste (~1,2 s) y los Enter de reintento; 2 min deja margen de sobra para un tmux lento.
 */
export const NOTIFY_STALE_MS = 2 * 60_000;

export interface GateStage {
  key: string;
  label: string;
  verifyCmd?: string;
  maxRetries?: number;
  mergeGate?: true;
  heavy?: boolean;
}

export interface Gate {
  key: string;
  cmd: string;
  maxRetries: number;
  attempts: number;
  mergeGate: boolean;
  heavy: boolean;
  reason?: string;
}

export function isHeavyStage(stage: GateStage): boolean {
  if (stage.heavy === true) return true;
  if (stage.heavy === false) return false;
  const firstToken = stage.verifyCmd?.trim().split(/\s+/, 1)[0];
  return !!firstToken && basename(firstToken) === "unit-gate.sh";
}

export function esInfra(state: VerifyState): boolean {
  return state.status === "failed" && INFRA_REASONS.some((reason) => reason === state.reason);
}

/** sub-repo → SHA, la forma en que se persisten los HEADs probados. */
const shasOf = (heads: RepoHead[]): Record<string, string> => Object.fromEntries(heads.map((h) => [h.repo, h.sha]));

function sameShas(stored: Record<string, string> | undefined, heads: RepoHead[]): boolean {
  if (!stored || Object.keys(stored).length !== heads.length) return false;
  return heads.every((h) => Object.hasOwn(stored, h.repo) && stored[h.repo] === h.sha);
}

/** Misma foto: mismos sub-repos, mismos SHAs y todos limpios. null o vacío nunca es "igual". */
function sameHeads(antes: RepoHead[], despues: RepoHead[] | null): boolean {
  if (!despues || despues.length === 0 || despues.some((h) => h.dirty)) return false;
  return sameShas(shasOf(antes), despues);
}

/**
 * ¿Un gate de merge ya resuelto vuelve a estar en juego? Sólo con HEADs legibles, no vacíos, todos
 * limpios y distintos de los guardados (sin `shas` cuenta como distinto). Un `failed` además
 * necesita intentos libres: agotados, se queda failed.
 */
function mergeGateRearms(state: VerifyState, heads: RepoHead[] | null, maxRetries: number): boolean {
  if (!heads || heads.length === 0 || heads.some((h) => h.dirty)) return false;
  if (esInfra(state)) return true;
  if (state.status === "failed" && state.attempts >= maxRetries) return false;
  return !sameShas(state.shas, heads);
}

/**
 * ¿El worker pidió otra corrida? Su sentinela es posterior a la FOTO del último veredicto: el
 * inicio de la corrida (`at - durationMs`) o, sin duración (árbol sucio, HEADs ilegibles, caché),
 * el propio `at`. Un toque a media corrida cuenta: llegó después de la foto, así que esa corrida no
 * lo cubre. Un estado sin `at` (anterior a esta regla) no exige toque.
 */
export function retocadoTrasFoto(tocado: number | null, state: VerifyState): boolean {
  if (state.at === undefined) return true;
  if (tocado === null) return false;
  return tocado > state.at - (state.durationMs ?? 0);
}

/**
 * Gate que toca considerar: el MÁS TEMPRANO del flujo que ya fue alcanzado, tiene `verifyCmd` y
 * no está resuelto. Que el worker se haya adelantado no cancela un gate — es autónomo y puede
 * tocar el siguiente sentinela sin esperar a nadie, pero la deuda sigue siendo suya.
 *
 * `headsFor`: HEADs actuales del worktree. Con ellos, un gate de merge resuelto se re-arma si
 * hubo commit nuevo (ver `mergeGateRearms`) y el worker sigue en esa etapa (es la más lejana
 * alcanzada, o `enGate` dice que volvió a ella); sin ellos, o con el worker ya más adelante,
 * resuelto es resuelto. `retocado`: además, el worker re-tocó el sentinela del gate después de la
 * foto del veredicto — sin eso, un commit intermedio (arreglo a medias, paso de un rebase) gastaba
 * un intento que nadie pidió.
 */
export function selectGate(
  stages: GateStage[],
  reached: string | null,
  stateFor: (stageKey: string) => VerifyState | null,
  headsFor?: () => RepoHead[] | null,
  enGate?: (stageKey: string) => boolean,
  retocado?: (stageKey: string, state: VerifyState) => boolean,
): Gate | null {
  if (!reached) return null;
  const hasta = stages.findIndex((stage) => stage.key === reached);
  if (hasta < 0) return null;

  for (const stage of stages.slice(0, hasta + 1)) {
    const cmd = stage.verifyCmd?.trim();
    if (!cmd) continue;
    const state = stateFor(stage.key);
    const maxRetries = stage.maxRetries ?? DEFAULT_GATE_RETRIES;
    const mergeGate = stage.mergeGate === true;
    if (state?.status === "passed" || state?.status === "failed") {
      // Sólo mientras el worker sigue EN el gate: pasada la etapa siguiente, resuelto es resuelto.
      const actual = stage.key === reached || enGate?.(stage.key) === true;
      if (!mergeGate || !headsFor || !actual || !mergeGateRearms(state, headsFor(), maxRetries)) continue;
      // Un commit nuevo no basta: el worker tiene que PEDIR la corrida re-tocando el sentinela
      // después de la foto del veredicto (ver `retocadoTrasFoto`).
      if (retocado && !retocado(stage.key, state)) continue;
    }
    return { key: stage.key, cmd, maxRetries, attempts: state?.attempts ?? 0, mergeGate, heavy: isHeavyStage(stage), ...(state?.reason ? { reason: state.reason } : {}) };
  }
  return null;
}

export interface SessionSnapshot {
  name: string;
  /** El worker está trabajando: un gate nunca corre a media faena. */
  busy: boolean;
}

export interface LaunchInfo {
  mode: "workflow" | "terminal";
  repo: string;
  /** Worktree de la sesión: el código que ESTA sesión escribió, y por tanto el que se prueba. */
  worktree?: string;
}

export interface GateReport {
  session: string;
  stageKey: string;
  status: VerifyState["status"];
  attempts: number;
  output: string;
}

export interface DriverDeps {
  listSessions(): Promise<SessionSnapshot[]>;
  launchOf(session: string): LaunchInfo | null;
  flowFor(session: string, repo: string): GateStage[];
  cycleFor(session: string): string;
  detect(cycle: string, order: string[]): string | null;
  /** Estado del entorno del worktree; null = este repo no provisiona nada. */
  provisionOf(cycle: string): ProvisionState | null;
  readState(cycle: string, stageKey: string): VerifyState | null;
  writeState(cycle: string, stageKey: string, state: VerifyState): void;
  run(cmd: string, cwd: string, opts: GateRunOpts): Promise<VerifyResult>;
  /**
   * Métricas de performance (opcional): cada desenlace de gate con su duración real, y el pid del
   * proceso del gate mientras corre para atribuirle su CPU a la sesión. Nunca cambia la decisión.
   */
  onGateOutcome?(e: GateOutcome): void;
  onGateSpawn?(session: string, pid: number): void;
  onGateExit?(session: string, pid: number): void;
  /** Terminación del grupo registrado por onSpawn; inyectable para pruebas del panel. */
  killProcessGroup?(pid: number): void;
  /** Guarda la salida de la corrida en `<cycle>/verify-<etapa>.log` (se sobrescribe). Best-effort. */
  writeLog?(cycle: string, stageKey: string, output: string): void;
  /** HEAD y suciedad de cada sub-repo del worktree; null si git no se pudo leer. */
  heads(worktree: string): Promise<RepoHead[] | null>;
  /** `cacheHit` de gate-cache con el git real ya inyectado. */
  cacheHit(cached: VerifyState | null, heads: RepoHead[], worktree: string, e2eDirs: string[]): Promise<boolean>;
  /** Merge-base del HEAD de un sub-repo contra main; el puerto decide cwd/rutas. */
  mainMergeBase?(worktree: string, head: RepoHead): Promise<{ repo: string; sha: string } | null>;
  /** Encola la medición de main; puede devolver una promesa, pero el gate nunca la espera. */
  ensureMainMeasured?(repo: string, sha: string): unknown;
  /** Timeout y entorno del gate para un repo (override del repo o global), leídos en cada llamada. */
  gateConfig(repo: string): { timeoutMs: number; env: Record<string, string> };
  /** Cupo global de corridas simultáneas (`gate.maxConcurrent` de settings), leído en cada tick. */
  maxConcurrent?(): number;
  /** Cupo de gates ligeros (`gate.maxConcurrentLight`), leído en cada tick. */
  maxConcurrentLight?(): number;
  /**
   * Le entrega al worker de la sesión un prompt corto; false si no llegó (CLI ausente o error).
   * Lo usan los gates de merge y normales. Sin él, el veredicto queda sólo por escrito.
   */
  notify?(session: string, text: string): Promise<boolean>;
  /**
   * mtime (ms) del sentinela de una etapa en el ciclo; null si no existe. Sin él (pruebas viejas,
   * fronteras falsas) el gate sólo es "actual" cuando es la etapa más lejana alcanzada.
   */
  sentinelAt?(cycle: string, stageKey: string): number | null;
  /** Reloj para el plazo de entregas perdidas (inyectable en pruebas). Por defecto Date.now. */
  now?(): number;
  logError?(error: unknown): void;
}

/**
 * El aviso del gate de merge al worker. Pura: sale del estado ya escrito.
 * `next`: la etapa que sigue al gate en el flujo (null si es la última). `worktree`: dónde están
 * los sub-repos; el log de cada uno vive en `<sub-repo>/reports/ronin-gate/`.
 */
export function verdictMessage(stageKey: string, state: VerifyState, cycle: string, next: string | null, worktree?: string, maxRetries?: number): string {
  const siguiente = next ?? "la siguiente etapa";
  if (state.status === "sin-gate") return `UNIT-GATE: SIN-GATE — este flujo no tiene gate de unitarias configurado; continúa con ${siguiente}`;
  const log = `${cycle}/verify-${stageKey}.log`;
  const json = `${cycle}/verify-${stageKey}.json`;
  if (esInfra(state)) {
    return `UNIT-GATE: FAIL — ${state.reason} (no gasta intento) — fallo de infraestructura, no de tu código; re-toca el sentinela para re-correr con el mismo commit — salida en ${log}, veredicto en ${json}`;
  }
  if (state.status === "failed" && maxRetries !== undefined && state.attempts >= maxRetries) {
    // El gate ya no se re-arma: pedirle que vuelva a tocar el sentinela lo dejaría esperando.
    return `UNIT-GATE: FAIL — intentos agotados (${state.attempts}/${maxRetries}); pide intervención humana — salida en ${log}, veredicto en ${json}`;
  }
  if (state.status === "passed") {
    if (state.reason === OVERRIDE_REASON) {
      return `UNIT-GATE: PASS (override manual por ${state.override?.by ?? "operador"}) — continúa con ${siguiente}`;
    }
    const sha = Object.values(state.shas ?? {})[0]?.slice(0, 7);
    const cuanto = state.reason === "caché" ? "caché" : `${Math.max(1, Math.round((state.durationMs ?? 0) / 60_000))} min`;
    return `UNIT-GATE: PASS (${sha ? `${sha}, ` : ""}${cuanto}) — continúa con ${siguiente}`;
  }
  const razon = state.reason ? ` — ${state.reason}` : "";
  return `UNIT-GATE: FAIL${razon} — lee ${log} (salida del gate), ${json} y unit-gate.log en ${worktree ?? "el worktree"}/<sub-repo>/reports/ronin-gate/; arregla con tests dirigidos, commitea y vuelve a tocar el sentinela`;
}

/** Mensaje de un gate normal, construido sólo con el desenlace persistido. */
export function normalGateMessage(stageKey: string, state: VerifyState, cycle: string, next: string | null, maxRetries: number): string {
  const prefijo = state.gate ?? `${stageKey.toUpperCase()}-GATE`;
  const siguiente = next ?? "la siguiente etapa";
  const log = `${cycle}/verify-${stageKey}.log`;
  const json = `${cycle}/verify-${stageKey}.json`;
  if (state.reason === "sin-gate" || state.status === "sin-gate") return `${prefijo}: SIN-GATE — continúa con ${siguiente}`;
  if (state.status === "passed") {
    return state.reason === OVERRIDE_REASON
      ? `${prefijo}: PASS (override manual) — continúa con ${siguiente}`
      : `${prefijo}: PASS — continúa con ${siguiente}`;
  }
  if (state.reason === TIMEOUT_REASON || state.reason === CANCELLED_REASON) {
    return `${prefijo}: FAIL — ${state.reason} (no gasta intento) — fallo de infraestructura, no de tu código; termina tu turno para re-correr — salida en ${log}`;
  }
  if (state.status === "failed" && state.attempts >= maxRetries) {
    return `${prefijo}: FAIL — intentos agotados (${state.attempts}/${maxRetries}); pide intervención humana — salida en ${log}, veredicto en ${json}`;
  }
  return `${prefijo}: FAIL (intento ${state.attempts}/${maxRetries}) — lee ${log} (salida del gate), corrige, commitea y termina tu turno; Ronin vuelve a correr el gate`;
}

/** JSON con las claves ordenadas: releer de disco (`parseVerifyState`) cambia el orden. */
function canonico(valor: unknown): string {
  if (!valor || typeof valor !== "object") return JSON.stringify(valor) ?? "undefined";
  const obj = valor as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonico(obj[k])}`).join(",")}}`;
}

/** Mismo desenlace: igual salvo las marcas de cola y el propio `notify`, sin importar el orden. */
function mismoDesenlace(a: VerifyState, b: VerifyState): boolean {
  const { notify: _na, ...ra } = sinMarcas(a);
  const { notify: _nb, ...rb } = sinMarcas(b);
  return canonico(ra) === canonico(rb);
}

/** Clave de armado en memoria y de cupo: el estado persistido guarda intentos, no el rearme. */
const armKey = (session: string, stageKey: string): string => `${session}:${stageKey}`;

/**
 * Cupos separados para suites pesadas y gates ligeros; una sesión conserva una sola corrida.
 */
export interface GateSlots {
  /** Corridas simultáneas permitidas; `startVerifyDriver` lo relee de settings en cada tick. */
  max: number;
  /** Corridas ligeras simultáneas permitidas. */
  maxLight?: number;
  /** `sesión:etapa` → corrida en marcha. Se borra sola al terminar. */
  inFlight: Map<string, Promise<void>>;
  /** Carril de cada corrida en vuelo. */
  lane?: Map<string, "heavy" | "light">;
  /** Datos vivos de las corridas que el panel puede observar y controlar. */
  runs?: Map<string, GateRun>;
  /**
   * Interno del driver (se crea solo): `sesión:etapa` cuyo estado en disco lleva una marca
   * (`queued`, o `running` huérfano) que quizá haya que limpiar. Así una sesión que desaparece
   * del inventario no deja su marca para siempre.
   */
  marked?: Map<string, { cycle: string; stageKey: string }>;
  /** Interno del driver (se crea solo): entregas de veredicto en curso. Se borran solas al resolverse. */
  entregas?: Set<Promise<void>>;
  /** Interno: `ciclo:etapa` → entregas en curso en ESTE proceso; ésas nunca se dan por perdidas. */
  avisando?: Map<string, number>;
  /** Acciones del panel reclamadas mientras una operación asíncrona valida el gate. */
  actions?: Set<string>;
  /** Interno del driver: nombres de las sesiones del último inventario (el panel lista sus skips). */
  sessions?: string[];
}

export interface GateRun {
  session: string;
  stageKey: string;
  cycle: string;
  cmd: string;
  lane: "heavy" | "light";
  mergeGate: boolean;
  attempts: number;
  maxRetries: number;
  startedAt: number;
  pid?: number;
  /** Capacidad creada por runVerify al recibir este pid concreto desde onSpawn. */
  terminate?: () => void;
  stop?: "cancel" | "override";
}

/** Una corrida lista para lanzar: corre, escribe el desenlace y devuelve el informe. */
type Corrida = (run: GateRun) => Promise<GateReport | null>;

/** El estado sin las marcas de cola: lo que queda cuando ya no está ni encolado ni corriendo. */
function sinMarcas(state: VerifyState): VerifyState {
  const { queued: _queued, queuedAt: _queuedAt, running: _running, ...resto } = state;
  return resto;
}

/** Etapas cuyo desenlace se le avisa al worker. */
function avisaAlWorker(stage: GateStage): boolean {
  const cmd = stage.verifyCmd?.trim();
  return !!cmd || (stage.key === PRE_MERGE_KEY && !cmd);
}

/** Un gate normal ya produjo un desenlace que el worker necesita conocer. */
function desenlaceNormal(state: VerifyState): boolean {
  if (state.running || state.queued) return false;
  return state.status === "passed"
    || state.status === "failed"
    || (state.status === "pending" && (state.attempts > 0 || esperaTrabajo(state.reason)));
}

/** Último prefijo válido impreso por el gate en una línea de veredicto. */
function gateDeSalida(output: string): string | undefined {
  let gate: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9][A-Z0-9_-]*-GATE): (?:PASS|FAIL|SIN-GATE)\s*$/);
    if (match) gate = match[1];
  }
  return gate;
}

/** ¿La corrida se cortó por timeout? `runVerify` lo dice en `timedOut` y con `[timeout]` al final. */
const porTimeout = (r: VerifyResult): boolean => r.timedOut === true || /\[timeout\]\s*$/.test(r.output);

/** La salida de una corrida a `<cycle>/verify-<etapa>.log`. Nunca lanza: el log no decide nada. */
function guardarLog(deps: DriverDeps, cycle: string, stageKey: string, output: string): void {
  try {
    deps.writeLog?.(cycle, stageKey, output);
  } catch (error) {
    try {
      deps.logError?.(error);
    } catch {
      /* el propio log falló */
    }
  }
}

/** Entrega un veredicto sin bloquear y marca el mismo desenlace como enviado o fallido. */
export function avisarAlWorker(
  deps: DriverDeps,
  slots: GateSlots,
  session: string,
  cycle: string,
  stageKey: string,
  state: VerifyState,
  texto: string,
): void {
  if (!deps.notify) return;
  const entregas = (slots.entregas ??= new Set());
  const avisando = (slots.avisando ??= new Map());
  const registrar = (error: unknown): void => {
    try {
      deps.logError?.(error);
    } catch {
      /* el propio log falló */
    }
  };
  const llave = `${cycle}:${stageKey}`;
  avisando.set(llave, (avisando.get(llave) ?? 0) + 1);
  const entrega = (async () => {
    let ok = false;
    try {
      ok = (await deps.notify!(session, texto)) === true;
    } catch (error) {
      registrar(error);
    }
    try {
      const actual = deps.readState(cycle, stageKey);
      if (actual && actual.notify === undefined && mismoDesenlace(actual, state)) {
        deps.writeState(cycle, stageKey, { ...actual, notify: ok ? "sent" : "failed" });
      }
    } catch (error) {
      registrar(error);
    }
  })().finally(() => {
    entregas.delete(entrega);
    const quedan = (avisando.get(llave) ?? 1) - 1;
    if (quedan > 0) avisando.set(llave, quedan);
    else avisando.delete(llave);
  });
  entregas.add(entrega);
}

const MAIN_HEALTH_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAIN_HEALTH_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function safeMainHealthRepo(repo: string): boolean {
  return repo.length <= 61
    && MAIN_HEALTH_REPO.test(repo)
    && !repo.includes("..")
    && !repo.endsWith(".")
    && !repo.toLowerCase().endsWith(".lock");
}

function logBestEffort(deps: DriverDeps, error: unknown): void {
  try {
    deps.logError?.(error);
  } catch {
    /* el observador no puede afectar la corrida */
  }
}

/** Resuelve bases antes del gate e inicia su medición sin esperar el trabajo encolado. */
async function ensureMergeBasesMeasured(deps: DriverDeps, worktree: string, heads: RepoHead[]): Promise<void> {
  if (!deps.mainMergeBase || !deps.ensureMainMeasured) return;
  const seen = new Set<string>();
  for (const head of heads) {
    if (typeof head.repo !== "string" || !MAIN_HEALTH_SHA.test(head.sha)) continue;
    let base: { repo: string; sha: string } | null;
    try {
      base = await deps.mainMergeBase(worktree, head);
    } catch (error) {
      logBestEffort(deps, error);
      continue;
    }
    if (!base || !safeMainHealthRepo(base.repo) || !MAIN_HEALTH_SHA.test(base.sha)) continue;
    const key = `${base.repo}@${base.sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const pending = deps.ensureMainMeasured(base.repo, base.sha);
      if (pending && typeof (pending as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(pending).catch((error) => logBestEffort(deps, error));
      }
    } catch (error) {
      logBestEffort(deps, error);
    }
  }
}

/**
 * Una pasada del driver. Nunca lanza: una sesión ilegible se salta y las demás siguen — el gate
 * es una comodidad, no puede tumbar el servidor.
 *
 * Decide en el tick y corre fuera de él: lee HEADs, árbol sucio, caché y HEADs ilegibles aquí
 * mismo (eso no gasta cupo y nunca espera detrás de una suite), y sólo una corrida real del
 * comando ocupa un lugar en `slots`. No espera a las corridas: las lanza hasta llenar
 * `slots.max` y deja las demás con `queued: true`. Cada corrida terminada llama a `onReport`.
 */
export async function tickOnce(
  deps: DriverDeps,
  armed: Map<string, boolean>,
  slots: GateSlots,
  onReport?: (r: GateReport) => void,
): Promise<void> {
  const lanes = slots.lane ??= new Map();
  const runs = slots.runs ??= new Map();
  const marcados = (slots.marked ??= new Map());
  slots.entregas ??= new Set();
  const avisando = (slots.avisando ??= new Map());
  const ahora = (): number => deps.now?.() ?? Date.now();
  const vigentes = new Set<string>(); // lanzadas o encoladas en este tick: su marca es actual
  // Registrar un error nunca puede lanzar: dentro de una corrida en vuelo eso sería un rechazo sin dueño.
  const registrar = (error: unknown): void => {
    try {
      deps.logError?.(error);
    } catch {
      /* el propio log falló: nada más que hacer */
    }
  };
  const informar = (informe: GateReport): void => {
    try {
      onReport?.(informe);
    } catch (error) {
      registrar(error);
    }
  };
  const avisar = (session: string, cycle: string, stageKey: string, state: VerifyState, texto: string): void =>
    avisarAlWorker(deps, slots, session, cycle, stageKey, state, texto);

  let sesiones: SessionSnapshot[];
  try {
    sesiones = await deps.listSessions();
  } catch (error) {
    deps.logError?.(error);
    return;
  }
  slots.sessions = sesiones.map((sesion) => sesion.name);

  for (const sesion of sesiones) {
    // Una corrida por sesión: dos gates en el mismo worktree a la vez se pisarían (venv, reportes,
    // HEADs). Mientras uno corre, la sesión entera espera y sus marcas de cola se conservan.
    const prefijo = `${sesion.name}:`;
    if ([...slots.inFlight.keys()].some((clave) => clave.startsWith(prefijo))) {
      for (const clave of marcados.keys()) if (clave.startsWith(prefijo)) vigentes.add(clave);
      continue;
    }
    try {
      const launch = deps.launchOf(sesion.name);
      if (!launch || launch.mode !== "workflow" || !launch.worktree) continue;
      const worktree = launch.worktree;

      const stages = deps.flowFor(sesion.name, launch.repo);
      const cycle = deps.cycleFor(sesion.name);

      // Entregas perdidas: un desenlace sin `notify`, viejo y que no se está entregando aquí. Se
      // marca `failed` (la UI lo muestra) y no se reenvía. Un gate normal sólo cuenta desde la
      // marca persistida de inicio (`notifiedAt`), nunca desde el momento de su corrida.
      if (deps.notify) {
        for (const stage of stages) {
          if (!avisaAlWorker(stage) || avisando.has(`${cycle}:${stage.key}`)) continue;
          const state = deps.readState(cycle, stage.key);
          if (!state || state.notify !== undefined) continue;
          const normal = stage.mergeGate !== true && !!stage.verifyCmd?.trim();
          if (normal && (!desenlaceNormal(state) || state.notifiedAt === undefined)) continue;
          if (!normal && state.status === "pending") continue;
          // Una re-entrega de merge cuenta desde `notifiedAt`, no desde el `at` viejo.
          const desde = normal ? state.notifiedAt! : Math.max(state.at ?? -Infinity, state.notifiedAt ?? -Infinity);
          if (desde === -Infinity || ahora() - desde < NOTIFY_STALE_MS) continue;
          deps.writeState(cycle, stage.key, { ...state, notify: "failed" });
        }
      }

      // Sin entorno no hay nada que probar. `running`: la instalación sigue en marcha. `failed`:
      // el entorno no se pudo armar — se salta SIN tocar el estado del gate, porque un venv que
      // no existe no es un veredicto sobre el código y un rojo aquí sería una señal falsa.
      const reached = deps.detect(cycle, stages.map((s) => s.key));
      const alcanzado = reached ? stages.findIndex((s) => s.key === reached) : -1;
      const siguienteDe = (key: string): string | null => stages[stages.findIndex((s) => s.key === key) + 1]?.key ?? null;
      const tocadoEn = (key: string): number | null => {
        try {
          return deps.sentinelAt?.(cycle, key) ?? null;
        } catch {
          return null;
        }
      };
      /**
       * ¿El worker está EN la etapa i? Si es la más lejana alcanzada, sí. Si no, sólo si volvió a
       * ella: su sentinela es al menos tan nuevo como el de cada etapa posterior ya tocada.
       */
      const enEtapa = (i: number): boolean => {
        if (i === alcanzado) return true;
        if (i < 0 || i > alcanzado || !deps.sentinelAt) return false;
        const propio = tocadoEn(stages[i]!.key);
        if (propio === null) return false;
        return stages.slice(i + 1).every((s) => {
          const t = tocadoEn(s.key);
          return t === null || t <= propio;
        });
      };

      // Gate normal resuelto: sólo se entrega cuando el worker está ocioso y sigue esperando en
      // esa misma etapa. `notifiedAt` se persiste antes de salir a tmux para detectar reinicios a
      // media entrega sin confundirlos con un desenlace que simplemente espera al worker.
      if (deps.notify && !sesion.busy) {
        for (const stage of stages) {
          if (stage.mergeGate === true || !stage.verifyCmd?.trim() || reached !== stage.key) continue;
          const llave = `${cycle}:${stage.key}`;
          if (avisando.has(llave)) continue;
          const state = deps.readState(cycle, stage.key);
          if (!state || state.notify !== undefined || state.notifiedAt !== undefined || !desenlaceNormal(state)) continue;
          const iniciado: VerifyState = { ...state, notifiedAt: ahora() };
          deps.writeState(cycle, stage.key, iniciado);
          avisar(
            sesion.name,
            cycle,
            stage.key,
            iniciado,
            normalGateMessage(stage.key, iniciado, cycle, siguienteDe(stage.key), stage.maxRetries ?? DEFAULT_GATE_RETRIES),
          );
        }
      }

      // SIN-GATE: `pre-merge` sin gate configurado. El worker está ahí esperando un veredicto que
      // nunca llegará: se le dice una vez que siga. El marcador `sin-gate` no es un verde.
      const preMerge = stages.find((s) => s.key === PRE_MERGE_KEY);
      if (deps.notify && preMerge && !preMerge.verifyCmd?.trim() && reached === PRE_MERGE_KEY && !sesion.busy && !deps.readState(cycle, PRE_MERGE_KEY)) {
        const marcador: VerifyState = { attempts: 0, status: "sin-gate", at: ahora() };
        deps.writeState(cycle, PRE_MERGE_KEY, marcador);
        avisar(sesion.name, cycle, PRE_MERGE_KEY, marcador, verdictMessage(PRE_MERGE_KEY, marcador, cycle, siguienteDe(PRE_MERGE_KEY), worktree));
      }

      // Sin entorno no hay nada que probar. `running`: la instalación sigue en marcha. `failed`:
      // el entorno no se pudo armar — un gate normal se salta SIN tocar su estado (un venv que no
      // existe no es un veredicto sobre el código). Pero un gate de merge sin resolver con el worker
      // ya en él lo dejaría esperando para siempre: queda `failed` con la razón, sin gastar intento
      // ni guardar `shas` (se re-arma solo con el entorno listo) y se avisa una vez.
      const provision = deps.provisionOf(cycle);
      if (provision?.status === "failed" && !sesion.busy) {
        stages.forEach((stage, i) => {
          if (stage.mergeGate !== true || !stage.verifyCmd?.trim() || i > alcanzado) return;
          const previo = deps.readState(cycle, stage.key);
          if (previo && previo.status !== "pending") return; // resuelto o ya avisado
          deps.logError?.(new Error(`gate ${stage.key} de ${sesion.name}: ${PROVISION_FAILED_REASON}; no se corre`));
          const state: VerifyState = { status: "failed", reason: PROVISION_FAILED_REASON, attempts: previo?.attempts ?? 0, at: ahora() };
          deps.writeState(cycle, stage.key, state);
          avisar(sesion.name, cycle, stage.key, state, verdictMessage(stage.key, state, cycle, siguienteDe(stage.key), worktree, stage.maxRetries ?? DEFAULT_GATE_RETRIES));
        });
      }
      if (provision?.status === "running" || provision?.status === "failed") continue;
      // HEADs leídos UNA vez y ANTES de cualquier corrida: son los que se guardan con el veredicto.
      // Sólo si el worker está ocioso (ocupado no corre nada) y algún gate de merge ya alcanzado
      // puede correr: sin resolver, o resuelto pero con el worker todavía en él (re-arme). Antes del
      // gate, o con el worker ya más allá de un gate resuelto (sin haber vuelto a él), git sería
      // trabajo tirado.
      const leerHeads = !sesion.busy && stages.some((s, i) => {
        if (s.mergeGate !== true || !s.verifyCmd?.trim() || i > alcanzado) return false;
        if (enEtapa(i)) return true;
        const st = deps.readState(cycle, s.key)?.status;
        return st !== "passed" && st !== "failed";
      });
      const heads = leerHeads ? await deps.heads(worktree) : undefined;
      const gate = selectGate(
        stages,
        reached,
        (key) => deps.readState(cycle, key),
        heads === undefined ? undefined : () => heads,
        (key) => enEtapa(stages.findIndex((s) => s.key === key)),
        deps.sentinelAt ? (key, state) => retocadoTrasFoto(tocadoEn(key), state) : undefined,
      );

      // Re-entrega: el worker volvió al gate de merge (o lo re-tocó) y no hay nada que correr. Sólo
      // con HEADs legibles, con el primer aviso ya resuelto y sin otra entrega en curso. Árbol
      // limpio → el veredicto vigente; sucio → un FAIL por árbol sucio (sin `shas`, sin gastar
      // intento: se re-arma en cuanto quede limpio). Se anota `notifiedAt` para no repetirla.
      if (deps.notify && deps.sentinelAt && heads && heads.length > 0) {
        const sucio = heads.some((h) => h.dirty);
        stages.forEach((s, i) => {
          if (s.mergeGate !== true || !s.verifyCmd?.trim() || gate?.key === s.key || !enEtapa(i)) return;
          if (avisando.has(`${cycle}:${s.key}`)) return;
          const st = deps.readState(cycle, s.key);
          if (!st || (st.status !== "passed" && st.status !== "failed") || st.notify === undefined || st.queued || st.running) return;
          const tocado = tocadoEn(s.key);
          if (tocado === null || tocado <= (st.notifiedAt ?? st.at ?? Infinity)) return;
          const { notify: _avisado, ...resto } = st;
          // Agotado sigue agotado aunque el árbol esté sucio: se re-entrega tal cual (pide humano).
          const agotado = st.status === "failed" && st.attempts >= (s.maxRetries ?? DEFAULT_GATE_RETRIES);
          const vigente: VerifyState = sucio && !agotado
            ? { status: "failed", reason: DIRTY_REASON, attempts: st.attempts, at: ahora(), notifiedAt: ahora() }
            : { ...resto, notifiedAt: ahora() };
          deps.writeState(cycle, s.key, vigente);
          avisar(sesion.name, cycle, s.key, vigente, verdictMessage(s.key, vigente, cycle, siguienteDe(s.key), worktree, s.maxRetries ?? DEFAULT_GATE_RETRIES));
        });
      }
      if (!gate) continue;

      const clave = armKey(sesion.name, gate.key);
      // Ya corre: ni se relanza ni se reescribe su estado.
      if (slots.inFlight.has(clave)) continue;

      const previo = deps.readState(cycle, gate.key);
      // Huérfana: `running` en disco sin corrida en vuelo (Ronin se reinició a media suite). Esa
      // corrida ya estaba autorizada, así que cuenta como armada y no gasta intento: el desenlace
      // sale de los intentos guardados, que el lanzamiento no tocó. Lo mismo un gate encolado:
      // `queued` sólo se escribe cuando el gate ya iba a correr, así que esperar en la cola (aun a
      // través de un reinicio) no le quita la autorización.
      const huerfana = previo?.running === true;
      const encolado = previo?.queued === true;
      if (encolado || huerfana) marcados.set(clave, { cycle, stageKey: gate.key });

      const next = siguienteDe(gate.key);
      const avisarDesenlace = (state: VerifyState) => avisar(sesion.name, cycle, gate.key, state, verdictMessage(gate.key, state, cycle, next, worktree, gate.maxRetries));
      // Un retry normal con un aviso DEBIDO (worker en esa etapa, entrega sin resolver) sólo se arma
      // después de entregar el FAIL/timeout: estar ocupado antes de conocerlo no es corregir. Si no
      // hay aviso debido (el worker ya siguió, o la entrega falló) rige el ocupado→ocioso de siempre;
      // esperar un aviso que nunca llegará dejaría el gate debido para siempre.
      const esperaAviso = !gate.mergeGate
        && !!deps.notify
        && (gate.attempts > 0 || esperaTrabajo(gate.reason))
        && reached === gate.key
        && previo?.notify === undefined;
      const corrida = gate.mergeGate
        ? await planMergeGate(deps, sesion, launch.repo, worktree, cycle, gate, heads, previo, informar, avisarDesenlace)
        : esperaAviso ? null : planGate(deps, sesion, launch.repo, worktree, cycle, gate, armed.get(clave) === true || huerfana || encolado, () => armed.set(clave, true));
      if (!corrida) continue;
      // `planMergeGate` espera caché/HEADs. Una acción del panel durante esa espera gana: nunca
      // se lanza ni se pisa con `running` una foto que ya no coincide con el estado persistido.
      if (canonico(deps.readState(cycle, gate.key)) !== canonico(previo)) continue;

      vigentes.add(clave);
      const lane = gate.heavy ? "heavy" : "light";
      const usados = [...lanes.values()].filter((value) => value === lane).length;
      const limite = lane === "heavy" ? slots.max : (slots.maxLight ?? DEFAULT_GATE_SETTINGS.maxConcurrentLight);
      if (usados >= limite) {
        // Sin cupo: a la cola. Se escribe una sola vez, no en cada tick que siga esperando. Se
        // conserva el estado previo (p.ej. un passed con sus SHAs): al salir de la cola sin correr,
        // quitar la marca lo deja tal cual estaba.
        marcados.set(clave, { cycle, stageKey: gate.key });
        if (previo?.queued !== true || previo.queuedAt === undefined || huerfana) {
          const base: VerifyState = previo ? sinMarcas(previo) : { attempts: gate.attempts, status: "pending" };
          deps.writeState(cycle, gate.key, { ...base, queued: true, queuedAt: previo?.queuedAt ?? ahora() });
        }
        continue;
      }

      if (!gate.mergeGate) armed.delete(clave);
      marcados.delete(clave);
      deps.writeState(cycle, gate.key, { attempts: gate.attempts, status: "pending", running: true, queued: false });
      lanes.set(clave, lane);
      const run: GateRun = {
        session: sesion.name,
        stageKey: gate.key,
        cycle,
        cmd: gate.cmd,
        lane,
        mergeGate: gate.mergeGate,
        attempts: gate.attempts,
        maxRetries: gate.maxRetries,
        startedAt: Date.now(),
      };
      runs.set(clave, run);
      const enVuelo = corrida(run)
        .then((informe) => { if (informe) informar(informe); }, (error: unknown) => {
          // La corrida misma reventó (no un rojo): sin veredicto, se quita `running` y el gate
          // queda como estaba al lanzarse para que el siguiente tick lo reconsidere.
          registrar(error);
          try {
            deps.writeState(cycle, gate.key, { attempts: gate.attempts, status: "pending" });
          } catch (otro) {
            registrar(otro);
          }
        })
        .catch(registrar)
        .finally(() => {
          slots.inFlight.delete(clave);
          lanes.delete(clave);
          runs.delete(clave);
        });
      slots.inFlight.set(clave, enVuelo);
    } catch (error) {
      deps.logError?.(error);
    }
  }

  // Marcas que ya no corresponden: encolada que ya no tiene que correr (sesión desaparecida, que
  // dejó de ser de workflow, worker ocupado, caché…) o `running` huérfano que no se relanzó.
  for (const [clave, { cycle, stageKey }] of marcados) {
    if (vigentes.has(clave)) continue;
    marcados.delete(clave);
    if (slots.inFlight.has(clave)) continue;
    try {
      const state = deps.readState(cycle, stageKey);
      if (state && (state.queued !== undefined || state.running !== undefined)) deps.writeState(cycle, stageKey, sinMarcas(state));
    } catch (error) {
      deps.logError?.(error);
    }
  }
}

/** Un gate normal: el ritmo ocupado/ocioso decide; si toca correr, devuelve la corrida. */
function planGate(
  deps: DriverDeps,
  sesion: SessionSnapshot,
  repo: string,
  worktree: string,
  cycle: string,
  gate: Gate,
  armado: boolean,
  armar: () => void,
): Corrida | null {
  const pacingAttempts = esperaTrabajo(gate.reason)
    ? Math.max(gate.attempts, 1)
    : gate.attempts;
  const decision = verifyRunDecision(sesion.busy, pacingAttempts, armado);
  if (decision === "arm") armar();
  if (decision !== "run") return null;
  // El desenlace sale de `gate` (el estado al decidir), nunca de una relectura posterior.
  return async (run) => {
    const inicio = run.startedAt;
    const resultado = await deps.run(gate.cmd, worktree, runOpts(deps, sesion.name, repo, run));
    const fin = Date.now();
    if (run.stop === "override") return null;
    guardarLog(deps, cycle, gate.key, resultado.output);
    if (run.stop === "cancel") {
      const state: VerifyState = { attempts: gate.attempts, status: "pending", reason: CANCELLED_REASON };
      deps.writeState(cycle, gate.key, state);
      medir(deps, cycle, { session: sesion.name, stage: gate.key, status: state.status, attempts: state.attempts, ran: true, startedAt: inicio, endedAt: fin, reason: state.reason });
      return { session: sesion.name, stageKey: gate.key, status: state.status, attempts: state.attempts, output: resultado.output };
    }
    const timeout = porTimeout(resultado);
    const sinGate = resultado.ok && /(?:^|\n)[^\n]*-GATE: SIN-GATE\s*$/.test(resultado.output);
    const gateName = gateDeSalida(resultado.output);
    const desenlace = timeout
      ? { attempts: gate.attempts, status: "pending" as const }
      : verifyOutcome(resultado.ok, gate.attempts, gate.maxRetries);
    const state: VerifyState = {
      attempts: desenlace.attempts,
      status: desenlace.status,
      ...(gateName ? { gate: gateName } : {}),
      ...(timeout ? { reason: TIMEOUT_REASON } : sinGate ? { reason: "sin-gate" } : {}),
    };
    deps.writeState(cycle, gate.key, state);
    medir(deps, cycle, { session: sesion.name, stage: gate.key, status: state.status, attempts: state.attempts, ran: true, startedAt: inicio, endedAt: fin, ...(state.reason ? { reason: state.reason } : {}), ...conVeredicto(resultado.output) });
    return { session: sesion.name, stageKey: gate.key, status: state.status, attempts: state.attempts, output: resultado.output };
  };
}

/**
 * Un gate de merge, en orden: ocupado → nada; HEADs ilegibles/vacíos → failed con razón; árbol
 * sucio → failed sin correr; caché → passed sin correr; si no, devuelve la corrida, y un PASS se
 * re-valida contra los HEADs de ANTES de correr. Todo lo que no es correr se resuelve aquí, en el
 * tick, y se informa por `informar`. El orden sucio→caché es deliberado: `cacheHit` ignora `dirty`
 * y un árbol sucio con SHAs cacheados no puede dar verde.
 */
async function planMergeGate(
  deps: DriverDeps,
  sesion: SessionSnapshot,
  repo: string,
  worktree: string,
  cycle: string,
  gate: Gate,
  heads: RepoHead[] | null | undefined,
  expectedState: VerifyState | null,
  informar: (r: GateReport) => void,
  avisar: (state: VerifyState) => void,
): Promise<Corrida | null> {
  if (sesion.busy) return null;
  // Todo desenlace del gate de merge pasa por aquí: se escribe (sin `notify`) y se avisa al worker.
  const informe = (state: VerifyState, output: string, inicio?: number): GateReport => {
    deps.writeState(cycle, gate.key, state);
    medir(deps, cycle, {
      session: sesion.name,
      stage: gate.key,
      status: state.status,
      attempts: state.attempts,
      ran: inicio !== undefined,
      ...(inicio !== undefined ? { startedAt: inicio } : {}),
      endedAt: state.at ?? Date.now(),
      ...(state.reason ? { reason: state.reason } : {}),
      // Sólo una corrida real tiene salida propia; caché/sucio/HEADs traen su razón como `output`.
      ...(inicio !== undefined ? conVeredicto(output) : {}),
    });
    avisar(state);
    return { session: sesion.name, stageKey: gate.key, status: state.status, attempts: state.attempts, output };
  };

  if (!heads || heads.length === 0) {
    // Sin HEADs no hay qué probar ni qué guardar: failed SIN `shas` y sin gastar intento, para que
    // la UI y el worker no esperen para siempre. Se re-arma solo cuando los HEADs vuelvan a leerse.
    const reason = heads ? NO_REPOS_REASON : UNREADABLE_HEADS_REASON;
    const previo = deps.readState(cycle, gate.key);
    if (previo?.status === "failed" && previo.reason === reason) return null; // ya avisado: sin ruido
    deps.logError?.(new Error(`gate ${gate.key} de ${sesion.name}: ${reason} (${worktree}); no se corre`));
    informar(informe({ status: "failed", reason, attempts: gate.attempts, at: Date.now() }, reason));
    return null;
  }

  if (heads.some((h) => h.dirty)) {
    // Sin `shas`: se re-arma en cuanto el árbol quede limpio. Sin gastar intento: no se probó nada.
    informar(informe({ status: "failed", reason: DIRTY_REASON, attempts: gate.attempts, at: Date.now() }, DIRTY_REASON));
    return null;
  }

  const shas = shasOf(heads);
  const hit = await deps.cacheHit(expectedState, heads, worktree, MERGE_GATE_E2E_DIRS);
  // Una acción del panel mientras Git/caché estaban pendientes gana incluso cuando la caché da
  // positivo: no se puede escribir un PASS automático sobre un veredicto humano más reciente.
  if (canonico(deps.readState(cycle, gate.key)) !== canonico(expectedState)) return null;
  if (hit) {
    informar(informe({ attempts: gate.attempts, status: "passed", shas, durationMs: 0, at: Date.now(), reason: "caché" }, "caché"));
    return null;
  }

  // `heads` y `gate.attempts` son la foto del lanzamiento: el desenlace se calcula contra ellos.
  return async (run) => {
    await ensureMergeBasesMeasured(deps, worktree, heads);
    if (run.stop) return null;
    const inicio = run.startedAt;
    const resultado = await deps.run(gate.cmd, worktree, runOpts(deps, sesion.name, repo, run));
    const fin = Date.now();
    if (run.stop === "override") return null;
    guardarLog(deps, cycle, gate.key, resultado.output);
    if (run.stop === "cancel") {
      return informe({ status: "failed", reason: CANCELLED_REASON, attempts: gate.attempts, at: fin }, resultado.output, inicio);
    }
    // Un PASS sólo vale si el árbol sigue igual que en la foto previa: un commit o una edición a
    // media corrida pudo quedar fuera de lo probado. Sin `shas` → se re-arma con el árbol limpio y el
    // sentinela re-tocado.
    // Un FAIL tampoco cuenta si el árbol se movió: lo probado ya no es el HEAD (p.ej. un paso
    // intermedio de un rebase) y gastar el intento ahí agotaba ciclos sin que nadie lo pidiera.
    if (!sameHeads(heads, await deps.heads(worktree))) {
      return informe({ status: "failed", reason: CHANGED_REASON, attempts: gate.attempts, at: fin }, resultado.output, inicio);
    }
    // Un FAIL queda failed aunque sobren intentos: el mismo commit no se reintenta (ver selectGate).
    const timeout = porTimeout(resultado);
    const state: VerifyState = resultado.ok
      ? { attempts: gate.attempts, status: "passed", shas, durationMs: fin - inicio, at: fin }
      : { attempts: timeout ? gate.attempts : gate.attempts + 1, status: "failed", shas, durationMs: fin - inicio, at: fin, ...(timeout ? { reason: TIMEOUT_REASON } : {}) };
    return informe(state, resultado.output, inicio);
  };
}

export interface GateRunOpts {
  timeoutMs: number;
  env: Record<string, string>;
  onSpawn?(pid: number, terminate?: () => void): void;
  onExit?(pid: number): void;
}

/** Opciones de corrida con los ganchos de pid de la sesión ya puestos. */
function runOpts(deps: DriverDeps, session: string, repo: string, run: GateRun): GateRunOpts {
  return {
    ...deps.gateConfig(repo),
    onSpawn: (pid, terminate) => {
      run.pid = pid;
      const termination = terminate ?? (deps.killProcessGroup ? () => deps.killProcessGroup!(pid) : undefined);
      if (termination) run.terminate = termination;
      // Un override puede ocurrir entre registrar la corrida y el spawn real. El único pid que se
      // termina aquí es precisamente el que acaba de entregar onSpawn para esta corrida.
      if (run.stop) run.terminate?.();
      try {
        deps.onGateSpawn?.(session, pid);
      } catch {
        /* las métricas nunca cambian la decisión ni impiden una terminación */
      }
    },
    onExit: (pid) => {
      if (run.pid === pid) {
        delete run.pid;
        delete run.terminate;
      }
      try {
        deps.onGateExit?.(session, pid);
      } catch {
        /* best-effort */
      }
    },
  };
}

const VERDICT_LINE = /^[A-Z0-9][A-Z0-9_-]*-GATE: (?:PASS|FAIL|SIN-GATE)\b.*$/;

/** Última línea `X-GATE: PASS|FAIL|SIN-GATE …` de la salida de un gate, recortada a 300 caracteres. */
export function verdictLine(output: string): string | undefined {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (VERDICT_LINE.test(lines[i]!)) return lines[i]!.slice(0, 300);
  }
  return undefined;
}

/** `{ verdict }` si la salida trae línea de veredicto; vacío si no. */
const conVeredicto = (output: string): { verdict?: string } => {
  const verdict = verdictLine(output);
  return verdict !== undefined ? { verdict } : {};
};

/** Avisa el desenlace a las métricas; un fallo del registrador nunca toca el gate. */
function medir(deps: DriverDeps, cycle: string, e: Omit<GateOutcome, "armedAt">): void {
  if (!deps.onGateOutcome) return;
  try {
    const armedAt = deps.sentinelAt?.(cycle, e.stage) ?? null;
    deps.onGateOutcome({ ...e, ...(armedAt !== null ? { armedAt: Math.round(armedAt) } : {}) });
  } catch {
    /* best-effort */
  }
}

export interface DriverHandle {
  stop(): void;
  panel: GatePanel;
}

/**
 * Arranca el bucle. Un solo tick a la vez (`corriendo`): dos ticks solapados decidirían dos veces
 * sobre la misma sesión. Las corridas viven fuera del tick, en `slots`, y el cupo se relee de
 * `maxConcurrent` en cada tick: un cambio en settings.json aplica sin reiniciar. `stop()` sólo
 * detiene el bucle; las corridas en vuelo terminan solas.
 */
export function startVerifyDriver(deps: DriverDeps, intervalMs = 20_000): DriverHandle {
  const armed = new Map<string, boolean>();
  const slots: GateSlots = {
    max: DEFAULT_GATE_SETTINGS.maxConcurrent,
    maxLight: DEFAULT_GATE_SETTINGS.maxConcurrentLight,
    inFlight: new Map(),
    lane: new Map(),
    runs: new Map(),
  };
  let corriendo = false;
  const timer = setInterval(() => {
    if (corriendo) return;
    corriendo = true;
    try {
      slots.max = deps.maxConcurrent?.() ?? DEFAULT_GATE_SETTINGS.maxConcurrent;
      slots.maxLight = deps.maxConcurrentLight?.() ?? DEFAULT_GATE_SETTINGS.maxConcurrentLight;
    } catch (error) {
      deps.logError?.(error);
    }
    void tickOnce(deps, armed, slots)
      .catch((error) => deps.logError?.(error))
      .finally(() => { corriendo = false; });
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), panel: createGatePanel(deps, slots) };
}

/** Dependencias reales: el estado y el ejecutor que ya existían, sin envoltorio nuevo. */
export const realGateDeps = {
  provisionOf: readProvisionState,
  readState: readVerifyState,
  writeState: writeVerifyState,
  run: (cmd: string, cwd: string, opts: GateRunOpts) =>
    runVerify(cmd, cwd, opts.timeoutMs, opts.env, undefined, { onSpawn: opts.onSpawn, onExit: opts.onExit }),
  writeLog: writeVerifyLog,
  sentinelAt: sentinelMtime,
  heads: (worktree: string) => repoHeads(worktree, realGitPort),
  cacheHit: (cached: VerifyState | null, heads: RepoHead[], worktree: string, e2eDirs: string[]) =>
    cacheHit(cached, heads, realGitPort, worktree, e2eDirs),
};
