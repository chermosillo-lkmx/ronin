export type TmuxDiagnosticCode = "TMUX_NOT_FOUND" | "TMUX_SERVER_UNREACHABLE" | "TMUX_INVENTORY_FAILED";

export interface TmuxDiagnostic {
  code: TmuxDiagnosticCode;
  detail: string;
}

export interface TmuxInventoryResult {
  sessions: TmuxSessionInfo[];
  diagnostic: TmuxDiagnostic | null;
}

export interface SessionCleanupReport {
  kind: "managed" | "foreign";
  worktree: { status: "removed" | "kept" | "none"; path?: string; branch?: string; reason?: string };
  cycleDir: { status: "removed" | "kept" | "none"; path?: string };
  containers: { removed: string[]; failed: string[]; skipped?: string };
}

// Espejo de server/src/types.ts (T2). El detalle persistido de una adopción; la autoridad
// real vive en tmux (@cowork-adopted), esto sólo informa a la UI.
export interface AdoptionRecord {
  version: 1;
  session: string;
  repo: string;
  cwd: string;
  paneId: string;
  sessionCreatedAt: number;
  adoptedAt: number;
  workflow: WorkflowConfig;
}

// Espejo de server/src/types.ts (que a su vez re-exporta PaneRole/PaneStatus de tmux.ts, donde
// PANE_ROLES es constante en runtime). Aquí se declaran literales porque el espejo es manual.
export interface WfStep {
  key: string;
  label: string;
  icon: string;
}

export interface WfStage extends WfStep {
  instruction?: string;
  summary?: string;            // «qué revisa» para negocio (máx. 240 car. en el servidor)
  role?: "impl";               // marca la etapa de implementación (dispara el switch de modelo)
  executor?: "claude" | "codex" | "agy"; // espejo manual de server/src/workflow.ts
  model?: string;               // modelo opcional del ejecutor de la etapa
  verifyCmd?: string;          // P2: gate pass/fail (solo override por-repo; ejecuta shell)
  maxRetries?: number;         // P2: reintentos antes de marcar la etapa como fallida
}

export interface WfInput {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
}

export interface WorkflowConfig {
  stages: WfStage[];
  verifyAfter: string[];
  inputs?: WfInput[];
}

export interface WorkflowCatalogItem {
  id: string;
  name: string;
  config: WorkflowConfig;
  updatedAt: number;
}

export interface WorkflowCatalog {
  version: 1;
  items: WorkflowCatalogItem[];
}

export interface PromptTemplate {
  key: string;
  label: string;
  template: string;          // texto efectivo (override o default)
  isDefault: boolean;
  placeholders: string[];
  warning?: string;          // p. ej. una plantilla memory sin el triaje de skills
}

export interface ReportMeta {
  name: string;                    // daily-2026-07-02 | weekly-2026-W27
  kind: "daily" | "weekly";
  date: string;                    // periodo (fecha o AAAA-Www)
  ts: number;                      // mtime ms
  size: number;
}

export interface ReposConfig {
  defaultPath: string;
  repos: { key: string; path: string }[];
}

export interface TrustedRoots {
  roots: string[];
  source: "env" | "settings";
}

export interface RepoOverrideConfig {
  workflow: WorkflowConfig | null;   // null = hereda el default global
  vars: Record<string, string>;
  startCommand: string;              // "" = usa CLAUDE_CMD
  setupCommand: string;              // "" = no provisiona worktrees
  kbPath: string;                    // "" = detecta convenciones conocidas
  plannerModel: string;              // "" = hereda COWORK_PLANNER_MODEL
  workerModel: string;               // "" = hereda COWORK_WORKER_MODEL
  usesDefaultWorkflow: boolean;
  skills: SkillRef[];
}

export type EngineTool = "claude" | "codex" | "agy";
export interface EngineChoice {
  tool: EngineTool;
  model?: string;
}

/** Repo cuyo contrato de API se define con el backend builder; `serviceUrl` apunta al servicio local. */
export interface ApiRepo { repo: string; serviceUrl?: string }
export interface BackendBuilderSettings { backendBuilderDir: string; apiRepos: ApiRepo[] }
export interface BuilderStatus {
  state: "running-own" | "running-external" | "starting" | "failed" | "stopped";
  dir: string;
  error?: string;
  hint: string;
}

