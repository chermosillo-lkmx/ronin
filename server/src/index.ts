import cors from "cors";
import express from "express";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LEARNED_SKILLS, MEMORY, PERF, PORT, REPORT_SCHEDULE, VERIFY_GATE } from "./config.js";
import { getJournal, getPerfRecorder, perfReport, stageSnapshotOf, startPerfRecorder } from "./perf/service.js";
import { createLegacyDelivery } from "./runs/delivery.js";
import { createRunsRouter } from "./runs/routes.js";
import { adoptSession, releaseAdoption } from "./engine.js";
import { AdoptCommitError, AdoptValidationError, type AdoptErrorCode } from "./adopt.js";
import {
  capturePaneAnsi,
  capturePanesTail,
  deliverText,
  focusSessionPane,
  hasSession,
  killSession,
  listSessionPaneIds,
  paneMembership,
  parsePaneRoleParam,
  readAdoptedMark,
  readPaneGeometry,
  serializePerSession,
  openTerminal,
  MAX_PANE_KEYS_BYTES,
} from "./tmux.js";
import { classifySession } from "./sessions.js";
import { isSafeSessionName } from "./session-name.js";
import { isReplyText, readHistory, recordEvent, recordReply } from "./history.js";
import { generateReport, listReports, readReport, BadRequest } from "./reports.js";
import { createTelegramRuntime, type TelegramRuntime, type TelegramRuntimeDeps } from "./telegram/service.js";
import { createTelegramApi } from "./telegram/api.js";
import { createTelegramRouter } from "./telegram/routes.js";
import { createTelegramStore } from "./telegram/store.js";
import { startReportSchedule } from "./report-schedule.js";
import { cycleDirForSession, readCycleRepo } from "./stages.js";
import { attachSessionMemory, attachSessionSkills, createSessionInfoReader, getDefaultDistiller, sessionRepo, startMemoryDistiller, type Distiller } from "./memory-distiller.js";
import { decorateSkillSummaries, defaultLearnedSkillStore, LearnedSkillError, type LearnedSkillStore } from "./learned-skills.js";
import { defaultMemoryStore, MemoryError, memoryView, type MemoryStore, type RepoMemory } from "./memory.js";
import { gateConfigFrom, realVerifyDriverDeps } from "./verify-driver-deps.js";
import { startVerifyDriver, type DriverDeps } from "./verify-driver.js";
import { createGatesRouter } from "./gate-routes.js";
import type { GatePanel } from "./gate-panel.js";
import { startTtyd } from "./ttyd.js";
import { getWorkflow, saveWorkflow, validateStages, WorkflowValidationError, type WorkflowConfig } from "./workflow.js";
import { createWorkflowCatalogItem, deleteWorkflowCatalogItem, findWorkflowCatalogItem, importWorkflowCatalogItem, loadWorkflowCatalog, updateWorkflowCatalogItem } from "./workflow-catalog.js";
import { readPromptConfig, resetPromptTemplate, savePromptTemplate } from "./prompts.js";
import { listRepos, readRepoConfig, resolveCwd, saveRepoConfig } from "./repos.js";
import { getRepoGate, readRepoConfigFull, saveRepoOverrides } from "./repo-config.js";
import { readBackendBuilderSettings, readEngine, readGateSettings, readMainHealthSettings, saveAllowedRoots, saveBackendBuilderSettings, saveEngine, type BackendBuilderSettings } from "./settings.js";
import { createBuilderProbe, createBuilderSupervisor, readBuilderPort, type BuilderStatus, type BuilderSupervisor } from "./backend-builder/supervisor.js";
import { createBuilderProxy } from "./backend-builder/proxy.js";
import { createContractRouter } from "./backend-builder/routes.js";
import { engineInvocation, type EngineChoice } from "./engine-config.js";
import { trustedRoots } from "./repo-roots.js";
import { ensureCapabilityToken, readCapabilityToken, requireCapability } from "./capability.js";
import { constantTimeEqual, corsOptions, requireLocalOrigin } from "./security.js";
import { runPreflight } from "./preflight.js";
import { listAllSessions, readTmuxInventory } from "./sessions.js";
import { launchManagedSession, SessionLaunchError } from "./session-launch.js";
import { createSessionPresentationStore, SessionPresentationError } from "./session-presentation.js";
import { archiveSkill, createSkill, listSkills, readSkill, SkillError, updateSkill } from "./skills.js";
import { DATA_DIR, dataPath } from "./data-dir.js";
import { createHarnessStore } from "./test-harness/config.js";
import { HarnessValidationError, parseSelection } from "./test-harness/model.js";
import { createTestHarnessService, HarnessError, type TestHarnessService } from "./test-harness/service.js";
import { handleMcp } from "./mcp.js";
import { createSessionPort } from "./mcp-session-port.js";
import type { McpSessionPort } from "./mcp-sessions.js";
import { createMemoryPort, type McpMemoryPort } from "./mcp-memory.js";
import { createSkillPort, type McpSkillPort } from "./mcp-skills.js";
import { withMcpConfig, writeAgentMcpConfig } from "./agent-mcp.js";
import { runClaudeP } from "./claude-p.js";
import { createAnalyzer, type Analyzer } from "./workflow-insights/analyzer.js";
import { InsightsError, parseRange, type ProposalStatus } from "./workflow-insights/model.js";
import { collectSignals, defaultSignalDeps } from "./workflow-insights/signals.js";
import { createProposalStore, type ProposalStore } from "./workflow-insights/store.js";
import { generateKb, readKbGenerationState, scanKb, zipKb } from "./kb.js";
import { cleanupSession, realCleanupDeps, type CleanupReport } from "./session-cleanup.js";
import { attributeMainHealth } from "./main-health/attribution.js";
import { createIncidentManager, type IncidentLaunchPort } from "./main-health/incident.js";
import { createMainHealthNotifier } from "./main-health/notify.js";
import { createMainHealthRouter } from "./main-health/routes.js";
import { createMainHealthStore } from "./main-health/store.js";
import {
  createMainHealthGitPort,
  createMainHealthWatcher,
  defaultMainHealthRepoRoot,
  runMainHealthMeasurement,
  type MainHealthWatcher,
  type PullRequestCommentInput,
} from "./main-health/watcher.js";

/** T11: an invalid workflow gets an actionable {path, code} alongside the message; any other
 *  thrown error keeps the plain {error} shape every other 400 in this file already uses. */
function workflowErrorBody(e: unknown): { error: string; path?: string; code?: string } {
  if (e instanceof WorkflowValidationError) return { error: e.message, path: e.path, code: e.code };
  return { error: (e as Error).message };
}

/** T12: /validate routes — same strict validateStages as a save, but never persist. */
function respondValidate(res: express.Response, build: () => ReturnType<typeof validateStages>): void {
  try {
    res.json({ ok: true, config: build() });
  } catch (e) {
    const path = e instanceof WorkflowValidationError ? e.path : "";
    const code = e instanceof WorkflowValidationError ? e.code : "INVALID";
    res.status(400).json({ ok: false, error: { path, code, message: (e as Error).message } });
  }
}

/** Workflow insights: los errores tipados ya traen status + code; cualquier otro es un 500. */
function respondInsightsError(res: express.Response, e: unknown): void {
  const status = e instanceof InsightsError ? e.status : 500;
  const code = e instanceof InsightsError ? e.code : "INTERNAL";
  res.status(status).json({ error: (e as Error).message, code });
}

function isProposalStatus(value: unknown): value is ProposalStatus {
  return value === "proposed" || value === "accepted" || value === "dismissed";
}

