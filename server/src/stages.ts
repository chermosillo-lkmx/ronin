import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic.js";
import { isSafeSessionName } from "./session-name.js";
import { getStages, type WorkflowConfig } from "./workflow.js";

/** Loop stages in order, derived from the composable workflow (data/workflow.json). */
export function stageOrder(): string[] {
  return getStages().map((s) => s.key);
}

/**
 * Cycle dir keyed by the (stable) tmux session name, not the ephemeral worker id.
 * This way a server restart that rediscovers the session lands on the same dir,
 * preserving stage sentinels and evidence.
 */
// P5 (verificado en vivo): Express decodifica `%2f` en `:name`, así que un `session` que
// llega hasta aquí sin validar puede traer un traversal real (`../../tmp/victim`) hacia el
// `rmSync -rf` de removeCycleDir. F2 (adopción) es la primera vez que un nombre AJENO llega
// a este helper por una ruta de escritura, así que valida en vez de confiar en el llamador.
export function cycleDirForSession(session: string): string {
  if (!isSafeSessionName(session)) throw new Error("INVALID_SESSION");
  return `/tmp/cowork-cycle-${session}`;
}

export function evidenceDir(cycle: string): string {
  return join(cycle, "evidence");
}

export function ensureCycleDir(cycle: string): void {
  mkdirSync(cycle, { recursive: true });
  mkdirSync(evidenceDir(cycle), { recursive: true });
}

const FLOW_FILE = "flow.json";

/**
 * `flow.json` (T2/T4/T13): el `{stages, verifyAfter}` congelado al lanzar o adoptar. Escritura
 * ATÓMICA que LANZA — no sigue el patrón best-effort de este archivo (writeDriverInfo, etc.):
 * perderla en silencio rompería la garantía de "sin adopción parcial" (B4) y, para T13, dejaría
 * a un worker vivo leyendo un flow que no es el que se le prometió.
 */
export function writeFlow(cycle: string, flow: WorkflowConfig): void {
  writeJsonAtomic(join(cycle, FLOW_FILE), flow);
}

/**
 * Tolerante: null si el archivo no existe o está corrupto — nunca lanza. El llamador re-valida
 * con `validateStages` en modo NO estricto (T13); esta función sólo parsea JSON.
 */
export function readFlow(cycle: string): WorkflowConfig | null {
  try {
    return JSON.parse(readFileSync(join(cycle, FLOW_FILE), "utf8")) as WorkflowConfig;
  } catch {
    return null;
  }
}

function repoFrom(cycle: string, file: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(cycle, file), "utf8")) as { repo?: unknown } | null;
    return typeof raw?.repo === "string" && raw.repo.trim() ? raw.repo : null;
  } catch {
    return null;
  }
}

/**
 * Repo al que pertenece un ciclo: el de `launch.json` (sesiones lanzadas por Ronin) o, si falta, el
 * de `adopted.json` (sesiones adoptadas, que nunca tienen launch.json). Nunca lanza.
 */
export function readCycleRepo(cycle: string): string | null {
  return repoFrom(cycle, "launch.json") ?? repoFrom(cycle, "adopted.json");
}

export function removeCycleDir(cycle: string): void {
  try {
    rmSync(cycle, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

// ---- F0: per-launch model info + plan→impl switch latch (persisted in the cycle dir
// so it survives a server restart; keyed by session like everything else here). ----

export interface ModelsInfo {
  worker: string;        // sanitized Worker model to switch to at plan→impl
  switchEnabled: boolean; // true only for implementer launches (not research/PR)
}
const MODELS_FILE = "models.json";
const SWITCHED_LATCH = "model-switched";
const SWITCH_FAILED_LATCH = "model-switch-failed";

/** Persist the per-launch model info for the plan→impl switch. */
export function writeModelsInfo(cycle: string, info: ModelsInfo): void {
  try {
    writeFileSync(join(cycle, MODELS_FILE), JSON.stringify(info));
  } catch {
    /* best-effort */
  }
}

/** Read the per-launch model info (null when absent/unreadable). */
export function readModelsInfo(cycle: string): ModelsInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(cycle, MODELS_FILE), "utf8"));
    if (raw && typeof raw.worker === "string") return { worker: raw.worker, switchEnabled: !!raw.switchEnabled };
  } catch {
    /* absent */
  }
  return null;
}