/** Rechazo del operador a un skip de «Definir API». */
export interface SkipRejection { reason: string; by: string; at: number }
/** Lo que la sesión declaró en «Definir API» (`api-design.json`); `prDone`: la etapa `pr` ya terminó. */
export type ContractState = (
  | { kind: "none" }
  | { kind: "module"; module: string }
  | { kind: "skip"; reason: string; rejected?: SkipRejection }
) & { prDone: boolean };
/** `GET /api/backend-builder/sessions/:name/contract`. */
export type SessionContract = ContractState & {
  repo?: string;
  isApiRepo: boolean;
  builder: BuilderStatus;
  /** Origen de la UI del builder (`http://127.0.0.1:<puerto>`), del `config.json` de su carpeta. */
  builderUrl?: string;
  serviceUrl?: string;
};

/** Campo de un endpoint en la forma comparable; `type` es legible (`uuid`, `string[]`, `object{a,b}`). */
export interface EndpointField { name: string; type: string; required?: boolean }
/** Un endpoint (lo de hoy o lo que dice el OpenAPI del servicio) en la forma comparable. */
export interface EndpointShape {
  method: string;
  path: string;
  pathParams: EndpointField[];
  queryParams: EndpointField[];
  body: EndpointField[];
  bodyIsArray: boolean;
  response: { status: number; fields: EndpointField[]; isArray: boolean };
  errors: number[];
  permission?: string;
}
/** Lo que el servicio no expone y por eso no se comparó. */
export type UncheckedAspect = "errors" | "permission";
export interface FieldDiff { where: string; kind: "added" | "removed" | "changed"; current?: string; service?: string }
/** `GET /api/backend-builder/openapi-check`: lo de hoy contra el servicio corriendo. */
export type OpenApiCheck =
  | { state: "match"; unchecked: UncheckedAspect[] }
  | { state: "differs"; diffs: FieldDiff[]; service: EndpointShape; unchecked: UncheckedAspect[] }
  | { state: "unverified"; why: "no-url" | "unreachable" | "timeout" | "invalid-json" | "operation-not-found" | "unresolvable" };

// ---- Módulo del backend builder (espejo de tools/backend-builder/store.py, `GET /api/modules/<id>`) ----
/** Estado de un endpoint o tabla en revisión. */
export type BuilderItemStatus = "in_review" | "changes_requested" | "approved";
/** Estado del módulo completo. */
export type BuilderModuleStatus = "empty" | "in_review" | "validated" | "sent_to_build";
/** Comentario del hilo; `david` es César y `analyst` el agente. */
export interface BuilderComment {
  id: string;
  at: string;
  author: string;
  kind: string;
  text: string;
  revision: number;
  handled: boolean;
}
export interface BuilderHistoryEntry { revision: number; at: string; note: string; spec: unknown; author?: string }
/** Parámetro o campo de body/respuesta de un endpoint. */
export interface BuilderField { name: string; type: string; required?: boolean; description?: string }
export interface BuilderEndpointError { status: number; type?: string; when?: string }
export interface BuilderEndpointTable { name: string; effect: "insert" | "update" | "delete" | "read"; note?: string }
/** Spec de un endpoint (también la forma de `current`, lo de hoy). */
export interface BuilderEndpointSpec {
  id: string;
  method: string;
  path: string;
  summary: string;
  description?: string;
  group?: string;
  permission?: string;
  change?: "new" | "change";
  path_params?: BuilderField[];
  query_params?: BuilderField[];
  body?: { example?: unknown; fields?: BuilderField[] } | null;
  response: { status: number; example?: unknown; fields?: BuilderField[] };
  errors?: BuilderEndpointError[];
  tables?: BuilderEndpointTable[];
  rules?: string[];
  liebre_api_calls?: string[];
  open_questions?: string[];
  owner_module?: string;
  reason?: string;
}
export interface BuilderEndpoint {
  id: string;
  spec: BuilderEndpointSpec;
  /** Cómo es hoy el endpoint; sólo con `spec.change === "change"`. */
  current?: BuilderEndpointSpec | null;
  previous_spec: BuilderEndpointSpec | null;
  revision: number;
  status: BuilderItemStatus;
  change_note?: string;
  history: BuilderHistoryEntry[];
  comments: BuilderComment[];
  approved_at?: string;
  approved_revision?: number;
}
export interface BuilderColumn {
  name: string;
  type: string;
  null: boolean;
  fk?: { table: string; column?: string } | null;
  values?: string[] | null;
  default?: unknown;
  note?: string;
  description?: string;
}
export interface BuilderConstraint { kind: string; columns: string[]; expression?: string; references?: string; on_delete?: string }
export interface BuilderTableSpec { name: string; summary?: string; columns: BuilderColumn[]; constraints?: BuilderConstraint[] }
export interface BuilderTable {
  /** `t:<nombre>`. */
  id: string;
  spec: BuilderTableSpec;
  previous_spec: BuilderTableSpec | null;
  /** Columnas en la base local al publicarse por primera vez; null = tabla nueva. */
  before?: BuilderColumn[] | null;
  before_constraints?: BuilderConstraint[];
  change: "new" | "change";
  revision: number;
  status: BuilderItemStatus;
  change_note?: string;
  history: BuilderHistoryEntry[];
  comments: BuilderComment[];
  added_by?: string;
}
export interface BuilderCounts { in_review: number; changes_requested: number; approved: number; total: number }
export interface BuilderModule {
  id: string;
  title: string;
  summary?: string;
  /** `epv module-put` la guarda como texto; módulos viejos pueden traer lista. */
  notes?: string | string[];
  endpoints: BuilderEndpoint[];
  tables?: BuilderTable[];
  comments: BuilderComment[];
  status: BuilderModuleStatus;
  version?: number;
  sent_at?: string | null;
  counts?: BuilderCounts;
  table_counts?: BuilderCounts;
  tables_missing?: string[];
}