/** Boundary parser for declared workflow values: only a plain string-to-string map is forwarded. */
function sessionInputsFromBody(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export interface CreateAppOptions {
  /** Gate de verifyCmd inyectable para probar ambas ramas de /api/health. */
  verifyGate?: boolean;
  adoptSession?: typeof adoptSession;
  /** Seams de tests HTTP; producción usa settings.json + la política efectiva. */
  trustedRoots?: {
    read: () => { roots: string[]; source: "env" | "settings" };
    save: (input: unknown) => { roots: string[]; source: "settings" };
  };
  /** Costura de settings del motor para pruebas HTTP sin escribir settings.json. */
  engine?: {
    read: () => EngineChoice;
    save: (input: unknown) => EngineChoice;
  };
  /** Costura de ajustes del backend builder para pruebas HTTP sin escribir settings.json. */
  backendBuilder?: {
    read: () => BackendBuilderSettings;
    save: (input: unknown) => BackendBuilderSettings;
  };
  /** Ejecutable de fondo inyectable: evita arrancar un CLI real en pruebas. */
  runClaudeP?: typeof runClaudeP;
  /** Inyección para tests: un harness con store aislado. Por defecto usa server/data. */
  harness?: TestHarnessService;
  /**
   * Inyección para tests: store + analyzer de workflow insights aislados. `catalogDirectory`
   * redirige el catálogo que leen las propuestas y en el que escribe `accept`, para que un
   * test nunca toque `server/data/workflows.json`.
   */
  insights?: { store: ProposalStore; analyzer: Analyzer; catalogDirectory?: string };
  /** Catálogo aislado para pruebas HTTP; por defecto usa server/data/workflows.json. */
  catalogDirectory?: string;
  /** Dependencias de terminal de sesión aislables: evitan arrancar ttyd/Terminal.app en tests HTTP. */
  terminal?: {
    hasSession?: typeof hasSession;
    startTtyd?: typeof startTtyd;
    openTerminal?: typeof openTerminal;
  };
  /** Costuras de cierre para probar kill + cleanup sin tocar tmux, Docker ni el filesystem real. */
  sessions?: {
    hasSession?: typeof hasSession;
    killSession?: typeof killSession;
    cleanupSession?: (name: string) => Promise<CleanupReport>;
  };
  /** Seams del lanzamiento gestionado y el inventario para pruebas HTTP sin tmux. */
  launchManagedSession?: typeof launchManagedSession;
  /** Gate compartido por el auto-fixer para no reclamar antes de que el server esté listo. */
  mainHealthLaunchReady?: () => Promise<void>;
  readTmuxInventory?: typeof readTmuxInventory;
  /** Puerto de sesiones para /mcp; en producción se construye con las dependencias reales. */
  mcpSessions?: McpSessionPort;
  /** Puerto de memoria para /mcp; en producción usa el store real. */
  mcpMemory?: McpMemoryPort;
  /** Puerto de skills aprendidas para /mcp; en producción usa el store real. */
  mcpSkills?: McpSkillPort;
  /** Registro de respuestas del usuario (evento reply); las pruebas lo espían en vez de escribir history.jsonl. */
  recordReply?: (session: string, text: string) => void;
  /** Costuras de la memoria por repo para pruebas HTTP con un store temporal y un destilador falso. */
  memory?: {
    store?: MemoryStore;
    distiller?: Distiller;
    globalEnabled?: boolean;
    repoOf?: (session: string) => string | null;
  };
  /** Costuras de las skills aprendidas para pruebas HTTP con un store temporal. */
  skills?: {
    store?: LearnedSkillStore;
    globalEnabled?: boolean;
  };
  /** Runtime de Telegram ya construido (tests). `createApp` solo lo guarda: nunca lo arranca. */
  telegram?: TelegramRuntime;
  /** Sustituye partes del runtime de Telegram que construye `createApp` (store, API falsa…). */
  telegramDeps?: Partial<TelegramRuntimeDeps>;
  /** Runtime main-health ya aislado; evita filesystem/Git/tmux reales en pruebas. */
  mainHealth?: { watcher: MainHealthWatcher; router: express.Router };
  /** Factory aislable que recibe exactamente el launch gestionado de este app. */
  createMainHealthRuntime?: (
    app: express.Express,
    launch: IncidentLaunchPort,
  ) => { watcher: MainHealthWatcher; router: express.Router };
  /** Costuras de las rutas KB para pruebas HTTP con un repositorio temporal. */
  kb?: {
    listRepos?: typeof listRepos;
    resolveCwd?: typeof resolveCwd;
    readRepoConfigFull?: (repo: string) => { kbPath: string };
    scanKb?: typeof scanKb;
    zipKb?: typeof zipKb;
    generateKb?: typeof generateKb;
    readGenerationState?: typeof readKbGenerationState;
    downloadsDirectory?: () => string;
    temporaryDirectory?: () => string;
    now?: () => Date;
  };
}

const MAIN_HEALTH_PR_COMMENT = "Ronin detectó una regresión en main y abrió un incidente para corregirla.";

export interface MainHealthCommentExecOptions {
  cwd: string;
  timeout: number;
  signal?: AbortSignal;
}

export type MainHealthCommentExec = (
  command: string,
  args: string[],
  options: MainHealthCommentExecOptions,
) => Promise<void>;

function execGhComment(
  command: string,
  args: string[],
  options: MainHealthCommentExecOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

/** Construye el commenter real sin exponer errores de `gh` ni bloquear PRs posteriores. */
export function createMainHealthPullRequestCommenter(
  deps: { exec?: MainHealthCommentExec } = {},
): (input: PullRequestCommentInput) => Promise<void> {
  const run = deps.exec ?? execGhComment;
  return async (input) => {
    const culprits = new Set(input.attribution.culpritShas.map((sha) => sha.toLowerCase()));
    const prs = new Set<number>();
    for (const commit of input.attribution.commits) {
      if (culprits.has(commit.sha.toLowerCase()) && Number.isInteger(commit.pr) && (commit.pr ?? 0) > 0) prs.add(commit.pr!);
    }

    let failed = false;
    for (const pr of prs) {
      if (input.signal?.aborted) return;
      try {
        await run(
          "gh",
          ["pr", "comment", String(pr), "--body", MAIN_HEALTH_PR_COMMENT],
          { cwd: input.repoDir, timeout: 30_000, signal: input.signal },
        );
      } catch (error) {
        if (input.signal?.aborted || isAbortError(error)) return;
        failed = true;
      }
    }
    if (failed) throw new Error("no pude comentar uno o más PRs de main-health");
  };
}

const MAIN_HEALTH_WORKFLOW_NAME = "claude-plan-codex-impl";

export function resolveMainHealthWorkflowId(catalogDirectory?: string): string | null {
  return loadWorkflowCatalog(catalogDirectory).items.find(
    ({ name }) => name === MAIN_HEALTH_WORKFLOW_NAME,
  )?.id ?? null;
}

function defaultMainHealthRuntime(
  app: express.Express,
  launch: IncidentLaunchPort,
  catalogDirectory?: string,
): { watcher: MainHealthWatcher; router: express.Router } {
  const readSettings = () => readMainHealthSettings();
  const settings = readSettings();
  const store = createMainHealthStore();
  const incidents = createIncidentManager({
    settings,
    workflowId: () => resolveMainHealthWorkflowId(catalogDirectory),
    launch,
  });
  const telegram = app.locals.telegram as TelegramRuntime;
  const watcher = createMainHealthWatcher({
    readSettings,
    store,
    git: createMainHealthGitPort(),
    measure: runMainHealthMeasurement,
    repoRoot: defaultMainHealthRepoRoot(),
    gateConfig: (repo) => gateConfigFrom(readGateSettings(), getRepoGate(repo)),
    attribute: attributeMainHealth,
    incidents,
    notifier: createMainHealthNotifier({ store: telegram.store, runtime: telegram }),
    commentPullRequest: createMainHealthPullRequestCommenter(),
  });
  return {
    watcher,
    router: createMainHealthRouter({ repos: () => readSettings().repos, store, incidents }),
  };
}

function logMainHealthFailure(): void {
  try {
    console.warn("[main-health] no pude encolar la medición");
  } catch {
    // Un logger roto tampoco puede afectar el lanzamiento de la sesión.
  }
}

/** Construye el ejecutor de análisis conservando sus límites y tomando el motor al invocarlo. */
export function runConfiguredClaude(
  read: () => EngineChoice,
  run: typeof runClaudeP = runClaudeP,
): (prompt: string) => Promise<string> {
  return (prompt) => run(prompt, { timeoutMs: 300_000, maxBytes: 256 * 1024, ...engineInvocation(read()) });
}

/** Registra una respuesta con el repo del ciclo, si se conoce. Un nombre inseguro se registra sin repo. */
function recordSessionReplyDefault(session: string, text: string): void {
  let repo = "";
  try {
    repo = readCycleRepo(cycleDirForSession(session)) ?? "";
  } catch {
    /* cycleDirForSession rechaza nombres inseguros: sin repo, pero la respuesta se conserva */
  }
  recordReply(session, text, repo);
}

export function createApp(options: CreateAppOptions = {}): express.Express {
const app = express();
const verifyGate = options.verifyGate ?? VERIFY_GATE;
const engineApi = options.engine ?? { read: readEngine, save: saveEngine };
const backendBuilderApi = options.backendBuilder ?? { read: readBackendBuilderSettings, save: saveBackendBuilderSettings };
app.locals.backendBuilderSettings = backendBuilderApi.read;
const runBackgroundClaude = runConfiguredClaude(engineApi.read, options.runClaudeP);
const harness = options.harness ?? createTestHarnessService({ store: createHarnessStore() });
const catalogDirectory = options.catalogDirectory ?? options.insights?.catalogDirectory;
const insightsStore = options.insights?.store ?? createProposalStore();
const analyzer =
  options.insights?.analyzer ??
  createAnalyzer({
    store: insightsStore,
    signals: (range) => collectSignals(range, defaultSignalDeps),
    catalogNames: () => loadWorkflowCatalog(catalogDirectory).items.map((item) => item.name),
    runClaude: runBackgroundClaude,
  });
const sessionPresentations = createSessionPresentationStore(dataPath("session-presentations.json"), listRepos);
const terminal = {
  hasSession: options.terminal?.hasSession ?? hasSession,
  startTtyd: options.terminal?.startTtyd ?? startTtyd,
  openTerminal: options.terminal?.openTerminal ?? openTerminal,
};
const sessionActions = {
  hasSession: options.sessions?.hasSession ?? hasSession,
  killSession: options.sessions?.killSession ?? killSession,
  cleanupSession: options.sessions?.cleanupSession ?? ((name: string) => cleanupSession(name, realCleanupDeps)),
};
const performLaunchManagedSession = options.launchManagedSession ?? launchManagedSession;
const readInventory = options.readTmuxInventory ?? readTmuxInventory;
const recordSessionReply = options.recordReply ?? recordSessionReplyDefault;
const trustedRootsApi = options.trustedRoots ?? {
  read: () => ({ roots: trustedRoots(), source: process.env.COWORK_ALLOWED_ROOTS !== undefined ? "env" as const : "settings" as const }),
  save: (input: unknown) => {
    saveAllowedRoots(input);
    return { roots: trustedRoots(), source: "settings" as const };
  },
};
const performAdoptSession = options.adoptSession ?? adoptSession;
const kbApi = {
  listRepos: options.kb?.listRepos ?? listRepos,
  resolveCwd: options.kb?.resolveCwd ?? resolveCwd,
  readRepoConfigFull: options.kb?.readRepoConfigFull ?? readRepoConfigFull,
  scanKb: options.kb?.scanKb ?? scanKb,
  zipKb: options.kb?.zipKb ?? zipKb,
  generateKb: options.kb?.generateKb ?? generateKb,
  readGenerationState: options.kb?.readGenerationState ?? readKbGenerationState,
  downloadsDirectory: options.kb?.downloadsDirectory ?? (() => join(homedir(), "Downloads")),
  temporaryDirectory: options.kb?.temporaryDirectory ?? tmpdir,
  now: options.kb?.now ?? (() => new Date()),
};
// Perezoso: ni el store ni el destilador de producción se construyen hasta que una ruta los usa.
const memoryApi = {
  store: (): MemoryStore => options.memory?.store ?? defaultMemoryStore(),
  distiller: (): Distiller => options.memory?.distiller ?? getDefaultDistiller(),
  globalEnabled: options.memory?.globalEnabled ?? MEMORY,
  repoOf: options.memory?.repoOf ?? sessionRepo,
};
const skillsApi = {
  store: (): LearnedSkillStore => options.skills?.store ?? defaultLearnedSkillStore(),
  globalEnabled: options.skills?.globalEnabled ?? LEARNED_SKILLS,
};
app.use(cors(corsOptions));
// Los tres guards van ANTES de express.json(): no hay razón para parsear el cuerpo de una
// petición que vamos a rechazar. Cubren TODO /api, incluidos sus OPTIONS.
app.use("/api", requireLocalOrigin);
// Puerta general: por MÉTODO, no enumerando rutas — GET/HEAD/OPTIONS pasan sin mirar nada
// (requireCapability.ts), todo lo demás exige `X-Ronin-Capability` en tiempo constante.
app.use("/api", requireCapability);
// El endpoint MCP también muta el journal; comparte exactamente la misma capability que /api.
app.use("/mcp", requireLocalOrigin);
app.use("/mcp", requireCapability);
// Estado del builder: el del supervisor si corre; si no, «stopped» con la pista de arranque manual.
const builderStatus = (): BuilderStatus => {
  const supervisor = app.locals.builderSupervisor as BuilderSupervisor | undefined;
  const dir = backendBuilderApi.read().backendBuilderDir;
  return supervisor?.status() ?? { state: "stopped", dir, hint: `Arráncalo a mano: cd ${dir} && python3 server.py` };
};
// Proxy crudo al backend builder (lista blanca en proxy.ts): tras los guards y ANTES de
// express.json(), para que los cuerpos (imágenes de hasta 12 MB) pasen sin parsear.
app.use("/api/backend-builder/b", createBuilderProxy({
  port: () => readBuilderPort(backendBuilderApi.read().backendBuilderDir),
  hint: () => builderStatus().hint,
}));
app.use(express.json());
const mcpSessions = options.mcpSessions ?? createSessionPort({
  listRepos,
  listWorkflows: () => loadWorkflowCatalog(catalogDirectory).items.map((item) => ({ id: item.id, name: item.name, stages: item.config.stages.map((stage) => stage.key) })),
  launch: (input) => performLaunchManagedSession(input),
  inventory: async () => (await readInventory()).sessions,
  deliver: (paneId, text, submit) => deliverText(paneId, text, submit),
  capture: (paneIds) => capturePanesTail(paneIds),
  now: () => Date.now(),
  recordReply: recordSessionReply,
});
// Solo se construye y se guarda: `startServer` es quien lo arranca, así que ningún test de createApp toca la red.
app.locals.telegram =
  options.telegram ??
  createTelegramRuntime({
    store: createTelegramStore(),
    port: mcpSessions,
    // El mismo callable que recibe createApp: en producción es el que añade la config MCP.
    launch: (input) => performLaunchManagedSession(input),
    reports: {
      generate: async (kind) => {
        const { name, markdown } = await generateReport(kind);
        return { name, markdown };
      },
      list: listReports,
      read: (name) => {
        try {
          const report = readReport(name);
          return report ? { markdown: report.markdown } : null;
        } catch {
          return null;
        }
      },
    },
    ...options.telegramDeps,
  });
app.use("/api/telegram", createTelegramRouter({
  runtime: app.locals.telegram as TelegramRuntime,
  listRepos: options.kb?.listRepos ?? listRepos,
  createApi: options.telegramDeps?.createApi ?? ((token) => createTelegramApi(token)),
  now: options.telegramDeps?.now,
}));
const createMainHealth = options.createMainHealthRuntime
  ?? ((runtimeApp: express.Express, launch: IncidentLaunchPort) => (
    defaultMainHealthRuntime(runtimeApp, launch, catalogDirectory)
  ));
const mainHealth = options.mainHealth ?? createMainHealth(app, {
  ready: options.mainHealthLaunchReady,
  launchManagedSession: performLaunchManagedSession,
});
app.locals.mainHealthWatcher = mainHealth.watcher;
app.use("/api/main-health", mainHealth.router);
app.locals.gatePanel = null;
app.use("/api/gates", createGatesRouter({ panel: () => app.locals.gatePanel as GatePanel | null }));
// Ejecuciones de un workflow y su reporte HTML: solo GET (pasan la puerta de capability como /api/perf).
const RUNS_WINDOW_MS = 183 * 24 * 60 * 60 * 1000;
app.use("/api/runs", createRunsRouter({
  readEvents: () => getJournal().read(Date.now() - RUNS_WINDOW_MS),
  currentStages: (id) => {
    const item = findWorkflowCatalogItem(id, catalogDirectory);
    return item ? stageSnapshotOf(item.config.stages) : null;
  },
  legacyLookup: () => createLegacyDelivery(),
  now: () => Date.now(),
}));
const mcpMemory = options.mcpMemory ?? createMemoryPort(memoryApi.store());
const mcpSkills = options.mcpSkills ?? createSkillPort(skillsApi.store());
app.post("/mcp", async (req, res) => {
  // Los agentes que lanza Ronin usan /mcp?scope=agent (agent-mcp.ts): sin puerto de sesiones, así
  // un worker no puede crear sesiones ni escribir en otras. Los clientes externos no cambian.
  const deps = req.query.scope === "agent" ? { harness, scope: "agent" as const } : { harness, sessions: mcpSessions, memory: mcpMemory, skills: mcpSkills };
  const response = await handleMcp(req.body, deps);
  if (response === null) return void res.status(202).end();
  res.json(response);
});
// P12: /api/health publicaba el boot token en el cuerpo (el supervisor lo comparaba
// contra el suyo), así que cualquier proceso local podía leerlo sin credencial.
// El supervisor YA conoce el token (lo generó él y lo inyectó por env, backend-supervisor.ts:229):
// que lo PRESENTE por cabecera y el server sólo confirme el match, en vez de que el
// server lo publique, conserva la misma identidad mutua con cero divulgación.
app.get("/api/health", (req, res) => {
  const expected = process.env.COWORK_DESKTOP_BOOT_TOKEN?.trim() || "";
  const presented = req.get("x-ronin-boot-token") ?? "";
  const tokenOk = constantTimeEqual(expected, presented);
  res.json({ version: 1, ok: true, service: "ronin-api", tokenOk, verifyGate });
});


// Repo keys the custom-request modal can target (folder is resolved server-side)
app.get("/api/repos", (_req, res) => {
  res.json({ repos: listRepos() });
});

// La KB puede incluir documentación sensible: estas dos rutas exigen capability incluso para
// GET, a diferencia de los GET públicos de estado. Conservan los mismos códigos que el
// lanzamiento gestionado al validar un repo declarado y disponible en disco.
function requireKbCapability(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const expected = readCapabilityToken();
  if (expected === null) {
    res.status(503).json({ error: "capability aún no disponible", code: "CAPABILITY_UNAVAILABLE" });
    return;
  }
  if (!constantTimeEqual(expected, req.get("x-ronin-capability") ?? "")) {
    res.status(401).json({ error: "capability requerida", code: "CAPABILITY_REQUIRED" });
    return;
  }
  next();
}

function kbRepoRoot(repo: string, res: express.Response): string | null {
  if (!kbApi.listRepos().includes(repo)) {
    res.status(404).json({ error: "el repositorio seleccionado no está configurado", code: "REPO_UNKNOWN" });
    return null;
  }
  const resolved = kbApi.resolveCwd(repo);
  if (!resolved.real) {
    res.status(404).json({ error: "el repositorio configurado no existe en disco", code: "REPO_UNAVAILABLE" });
    return null;
  }
  return resolved.cwd;
}

function existingDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); }
  catch { return false; }
}

