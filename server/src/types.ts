import type { WfStage, WorkflowConfig } from "./workflow.js"; // type-only (workflow.ts sólo importa tipos de aquí → ciclo inofensivo)
import type { PaneRole, PaneStatus } from "./tmux.js"; // type-only (tmux.ts no importa este archivo)
import type { PaneEngine } from "./engine-detect.js";

export type Source = "clickup" | "jira" | "gitlab" | "adhoc" | "pr" | "custom";

export type TaskStatus = "queued" | "triage" | "running" | "review" | "done";

export type WorkerState = "starting" | "busy" | "review" | "idle" | "done";

export type Priority = "urgent" | "high" | "normal" | "low" | "none";

export interface Task {
  id: string;
  key: string;            // CU-4821, JIRA-12, etc.
  title: string;
  repo: string;
  source: Source;
  status: TaskStatus;     // internal 5-state category (board logic, color, sort)
  statusLabel?: string;   // raw status as shown in the source (English in ClickUp/Jira)
  priority?: Priority;    // urgent / high / normal / low / none
  dateCreated?: number;   // ms epoch (live). Absent in seed → key is the order proxy
  listId?: string;        // ClickUp list id (used for the NightShift visibility rule)
  body?: string;          // ad-hoc tasks: the full pasted text (DM / question); PR tasks: the PR url
  complex?: boolean;      // ad-hoc complex DM → orchestrate via /tmux-worker-loop
  url?: string;           // deep link back to ClickUp/Jira/GitLab
  workerId?: string;
}

export interface Worker {
  id: string;
  label: string;          // "worker #1"
  kind?: "task" | "research" | "action" | "adopted"; // default (undefined) = task; "research"/"action"/"adopted" = desacoplados del tablero
  origin?: "ronin" | "adopted"; // ausente = "ronin" (mismo patrón opcional que mode/kind). F2: guarda stopLive/pollLive de matar una sesión ajena.
  adoptedPane?: string;   // %N registrado en la adopción (F2)
  actionKey?: string;     // set cuando kind === "action" (qué CustomAction lo lanzó)
  repo: string;
  taskId: string;
  state: WorkerState;
  stage: string;          // human label of current stage
  startedAt: number;
  session?: string;       // tmux session name (live mode)
  cwd?: string;           // working directory of the pane (live mode)
  worktree?: string;      // P1: ephemeral git worktree path (live task workers); absent → shares repo root
  cycle?: string;         // cycle dir (sentinels + evidence), keyed by session
  stageKey?: string;      // current pipeline stage key (planning/implementing/curl/verify/done)
  needsInput?: boolean;   // idle while the task isn't done → waiting for the user
  stages?: WfStep[];      // this worker's resolved stepper steps (per-launch subset)
  verifyFailure?: { stageKey: string; output: string }; // P2: a stage's verifyCmd gate exhausted its retries
  contextPressure?: { tokens?: number; note: string };  // P4: pane under context pressure (auto-compact / /clear)
  // ---- Modo Driver: ventana tmux de 4 panes orquestada por un Claude driver real ----
  mode?: "scripted" | "driver"; // default (undefined) = scripted; mismo patrón opcional que kind
  reviewTool?: "codex" | "agent"; // sólo si mode === "driver": qué corre en el pane de review
  panes?: DriverPanes;            // ids %N de tmux por rol; la fuente de verdad es tmux
  // Salud del driver. Excluyentes por precedencia (driverDown > parked > stalled): las tres
  // piden acciones OPUESTAS del operador, por eso no se colapsan en needsInput.
  driverDown?: boolean;           // el claude del pane driver murió; los hermanos pueden seguir corriendo
  parked?: { resetAt?: string };  // el worker se auto-parqueó por límite de uso (===WORKER-PARKED-LIMIT===)
  stalled?: { minutes: number };  // idle sin sentinel nuevo desde hace N minutos (señal blanda)
}

/**
 * Metadato persistido de una adopción (F2/T2), en `<cycle>/adopted.json`. La AUTORIDAD real
 * vive en tmux (`@cowork-adopted` en la propia sesión, T2); este archivo es el detalle
 * (cycle dir, workflow congelado) — mismo patrón que `stages.ts:118-123` documenta para los
 * artefactos de auditoría.
 */
