import { writeJsonAtomic } from "./atomic.js";
import { recordEvent } from "./history.js";
import { CLAUDE_CMD, CLAUDE_TERMINAL_CMD, CODEX_CMD } from "./config.js";
import { sendWhenReady } from "./engine.js";
import { getRepoSetupCommand } from "./repo-config.js";
import { memoryBlockForLaunch } from "./memory.js";
import { skillIndexForLaunch, type LaunchSkillIndex, type LaunchSkillRef } from "./learned-skills.js";
import { provisionWorktree } from "./provision.js";
import { listRepos, resolveCwd } from "./repos.js";
import { isSafeSessionName } from "./session-name.js";
import { cycleDirForSession, ensureCycleDir, removeCycleDir, writeFlow } from "./stages.js";
import { buildWorkflowRequestPrompt } from "./templates.js";
import { createSession, hasSession, killSession } from "./tmux.js";
import { withApiDesignStage } from "./backend-builder/api-design-stage.js";
import { readBackendBuilderSettings } from "./settings.js";
import { findWorkflowCatalogItem, type WorkflowCatalogItem } from "./workflow-catalog.js";
import type { WorkflowConfig } from "./workflow.js";
import { addWorktree, removeWorktree, resolveBaseRef, worktreePathForSession } from "./worktree.js";

export type SessionLaunchErrorCode =
  | "REPO_UNKNOWN"
  | "REPO_UNAVAILABLE"
  | "WORKFLOW_NOT_FOUND"
  | "MODE_INVALID"
  | "AGENT_INVALID"
  | "INVALID_SESSION"
  | "MANAGED_SESSION_PREFIX_REQUIRED"
  | "SESSION_ALREADY_EXISTS"
  | "BASE_BRANCH_UNRESOLVED"
  | "ORIGIN_INVALID"
  | "ORCHESTRATOR_INVALID";

export class SessionLaunchError extends Error {
  constructor(readonly code: SessionLaunchErrorCode, message: string) {
    super(message);
  }
}

export interface ManagedSessionLaunchInput {
  repo: string;
  workflowId?: string;
  name: string;
  // The request boundary is untrusted; validation below narrows these to the public unions.
  mode?: string;
  agent?: string;
  request?: string;
  inputs?: Record<string, string>;
  /** Referencia externa que originó la sesión (p. ej. `clickup:<taskId>` o `linear:<ID>`). Solo informativa. */
  origin?: string;
  /** Nombre del proceso que coordina esta sesión. Solo informativo. */
  orchestrator?: string;
  /** Canal que lanzó la sesión; lo fija el servidor (nunca el cuerpo HTTP). Las sesiones MCP no lo fijan. */
  channel?: "telegram" | "ui";
}

/** Cada valor se limita a 4 KiB UTF-8 para acotar launch.json y el prompt entregado al worker. */
export const MAX_WORKFLOW_INPUT_VALUE_BYTES = 4 * 1024;

const ORIGIN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const MAX_ORIGIN_LENGTH = 200;
const ORCHESTRATOR_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_ORCHESTRATOR_LENGTH = 100;

export type SessionLaunchMode = "workflow" | "terminal";
export type TerminalAgent = "claude" | "codex";

/** Resolve the CLI only from server configuration; callers never supply shell commands. */
export function normalTerminalCommand(
  agent: TerminalAgent,
  commands = { claude: CLAUDE_TERMINAL_CMD, codex: CODEX_CMD },
): string {
  return commands[agent];
}

export interface ManagedSessionLaunchResult {
  name: string;
  repo: string;
  mode: SessionLaunchMode;
  workflowId?: string;
  agent?: TerminalAgent;
  cwd: string;
  worktree?: string;
  branch?: string;
  baseRef?: string;
}