app.get("/api/repos/:repo/kb", requireKbCapability, (req, res) => {
  const root = kbRepoRoot(req.params.repo, res);
  if (!root) return;
  res.json(kbApi.scanKb(root, kbApi.readRepoConfigFull(req.params.repo).kbPath || null));
});

app.get("/api/repos/:repo/kb/generation", requireKbCapability, (req, res) => {
  if (!kbRepoRoot(req.params.repo, res)) return;
  res.json(kbApi.readGenerationState(req.params.repo));
});

app.post("/api/repos/:repo/kb/generate", requireKbCapability, (req, res) => {
  if (!kbRepoRoot(req.params.repo, res)) return;
  const current = kbApi.readGenerationState(req.params.repo);
  if (current?.status === "running") {
    res.status(409).json({ error: "ya hay una generación de knowledge base en curso", code: "KB_GENERATION_RUNNING" });
    return;
  }
  void kbApi.generateKb(req.params.repo, {
    resolveCwd: kbApi.resolveCwd,
    readRepoConfigFull: kbApi.readRepoConfigFull,
    readEngine: engineApi.read,
    runClaudeP: options.runClaudeP ?? runClaudeP,
  }).catch(() => {});
  res.status(202).json(kbApi.readGenerationState(req.params.repo));
});

app.post("/api/repos/:repo/kb/zip", requireKbCapability, async (req, res) => {
  const root = kbRepoRoot(req.params.repo, res);
  if (!root) return;
  const kb = kbApi.scanKb(root, kbApi.readRepoConfigFull(req.params.repo).kbPath || null);
  if (!kb.path) {
    res.status(404).json({ error: "el repositorio no tiene una base de conocimiento configurada o detectada", code: "KB_NOT_FOUND" });
    return;
  }
  const downloads = kbApi.downloadsDirectory();
  const output = existingDirectory(downloads) ? downloads : kbApi.temporaryDirectory();
  const date = kbApi.now();
  const repoName = req.params.repo.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "repo";
  const day = date.toISOString().slice(0, 10);
  try {
    const file = await kbApi.zipKb(kb.path, output, `ronin-kb-${repoName}-${day}-${date.getTime()}`);
    res.json({ file, bytes: statSync(file).size });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

// ---- Memoria por repo (spec §7). Misma seguridad que la KB: capability también en GET. ----
function respondMemoryError(res: express.Response, error: unknown): void {
  if (error instanceof MemoryError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "no se pudo guardar la memoria del repo", code: "MEMORY_FAILED" });
}

function memoryRoute(handler: (req: express.Request) => RepoMemory) {
  return (req: express.Request, res: express.Response): void => {
    try {
      res.json(memoryView(handler(req), memoryApi.globalEnabled));
    } catch (error) {
      respondMemoryError(res, error);
    }
  };
}

app.get("/api/repos/:repo/memory", requireKbCapability, memoryRoute((req) => memoryApi.store().read(req.params.repo)));
app.put("/api/repos/:repo/memory/enabled", requireKbCapability, memoryRoute((req) => memoryApi.store().setEnabled(req.params.repo, req.body?.enabled)));
app.post("/api/repos/:repo/memory", requireKbCapability, memoryRoute((req) => memoryApi.store().add(req.params.repo, req.body)));
app.patch("/api/repos/:repo/memory/:id", requireKbCapability, memoryRoute((req) => memoryApi.store().resolve(req.params.repo, req.params.id, req.body?.action, req.body?.text)));
app.delete("/api/repos/:repo/memory/:id", requireKbCapability, memoryRoute((req) => memoryApi.store().remove(req.params.repo, req.params.id)));

// ---- Skills aprendidas (spec skills aprendidas §7). Capability también en GET: el texto sale de la evidencia. ----
function respondLearnedError(res: express.Response, error: unknown): void {
  if (error instanceof LearnedSkillError) {
    res.status(error.status).json({ error: error.message, code: error.code, ...(error.reasons.length ? { reasons: error.reasons } : {}) });
    return;
  }
  res.status(500).json({ error: "no se pudo operar la skill aprendida", code: "SKILL_FAILED" });
}

function learnedRoute(handler: (req: express.Request) => unknown) {
  return (req: express.Request, res: express.Response): void => {
    try {
      res.json(handler(req));
    } catch (error) {
      respondLearnedError(res, error);
    }
  };
}

app.get("/api/repos/:repo/skills/learning", requireKbCapability, learnedRoute((req) => ({ ...skillsApi.store().learning(req.params.repo), globalEnabled: skillsApi.globalEnabled })));
app.put("/api/repos/:repo/skills/learning", requireKbCapability, learnedRoute((req) => ({ ...skillsApi.store().setLearning(req.params.repo, req.body?.enabled), globalEnabled: skillsApi.globalEnabled })));
app.get("/api/skills/proposals", requireKbCapability, learnedRoute((req) => {
  const repo = typeof req.query.repo === "string" && req.query.repo ? req.query.repo : undefined;
  return { proposals: skillsApi.store().pending(repo) };
}));
app.get("/api/skills/proposals/:id", requireKbCapability, learnedRoute((req) => skillsApi.store().detail(req.params.id)));
app.patch("/api/skills/proposals/:id", requireKbCapability, learnedRoute((req) => skillsApi.store().resolve(req.params.id, req.body?.action, {
  contentHash: req.body?.contentHash,
  content: req.body?.content,
})));

// Read / edit the repo→folder map (data/repos.json) from the settings UI
app.get("/api/repos-config", (_req, res) => {
  res.json(readRepoConfig());
});
app.put("/api/repos-config", (req, res) => {
  try {
    res.json(saveRepoConfig({ defaultPath: req.body?.defaultPath, repos: req.body?.repos }));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

app.get("/api/trusted-roots", (_req, res) => {
  res.json(trustedRootsApi.read());
});
app.put("/api/trusted-roots", (req, res) => {
  if (process.env.COWORK_ALLOWED_ROOTS !== undefined) {
    return res.status(409).json({ error: "COWORK_ALLOWED_ROOTS definida: las raíces se gestionan por entorno", code: "ROOTS_FROM_ENV" });
  }
  try {
    res.json(trustedRootsApi.save(req.body?.roots));
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

app.get("/api/engine", (_req, res) => {
  res.json({ engine: engineApi.read() });
});
app.put("/api/engine", (req, res) => {
  res.json({ engine: engineApi.save(req.body?.engine) });
});

app.get("/api/backend-builder/settings", (_req, res) => {
  res.json(backendBuilderApi.read());
});
app.put("/api/backend-builder/settings", async (req, res) => {
  let saved: BackendBuilderSettings;
  const previousDir = backendBuilderApi.read().backendBuilderDir;
  try {
    saved = backendBuilderApi.save(req.body);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }
  if (saved.backendBuilderDir !== previousDir) await restartBuilderSupervisor(app, saved.backendBuilderDir);
  res.json(saved);
});
app.get("/api/backend-builder/status", (_req, res) => {
  res.json(builderStatus());
});
app.use("/api/backend-builder", createContractRouter({ readSettings: backendBuilderApi.read, builderStatus }));

// Read / edit a repo's workflow override + vars + startCommand (data/repo-config.json)
app.get("/api/repo-config/:repo", (req, res) => {
  res.json(readRepoConfigFull(req.params.repo));
});
app.put("/api/repo-config/:repo", (req, res) => {
  try {
    const repo = req.params.repo;
    const body = req.body ?? {};
    res.json(saveRepoOverrides(repo, body));
  } catch (e) {
    res.status(400).json(workflowErrorBody(e));
  }
});
// T12: trial-validate a repo override's workflow (strict, verifyCmd ALLOWED — gitignored,
// same trust boundary as a real save) WITHOUT writing repo-config.json.
app.post("/api/repo-config/:repo/validate", (req, res) => {
  respondValidate(res, () => validateStages((req.body?.workflow as any) ?? {}, { allowVerifyCmd: true, strict: true }));
});

function skillRefFromRequest(source: Record<string, unknown>) {
  return {
    root: source.root as "global" | "learned" | "repo-claude" | "repo-skills" | undefined,
    name: typeof source.name === "string" ? source.name : undefined,
    sourceRepo: typeof source.sourceRepo === "string" ? source.sourceRepo : undefined,
  };
}
function respondSkillError(res: express.Response, error: unknown): void {
  if (error instanceof SkillError) res.status(400).json({ error: error.message, code: error.code });
  else res.status(500).json({ error: "no se pudo operar la skill" });
}

// Local SKILL.md discovery/editor. Each reference includes its root (and sourceRepo for
// repository roots), so identical skill names never resolve ambiguously.
app.get("/api/skills", (_req, res) => {
  res.json({ skills: decorateSkillSummaries(listSkills(listRepos()), skillsApi.store()) });
});
app.get("/api/skills/read", (req, res) => {
  try { res.json(readSkill(skillRefFromRequest(req.query))); }
  catch (e) { respondSkillError(res, e); }
});
app.post("/api/skills", (req, res) => {
  try { res.status(201).json(createSkill(skillRefFromRequest(req.body ?? {}), String(req.body?.content ?? ""))); }
  catch (e) { respondSkillError(res, e); }
});
app.put("/api/skills", (req, res) => {
  const ref = skillRefFromRequest(req.body ?? {});
  if (ref.root === "learned") {
    // Una learned pasa por los mismos validadores que una propuesta y queda con versión y hash nuevos.
    try {
      skillsApi.store().saveEdited(String(ref.name ?? ""), req.body?.content);
      res.json(readSkill(ref));
    } catch (e) {
      if (e instanceof LearnedSkillError) respondLearnedError(res, e);
      else respondSkillError(res, e);
    }
    return;
  }
  try { res.json(updateSkill(ref, String(req.body?.content ?? ""))); }
  catch (e) { respondSkillError(res, e); }
});
app.get("/api/skills/archive", async (req, res) => {
  try {
    const archive = await archiveSkill(skillRefFromRequest(req.query));
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${archive.filename}"`);
    res.send(archive.bytes);
  } catch (e) { respondSkillError(res, e); }
});
app.put("/api/repo-config/:repo/skills", (req, res) => {
  try {
    const repo = req.params.repo;
    const current = readRepoConfigFull(repo);
    // This route has no workflow/prompt side effect: only the persisted association changes.
    const saved = saveRepoOverrides(repo, {
      inheritWorkflow: current.usesDefaultWorkflow,
      workflow: current.workflow ?? undefined,
      vars: current.vars,
      startCommand: current.startCommand,
      setupCommand: current.setupCommand,
      kbPath: current.kbPath,
      plannerModel: current.plannerModel,
      workerModel: current.workerModel,
      skills: req.body?.skills,
    });
    res.json(saved);
  } catch (e) { res.status(400).json(workflowErrorBody(e)); }
});


// Read / edit the composable workflow (data/workflow.json)
app.get("/api/workflow", (_req, res) => {
  res.json(getWorkflow());
});
app.put("/api/workflow", (req, res) => {
  try {
    const input = { stages: req.body?.stages, verifyAfter: req.body?.verifyAfter ?? null, inputs: req.body?.inputs };
    res.json(saveWorkflow(input));
  } catch (e) {
    res.status(400).json(workflowErrorBody(e));
  }
});
// T12: trial-validate the GLOBAL workflow (strict, verifyCmd NOT allowed — git-tracked, same
// rule as a real save) WITHOUT writing workflow.json or emitting a snapshot change.
app.post("/api/workflow/validate", (req, res) => {
  respondValidate(res, () => validateStages({ stages: req.body?.stages, verifyAfter: req.body?.verifyAfter ?? null, inputs: req.body?.inputs }, { strict: true }));
});

// Named workflows back the Electron shell. The legacy singular route above remains available
// for the browser dashboard and is intentionally not coupled to a catalog item's immutable id.
app.get("/api/workflows", (_req, res) => {
  res.json(loadWorkflowCatalog(catalogDirectory));
});
app.post("/api/workflows", (req, res) => {
  try {
    res.status(201).json(createWorkflowCatalogItem(req.body?.name, req.body?.config ?? req.body, catalogDirectory));
  } catch (e) {
    res.status(400).json(workflowErrorBody(e));
  }
});
app.put("/api/workflows/:id", (req, res) => {
  try {
    const item = updateWorkflowCatalogItem(req.params.id, { name: req.body?.name, config: req.body?.config }, catalogDirectory);
    res.json(item);
  } catch (e) {
    const status = (e as Error).message === "WORKFLOW_NOT_FOUND" ? 404 : 400;
    res.status(status).json(workflowErrorBody(e));
  }
});
// Las sesiones ya creadas conservan su copia congelada en flow.json; borrar del catálogo no las afecta.
app.delete("/api/workflows/:id", (req, res) => {
  try {
    deleteWorkflowCatalogItem(req.params.id, catalogDirectory);
    res.json({ ok: true });
  } catch (e) {
    const code = (e as Error).message;
    if (code === "WORKFLOW_NOT_FOUND") return res.status(404).json({ error: code, code });
    if (code === "WORKFLOW_LAST") return res.status(409).json({ error: "no se puede eliminar el único workflow", code });
    res.status(400).json(workflowErrorBody(e));
  }
});
app.post("/api/workflows/import", (req, res) => {
  try {
    res.status(201).json(importWorkflowCatalogItem(req.body?.name, req.body?.config ?? req.body, catalogDirectory));
  } catch (e) {
    res.status(400).json(workflowErrorBody(e));
  }
});

// ---- Workflow insights: analizar el trabajo reciente y proponer workflows nuevos ----
// Rutas literales (`analyze`, `analyses/:id`, `proposals/…`) montadas JUNTAS y después de
// `/import`: el único parámetro hermano es `PUT /api/workflows/:id`, que no puede capturarlas
// por método, pero mantenerlas agrupadas evita que un futuro `GET /api/workflows/:id` las coma.

// `analyzer.start()` sólo persiste el análisis `running` y devuelve su id: el modelo corre
// suelto, así que la ruta contesta 202 y el cliente sondea `/analyses/:id`.
app.post("/api/workflows/analyze", (req, res) => {
  try {
    res.status(202).json({ analysisId: analyzer.start(parseRange(req.body ?? {})) });
  } catch (e) {
    respondInsightsError(res, e);
  }
});

app.get("/api/workflows/analyses/:id", (req, res) => {
  const analysis = insightsStore.getAnalysis(req.params.id);
  if (!analysis) {
    res.status(404).json({ error: "análisis no encontrado", code: "ANALYSIS_NOT_FOUND" });
    return;
  }
  res.json(analysis);
});

app.get("/api/workflows/proposals", (req, res) => {
  const status = req.query.status;
  if (status !== undefined && !isProposalStatus(status)) {
    res.status(400).json({ error: `status "${String(status)}" inválido: proposed|accepted|dismissed`, code: "INVALID_STATUS" });
    return;
  }
  res.json(insightsStore.listProposals(status));
});

// Aceptar = materializar la propuesta en el catálogo. El 409 se comprueba ANTES de escribir el
// catálogo: reaceptar una propuesta ya aceptada debe chocar con su estado, no crear un segundo
// item ni disfrazarse de 400 WORKFLOW_NAME_EXISTS. El nombre del cuerpo permite renombrarla al
// aceptar (el catálogo revalida y rechaza duplicados con su propio 400).
app.post("/api/workflows/proposals/:id/accept", (req, res) => {
  const proposal = insightsStore.getProposal(req.params.id);
  if (!proposal) {
    res.status(404).json({ error: `propuesta "${req.params.id}" no encontrada`, code: "PROPOSAL_NOT_FOUND" });
    return;
  }
  if (proposal.status !== "proposed") {
    res.status(409).json({ error: `propuesta "${proposal.id}" ya no está en estado "proposed"`, code: "PROPOSAL_NOT_PROPOSED" });
    return;
  }
  let item;
  try {
    item = createWorkflowCatalogItem(req.body?.name ?? proposal.name, proposal.config, catalogDirectory);
  } catch (e) {
    res.status(400).json(workflowErrorBody(e));
    return;
  }
  try {
    // El item ya está en disco: si la transición falla, se reporta el error real en vez de un
    // 201 mentiroso — la propuesta sigue `proposed` y reintentar chocará con WORKFLOW_NAME_EXISTS,
    // que es visible, en vez de dejar el catálogo y el journal en desacuerdo en silencio.
    insightsStore.transition(proposal.id, "accepted", item.id);
  } catch (e) {
    respondInsightsError(res, e);
    return;
  }
  res.status(201).json(item);
});

app.post("/api/workflows/proposals/:id/dismiss", (req, res) => {
  try {
    res.json(insightsStore.transition(req.params.id, "dismissed"));
  } catch (e) {
    respondInsightsError(res, e);
  }
});

// Read / edit las plantillas de prompt editables (data/prompts.json). Bare JSON,
// como /api/workflow. Sin emit(): los prompts no forman parte de Snapshot y aplican
// al próximo launch. key inválida → 400 (savePromptTemplate/reset lanzan).
app.get("/api/prompts", (_req, res) => {
  res.json(readPromptConfig());
});
app.put("/api/prompts/:key", (req, res) => {
  try {
    res.json(savePromptTemplate(req.params.key, String(req.body?.template ?? "")));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});
app.post("/api/prompts/:key/reset", (req, res) => {
  try {
    res.json(resetPromptTemplate(req.params.key));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});


app.get("/api/sessions", async (_req, res) => {
  const inventory = await readInventory();
  const presentations = sessionPresentations.list(inventory.sessions.map((session) => session.name));
  const sessions = inventory.sessions.map((session) => presentations[session.name]
    ? { ...session, presentation: presentations[session.name] }
    : session);
  // Una vista por petición: state.json se lee una vez para memoria y skill, y los pendientes, una vez por repo.
  const info = createSessionInfoReader({ store: memoryApi.store(), distiller: memoryApi.distiller(), repoOf: memoryApi.repoOf });
  const withMemory = attachSessionMemory(sessions, info.memory);
  res.json({
    ...inventory,
    sessions: attachSessionSkills(withMemory, info.skill),
  });
});

// Electron's "Nueva sesión" only accepts a configured repo and managed session name. The
// server owns cwd, shell command, workflow branch/worktree, and the allowed normal CLI agents.
app.post("/api/sessions", async (req, res) => {
  try {
    const rawRequest = req.body?.request;
    const request = typeof rawRequest === "string" ? rawRequest.replace(/\0/g, "").trim() : undefined;
    const inputs = sessionInputsFromBody(req.body?.inputs);
    if (request && Buffer.byteLength(request, "utf8") > 8 * 1024) {
      return res.status(400).json({ error: "la petición no puede superar 8 KB", code: "REQUEST_TOO_LONG" });
    }
    const launched = await performLaunchManagedSession({
      repo: String(req.body?.repo ?? ""),
      workflowId: String(req.body?.workflowId ?? ""),
      name: String(req.body?.name ?? ""),
      mode: req.body?.mode,
      agent: req.body?.agent,
      request,
      channel: "ui",
      ...(inputs !== undefined ? { inputs } : {}),
      ...(req.body?.orchestrator !== undefined ? { orchestrator: req.body.orchestrator } : {}),
    });
    try {
      void Promise.resolve((app.locals.mainHealthWatcher as MainHealthWatcher | undefined)?.ensureMeasured(launched.repo))
        .catch(logMainHealthFailure);
    } catch {
      logMainHealthFailure();
    }
    const inventory = await readInventory();
    const session = inventory.sessions.find((item) => item.name === launched.name) ?? null;
    res.status(201).json({ ...launched, session, diagnostic: inventory.diagnostic });
  } catch (e) {
    if (e instanceof SessionLaunchError) {
      const status = e.code === "SESSION_ALREADY_EXISTS" ? 409 : e.code === "WORKFLOW_NOT_FOUND" ? 404 : 400;
      return void res.status(status).json({ error: e.message, code: e.code });
    }
    // Un 500 mudo deja el modal en un callejón sin salida: el usuario ve "no se pudo crear la
    // sesión" y no hay forma de saber que git rechazó la rama base. La causa real viaja al
    // renderer — es un error de herramienta local, no un secreto del servidor.
    const cause = (e as Error)?.message?.trim();
    res.status(500).json({
      error: cause ? `no se pudo crear la sesión: ${cause}` : "no se pudo crear la sesión",
      code: "LAUNCH_FAILED",
    });
  }
});

// Cierra exactamente la sesión indicada. El gesto de confirmación se valida también aquí: el
// renderer puede estar desactualizado, pero no puede convertir un DELETE accidental en un kill.
// La limpieza es opt-in para conservar compatibilidad con clientes anteriores.
app.delete("/api/sessions/:name", async (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "confirmación requerida", code: "CONFIRMATION_REQUIRED" });
  if (!(await sessionActions.hasSession(name))) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  await sessionActions.killSession(name);
  recordEvent({ type: "close", key: name, title: name, repo: "", source: "session" });
  if (req.body?.cleanup === true) {
    try {
      return res.json({ ok: true, cleanup: await sessionActions.cleanupSession(name) });
    } catch (error) {
      return res.json({ ok: true, cleanup: { error: error instanceof Error ? error.message : "fallo desconocido" } });
    }
  }
  res.json({ ok: true });
});

// Superficie ttyd de una sesión tmux: verificamos nombre y existencia antes de arrancar procesos.
app.post("/api/sessions/:name/term", async (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!(await terminal.hasSession(name))) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  const started = await terminal.startTtyd(name);
  if (!started.ok) {
    // No colapsar estas causas: piden acciones opuestas y un único texto sería una pista falsa.
    if (started.reason === "not-installed") {
      return res.status(503).json({ error: "ttyd no encontrado — instálalo con `brew install ttyd`", code: "TTYD_UNAVAILABLE" });
    }
    return res.status(503).json({ error: "ttyd no pudo reservar un puerto propio; otra instancia de Ronin podría estar usando el rango de puertos", code: "TTYD_NO_PORT" });
  }
  res.json({ url: `http://127.0.0.1:${started.port}` });
});

// Attach conserva la vía nativa para quien necesita una Terminal.app independiente.
app.post("/api/sessions/:name/attach", async (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!(await terminal.hasSession(name))) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  await terminal.openTerminal(name);
  res.json({ ok: true });
});

// Destilar (o reintentar) a mano. Corre en segundo plano: 202 con el estado; el inspector lo sondea
// por GET /api/sessions.
app.post("/api/sessions/:name/distill", (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  const distiller = memoryApi.distiller();
  const outcome = distiller.request(name, "manual");
  if (outcome === "unknown") return res.status(404).json({ error: "la sesión no tiene un ciclo con un repo configurado", code: "SESSION_NOT_FOUND" });
  if (outcome === "busy") return res.status(409).json({ error: "ya hay una destilación en curso para esta sesión", code: "DISTILL_RUNNING" });
  res.status(202).json(distiller.stateOf(name));
});

// Proponer (o reintentar) una skill a mano: salta el triaje y el requisito de verifyCmd, pero exige el
// flujo completo. Corre en segundo plano en la misma cola por repo; el inspector sondea /api/sessions.
app.post("/api/sessions/:name/skill", (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  const distiller = memoryApi.distiller();
  const outcome = distiller.requestSkill(name);
  if (outcome === "unknown") return res.status(404).json({ error: "la sesión no tiene un ciclo con un repo configurado", code: "SESSION_NOT_FOUND" });
  if (outcome === "busy") return res.status(409).json({ error: "ya hay una destilación o una propuesta en curso para esta sesión", code: "SKILL_RUNNING" });
  if (outcome === "incomplete") return res.status(409).json({ error: "el flujo de la sesión todavía no termina", code: "SKILL_FLOW_INCOMPLETE" });
  if (outcome === "disabled") return res.status(409).json({ error: "el aprendizaje de skills está apagado en este equipo (COWORK_LEARNED_SKILLS=0)", code: "SKILL_LEARNING_DISABLED" });
  res.status(202).json(distiller.skillStateOf(name));
});

// La etiqueta es metadata local: título y repo para operar la lista, sin `rename-session`.
// Así worktrees, evidencias y workflows que se indexan por el nombre técnico siguen estables.
app.put("/api/sessions/:name/presentation", async (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!(await hasSession(name))) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  try {
    res.json(sessionPresentations.save(name, { title: req.body?.title, repo: req.body?.repo }));
  } catch (error) {
    if (error instanceof SessionPresentationError) return res.status(400).json({ error: error.code, code: error.code });
    res.status(500).json({ error: "no se pudo guardar la etiqueta de sesión", code: "SESSION_PRESENTATION_FAILED" });
  }
});

// F2/T4 — Adopción segura de una sesión ajena. `confirm`+`expectedSessionCreatedAt` son la
// aserción de estado verificable en servidor (B3): un curl a ciegas no los tiene, y una UI
// rancia falla en vez de adoptar algo distinto de lo que se mostró.
function adoptErrorStatus(code: AdoptErrorCode): number {
  switch (code) {
    case "SESSION_NOT_FOUND":
      return 404;
    case "STALE_VIEW":
    case "ALREADY_MANAGED":
    case "PANE_AMBIGUOUS":
      return 409;
    default:
      return 400;
  }
}

app.post("/api/sessions/:name/adopt", async (req, res) => {
  try {
    const outcome = await performAdoptSession({
      session: req.params.name,
      confirm: req.body?.confirm === true,
      repo: typeof req.body?.repo === "string" ? req.body.repo : undefined,
      paneId: typeof req.body?.paneId === "string" ? req.body.paneId : undefined,
      expectedSessionCreatedAt:
        typeof req.body?.expectedSessionCreatedAt === "number" ? req.body.expectedSessionCreatedAt : undefined,
    });
    if (outcome.status === "conflict") {
      return res.status(409).json({ error: "adopción en conflicto", code: "ADOPTION_CONFLICT", existing: outcome.existing });
    }
    const { result } = outcome;
    res.json({
      session: result.session,
      cycleDir: cycleDirForSession(result.session),
      paneId: result.paneId,
      repo: result.repo,
      adoptedAt: Date.now(),
    });
  } catch (error) {
    if (error instanceof AdoptValidationError) {
      return res.status(adoptErrorStatus(error.code)).json({ error: error.detail ?? error.code, code: error.code });
    }
    if (error instanceof AdoptCommitError) {
      return res.status(error.code === "SESSION_GONE" ? 409 : 500).json({ error: error.code, code: error.code });
    }
    res.status(500).json({ error: "no se pudo adoptar la sesión" });
  }
});

// Libera una adopción: quita la marca en tmux y el worker del tablero. NO mata la sesión, NO
// borra el cycle dir — el opuesto de `stop` sobre un worker normal.
app.delete("/api/sessions/:name/adopt", async (req, res) => {
  await releaseAdoption(req.params.name);
  res.json({ ok: true });
});

function isPaneIdParam(value: string): boolean {
  return /^%\d+$/.test(value);
}


/** null = sesión inexistente. Evita el escaneo `list-panes -a` completo de listAllSessions()
 * para una ruta que se pollea cada ~200ms — has-session + display-message son ~4ms cada uno. */
async function sessionKind(session: string): Promise<"managed" | "foreign" | null> {
  if (!isSafeSessionName(session)) return null;
  if (!(await hasSession(session))) return null;
  const adopted = Boolean(await readAdoptedMark(session));
  const hasCycle = existsSync(cycleDirForSession(session));
  return classifySession(session, hasCycle, adopted);
}

// Render por pane (T5): nunca muta. Vale para foreign Y managed — es la misma garantía que ya
// tiene GET /api/sessions (sólo lectura sobre TODO el servidor tmux).
app.get("/api/sessions/:name/panes/:paneId/capture", async (req, res) => {
  const { name, paneId } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!isPaneIdParam(paneId)) return res.status(400).json({ error: "pane inválido", code: "INVALID_PANE" });
  const membership = await paneMembership(name, paneId);
  if (membership === "session-not-found") return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (membership === "elsewhere") return res.status(400).json({ error: "el pane pertenece a otra sesión", code: "PANE_NOT_IN_SESSION" });
  if (membership === "gone") return res.json({ status: "gone", content: null });
  const content = await capturePaneAnsi(paneId);
  if (content === null) return res.json({ status: "gone", content: null }); // carrera: murió entre el chequeo y la captura
  const geometry = await readPaneGeometry(paneId);
  res.json({
    status: "ok",
    content,
    cursor: geometry?.cursor ?? { x: 0, y: 0 },
    size: geometry?.size ?? { cols: 0, rows: 0 },
  });
});

// Input dirigido a UN pane (T5): valida sesión managed, pertenencia del %N, y tamaño — antes
// de tocar send-keys. Nunca cae a la sesión completa si el pane no está: 400/403/404/409, no
// un fallback silencioso.
app.post("/api/sessions/:name/panes/:paneId/keys", async (req, res) => {
  const { name, paneId } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!isPaneIdParam(paneId)) return res.status(400).json({ error: "pane inválido", code: "INVALID_PANE" });
  const kind = await sessionKind(name);
  if (kind === null) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (kind === "foreign") return res.status(403).json({ error: "sesión ajena: sólo lectura", code: "SESSION_READ_ONLY" });
  const rawText = typeof req.body?.text === "string" ? req.body.text : "";
  const text = rawText.split("\x00").join(""); // NUL eliminado a propósito, no cosmético
  if (Buffer.byteLength(text, "utf8") > MAX_PANE_KEYS_BYTES) {
    return res.status(400).json({ error: `texto por encima de ${MAX_PANE_KEYS_BYTES} bytes`, code: "PAYLOAD_TOO_LARGE" });
  }
  const membership = await paneMembership(name, paneId);
  if (membership === "session-not-found") return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (membership === "elsewhere") return res.status(400).json({ error: "el pane pertenece a otra sesión", code: "PANE_NOT_IN_SESSION" });
  if (membership === "gone") return res.status(409).json({ error: "el pane ya no existe", code: "PANE_GONE" });
  const submit = req.body?.submit === true;
  await deliverText(paneId, text, submit);
  if (isReplyText(text, submit)) recordSessionReply(name, text);
  res.json({ ok: true });
});

// Foco de pane: el clic en la lista mueve la ventana/pane activos para que ttyd (tmux attach)
// enseñe ese pane. Mismo contrato de validación que /keys; en sesiones ajenas no se toca nada.
app.post("/api/sessions/:name/panes/:paneId/focus", async (req, res) => {
  const { name, paneId } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (!isPaneIdParam(paneId)) return res.status(400).json({ error: "pane inválido", code: "INVALID_PANE" });
  const kind = await sessionKind(name);
  if (kind === null) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (kind === "foreign") return res.status(403).json({ error: "sesión ajena: adóptala para cambiar de pane", code: "SESSION_READ_ONLY" });
  const membership = await paneMembership(name, paneId);
  if (membership === "session-not-found") return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (membership === "elsewhere") return res.status(400).json({ error: "el pane pertenece a otra sesión", code: "PANE_NOT_IN_SESSION" });
  if (membership === "gone") return res.status(409).json({ error: "el pane ya no existe", code: "PANE_GONE" });
  await focusSessionPane(paneId);
  res.json({ ok: true });
});

// Broadcast (T7): exige confirmación explícita, nunca disponible para foreign, y es TODO-O-NADA
// — se valida la pertenencia de TODOS los targets antes de enviar a NINGUNO. Serializado por
// sesión (tmux.ts:429) para no intercalarse con applyZoom sobre la misma sesión.
app.post("/api/sessions/:name/broadcast", async (req, res) => {
  const { name } = req.params;
  if (!isSafeSessionName(name)) return res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "confirmación requerida", code: "CONFIRMATION_REQUIRED" });
  const kind = await sessionKind(name);
  if (kind === null) return res.status(404).json({ error: "sesión no encontrada", code: "SESSION_NOT_FOUND" });
  if (kind === "foreign") return res.status(403).json({ error: "sesión ajena: sólo lectura", code: "SESSION_READ_ONLY" });
  const targets: string[] = Array.isArray(req.body?.targets) ? req.body.targets.filter((t: unknown) => typeof t === "string") : [];
  if (targets.length === 0) return res.status(400).json({ error: "sin destinos", code: "NO_TARGETS" });
  const rawText = typeof req.body?.text === "string" ? req.body.text : "";
  const text = rawText.split("\x00").join("");
  if (Buffer.byteLength(text, "utf8") > MAX_PANE_KEYS_BYTES) {
    return res.status(400).json({ error: `texto por encima de ${MAX_PANE_KEYS_BYTES} bytes`, code: "PAYLOAD_TOO_LARGE" });
  }
  await serializePerSession(name, async () => {
    for (const target of targets) {
      if (!isPaneIdParam(target)) return res.status(400).json({ error: `pane inválido: ${target}`, code: "INVALID_PANE" });
      const membership = await paneMembership(name, target);
      if (membership !== "in-session") {
        const code = membership === "gone" ? "PANE_GONE" : membership === "session-not-found" ? "SESSION_NOT_FOUND" : "PANE_NOT_IN_SESSION";
        return res.status(membership === "gone" ? 409 : membership === "session-not-found" ? 404 : 400).json({ error: `pane fuera de la sesión: ${target}`, code });
      }
    }
    const submit = req.body?.submit === true;
    for (const target of targets) {
      await deliverText(target, text, submit);
    }
    res.json({ ok: true, targets });
  });
});

// Comprobaciones de entorno (F1; F6 añade node-pty y firma/notarizado al mismo registro).
// Lanza 4 subprocesos, así que NO se pollea: la pantalla lo pide al montar y con un botón.
app.get("/api/preflight", async (_req, res) => {
  res.json({ checks: await runPreflight() });
});

// Manual re-sync of the board (refresh button)
// The sessions inventory is authoritative; board refresh no longer exists.

// Work history (JSONL). ?from=&to= in ms (default: last 7 days).
app.get("/api/history", (req, res) => {
  const from = req.query.from ? Number(req.query.from) : Date.now() - 7 * 86400000;
  const to = req.query.to ? Number(req.query.to) : Date.now() + 86400000;
  res.json(readHistory(from, to));
});

// Reportes de resumen (diario/semanal). Markdown en server/data/reports (gitignored).
app.post("/api/reports/generate", async (req, res) => {
  const kind = req.body?.kind;
  if (kind !== "daily" && kind !== "weekly") return res.status(400).json({ error: "kind inválido" });
  try {
    const { name, markdown } = await generateReport(kind, req.body?.date);
    res.json({ name, markdown });
  } catch (e) {
    // Solo los errores de validación (BadRequest: fecha/name) son 400 con su texto real;
    // claude/git → 500 con mensaje genérico (no filtra stderr interno al cliente).
    if (e instanceof BadRequest) return res.status(400).json({ error: e.message });
    console.warn(`[claude-cowork] generar reporte falló: ${(e as Error).message}`);
    res.status(500).json({ error: "no se pudo generar el reporte" });
  }
});
app.get("/api/reports", (_req, res) => {
  res.json(listReports());
});
app.get("/api/reports/:name", (req, res) => {
  try {
    const r = readReport(req.params.name);           // lanza BadRequest si name inválido → 400
    if (!r) return res.status(404).json({ error: "reporte no encontrado" });
    res.json(r);
  } catch (e) {
    const code = e instanceof BadRequest ? 400 : 500;
    res.status(code).json({ error: (e as Error).message });
  }
});


// ---- Test harness (/api/tests). El renderer manda IDENTIFICADORES (repo/perfil/suite), nunca
// texto ejecutable: parseSelection rechaza cualquier otra forma antes de llegar al servicio.
function respondHarnessError(res: express.Response, e: unknown, invalidCode: string): void {
  if (e instanceof HarnessValidationError) return void res.status(400).json({ error: e.message, code: invalidCode, path: e.path });
  if (e instanceof HarnessError) return void res.status(e.status).json({ error: e.message, code: e.code });
  res.status(500).json({ error: (e as Error).message });
}

app.get("/api/tests/config", (_req, res) => {
  res.json(harness.readPublicConfig());
});

app.get("/api/tests/config/:repo", (req, res) => {
  res.json(harness.publicRepo(req.params.repo));
});

app.put("/api/tests/config/:repo", (req, res) => {
  try {
    res.json(harness.saveRepo(req.params.repo, req.body ?? {}));
  } catch (e) {
    respondHarnessError(res, e, "INVALID_CONFIG");
  }
});

// Performance por tipo de ciclo (workflow): ?bucket=day|week|month (default week).
app.get("/api/perf", (req, res) => {
  const raw = String((req.query as Record<string, unknown>).bucket ?? "week");
  const bucket = raw === "day" || raw === "month" ? raw : "week";
  res.json(perfReport(bucket));
});

app.get("/api/tests/matrix", (_req, res) => {
  res.json(harness.matrix());
});

app.get("/api/tests/runs", (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const limit = q.limit ? Number(q.limit) : undefined;
  res.json(
    harness.listRuns({
      repo: q.repo || undefined,
      suite: q.suite as never,
      status: q.status as never,
      limit: Number.isFinite(limit) ? limit : undefined,
    }),
  );
});

app.get("/api/tests/runs/:id", (req, res) => {
  const run = harness.getRun(req.params.id);
  if (!run) return void res.status(404).json({ error: "run no encontrado", code: "RUN_NOT_FOUND" });
  res.json(run);
});

app.get("/api/tests/runs/:id/cases", (req, res) => {
  const run = harness.getRun(req.params.id);
  if (!run) return void res.status(404).json({ error: "run no encontrado", code: "RUN_NOT_FOUND" });
  const cases = harness.readCases(req.params.id);
  if (!cases) return void res.status(404).json({ error: "casos no encontrados", code: "CASES_NOT_FOUND" });
  res.json(cases);
});

app.get("/api/tests/runs/:id/artifacts/:name", (req, res) => {
  try {
    res.sendFile(harness.artifactPath(req.params.id, req.params.name));
  } catch (e) {
    respondHarnessError(res, e, "INVALID_ARTIFACT");
  }
});

app.get("/api/tests/batches/:id", (req, res) => {
  const batch = harness.getBatch(req.params.id);
  if (!batch) return void res.status(404).json({ error: "lote no encontrado", code: "BATCH_NOT_FOUND" });
  res.json(batch);
});

app.post("/api/tests/runs", async (req, res) => {
  try {
    const selection = parseSelection(req.body);
    res.status(202).json(await harness.start(selection));
  } catch (e) {
    respondHarnessError(res, e, "INVALID_SELECTION");
  }
});

app.post("/api/tests/runs/:id/cancel", (req, res) => {
  const run = harness.getRun(req.params.id);
  if (!run) return void res.status(404).json({ error: "run no encontrado", code: "RUN_NOT_FOUND" });
  res.json({ runId: run.runId, cancelled: harness.cancel(run.runId) });
});

app.post("/api/tests/runs/:id/retry", async (req, res) => {
  try {
    res.status(202).json(await harness.retry(req.params.id));
  } catch (e) {
    respondHarnessError(res, e, "INVALID_RETRY");
  }
});

return app;
}