export interface AdoptionRecord {
  version: 1;
  session: string;
  repo: string;             // clave de repos.json, NUNCA una ruta libre
  cwd: string;               // realpath resuelto y contenido en una raíz permitida
  paneId: string;            // %N
  sessionCreatedAt: number;  // ms epoch — invalida un adopted.json rancio
  adoptedAt: number;
  workflow: WorkflowConfig;  // flow congelado; verifyAfter forzado a []
}

/** Ids de pane tmux (%N) de la ventana driver, por rol. Estables mientras viva el pane. */
export interface DriverPanes {
  driver: string;
  worker: string;
  review: string;
  verify: string;
}

// PANE_ROLES vive en tmux.ts (es una constante en runtime, no sólo un tipo). Se re-exportan los
// tipos desde aquí para que el par espejado server/web tenga una sola lista de roles. Type-only ⇒
// sin ciclo (tmux.ts no importa este archivo).
export type { PaneRole, PaneStatus };

/**
 * Estado de UN pane de la ventana driver, para la lista por pane de la vista ⌘ Sessions. No vive
 * en el Worker ni en el Snapshot: se deriva bajo demanda (igual que driverDown/parked/stalled) y
 * viaja por su propio endpoint, porque `hint` cambia en cada poll y engordaría el stream de SSE.
 */
export interface PaneView {
  role: PaneRole;
  paneId: string;         // %N — informativo para la UI; el cliente NUNCA lo manda de vuelta
  status: PaneStatus;     // working | idle | shell ("sin arrancar", NO caído) | gone
  hint: string;           // última línea significativa del pane
  contextPressure?: { tokens?: number; note: string };
}

/**
 * Acción/flujo definido por el usuario (opción A). Cada acción = un botón en las tareas
 * con su prompt custom, etapas propias (o inheritWorkflow → workflow global/por-repo) y flags.
 * Store editable en data/actions.json (server/src/actions.ts). Desacoplada del tablero como research.
 */
export interface CustomAction {
  key: string;                     // slug único
  label: string;                   // texto del botón
  icon: string;                    // emoji
  prompt: string;                  // prompt propio (placeholders {title}{key}{repo}{body}{url}{ref}{cycle}{ev}{steps}{verifier}{var:KEY})
  stages: WfStage[];               // etapas propias (ignoradas si inheritWorkflow)
  verifyAfter: string[];
  inheritWorkflow: boolean;        // true → usa el workflow global/por-repo (resolveFlow)
  readOnly: boolean;               // reforzado por el prompt; el flag es informativo (label)
  showOn: ("row" | "preview")[];   // dónde aparece el botón (default ambos)
}

export interface Integration {
  name: string;
  status: "connected" | "pilot" | "roadmap";
}

export type TaskSource = "clickup-live" | "clickup-seed" | "mock";

export interface Snapshot {
  tasks: Task[];
  workers: Worker[];
  integrations: Integration[];
  mode: "simulated" | "live";
  taskSource: TaskSource;
  lastSync: number | null;
  pins: string[];         // task ids pinned as "today's plan"
  order: string[];        // manual ordering of tasks (secondary sort within priority)
  stages: WfStep[];       // composable workflow steps (drives the visual stepper)
}

export interface WfStep {
  key: string;
  label: string;
  icon: string;
}

// ---- Inventario tmux (F1). Espejo manual en web/src/types.ts ----
// El espejo es manual y el desajuste es SILENCIOSO: esto viaja como JSON, sin validación en la
// frontera. Si cambias uno, cambia el otro en el mismo commit.

export interface TmuxPaneInfo {
  id: string;            // "%12" — identidad estable; NUNCA el índice: tmux los renumera al
                         // morir un pane y acabarías apuntando a otro sin ningún error visible
  windowIndex: number;
  command: string;       // claude renombra su proceso a la versión ("2.1.220"), no a "claude"
  title: string;
  role: string | null;   // @cowork-role; null = sin rol asignado
  engine?: PaneEngine;   // derivado de una captura disponible; ausente sin señal confiable
  active: boolean;
  /** La ventana del pane es la actual de la sesión; ausente en inventarios anteriores al campo. */
  windowActive?: boolean;
}

/** Etiqueta local para operar una sesión sin alterar su identificador real en tmux. */
export interface SessionPresentation {
  title: string;
  repo: string | null;
}

/** Prioridad de atención viva: una decisión bloqueada siempre gana a trabajo en curso. */
export type AttentionLevel = "decision" | "working" | "idle" | "shell" | "gone";

export interface SessionAttention {
  level: AttentionLevel;
  paneId?: string;   // %N que determinó el rollup; la UI sólo lo muestra, nunca lo opera
  question?: string; // sólo para decision: la pregunta concreta que detuvo el pane
  since?: number;    // ms epoch; es estado vivo, no un dato histórico persistido
}