export interface ManagedSessionLaunchDeps {
  listRepos: typeof listRepos;
  resolveCwd: typeof resolveCwd;
  hasSession: typeof hasSession;
  findWorkflowCatalogItem: typeof findWorkflowCatalogItem;
  worktreePathForSession: typeof worktreePathForSession;
  resolveBaseRef: typeof resolveBaseRef;
  addWorktree: typeof addWorktree;
  removeWorktree: typeof removeWorktree;
  createSession: typeof createSession;
  killSession: typeof killSession;
  cycleDirForSession: typeof cycleDirForSession;
  ensureCycleDir: typeof ensureCycleDir;
  removeCycleDir: typeof removeCycleDir;
  writeFlow: typeof writeFlow;
  readBackendBuilderSettings: typeof readBackendBuilderSettings;
  writeJsonAtomic: typeof writeJsonAtomic;
  deliverPrompt?: (session: string, prompt: string) => Promise<void>;
  /** Comando que arma el entorno del worktree; null → este repo no provisiona. */
  setupCommandFor?: (repo: string) => string | null;
  provision?: (cycle: string, cwd: string, cmd: string) => Promise<unknown>;
  /** Decora un comando del agente; producción añade MCP si el servidor lo pudo configurar. */
  startCommandFor?: (startCommand: string) => string;
  /** Bloque de memoria del repo a anteponer al prompt; "" = nada que inyectar. */
  memoryBlockFor?: (repo: string) => string;
  /** Índice de skills asociadas al repo, después de la memoria; text "" = nada que inyectar. */
  skillIndexFor?: (repo: string) => LaunchSkillIndex;
  logError?: (error: unknown) => void;
  /** Sólo para inspeccionar la escritura desde pruebas unitarias. */
  readWrite?: (file: string) => unknown;
}

const launchDeps: ManagedSessionLaunchDeps = {
  listRepos, resolveCwd, hasSession, findWorkflowCatalogItem, worktreePathForSession, resolveBaseRef,
  addWorktree, removeWorktree, createSession, killSession, cycleDirForSession,
  ensureCycleDir, removeCycleDir, writeFlow, readBackendBuilderSettings, writeJsonAtomic, deliverPrompt: sendWhenReady,
  setupCommandFor: getRepoSetupCommand, provision: provisionWorktree,
  memoryBlockFor: (repo) => memoryBlockForLaunch(repo),
  skillIndexFor: (repo) => skillIndexForLaunch(repo, { logError: (error) => console.error("[claude-cowork] índice de skills", error) }),
  logError: (error) => console.error("[claude-cowork] no se pudo entregar la petición inicial", error),
};

export function validateManagedSessionLaunch(input: ManagedSessionLaunchInput, deps: Pick<ManagedSessionLaunchDeps, "listRepos"> = launchDeps): void {
  if (!deps.listRepos().includes(input.repo)) {
    throw new SessionLaunchError("REPO_UNKNOWN", "el repositorio seleccionado no está configurado");
  }
  if (!isSafeSessionName(input.name)) {
    throw new SessionLaunchError("INVALID_SESSION", "el nombre de sesión no es seguro");
  }
  if (!input.name.startsWith("cowork-")) {
    throw new SessionLaunchError("MANAGED_SESSION_PREFIX_REQUIRED", "las sesiones gestionadas deben iniciar con cowork-");
  }
  if (input.origin !== undefined && (typeof input.origin !== "string" || input.origin.length > MAX_ORIGIN_LENGTH || !ORIGIN_PATTERN.test(input.origin))) {
    throw new SessionLaunchError("ORIGIN_INVALID", "el origen de la sesión no es válido");
  }
  if (input.orchestrator !== undefined && (typeof input.orchestrator !== "string" || input.orchestrator.length > MAX_ORCHESTRATOR_LENGTH || !ORCHESTRATOR_PATTERN.test(input.orchestrator))) {
    throw new SessionLaunchError("ORCHESTRATOR_INVALID", "el orquestador de la sesión no es válido");
  }
  const mode = input.mode ?? "workflow";
  if (mode !== "workflow" && mode !== "terminal") {
    throw new SessionLaunchError("MODE_INVALID", "el modo de sesión no es válido");
  }
  if (mode === "terminal") {
    if (input.agent !== "claude" && input.agent !== "codex") {
      throw new SessionLaunchError("AGENT_INVALID", "elige Claude o Codex para la terminal normal");
    }
    return;
  }
  if (!input.workflowId?.trim()) {
    throw new SessionLaunchError("WORKFLOW_NOT_FOUND", "selecciona un workflow");
  }
}