/** True once the plan→impl `/model` switch has been sent+applied for this cycle. */
export function modelSwitched(cycle: string): boolean {
  return existsSync(join(cycle, SWITCHED_LATCH));
}
/** Latch the switch (idempotent across the 2s poller and across restarts). */
export function markModelSwitched(cycle: string): void {
  try {
    writeFileSync(join(cycle, SWITCHED_LATCH), "");
  } catch {
    /* best-effort */
  }
}

/**
 * True once the switch has been abandoned after N failed confirmations. Stops the retry loop
 * WITHOUT claiming success — the worker also gets a visible note. Kept separate from the
 * success latch so we never silently pretend the model changed (point 1).
 */
export function modelSwitchFailed(cycle: string): boolean {
  return existsSync(join(cycle, SWITCH_FAILED_LATCH));
}
export function markModelSwitchFailed(cycle: string): void {
  try {
    writeFileSync(join(cycle, SWITCH_FAILED_LATCH), "");
  } catch {
    /* best-effort */
  }
}

// P1h: persisted latch (in the PARENT cycle dir) recording that the independent verifier was
// already spawned — so a rediscovered main worker parked at verifyAfter doesn't spawn a second
// verifier after a restart (the in-memory verifierFor set is lost on restart).
const VERIFIER_LATCH = "verifier-spawned";
export function verifierSpawned(cycle: string): boolean {
  return existsSync(join(cycle, VERIFIER_LATCH));
}
export function markVerifierSpawned(cycle: string): void {
  try {
    writeFileSync(join(cycle, VERIFIER_LATCH), "");
  } catch {
    /* best-effort */
  }
}

// ---- Modo Driver: info de la corrida + señales de salud leídas del cycle dir ----

export interface DriverInfo {
  reviewTool: "codex" | "agent";
}
const DRIVER_FILE = "driver.json";

/**
 * Persiste la info del ciclo driver. El camino PRIMARIO de rediscovery es la opción de sesión
 * de tmux (`@cowork-review-tool`) — "las sesiones tmux son la fuente de verdad". Este archivo
 * es el artefacto de auditoría: sobrevive a la muerte de la sesión (hasta que se borra el cycle
 * dir), así que sirve para saber post-mortem con qué herramienta corrió un ciclo terminado.
 */
export function writeDriverInfo(cycle: string, info: DriverInfo): void {
  try {
    writeFileSync(join(cycle, DRIVER_FILE), JSON.stringify(info));
  } catch {
    /* best-effort */
  }
}

/** Lee la info del ciclo driver (null si ausente/corrupta). El llamador DEBE re-sanitizar. */
export function readDriverInfo(cycle: string): DriverInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(cycle, DRIVER_FILE), "utf8"));
    if (raw && (raw.reviewTool === "codex" || raw.reviewTool === "agent")) {
      return { reviewTool: raw.reviewTool };
    }
  } catch {
    /* absent */
  }
  return null;
}

// El worker hace append de cada sentinel a este archivo además de imprimirlo — es el "ground
// truth" del propio skill (SKILL.md v7), precisamente porque raspar el pane falla con sentinels
// largos en panes angostos, que es justo la forma del layout 2×2 del modo driver.
const SENTINELS_FILE = "sentinels.log";
const SENTINELS_TAIL_BYTES = 8192;