/** Aviso best-effort de la TUI; no representa una cuota ni un porcentaje oficial. */
export interface SessionUsageLimit {
  tool: "claude" | "codex";
  state: "approaching" | "reached";
  resetAt?: string;
}

/** Una etapa del flujo con su estado, tal como lo dice el cycle dir. Ver flow-progress.ts. */
export interface FlowStageProgress {
  key: string;
  label: string;
  icon?: string;
  executor?: string;
  status: "done" | "current" | "pending" | "failed";
  /** Cumplida: cuándo se cerró. En curso: cuándo empezó (el cierre de la anterior). */
  at?: number;
  /** Intentos gastados de verifyCmd; sólo viaja con `failed`. */
  attempts?: number;
  /**
   * `gate-sin-entregar`: el veredicto de un gate no se le pudo entregar al worker (verify notify
   * "failed"). `gate-agotado`: el gate de merge falló con todos sus intentos gastados.
   */
  attention?: "gate-sin-entregar" | "gate-agotado";
  /**
   * Sólo en etapas con gate de merge: lo que el gate está haciendo aunque el centinela de la etapa
   * ya exista (el worker lo toca ANTES de que el gate corra). `failed` va con `status: "failed"`.
   */
  gate?: "queued" | "running" | "failed";
  /** Razón del FAIL del gate de merge (sucio, timeout, entorno…); sólo con `gate: "failed"`. */
  reason?: string;
  /** Aprobación manual explícita; nunca se confunde con un PASS producido por el gate. */
  override?: { by: string; at: number };
}

export interface SessionFlow {
  workflow?: string;
  done: number;
  total: number;
  stages: FlowStageProgress[];
}

export interface TmuxSessionInfo {
  name: string;
  kind: "managed" | "foreign";
  windows: number;
  panes: TmuxPaneInfo[];
  createdAt: number;     // epoch ms (tmux da segundos; se multiplica al parsear)
  attached: boolean;
  adopted: boolean;       // derivado de @cowork-adopted en el inventario (T3)
  presentation?: SessionPresentation;
  /** Petición inicial persistida para una sesión workflow; ausente en terminales y sesiones ajenas. */
  request?: string;
  attention?: SessionAttention;
  usageLimit?: SessionUsageLimit;
  /** Avance del flujo; sólo en sesiones gestionadas con workflow. */
  flow?: SessionFlow;
  /** Gestionada pero sin nada anotado en su cycle dir: adoptarla es lo que le da un flujo. */
  unrecorded?: boolean;
  /** Sólo gestionadas con repo conocido: pendientes de ese repo y estado de la destilación. */
  memory?: SessionMemoryInfo;
  /** Sólo gestionadas con repo conocido: estado de la parte de skill (skills aprendidas). */
  skills?: SessionSkillInfo;
}

// ---- Preflight (F1). Espejo manual en web/src/types.ts ----

export type CheckLevel = "ok" | "warn" | "fail";

export interface PreflightCheck {
  key: string;
  label: string;
  level: CheckLevel;
  detail: string;
  note?: string;   // qué hacer; sólo se rellena cuando level !== "ok"
}

// ---- Memoria por repo (spec 2026-09-29). Espejo manual en web/src/types.ts ----

export type DistillStatus = "running" | "done" | "failed" | "skipped";

export interface DistillState {
  status: DistillStatus;
  repo: string;
  /** ms epoch del último cambio de estado. */
  at: number;
  /** Sólo en failed. */
  error?: string;
  /** Sólo en skipped: por qué no se destiló. */
  reason?: string;
  /** Sólo en done: entradas nuevas que quedaron pendientes. */
  proposed?: number;
}

export interface SessionMemoryInfo {
  repo: string;
  pending: number;
  distill: DistillState | null;
}

// ---- Skills aprendidas (spec 2026-09-30). Espejo manual en web/src/types.ts ----

/** Parte de skill de una sesión: subcampo `skill` de su entrada en <dataDir>/memory/state.json. */
export interface SkillDistillState {
  status: DistillStatus;
  at: number;
  /** Sólo en done: la propuesta que quedó pendiente. */
  proposalId?: string;
  /** Sólo en skipped. */
  reason?: string;
  /** Sólo en failed. */
  error?: string;
}

export interface SessionSkillInfo {
  repo: string;
  state: SkillDistillState | null;
}