function launchRecord(input: ManagedSessionLaunchInput, workflow: WorkflowCatalogItem, cwd: string, worktree: string, branch: string, memory: string, skills: LaunchSkillRef[]) {
  return {
    version: 1, ...input, mode: "workflow" as const, workflowName: workflow.name, cwd, worktree, branch,
    ...(memory ? { memory } : {}), ...(skills.length ? { skills } : {}), createdAt: Date.now(),
  };
}

const EMPTY_SKILL_INDEX: LaunchSkillIndex = { text: "", skills: [] };

/** Igual que la memoria: si el índice falla, la sesión arranca sin él. */
function skillIndexOrEmpty(deps: ManagedSessionLaunchDeps, repo: string): LaunchSkillIndex {
  try {
    return deps.skillIndexFor?.(repo) ?? EMPTY_SKILL_INDEX;
  } catch (error) {
    deps.logError?.(error);
    return EMPTY_SKILL_INDEX;
  }
}

/** La memoria nunca tumba un lanzamiento: si el bloque falla, la sesión arranca sin él. */
function memoryBlockOrEmpty(deps: ManagedSessionLaunchDeps, repo: string): string {
  try {
    return deps.memoryBlockFor?.(repo) ?? "";
  } catch (error) {
    deps.logError?.(error);
    return "";
  }
}

/** Conserva sólo strings de claves declaradas; un valor mayor de 4 KiB UTF-8 se descarta. */
export function sanitizeWorkflowInputs(workflow: WorkflowConfig, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const declared = new Set((workflow.inputs ?? []).map((input) => input.key));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!declared.has(key) || typeof value !== "string") continue;
    const cleaned = value.trim();
    if (Buffer.byteLength(cleaned, "utf8") > MAX_WORKFLOW_INPUT_VALUE_BYTES) continue;
    out[key] = cleaned;
  }
  return out;
}

function terminalLaunchRecord(input: ManagedSessionLaunchInput, cwd: string, agent: TerminalAgent) {
  return {
    version: 1, repo: input.repo, name: input.name, mode: "terminal" as const, agent, cwd,
    ...(input.orchestrator !== undefined ? { orchestrator: input.orchestrator } : {}),
    createdAt: Date.now(),
  };
}

/**
 * Create a managed tmux session whose selected workflow is frozen in the cycle directory.
 * The renderer never supplies arbitrary cwd/commands: repository resolution and the base branch
 * remain a server-side authority. Every created resource is rolled back on a later failure.
 */