/** Cola del sentinels.log del ciclo ("" si no existe). Nunca lanza. */
export function readSentinelsTail(cycle: string): string {
  try {
    const raw = readFileSync(join(cycle, SENTINELS_FILE), "utf8");
    return raw.length > SENTINELS_TAIL_BYTES ? raw.slice(-SENTINELS_TAIL_BYTES) : raw;
  } catch {
    return "";
  }
}

const PARKED_RE = /^===WORKER-PARKED-LIMIT:(.*)===$/;

/**
 * ¿El ÚLTIMO sentinel del log es un auto-parqueo por límite de uso? Sólo el último, a
 * propósito: así un RESUME (que produce sentinels de fase posteriores) limpia el estado solo,
 * sin latch ni ruta de "despark".
 */
export function parseParkedLimit(sentinels: string): { resetAt?: string } | null {
  const lines = (sentinels ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  const m = last.match(PARKED_RE);
  if (!m) return null;
  const at = m[1].trim();
  return at ? { resetAt: at } : {};
}

/**
 * mtime (ms) del sentinel de etapa más reciente, o null si aún no hay ninguno. Se usa para
 * sembrar el reloj de "sin avance" al redescubrir tras un reinicio — con Date.now() un
 * reinicio borraría un atasco real de horas.
 */
export function lastSentinelAt(cycle: string, order: string[]): number | null {
  let newest: number | null = null;
  for (const key of order) {
    try {
      const { mtimeMs } = statSync(join(cycle, key));
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      /* ese sentinel no existe todavía */
    }
  }
  return newest;
}

/**
 * mtime (ms) del sentinela de UNA etapa, o null si no existe (o no es un archivo). El driver lo usa
 * para ver que el worker volvió a una etapa anterior: las plantillas tocan el sentinela al empezar
 * cada etapa, así que un `pre-merge` re-tocado después de `pr` es más nuevo que éste.
 */
export function sentinelMtime(cycle: string, key: string): number | null {
  try {
    const st = statSync(join(cycle, key));
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

// ---- P2: per-stage verifyCmd gate state (persisted in the cycle dir → survives restart, so a
// restart can't reset the retry counter and loop the command forever). ----

/**
 * `sin-gate`: la etapa `pre-merge` de un flujo sin gate de unitarias configurado. Sólo marca que a
 * Ronin ya le avisó al worker que siga (`UNIT-GATE: SIN-GATE`); NO es un verde y nada lo cuenta así.
 */
export type VerifyStatus = "pending" | "passed" | "failed" | "sin-gate";
export interface VerifyState {
  attempts: number;
  status: VerifyStatus;
  // Caché del gate de pruebas (opcionales; sólo los escribe el driver de verificación).
  /** sub-repo → SHA probado. */
  shas?: Record<string, string>;
  durationMs?: number;
  at?: number;
  queued?: boolean;
  /** Cuándo entró por primera vez a la cola actual. */
  queuedAt?: number;
  running?: boolean;
  notify?: "sent" | "failed";
  /** Cuándo empezó la entrega del veredicto al worker (inicial o re-entrega; ver verify-driver). */
  notifiedAt?: number;
  /** Prefijo que el gate imprimió en su última línea de veredicto (p. ej. `WCAG-GATE`). */
  gate?: string;
  reason?: string;
  /** Aprobación explícita del operador, distinta de un PASS producido por el gate. */
  override?: { by: string; at: number };
}
// stage keys are slugs ([a-z0-9-]) so they're safe as a filename component.
const verifyFile = (stageKey: string): string => `verify-${stageKey}.json`;

// Los campos opcionales con tipo incorrecto se descartan uno a uno; no invalidan el archivo.
function parseVerifyState(raw: Record<string, unknown>): VerifyState {
  const st: VerifyState = { attempts: raw.attempts as number, status: raw.status as VerifyStatus };
  const shas = raw.shas;
  if (
    shas &&
    typeof shas === "object" &&
    !Array.isArray(shas) &&
    Object.values(shas).every((v) => typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v))
  )
    st.shas = shas as Record<string, string>;
  if (typeof raw.durationMs === "number") st.durationMs = raw.durationMs;
  if (typeof raw.at === "number") st.at = raw.at;
  if (typeof raw.queued === "boolean") st.queued = raw.queued;
  if (typeof raw.queuedAt === "number") st.queuedAt = raw.queuedAt;
  if (typeof raw.running === "boolean") st.running = raw.running;
  if (raw.notify === "sent" || raw.notify === "failed") st.notify = raw.notify;
  if (typeof raw.notifiedAt === "number") st.notifiedAt = raw.notifiedAt;
  if (typeof raw.gate === "string" && /^[A-Z0-9][A-Z0-9_-]*-GATE$/.test(raw.gate)) st.gate = raw.gate;
  if (typeof raw.reason === "string") st.reason = raw.reason;
  const override = raw.override;
  if (
    override &&
    typeof override === "object" &&
    !Array.isArray(override) &&
    typeof (override as Record<string, unknown>).by === "string" &&
    typeof (override as Record<string, unknown>).at === "number"
  ) {
    st.override = override as VerifyState["override"];
  }
  return st;
}

export function readVerifyState(cycle: string, stageKey: string): VerifyState | null {
  try {
    const raw = JSON.parse(readFileSync(join(cycle, verifyFile(stageKey)), "utf8"));
    if (raw && typeof raw.attempts === "number" && typeof raw.status === "string")
      return parseVerifyState(raw);
  } catch {
    /* absent */
  }
  return null;
}

export function writeVerifyState(cycle: string, stageKey: string, state: VerifyState): void {
  try {
    writeFileSync(join(cycle, verifyFile(stageKey)), JSON.stringify(state));
  } catch {
    /* best-effort */
  }
}

/**
 * Salida (ya recortada por `runVerify`) de la última corrida del gate, en `<cycle>/verify-<etapa>.log`.
 * Se sobrescribe en cada desenlace: es lo que el worker lee para saber por qué falló. Best-effort.
 */
export function writeVerifyLog(cycle: string, stageKey: string, output: string): void {
  try {
    writeFileSync(join(cycle, `verify-${stageKey}.log`), output);
  } catch {
    /* best-effort */
  }
}

/** A stage's verifyCmd has confirmed pass (advancement past it is allowed). */
export function verifyPassed(cycle: string, stageKey: string): boolean {
  return readVerifyState(cycle, stageKey)?.status === "passed";
}

/** Furthest stage whose sentinel file exists in the cycle dir, or null. */
export function detectStage(cycle: string, order: string[] = stageOrder()): string | null {
  let found: string | null = null;
  try {
    // Only count regular files: the `evidence/` subdir must never be mistaken for
    // a stage sentinel (a stage keyed "evidence" would otherwise always match).
    const files = new Set(
      readdirSync(cycle, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)
    );
    for (const k of order) if (files.has(k)) found = k;
  } catch {
    return null;
  }
  return found;
}

export interface Evidence {
  summary: string | null;
  research: string | null;
  curl: string | null;
  ui: string | null;
  verdict: string | null;
  images: string[];
}

function readIf(dir: string, file: string): string | null {
  try {
    return readFileSync(join(dir, file), "utf8");
  } catch {
    return null;
  }
}

/** Read the worker's evidence artifacts (markdown + screenshot filenames). */
export function readEvidence(cycle: string): Evidence {
  const dir = evidenceDir(cycle);
  let images: string[] = [];
  try {
    images = readdirSync(dir).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f));
  } catch {
    /* no evidence dir yet */
  }
  return {
    summary: readIf(dir, "summary.md"),
    research: readIf(dir, "research.md"),
    curl: readIf(dir, "curl.md"),
    ui: readIf(dir, "ui.md"),
    verdict: readIf(dir, "verdict.md"),
    images,
  };
}