export interface KnowledgeBaseInfo {
  exists: boolean;
  /** Ruta relativa elegida o detectada; vacía cuando no hay KB. */
  relativePath: string;
  files: number;
  bytes: number;
  candidates: string[];
}

export interface KnowledgeBaseGeneration {
  status: "running" | "ok" | "failed";
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
}

export type SkillRoot = "global" | "learned" | "repo-claude" | "repo-skills";
export interface SkillRef {
  root: SkillRoot;
  name: string;
  sourceRepo?: string;
}
export interface SkillSummary {
  ref: SkillRef;
  name: string;
  description: string;
  valid: boolean;
  error?: string;
  /** "modified" = una learned cuyo SKILL.md ya no coincide con el hash aprobado (no entra al índice). */
  integrity?: "ok" | "modified";
  version?: number;
  uses?: number;
}
export interface SkillDocument extends SkillSummary {
  content: string;
  valid: true;
}

// ---- Inventario tmux + preflight (F1). Espejo MANUAL de server/src/types.ts ----
// El desajuste sería silencioso: viaja como JSON sin validación en la frontera. Si cambias uno,
// cambia el otro en el mismo commit.

export interface TmuxPaneInfo {
  id: string;
  windowIndex: number;
  command: string;
  title: string;
  role: string | null;
  engine?: PaneEngine;
  active: boolean;
  /** La ventana del pane es la actual de la sesión; ausente en inventarios anteriores al campo. */
  windowActive?: boolean;
}

/** Espejo de server/src/engine-detect.ts; se deriva del contenido capturado del pane. */
export interface PaneEngine {
  tool: "claude" | "codex" | "agy";
  model?: string;
}

/** Etiqueta local para operar una sesión sin alterar su identificador real en tmux. */
export interface SessionPresentation {
  title: string;
  repo: string | null;
}

export type AttentionLevel = "decision" | "working" | "idle" | "shell" | "gone";

export interface SessionAttention {
  level: AttentionLevel;
  paneId?: string;
  question?: string;
  since?: number;
}

/** Espejo de server/src/types.ts: aviso best-effort de la TUI, nunca una cuota oficial. */
export interface SessionUsageLimit {
  tool: "claude" | "codex";
  state: "approaching" | "reached";
  resetAt?: string;
}

export interface TmuxSessionInfo {
  name: string;
  kind: "managed" | "foreign";
  windows: number;
  panes: TmuxPaneInfo[];
  createdAt: number;
  attached: boolean;
  adopted: boolean; // derivado de @cowork-adopted en el inventario (T3)
  presentation?: SessionPresentation;
  request?: string;
  attention?: SessionAttention;
  usageLimit?: SessionUsageLimit;
  flow?: SessionFlow;
  /** Gestionada pero sin nada anotado en su cycle dir: adoptarla es lo que le da un flujo. */
  unrecorded?: boolean;
  /** Pendientes del repo y estado de la destilación (sólo gestionadas con repo conocido). */
  memory?: SessionMemoryInfo;
  /** Estado de la parte de skill (sólo gestionadas con repo conocido). */
  skills?: SessionSkillInfo;
}