export async function launchManagedSession(input: ManagedSessionLaunchInput, injected: Partial<ManagedSessionLaunchDeps> = {}): Promise<ManagedSessionLaunchResult> {
  const deps = { ...launchDeps, ...injected };
  validateManagedSessionLaunch(input, deps);
  const resolved = deps.resolveCwd(input.repo);
  if (!resolved.real) throw new SessionLaunchError("REPO_UNAVAILABLE", "el repositorio configurado no existe en disco");
  if (await deps.hasSession(input.name)) throw new SessionLaunchError("SESSION_ALREADY_EXISTS", "ya existe una sesión tmux con ese nombre");

  const mode = input.mode ?? "workflow";
  if (mode === "terminal") return launchNormalTerminalSession(input, resolved.cwd, input.agent as TerminalAgent, deps);

  const workflow = deps.findWorkflowCatalogItem(input.workflowId!);
  if (!workflow) throw new SessionLaunchError("WORKFLOW_NOT_FOUND", "el workflow seleccionado ya no existe");
  const inputs = sanitizeWorkflowInputs(workflow.config, input.inputs);

  const baseRef = await deps.resolveBaseRef(resolved.cwd);
  if (!baseRef) throw new SessionLaunchError("BASE_BRANCH_UNRESOLVED", "no se pudo resolver una rama base para el repositorio");
  const branch = `ronin/${input.name}`;
  const worktree = deps.worktreePathForSession(resolved.cwd, input.name);
  const cycle = deps.cycleDirForSession(input.name);
  let worktreeCreated = false;
  let tmuxCreated = false;
  let cycleCreated = false;
  try {
    await deps.addWorktree(resolved.cwd, worktree, branch, baseRef);
    worktreeCreated = true;
    await deps.createSession(input.name, worktree, deps.startCommandFor?.(CLAUDE_CMD) ?? CLAUDE_CMD);
    tmuxCreated = true;
    deps.ensureCycleDir(cycle);
    cycleCreated = true;
    let config = workflow.config;
    try {
      const backend = deps.readBackendBuilderSettings();
      config = withApiDesignStage(workflow.config, input.repo, backend.apiRepos, backend.backendBuilderDir);
    } catch (error) {
      deps.logError?.(error); // sin ajustes legibles no se inserta «Definir API»; el lanzamiento sigue
    }
    deps.writeFlow(cycle, config);
    const request = input.request?.trim();
    const deliverPrompt = request || config.inputs?.length ? deps.deliverPrompt : undefined;
    // Sólo se consulta la memoria si hay prompt que entregar: así `uses` cuenta inyecciones reales.
    const memory = deliverPrompt ? memoryBlockOrEmpty(deps, input.repo) : "";
    // Mismo criterio para el índice: `uses` cuenta sólo lanzamientos que de verdad lo recibieron.
    const skillIndex = deliverPrompt ? skillIndexOrEmpty(deps, input.repo) : EMPTY_SKILL_INDEX;
    deps.writeJsonAtomic(`${cycle}/launch.json`, launchRecord({ ...input, inputs }, workflow, resolved.cwd, worktree, branch, memory, skillIndex.skills));
    // El worktree nace pelado (.venv y node_modules están gitignorados): sin esto, la copia de la
    // sesión no puede correr sus propias pruebas. Va en SEGUNDO PLANO —instalar dependencias son
    // minutos— y su fallo se reporta sin tumbar el lanzamiento, igual que la entrega del prompt.
    const setup = deps.setupCommandFor?.(input.repo);
    if (setup && deps.provision) {
      void deps.provision(cycle, worktree, setup).catch((error) => deps.logError?.(error));
    }

    if (deliverPrompt) {
      const title = (request ?? "").split(/\r?\n/, 1)[0].slice(0, 70);
      const prompt = buildWorkflowRequestPrompt({ workflow: config, cycle, repo: input.repo, request: request ?? "", title, key: input.name, inputs });
      // Literal a propósito: ni el bloque ni el índice pasan por renderPrompt, así que un `{repo}` no se sustituye.
      void deliverPrompt(input.name, [memory, skillIndex.text, prompt].filter(Boolean).join("\n\n"))
        .catch((error) => deps.logError?.(error));
    }
    recordEvent({ type: "launch", key: input.name, title: input.request?.split(/\r?\n/, 1)[0] || input.name, repo: input.repo, source: "session", request: input.request });
    return { name: input.name, repo: input.repo, mode: "workflow", workflowId: workflow.id, cwd: resolved.cwd, worktree, branch, baseRef };
  } catch (error) {
    if (tmuxCreated) await deps.killSession(input.name);
    if (cycleCreated) deps.removeCycleDir(cycle);
    if (worktreeCreated) await deps.removeWorktree(resolved.cwd, worktree, branch);
    throw error;
  }
}

/** Launch a managed, independent CLI terminal in the selected repository (no worktree/flow). */
async function launchNormalTerminalSession(
  input: ManagedSessionLaunchInput,
  cwd: string,
  agent: TerminalAgent,
  deps: ManagedSessionLaunchDeps,
): Promise<ManagedSessionLaunchResult> {
  const cycle = deps.cycleDirForSession(input.name);
  let tmuxCreated = false;
  let cycleCreated = false;
  try {
    const startCommand = normalTerminalCommand(agent);
    await deps.createSession(input.name, cwd, deps.startCommandFor?.(startCommand) ?? startCommand);
    tmuxCreated = true;
    // The cycle dir marks the terminal as managed, enabling the same Attach/pane controls.
    deps.ensureCycleDir(cycle);
    cycleCreated = true;
    deps.writeJsonAtomic(`${cycle}/launch.json`, terminalLaunchRecord(input, cwd, agent));
    recordEvent({ type: "launch", key: input.name, title: input.request?.split(/\r?\n/, 1)[0] || input.name, repo: input.repo, source: "session", request: input.request });
    return { name: input.name, repo: input.repo, mode: "terminal", agent, cwd };
  } catch (error) {
    if (tmuxCreated) await deps.killSession(input.name);
    if (cycleCreated) deps.removeCycleDir(cycle);
    throw error;
  }
}