type Cleanup = () => void | Promise<void>;
export interface ServerHandle {
  app: express.Express;
  server: Server;
  port: number;
  close(): Promise<void>;
}

export interface ServerDependencies {
  createApp: typeof createApp;
  ensureCapability: () => string;
  startBackground: (app: express.Express) => Promise<Cleanup>;
  listen: (app: express.Express, port: number) => Promise<Server>;
  launchManagedSession: typeof launchManagedSession;
  writeMcpConfig: typeof writeAgentMcpConfig;
}

export interface StartServerOptions {
  port?: number;
  deps?: Partial<ServerDependencies>;
}

function once(cleanup: Cleanup): Cleanup {
  let closing: Promise<void> | undefined;
  return () => (closing ??= Promise.resolve(cleanup()).then(() => undefined));
}

/** Arranca sólo el watcher asociado a este app; el cleanup tolera llamadas repetidas. */
export async function startMainHealthBackground(app: Pick<express.Express, "locals">): Promise<Cleanup> {
  const watcher = app.locals.mainHealthWatcher as MainHealthWatcher | undefined;
  if (!watcher) return once(() => {});
  try {
    watcher.start();
  } catch (error) {
    try { await watcher.stop(); } catch { /* conserva el fallo de start tras limpiar lo parcial */ }
    throw error;
  }
  return once(() => watcher.stop());
}