// Espejo de server/src/types.ts. Lo calcula flow-progress.ts leyendo el cycle dir.
export interface FlowStageProgress {
  key: string;
  label: string;
  icon?: string;
  executor?: string;
  status: "done" | "current" | "pending" | "failed";
  /** Cumplida: cuándo se cerró. En curso: cuándo empezó. */
  at?: number;
  attempts?: number;
  /** Veredicto sin entregar / intentos agotados del gate de merge. Espejo de server/src/types.ts. */
  attention?: "gate-sin-entregar" | "gate-agotado";
  /** Estado del gate de merge aunque la etapa esté cumplida. Espejo de server/src/types.ts. */
  gate?: "queued" | "running" | "failed";
  reason?: string;
  override?: { by: string; at: number };
}

export type GateLane = "heavy" | "light";

export interface GateRunView {
  session: string;
  stage: string;
  lane: GateLane;
  cmd: string;
  startedAt: number;
  elapsedMs: number;
  attempt: number;
  maxRetries: number;
  mergeGate: boolean;
}

export interface GateQueueView {
  session: string;
  stage: string;
  lane: GateLane;
  cmd: string;
  queuedAt: number;
  mergeGate: boolean;
}

export interface GateSlotUsage {
  max: number;
  used: number;
  free: number;
}

/** Sesión de workflow que declaró «sin contrato nuevo» en «Definir API». */
export interface GateSkipView {
  session: string;
  reason: string;
  at?: number;
  rejected?: { reason: string; by: string; at: number };
  rejectable: boolean;
  blockedReason?: string;
}

export interface GatesSnapshot {
  running: GateRunView[];
  queue: GateQueueView[];
  slots: { heavy: GateSlotUsage; light: GateSlotUsage };
  skips: GateSkipView[];
}

export interface SessionFlow {
  workflow?: string;
  done: number;
  total: number;
  stages: FlowStageProgress[];
}

export type CheckLevel = "ok" | "warn" | "fail";

export interface PreflightCheck {
  key: string;
  label: string;
  level: CheckLevel;
  detail: string;
  note?: string;
}

// ---- Test harness (espejo de server/src/test-harness/model.ts + service.ts; sólo formas PÚBLICAS) ----

export type TestSuite = "unit" | "e2e" | "api" | "browser";
export type TestRunStatus = "queued" | "running" | "passed" | "failed" | "error" | "timeout" | "cancelled" | "blocked";
export type TestCellState = "unconfigured" | "never_run" | TestRunStatus;

export interface TestCommandSpec {
  program: string;
  args: string[];
}

export interface TestSuiteConfig {
  command: TestCommandSpec;
  cwd?: string;
  timeoutMs: number;
  junitPath?: string;
  coberturaPath?: string;
  lcovPath?: string;
}

/** Perfil tal como lo publica el server: NOMBRES de variable, nunca valores. */
export interface TestPublicProfile {
  name: string;
  variables: string[];
  apiBaseUrl?: string;
  allowedOrigins: string[];
  allowMutations: boolean;
}

export interface TestRepoConfig {
  repo: string;
  configured: boolean;
  profiles: TestPublicProfile[];
  suites: Partial<Record<TestSuite, TestSuiteConfig>>;
}

export interface TestCoverage {
  status: "reported" | "not_reported" | "invalid" | "not_applicable";
  lines?: number;
  branches?: number;
  reason?: string;
}

export interface TestTotals {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
}

export type TestCaseStatus = "passed" | "failed" | "error" | "skipped";

export interface TestCase {
  id: string;
  name: string;
  classname?: string;
  status: TestCaseStatus;
  durationMs?: number;
  message?: string;
  detail?: string;
  stdout?: string;
}

export interface TestCasesFile {
  runId: string;
  cases: TestCase[];
  truncated: boolean;
}

export interface TestTrigger {
  session?: string;
  ticket?: string;
  commit?: string;
  branch?: string;
  worktree?: string;
  source: "explicit" | "derived" | "mixed";
}

export interface TestRun {
  runId: string;
  source?: "harness" | "agent";
  batchId?: string;
  repo: string;
  suite: TestSuite;
  profile: string;
  status: TestRunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  command?: TestCommandSpec;
  cwd?: string;
  totals?: TestTotals;
  totalsReason?: string;
  coverage?: TestCoverage;
  failures?: { name: string; classname?: string; message: string }[];
  cases?: { total: number; truncated: boolean };
  trigger?: TestTrigger;
  stdout?: string;
  stderr?: string;
  artifacts?: string[];
  reason?: string;
}

export interface TestMatrixCell {
  suite: TestSuite;
  state: TestCellState;
  source?: "harness" | "agent";
  runId?: string;
  finishedAt?: string;
  durationMs?: number;
  totals?: TestTotals;
  coverage?: TestCoverage;
  reason?: string;
}

export interface TestMatrixRow {
  repo: string;
  configured: boolean;
  profiles: string[];
  cells: Record<TestSuite, TestMatrixCell>;
}

export type TestSelection =
  | { kind: "suites"; repo: string; profile: string; suites: TestSuite[] }
  | { kind: "all"; profile: string }
  | { kind: "failed"; profile: string };

export interface TestStartResult {
  batchId?: string;
  runIds: string[];
}

// ---- Workflow insights (espejo de server/src/workflow-insights/model.ts) ----
export type ProposalStatus = "proposed" | "accepted" | "dismissed";

export interface WorkflowProposal {
  id: string;
  analysisId: string;
  name: string;
  rationale: string;
  evidence: string[];
  config: WorkflowConfig;
  status: ProposalStatus;
  createdAt: string;
  catalogId?: string;          // sólo al aceptar
}

export interface WorkflowAnalysis {
  id: string;
  from: string;                // ISO
  to: string;                  // ISO
  status: "running" | "done" | "error";
  createdAt: string;
  finishedAt?: string;
  proposalIds: string[];
  discarded: { name?: string; reason: string }[];
  error?: string;
  signals: { tasks: number; commits: number; evidenceFiles: number };
}

// ---- Memoria por repo. Espejo manual de server/src/memory.ts y server/src/types.ts ----

export type MemoryKind = "comando" | "trampa" | "preferencia" | "decision" | "arquitectura";
export type MemoryStatus = "pending" | "active" | "discarded";
export type MemoryAction = "approve" | "discard" | "edit";

export interface MemoryEntry {
  id: string;
  text: string;
  kind: MemoryKind;
  source: string;
  createdAt: number;
  updatedAt: number;
  status: MemoryStatus;
  uses: number;
}

export interface KbSuggestion {
  id: string;
  text: string;
  source: string;
  createdAt: number;
}

export interface RepoMemoryView {
  repo: string;
  enabled: boolean;
  globalEnabled: boolean;
  entries: MemoryEntry[];
  kbSuggestions: KbSuggestion[];
  preview: { text: string; bytes: number; maxBytes: number; omitted: number };
}

export type DistillStatus = "running" | "done" | "failed" | "skipped";

export interface DistillState {
  status: DistillStatus;
  repo: string;
  at: number;
  error?: string;
  reason?: string;
  proposed?: number;
}

export interface SessionMemoryInfo {
  repo: string;
  pending: number;
  distill: DistillState | null;
}

// ---- Skills aprendidas. Espejo manual de server/src/learned-skills.ts y server/src/types.ts ----

export type SkillWarning =
  | "menciona-repo"
  | "url-externa"
  | "comentario-html"
  | "comando-destructivo"
  | "ruta-sensible"
  | "exfiltracion"
  | "salta-controles"
  | "nombre-ajustado";
export type SkillProposalKind = "new" | "update";
export type SkillProposalAction = "approve" | "discard" | "edit";

export interface SkillProposalSummary {
  id: string;
  kind: SkillProposalKind;
  name: string;
  repo: string;
  source: string;
  description: string;
  warnings: SkillWarning[];
  createdAt: number;
}

export interface SkillProposalDetail extends SkillProposalSummary {
  changes: string;
  content: string;
  contentHash: string;
  base?: { content: string; hash: string };
  diff?: string;
}

export interface SkillResolution {
  proposal: SkillProposalSummary & { status: "pending" | "approved" | "discarded" };
  skill?: { name: string; version: number; hash: string; kind: SkillProposalKind; repo: string };
}

export interface SkillLearningView {
  repo: string;
  enabled: boolean;
  globalEnabled: boolean;
}

export interface SkillDistillState {
  status: DistillStatus;
  at: number;
  proposalId?: string;
  reason?: string;
  error?: string;
}

export interface SessionSkillInfo {
  repo: string;
  state: SkillDistillState | null;
}

export interface TelegramRepoRow { repo: string; hasTopic: boolean }
export interface TelegramGroupInfo { title: string; isForum: boolean; botIsAdmin: boolean; canManageTopics: boolean }
export interface TelegramStatus {
  step: 1 | 2 | 3 | 4 | "done";
  botUsername?: string;
  userLinked: boolean;
  group?: TelegramGroupInfo;
  repos: TelegramRepoRow[];
  lastError?: string;
  connected: boolean;
}

/** Espejo de `server/src/runs/model.ts`: veredicto de una ejecución de workflow. */
export type RunOutcome = "delivered" | "delivered-intervention" | "blocked" | "done-no-pr" | "running" | "closed-unfinished";
/** Espejo de `RunSummary` del servidor (`GET /api/runs?workflowId=…`). */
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