/** Añade main-health a verify sin acoplar el driver al runtime HTTP. */
export function withMainHealthVerifyDeps<T extends DriverDeps>(
  deps: T,
  app: Pick<express.Express, "locals">,
): T | (T & Pick<DriverDeps, "ensureMainMeasured">) {
  const watcher = app.locals.mainHealthWatcher as MainHealthWatcher | undefined;
  if (!watcher) return deps;
  return {
    ...deps,
    ensureMainMeasured: (repo, sha) => watcher.ensureMeasured(repo, sha),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function listenOnLoopback(app: express.Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1");
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

type BuilderSupervisorLike = Pick<BuilderSupervisor, "start" | "stop" | "status">;
let builderSwap: Promise<void> = Promise.resolve();

/**
 * Cambió la carpeta del builder: para el supervisor vigente (que sólo mata el hijo que lanzó él,
 * nunca un builder externo) y arranca otro con la carpeta nueva. Sin supervisor en marcha (tests,
 * `COWORK_BACKEND_BUILDER=0`) no hace nada. En serie: dos PUT seguidos no dejan dos supervisores.
 */
export function restartBuilderSupervisor(app: express.Express, dir: string): Promise<void> {
  builderSwap = builderSwap.then(async () => {
    const current = app.locals.builderSupervisor as BuilderSupervisorLike | undefined;
    const make = app.locals.makeBuilderSupervisor as ((dir: string) => BuilderSupervisorLike) | undefined;
    if (!current || !make) return;
    app.locals.builderSupervisor = undefined;
    await current.stop();
    if (app.locals.makeBuilderSupervisor !== make) return; // se apagó el background mientras tanto
    const next = make(dir);
    app.locals.builderSupervisor = next;
    void next.start().catch((error) => console.warn(`[backend-builder] ${(error as Error).message}`));
  }).catch((error) => console.warn(`[backend-builder] ${(error as Error).message}`));
  return builderSwap;
}

async function startDefaultBackground(app: express.Express): Promise<Cleanup> {
  const cleanups: Cleanup[] = [];
  try {
    cleanups.push(await startMainHealthBackground(app));
    if (REPORT_SCHEDULE) cleanups.push(startReportSchedule());
    if (PERF) cleanups.push(startPerfRecorder());
    if (VERIFY_GATE) {
      const rec = PERF ? getPerfRecorder() : null;
      const verifyDeps = withMainHealthVerifyDeps(realVerifyDriverDeps, app);
      const verifyDriver = startVerifyDriver(
        rec
          ? { ...verifyDeps, onGateOutcome: rec.onGateOutcome, onGateSpawn: rec.onGateSpawn, onGateExit: rec.onGateExit }
          : verifyDeps,
      );
      app.locals.gatePanel = verifyDriver.panel;
      cleanups.push(() => {
        verifyDriver.stop();
        app.locals.gatePanel = null;
      });
    }
    if (process.env.COWORK_BACKEND_BUILDER !== "0") {
      const readSettings = app.locals.backendBuilderSettings as (() => BackendBuilderSettings) | undefined ?? readBackendBuilderSettings;
      const { backendBuilderDir } = readSettings();
      const makeBuilderSupervisor = (dir: string): BuilderSupervisor => createBuilderSupervisor({ dir, probe: createBuilderProbe(dir) });
      const builderSupervisor = makeBuilderSupervisor(backendBuilderDir);
      app.locals.builderSupervisor = builderSupervisor;
      app.locals.makeBuilderSupervisor = makeBuilderSupervisor;
      cleanups.push(async () => {
        // El vigente, no el del arranque: cambiar la carpeta en Ajustes lo reemplaza.
        const current = app.locals.builderSupervisor as BuilderSupervisor | undefined;
        app.locals.makeBuilderSupervisor = undefined;
        app.locals.builderSupervisor = undefined;
        await current?.stop();
      });
      void builderSupervisor.start().catch((error) => console.warn(`[backend-builder] ${(error as Error).message}`));
    }
    // El barrido sirve a la memoria y al triaje de skills: corre si cualquiera de los dos está activo.
    if (MEMORY || LEARNED_SKILLS) {
      const memoryDistiller = startMemoryDistiller(getDefaultDistiller());
      cleanups.push(() => memoryDistiller.stop());
    }
  } catch (error) {
    await Promise.allSettled(cleanups.reverse().map((cleanup) => cleanup()));
    throw error;
  }
  return once(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
}

const defaultDependencies: ServerDependencies = {
  createApp,
  ensureCapability: ensureCapabilityToken,
  startBackground: startDefaultBackground,
  listen: listenOnLoopback,
  launchManagedSession,
  writeMcpConfig: writeAgentMcpConfig,
};

/**
 * Starts only after local capability and background producers are ready. Binding is intentionally
 * last, so a successful health response proves the runtime exists rather than merely a socket.
 */
export async function startServer(options: StartServerOptions = {}): Promise<ServerHandle> {
  const deps = { ...defaultDependencies, ...options.deps };
  let resolveReadiness!: (configPath: string) => void;
  let rejectReadiness!: (error: Error) => void;
  let readinessSettled = false;
  const readiness = new Promise<string>((resolve, reject) => {
    resolveReadiness = resolve;
    rejectReadiness = reject;
  });
  // El gate puede no tener consumidores; esta captura evita un rechazo global durante un fallo de boot.
  void readiness.catch(() => undefined);
  const failReadiness = () => {
    if (readinessSettled) return;
    readinessSettled = true;
    rejectReadiness(new Error("servidor no disponible para lanzar la sesión"));
  };
  let app: express.Express;
  try {
    app = deps.createApp({
      mainHealthLaunchReady: async () => { await readiness; },
      launchManagedSession: async (input) => {
        const configPath = await readiness;
        return deps.launchManagedSession(input, {
          startCommandFor: (startCommand) => withMcpConfig(startCommand, configPath),
        });
      },
    });
  } catch (error) {
    failReadiness();
    throw error;
  }
  const requestedPort = options.port ?? PORT;
  let background: Cleanup | undefined;
  let server: Server | undefined;
  const telegram = app.locals.telegram as TelegramRuntime | undefined;
  let stopTelegram: (() => Promise<void>) | undefined;

  try {
    const capabilityToken = deps.ensureCapability();
    try {
      stopTelegram = telegram?.start();
    } catch (error) {
      // Telegram es opcional: sin red o sin token el resto del runtime sí debe arrancar.
      console.warn(`[telegram] no pude arrancar (${error instanceof Error ? error.name : "error"})`);
    }
    background = await deps.startBackground(app);
    server = await deps.listen(app, requestedPort);
    const address = server.address();
    const port = typeof address === "object" && address ? (address as AddressInfo).port : requestedPort;
    const mcpConfigPath = deps.writeMcpConfig(DATA_DIR, port, capabilityToken) ?? "";
    readinessSettled = true;
    resolveReadiness(mcpConfigPath);
  } catch (error) {
    failReadiness();
    try { if (server) await closeServer(server); } catch { /* conserva el error de arranque */ }
    try { await background?.(); } catch { /* conserva el error de arranque */ }
    try { await stopTelegram?.(); } catch { /* Telegram sigue siendo opcional */ }
    throw error;
  }

  const address = server.address();
  const port = typeof address === "object" && address ? (address as AddressInfo).port : requestedPort;
  const close = once(async () => {
    let failed = false;
    let failure: unknown;
    try {
      await closeServer(server!);
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await background!();
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
    try { await stopTelegram?.(); } catch { /* no desplaza un fallo del server/watcher */ }
    if (failed) throw failure;
  });

  console.log(
    `[claude-cowork] server en http://localhost:${port}  ` +
      `(sesiones gestionadas listas)`,
  );
  return { app, server, port, close: async () => { await close(); } };
}
