import type { PerfBucket, PerfReport } from "./components/perf/model";
import type { GatesSnapshot, RunSummary, TelegramRepoRow, TelegramStatus } from "./types";
import type { SkillDistillState, SkillLearningView, SkillProposalAction, SkillProposalDetail, SkillProposalSummary, SkillResolution } from "./types";
import type { BackendBuilderSettings, BuilderEndpointSpec, BuilderModule, BuilderStatus, BuilderTableSpec, OpenApiCheck, SessionContract, DistillState, EngineChoice, KnowledgeBaseGeneration, KnowledgeBaseInfo, MemoryAction, MemoryKind, RepoMemoryView, TestCasesFile, TestMatrixRow, TestRepoConfig, TestRun, TestSelection, TestStartResult, TestSuite, PreflightCheck, PromptTemplate, RepoOverrideConfig, ReportMeta, ReposConfig, SessionCleanupReport, SessionPresentation, SkillDocument, SkillRef, SkillSummary, TmuxInventoryResult, TmuxSessionInfo, ProposalStatus, TrustedRoots, WorkflowAnalysis, WorkflowCatalog, WorkflowCatalogItem, WorkflowConfig, WorkflowProposal } from "./types";

/** Carries the server's {path, code} (T11/T13) so a save failure can be shown per-field, or as
 *  a clear "someone is mid-flight on this stage" message (STAGE_IN_FLIGHT, T13), not just text. */
export class WorkflowSaveError extends Error {
  readonly path?: string;
  readonly code?: string;
  constructor(message: string, path?: string, code?: string) {
    super(message);
    this.name = "WorkflowSaveError";
    this.path = path;
    this.code = code;
  }
}

export async function getHealth(): Promise<{ verifyGate: boolean } | null> {
  const response = await fetch("/api/health").catch(() => null);
  if (!response?.ok) return null;
  const body = await response.json().catch(() => null);
  return typeof body?.verifyGate === "boolean" ? { verifyGate: body.verifyGate } : null;
}

async function gatesResult<T>(response: Response | Promise<Response>, fallback: string): Promise<T> {
  const resolved = await response;
  if (resolved.ok) return resolved.json();
  const error = await resolved.json().catch(() => ({}));
  throw new Error(error.error || fallback);
}

export async function getGates(): Promise<GatesSnapshot> {
  return gatesResult(fetch("/api/gates"), "no se pudo leer el panel de gates");
}

async function actOnGate(action: "cancel" | "pass", session: string, stage: string): Promise<void> {
  await gatesResult(fetch(`/api/gates/${encodeURIComponent(session)}/${encodeURIComponent(stage)}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  }), `no se pudo ${action === "cancel" ? "cancelar" : "pasar"} el gate`);
}

export function cancelGate(session: string, stage: string): Promise<void> {
  return actOnGate("cancel", session, stage);
}

export function passGate(session: string, stage: string): Promise<void> {
  return actOnGate("pass", session, stage);
}

/** Rechaza el skip de «Definir API» de la sesión; el motivo le llega al worker. */
export async function rejectSkip(session: string, reason: string): Promise<void> {
  await gatesResult(fetch(`/api/gates/${encodeURIComponent(session)}/api-design/reject-skip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  }), "no se pudo rechazar el skip");
}

export interface MainHealthOwner {
  session: string;
  heartbeat: number;
}

export interface MainHealthIncident {
  id: string;
  openedAt: number;
  owner?: MainHealthOwner;
  remoteOwner?: string;
}

export interface MainHealthRow {
  repo: string;
  sha: string;
  status: "green" | "red";
  total: number | null;
  floor: number | null;
  failedCount: number;
  measuredAt: number;
  incident?: MainHealthIncident;
}

const MAIN_HEALTH_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAIN_HEALTH_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAIN_HEALTH_SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function mainHealthRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validMainHealthRepo(value: unknown): value is string {
  return typeof value === "string"
    && value !== "ant-liebre-app"
    && value.length <= 61
    && MAIN_HEALTH_REPO.test(value)
    && !value.includes("..")
    && !value.endsWith(".")
    && !value.toLowerCase().endsWith(".lock");
}

function validMainHealthIncident(value: unknown, repo: string): value is MainHealthIncident {
  if (!mainHealthRecord(value)) return false;
  const owner = value.owner;
  return typeof value.id === "string"
    && new RegExp(`^${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@[a-f0-9]{7}$`).test(value.id)
    && finiteNumber(value.openedAt)
    && (owner === undefined || (
      mainHealthRecord(owner)
      && typeof owner.session === "string"
      && MAIN_HEALTH_SESSION.test(owner.session)
      && finiteNumber(owner.heartbeat)
    ))
    && (value.remoteOwner === undefined || (
      typeof value.remoteOwner === "string"
      && value.remoteOwner.length > 0
      && value.remoteOwner.length <= 256
    ));
}

function validMainHealthRow(value: unknown): value is MainHealthRow {
  if (!mainHealthRecord(value) || !validMainHealthRepo(value.repo)) return false;
  return typeof value.sha === "string"
    && MAIN_HEALTH_SHA.test(value.sha)
    && (value.status === "green" || value.status === "red")
    && (value.total === null || finiteNumber(value.total))
    && (value.floor === null || finiteNumber(value.floor))
    && Number.isInteger(value.failedCount)
    && (value.failedCount as number) >= 0
    && finiteNumber(value.measuredAt)
    && (value.incident === undefined || validMainHealthIncident(value.incident, value.repo));
}

/** Lee el resumen público de main; una fila corrupta nunca llega a la superficie operativa. */
export async function getMainHealth(): Promise<MainHealthRow[]> {
  try {
    const response = await fetch("/api/main-health");
    if (!response.ok) throw new Error();
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new Error();
    return body.filter(validMainHealthRow);
  } catch {
    throw new Error("no se pudo leer salud de main");
  }
}

export async function getWorkflow(): Promise<WorkflowConfig | null> {
  const r = await fetch("/api/workflow");
  return r.ok ? r.json() : null;
}

export async function saveWorkflow(cfg: WorkflowConfig): Promise<WorkflowConfig> {
  const r = await fetch("/api/workflow", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cfg),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new WorkflowSaveError(e.error || "no se pudo guardar el workflow", e.path, e.code);
  }
  return r.json();
}

export async function getWorkflowCatalog(): Promise<WorkflowCatalog | null> {
  const r = await fetch("/api/workflows");
  return r.ok ? r.json() : null;
}

export async function createWorkflow(name: string, config: WorkflowConfig): Promise<WorkflowCatalogItem> {
  const r = await fetch("/api/workflows", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, config }),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new WorkflowSaveError(e.error || "no se pudo crear el workflow", e.path, e.code);
  }
  return r.json();
}

export async function updateWorkflow(id: string, input: { name?: string; config?: WorkflowConfig }): Promise<WorkflowCatalogItem> {
  const r = await fetch(`/api/workflows/${encodeURIComponent(id)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new WorkflowSaveError(e.error || "no se pudo guardar el workflow", e.path, e.code);
  }
  return r.json();
}

export async function deleteWorkflow(id: string): Promise<void> {
  const r = await fetch(`/api/workflows/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new WorkflowSaveError(e.error || "no se pudo eliminar el workflow", undefined, e.code);
  }
}

export async function listLocalSkills(): Promise<SkillSummary[]> {
  const r = await fetch("/api/skills");
  return r.ok ? ((await r.json()).skills ?? []) : [];
}

function skillQuery(ref: SkillRef): string {
  const params = new URLSearchParams({ root: ref.root, name: ref.name });
  if (ref.sourceRepo) params.set("sourceRepo", ref.sourceRepo);
  return params.toString();
}

async function skillResult<T>(response: Response | Promise<Response>): Promise<T> {
  const r = await response;
  if (r.ok) return r.json();
  const error = await r.json().catch(() => ({}));
  throw new Error(error.error || "no se pudo operar la skill");
}

export async function readLocalSkill(ref: SkillRef): Promise<SkillDocument> {
  return skillResult(fetch(`/api/skills/read?${skillQuery(ref)}`));
}
export async function createLocalSkill(ref: SkillRef, content: string): Promise<SkillDocument> {
  return skillResult(fetch("/api/skills", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...ref, content }) }));
}
export async function saveLocalSkill(ref: SkillRef, content: string): Promise<SkillDocument> {
  return skillResult(fetch("/api/skills", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...ref, content }) }));
}
export async function downloadLocalSkill(ref: SkillRef): Promise<Blob> {
  const r = await fetch(`/api/skills/archive?${skillQuery(ref)}`);
  if (!r.ok) {
    const error = await r.json().catch(() => ({}));
    throw new Error(error.error || "no se pudo empaquetar la skill");
  }
  return r.blob();
}
export async function saveRepoSkillAssociations(repo: string, skills: SkillRef[]): Promise<RepoOverrideConfig> {
  return skillResult(fetch(`/api/repo-config/${encodeURIComponent(repo)}/skills`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ skills }),
  }));
}

export interface WorkflowFieldError {
  path: string;
  code: string;
  message: string;
}
export type WorkflowValidateResult = { ok: true; config: WorkflowConfig } | { ok: false; error: WorkflowFieldError };

/** T12/T14: trial-validate WITHOUT persisting — for live, per-field feedback in the editor. */
export async function validateWorkflow(cfg: WorkflowConfig): Promise<WorkflowValidateResult> {
  const r = await fetch("/api/workflow/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cfg),
  });
  return r.json();
}

/** Same trial-validation, routed to a repo override (verifyCmd honored — gitignored, per-repo). */
export async function validateRepoWorkflow(repo: string, cfg: WorkflowConfig): Promise<WorkflowValidateResult> {
  const r = await fetch(`/api/repo-config/${encodeURIComponent(repo)}/validate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workflow: cfg }),
  });
  return r.json();
}

export async function getPrompts(): Promise<PromptTemplate[] | null> {
  const r = await fetch("/api/prompts");
  return r.ok ? r.json() : null;
}

export async function savePrompt(key: string, template: string): Promise<PromptTemplate[]> {
  const r = await fetch(`/api/prompts/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ template }),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo guardar el prompt");
  }
  return r.json();
}

export async function resetPrompt(key: string): Promise<PromptTemplate[]> {
  const r = await fetch(`/api/prompts/${encodeURIComponent(key)}/reset`, { method: "POST" });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo restablecer el prompt");
  }
  return r.json();
}


export type SessionTerminalResult = { url: string; error: null } | { url: null; error: string };

/** URL de ttyd de una sesión tmux, o el motivo legible para mostrar en la superficie de respaldo. */
export async function getSessionTerminalUrl(name: string): Promise<SessionTerminalResult> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/term`, { method: "POST" });
  if (r.ok) return { url: (await r.json()).url, error: null };
  const e = await r.json().catch(() => ({}));
  return { url: null, error: e.error || "no se pudo conectar la terminal" };
}

/** Abre Terminal.app adjunta a la sesión, conservando ttyd como superficie embebida principal. */
export async function attachSessionTerminal(name: string): Promise<void> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/attach`, { method: "POST" });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo abrir la terminal");
  }
}


export async function getRepos(): Promise<string[]> {
  const r = await fetch("/api/repos");
  if (!r.ok) return ["monorepo"];
  const data = (await r.json()) as { repos?: string[] };
  return data.repos?.length ? data.repos : ["monorepo"];
}

export async function getReposConfig(): Promise<ReposConfig | null> {
  const r = await fetch("/api/repos-config");
  return r.ok ? r.json() : null;
}

export async function saveReposConfig(cfg: ReposConfig): Promise<ReposConfig> {
  const r = await fetch("/api/repos-config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cfg),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo guardar la config de repos");
  }
  return r.json();
}

export async function getEngine(): Promise<EngineChoice | null> {
  const r = await fetch("/api/engine");
  if (!r.ok) return null;
  return ((await r.json()) as { engine?: EngineChoice }).engine ?? null;
}

export async function saveEngine(engine: EngineChoice): Promise<EngineChoice> {
  const r = await fetch("/api/engine", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ engine }),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo guardar el motor");
  }
  return ((await r.json()) as { engine: EngineChoice }).engine;
}

export async function getBackendBuilderSettings(): Promise<BackendBuilderSettings | null> {
  const r = await fetch("/api/backend-builder/settings");
  return r.ok ? r.json() : null;
}

export async function saveBackendBuilderSettings(settings: BackendBuilderSettings): Promise<BackendBuilderSettings> {
  const r = await fetch("/api/backend-builder/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudieron guardar los ajustes del builder");
  }
  return r.json();
}

export async function getBuilderStatus(): Promise<BuilderStatus | null> {
  const r = await fetch("/api/backend-builder/status");
  return r.ok ? r.json() : null;
}

export async function getSessionContract(session: string): Promise<SessionContract | null> {
  const r = await fetch(`/api/backend-builder/sessions/${encodeURIComponent(session)}/contract`).catch(() => null);
  return r?.ok ? r.json() : null;
}

/** Contraste de `current` con el OpenAPI del servicio local; `null` si la ruta falla (400/404/409/502). */
export async function checkOpenApi(session: string, module: string, endpoint: string): Promise<OpenApiCheck | null> {
  const query = new URLSearchParams({ session, module, endpoint });
  const r = await fetch(`/api/backend-builder/openapi-check?${query}`).catch(() => null);
  return r?.ok ? r.json() : null;
}

/** Error del proxy del builder: conserva el status (400 de revisión vieja, 404 de lista blanca, 502 caído). */
export class BuilderRequestError extends Error {
  constructor(message: string, readonly status: number, readonly hint?: string) { super(message); }
}

const builderPath = (path: string): string => `/api/backend-builder/b/${path.replace(/^\/+/, "")}`;

async function builderResult<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const e = await response.json().catch(() => ({})) as { error?: string; hint?: string };
    throw new BuilderRequestError(e.error || `el builder respondió ${response.status}`, response.status, e.hint);
  }
  return response.json() as Promise<T>;
}

/** GET a una ruta del builder (relativa a su raíz, p. ej. `api/modules/<id>`), vía el proxy de Ronin. */
export async function builderGet<T>(path: string): Promise<T> {
  return builderResult<T>(await fetch(builderPath(path)));
}

/** POST JSON a una ruta del builder; la capability la inyectan el proxy de dev y Electron. */
export async function builderPost<T>(path: string, body: unknown): Promise<T> {
  return builderResult<T>(await fetch(builderPath(path), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
}

export function builderImageUrl(name: string): string {
  return `/api/backend-builder/b/images/${encodeURIComponent(name)}`;
}

/**
 * Ruta de un endpoint o tabla del módulo. Las tablas tienen id `t:<nombre>`: el builder no decodifica
 * la ruta, así que el `t:` va crudo (la lista blanca del proxy lo espera así) y el resto codificado.
 */
export function builderItemPath(module: string, item: string): string {
  const base = `api/modules/${encodeURIComponent(module)}`;
  return item.startsWith("t:")
    ? `${base}/tables/t:${encodeURIComponent(item.slice(2))}`
    : `${base}/endpoints/${encodeURIComponent(item)}`;
}

/**
 * ¿El builder rechazó la acción porque la revisión vista ya no es la actual? Su mensaje es
 * «El endpoint cambió. Revisa la versión nueva antes de …» (store.py); se acepta también un
 * «revision mismatch» genérico.
 */
export function isStaleRevisionError(failure: unknown): boolean {
  if (!(failure instanceof BuilderRequestError) || failure.status !== 400) return false;
  return /^El endpoint cambió/.test(failure.message) || (/revisi[oó]n/i.test(failure.message) && /mismatch|cambi|vieja|stale/i.test(failure.message));
}

export type BuilderRequestKind = "table" | "endpoint" | "requirement";
export type BuilderModuleWithAdded = BuilderModule & { added?: string };

/** Lo que César hace en el contrato desde Ronin; cada acción va al builder y le deja algo al agente. */
export interface BuilderActions {
  loadModule(module: string): Promise<BuilderModule>;
  editEndpoint(module: string, endpoint: string, body: { spec: BuilderEndpointSpec; revision: number; note: string; approve: boolean }): Promise<BuilderModule>;
  editTable(module: string, table: string, spec: BuilderTableSpec, text: string): Promise<BuilderModule>;
  /** `item` null = hilo del módulo. */
  comment(module: string, item: string | null, text: string): Promise<BuilderModule>;
  approve(module: string, item: string, revision: number, text?: string): Promise<BuilderModule>;
  requestChanges(module: string, item: string, text: string): Promise<BuilderModule>;
  requestItem(module: string, kind: BuilderRequestKind, text: string): Promise<BuilderModule>;
  addEndpoint(module: string, input: { method: string; path: string; summary: string }): Promise<BuilderModuleWithAdded>;
  addTable(module: string, name: string): Promise<BuilderModule>;
  /** Sube una imagen pegada (data URL en base64) y devuelve su nombre en `images/`. */
  uploadImage(dataUrl: string): Promise<string>;
}

type Post = <T>(path: string, body: unknown) => Promise<T>;
type Get = <T>(path: string) => Promise<T>;

export function createBuilderActions(post: Post = builderPost, get: Get = builderGet): BuilderActions {
  const moduleBase = (module: string) => `api/modules/${encodeURIComponent(module)}`;
  return {
    loadModule: (module) => get<BuilderModule>(moduleBase(module)),
    editEndpoint: (module, endpoint, body) => post<BuilderModule>(`${builderItemPath(module, endpoint)}/edit`, body),
    editTable: (module, table, spec, text) => post<BuilderModule>(`${builderItemPath(module, table)}/edit`, { spec, text }),
    comment: (module, item, text) => post<BuilderModule>(item === null ? `${moduleBase(module)}/comment` : `${builderItemPath(module, item)}/comment`, { text }),
    approve: (module, item, revision, text) => post<BuilderModule>(`${builderItemPath(module, item)}/approve`, text ? { revision, text } : { revision }),
    requestChanges: (module, item, text) => post<BuilderModule>(`${builderItemPath(module, item)}/request-changes`, { text }),
    requestItem: (module, kind, text) => post<BuilderModule>(`${moduleBase(module)}/request`, { kind, text }),
    addEndpoint: (module, input) => post<BuilderModuleWithAdded>(`${moduleBase(module)}/add-endpoint`, input),
    addTable: (module, name) => post<BuilderModule>(`${moduleBase(module)}/add-table`, { name }),
    uploadImage: async (dataUrl) => (await post<{ name: string }>("api/images", { data: dataUrl })).name,
  };
}

export const builderActions = createBuilderActions();

// ---- Telegram: los textos de error del server son fijos y en español; se muestran tal cual ----
export class TelegramRequestError extends Error {
  constructor(message: string, readonly failed: string[] = [], readonly repos: TelegramRepoRow[] = []) { super(message); }
}

async function telegramRequest<T>(path: string, init: RequestInit | undefined, fallback: string): Promise<T> {
  const r = await fetch(`/api/telegram${path}`, init);
  if (!r.ok) {
    const e = await r.json().catch(() => ({})) as { error?: string; failed?: string[]; repos?: TelegramRepoRow[] };
    throw new TelegramRequestError(e.error || fallback, e.failed ?? [], e.repos ?? []);
  }
  return r.json() as Promise<T>;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

export const getTelegramStatus = (): Promise<TelegramStatus> => telegramRequest("/status", undefined, "no se pudo leer el estado de Telegram");
export const saveTelegramToken = (token: string): Promise<{ botUsername: string }> =>
  telegramRequest("/token", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ token }) }, "no se pudo guardar el token");
export const createTelegramPairingLink = async (): Promise<string> =>
  (await telegramRequest<{ link: string }>("/pairing", { method: "POST" }, "no se pudo generar el enlace")).link;
export const createTelegramGroupLink = async (): Promise<string> =>
  (await telegramRequest<{ link: string }>("/group-link", { method: "POST" }, "no se pudo generar el enlace")).link;
export const saveTelegramRepos = async (repos: string[]): Promise<TelegramRepoRow[]> =>
  (await telegramRequest<{ repos: TelegramRepoRow[] }>("/repos", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ repos }) }, "no se pudieron guardar los repos")).repos;
export const disconnectTelegram = async (): Promise<void> => { await telegramRequest("/", { method: "DELETE" }, "no se pudo desconectar"); };

export async function getRepoKnowledgeBase(repo: string): Promise<KnowledgeBaseInfo | null> {
  const r = await fetch(`/api/repos/${encodeURIComponent(repo)}/kb`);
  return r.ok ? r.json() : null;
}

export async function zipRepoKnowledgeBase(repo: string): Promise<{ file: string; bytes: number }> {
  const r = await fetch(`/api/repos/${encodeURIComponent(repo)}/kb/zip`, { method: "POST" });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo compartir la knowledge base");
  }
  return r.json();
}

export async function generateRepoKnowledgeBase(repo: string): Promise<KnowledgeBaseGeneration | null> {
  const r = await fetch(`/api/repos/${encodeURIComponent(repo)}/kb/generate`, { method: "POST" });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo crear la knowledge base");
  }
  return r.json();
}

export async function getRepoKnowledgeBaseGeneration(repo: string): Promise<KnowledgeBaseGeneration | null> {
  const r = await fetch(`/api/repos/${encodeURIComponent(repo)}/kb/generation`);
  return r.ok ? r.json() : null;
}

const memoryUrl = (repo: string, suffix = "") => `/api/repos/${encodeURIComponent(repo)}/memory${suffix}`;

/**
 * Como WorkflowSaveError, pero para las rutas "memoria" (memoryRequest): conserva el `code` del
 * servidor (p. ej. SKILL_STALE) sin dejar de ser un Error normal para quien sólo lee `.message`
 * (T9/F2 — el consumidor que no lo necesita sigue funcionando igual).
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
  }
}

async function memoryRequest<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new ApiRequestError(e.error || fallback, e.code);
  }
  return r.json();
}

export async function getRepoMemory(repo: string): Promise<RepoMemoryView | null> {
  const r = await fetch(memoryUrl(repo));
  return r.ok ? r.json() : null;
}

export function setRepoMemoryEnabled(repo: string, enabled: boolean): Promise<RepoMemoryView> {
  return memoryRequest(memoryUrl(repo, "/enabled"), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  }, "no se pudo cambiar la memoria del repo");
}

export function addRepoMemory(repo: string, input: { text: string; kind: MemoryKind }): Promise<RepoMemoryView> {
  return memoryRequest(memoryUrl(repo), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }, "no se pudo agregar el aprendizaje");
}

export function resolveRepoMemory(repo: string, id: string, action: MemoryAction, text?: string): Promise<RepoMemoryView> {
  return memoryRequest(memoryUrl(repo, `/${encodeURIComponent(id)}`), {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(text === undefined ? { action } : { action, text }),
  }, "no se pudo guardar el aprendizaje");
}

export function deleteRepoMemory(repo: string, id: string): Promise<RepoMemoryView> {
  return memoryRequest(memoryUrl(repo, `/${encodeURIComponent(id)}`), { method: "DELETE" }, "no se pudo borrar el aprendizaje");
}

export function distillSession(name: string): Promise<DistillState | null> {
  return memoryRequest(`/api/sessions/${encodeURIComponent(name)}/distill`, { method: "POST" }, "no se pudo destilar la sesión");
}

// ---- Skills aprendidas: la capability la inyecta el proxy, igual que en la memoria. ----

export async function listSkillProposals(repo?: string): Promise<SkillProposalSummary[]> {
  const r = await fetch(repo ? `/api/skills/proposals?repo=${encodeURIComponent(repo)}` : "/api/skills/proposals");
  return r.ok ? ((await r.json()).proposals ?? []) : [];
}

export function getSkillProposal(id: string): Promise<SkillProposalDetail> {
  return memoryRequest(`/api/skills/proposals/${encodeURIComponent(id)}`, {}, "no se pudo leer la propuesta");
}

/** Aprobar exige el `contentHash` del texto mostrado; editar manda el SKILL.md completo. */
export function resolveSkillProposal(id: string, action: SkillProposalAction, payload: { contentHash?: string; content?: string } = {}): Promise<SkillResolution> {
  return memoryRequest(`/api/skills/proposals/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...payload }),
  }, "no se pudo resolver la propuesta");
}

export async function getRepoSkillLearning(repo: string): Promise<SkillLearningView | null> {
  const r = await fetch(`/api/repos/${encodeURIComponent(repo)}/skills/learning`);
  return r.ok ? r.json() : null;
}

export function setRepoSkillLearning(repo: string, enabled: boolean): Promise<SkillLearningView> {
  return memoryRequest(`/api/repos/${encodeURIComponent(repo)}/skills/learning`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  }, "no se pudo cambiar el aprendizaje de skills");
}

export function proposeSessionSkill(name: string): Promise<SkillDistillState | null> {
  return memoryRequest(`/api/sessions/${encodeURIComponent(name)}/skill`, { method: "POST" }, "no se pudo proponer la skill");
}

export async function getTrustedRoots(): Promise<TrustedRoots> {
  const r = await fetch("/api/trusted-roots");
  if (!r.ok) throw new Error("no se pudieron leer las raíces de confianza");
  return r.json();
}

export async function saveTrustedRoots(roots: string[]): Promise<TrustedRoots> {
  const r = await fetch("/api/trusted-roots", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ roots }) });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudieron guardar las raíces de confianza");
  }
  return r.json();
}

export async function getRepoConfig(repo: string): Promise<RepoOverrideConfig | null> {
  const r = await fetch(`/api/repo-config/${encodeURIComponent(repo)}`);
  return r.ok ? r.json() : null;
}

export async function saveRepoConfig2(
  repo: string,
  cfg: {
    workflow: WorkflowConfig | null;
    vars: Record<string, string>;
    startCommand: string;
    setupCommand?: string;
    kbPath?: string;
    plannerModel: string;
    workerModel: string;
    inheritWorkflow: boolean;
    skills?: SkillRef[];
  }
): Promise<RepoOverrideConfig> {
  const r = await fetch(`/api/repo-config/${encodeURIComponent(repo)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cfg),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new WorkflowSaveError(e.error || "no se pudo guardar la config del repo", e.path, e.code);
  }
  return r.json();
}

/** Guarda sólo la ruta KB, reenviando el resto del override para no borrar su configuración. */
export async function saveRepoKnowledgeBasePath(repo: string, current: RepoOverrideConfig, kbPath: string): Promise<RepoOverrideConfig> {
  return saveRepoConfig2(repo, {
    workflow: current.workflow,
    vars: current.vars,
    startCommand: current.startCommand,
    setupCommand: current.setupCommand,
    kbPath,
    plannerModel: current.plannerModel,
    workerModel: current.workerModel,
    inheritWorkflow: current.usesDefaultWorkflow,
    skills: current.skills,
  });
}

export async function generateReport(kind: "daily" | "weekly", date?: string): Promise<{ name: string; markdown: string }> {
  const r = await fetch("/api/reports/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(date ? { kind, date } : { kind }),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || "no se pudo generar el reporte");
  }
  return r.json();
}

export async function listReports(): Promise<ReportMeta[]> {
  const r = await fetch("/api/reports");
  return r.ok ? r.json() : [];
}

export async function getReport(name: string): Promise<{ name: string; markdown: string } | null> {
  const r = await fetch(`/api/reports/${encodeURIComponent(name)}`);
  return r.ok ? r.json() : null;
}

/**
 * Inventario tmux completo. Sigue el contrato de los demás GET de este archivo: NO lanza.
 * `null` = el server no contestó o contestó mal; `[]` = contestó y no hay sesiones. La barra de
 * estado necesita distinguirlos para poder decir "server sin respuesta" en vez de "0 sesiones",
 * que es una afirmación distinta y falsa.
 */
export async function getTmuxInventory(): Promise<TmuxInventoryResult | null> {
  try {
    const r = await fetch("/api/sessions");
    if (!r.ok) return null;
    const body = await r.json() as Partial<TmuxInventoryResult>;
    return Array.isArray(body.sessions) ? { sessions: body.sessions, diagnostic: body.diagnostic ?? null } : null;
  } catch {
    return null; // fetch rechaza cuando el server está caído
  }
}

/** Legacy convenience for older surfaces; new Electron UI uses getTmuxInventory for diagnostics. */
export async function getSessions(): Promise<TmuxSessionInfo[] | null> {
  return (await getTmuxInventory())?.sessions ?? null;
}

/** Cierra tmux y pide al servidor limpiar únicamente los recursos atribuidos a la sesión. */
export async function closeTmuxSession(session: string, options: { cleanup: true }): Promise<{ ok: true; cleanup: SessionCleanupReport | { error: string } } | ApiErrorBody> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, cleanup: options.cleanup }),
    });
    return r.ok
      ? await r.json() as { ok: true; cleanup: SessionCleanupReport | { error: string } }
      : ((await r.json().catch(() => null)) as ApiErrorBody | null) ?? { error: "fallo desconocido", code: "UNKNOWN" };
  } catch {
    return { error: "el server no respondió", code: "NETWORK_ERROR" };
  }
}

export async function saveSessionPresentation(session: string, presentation: SessionPresentation): Promise<SessionPresentation> {
  const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/presentation`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(presentation),
  });
  if (!r.ok) {
    const error = await r.json().catch(() => ({}));
    throw new Error(error.error || "no se pudo guardar la etiqueta de sesión");
  }
  return r.json();
}

export interface ManagedSessionLaunch {
  repo: string;
  workflowId?: string;
  name: string;
  mode: "workflow" | "terminal";
  agent?: "claude" | "codex";
  request?: string;
}
export async function launchManagedTmuxSession(input: ManagedSessionLaunch): Promise<{ name: string; mode: "workflow" | "terminal"; workflowId?: string; agent?: "claude" | "codex"; session: TmuxSessionInfo | null }> {
  const r = await fetch("/api/sessions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  if (!r.ok) {
    const error = await r.json().catch(() => ({}));
    throw new Error(error.error || "no se pudo crear la sesión");
  }
  return r.json();
}

export async function getPreflight(): Promise<PreflightCheck[] | null> {
  try {
    const r = await fetch("/api/preflight");
    // Mismo `?? null` que `getSessions` y por el mismo motivo: un 200 sin `checks` en el cuerpo
    // da `undefined`, no `null` ni array, y `PreflightScreen` compara contra `null`.
    return r.ok ? ((await r.json()).checks ?? null) : null;
  } catch {
    return null;
  }
}

// ---- F2/T5 — adopción y terminal por pane. La cabecera de capability la inyecta el PROXY
// (Electron/Vite, T0.2b) — este cliente nunca la declara. ----

export interface PaneCaptureResponse {
  status: "ok" | "gone";
  content: string | null;
  cursor?: { x: number; y: number };
  size?: { cols: number; rows: number };
}

export async function capturePane(session: string, paneId: string): Promise<PaneCaptureResponse | null> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/panes/${encodeURIComponent(paneId)}/capture`);
    if (!r.ok) return null;
    return (await r.json()) as PaneCaptureResponse;
  } catch {
    return null;
  }
}

export interface ApiErrorBody {
  error: string;
  code: string;
}

/** Activa ventana+pane en tmux para que la terminal ttyd los muestre. Devuelve el error tipado o null. */
export async function focusSessionPane(session: string, paneId: string): Promise<ApiErrorBody | null> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/panes/${encodeURIComponent(paneId)}/focus`, { method: "POST" });
    return r.ok ? null : ((await r.json().catch(() => null)) as ApiErrorBody | null) ?? { error: "fallo desconocido", code: "UNKNOWN" };
  } catch {
    return { error: "sin conexión con el backend", code: "NETWORK" };
  }
}

export async function sendPaneKeys(session: string, paneId: string, text: string, submit = false): Promise<ApiErrorBody | null> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/panes/${encodeURIComponent(paneId)}/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, submit }),
    });
    return r.ok ? null : ((await r.json().catch(() => null)) as ApiErrorBody | null) ?? { error: "fallo desconocido", code: "UNKNOWN" };
  } catch {
    return { error: "el server no respondió", code: "NETWORK_ERROR" };
  }
}

export interface AdoptRequest {
  confirm: true;
  repo: string;
  paneId?: string;
  expectedSessionCreatedAt: number;
}

export interface AdoptResponse {
  session: string;
  cycleDir: string;
  paneId: string;
  repo: string;
  adoptedAt: number;
}

export async function adoptSessionRequest(session: string, body: AdoptRequest): Promise<{ ok: true; result: AdoptResponse } | { ok: false; error: ApiErrorBody }> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, error: (parsed as ApiErrorBody) ?? { error: "fallo desconocido", code: "UNKNOWN" } };
    return { ok: true, result: parsed as AdoptResponse };
  } catch {
    return { ok: false, error: { error: "el server no respondió", code: "NETWORK_ERROR" } };
  }
}

export async function releaseAdoptionRequest(session: string): Promise<boolean> {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(session)}/adopt`, { method: "DELETE" });
    return r.ok;
  } catch {
    return false;
  }
}

// ---- Test harness (/api/tests). El cliente manda identificadores; el server valida la forma. ----

async function harnessJson<T>(r: Response, fallback: string): Promise<T> {
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error || fallback);
  }
  return r.json();
}

export async function getTestsConfig(): Promise<TestRepoConfig[] | null> {
  try {
    const r = await fetch("/api/tests/config");
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

export async function getPerf(bucket: PerfBucket): Promise<PerfReport | null> {
  try {
    const r = await fetch(`/api/perf?bucket=${bucket}`);
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

/** Ejecuciones registradas de un workflow (últimos 6 meses), la más reciente primero. */
export async function getRuns(workflowId: string): Promise<RunSummary[]> {
  const body = await gatesResult<{ items?: RunSummary[] }>(fetch(`/api/runs?workflowId=${encodeURIComponent(workflowId)}`), "no se pudieron leer las ejecuciones");
  return Array.isArray(body.items) ? body.items : [];
}

/** Nombre del archivo en `Content-Disposition` (`filename="…"`), o null. */
export function attachmentFilename(header: string | null): string | null {
  const match = header?.match(/filename="([^"]+)"/);
  return match ? match[1] : null;
}

/** Electron's save dialog reads the blob after `click()` returns: keep the URL alive a while. */
export const REPORT_URL_REVOKE_MS = 5000;

/** Descarga el reporte HTML de una ejecución: fetch → Blob → `<a download>` (Electron muestra su diálogo de guardar). */
export async function downloadRunReport(session: string): Promise<void> {
  const response = await fetch(`/api/runs/${encodeURIComponent(session)}/report`);
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || "no se pudo exportar el reporte");
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = attachmentFilename(response.headers.get("content-disposition")) ?? `reporte-${session}.html`;
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), REPORT_URL_REVOKE_MS);
  }
}

export async function getTestsMatrix(): Promise<TestMatrixRow[] | null> {
  try {
    const r = await fetch("/api/tests/matrix");
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

export async function getTestsRuns(filter: { repo?: string; suite?: TestSuite; limit?: number } = {}): Promise<TestRun[]> {
  const q = new URLSearchParams();
  if (filter.repo) q.set("repo", filter.repo);
  if (filter.suite) q.set("suite", filter.suite);
  if (filter.limit) q.set("limit", String(filter.limit));
  try {
    const r = await fetch(`/api/tests/runs${q.size ? `?${q}` : ""}`);
    return r.ok ? r.json() : [];
  } catch {
    return [];
  }
}

export async function getTestsRun(runId: string): Promise<TestRun | null> {
  try {
    const r = await fetch(`/api/tests/runs/${encodeURIComponent(runId)}`);
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

export async function getTestsRunCases(runId: string): Promise<TestCasesFile | null> {
  try {
    const r = await fetch(`/api/tests/runs/${encodeURIComponent(runId)}/cases`);
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

/** `variables` con valor `null` significa "conserva el valor ya guardado" (el server nunca lo devolvió). */
export async function saveTestsConfig(repo: string, input: unknown): Promise<TestRepoConfig> {
  const r = await fetch(`/api/tests/config/${encodeURIComponent(repo)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return harnessJson(r, "no se pudo guardar la configuración de pruebas");
}

export async function startTests(selection: TestSelection): Promise<TestStartResult> {
  const r = await fetch("/api/tests/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(selection),
  });
  return harnessJson(r, "no se pudo iniciar la corrida");
}

export async function cancelTestRun(runId: string): Promise<{ cancelled: boolean }> {
  const r = await fetch(`/api/tests/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
  return harnessJson(r, "no se pudo cancelar");
}

export async function retryTestRun(runId: string): Promise<TestStartResult> {
  const r = await fetch(`/api/tests/runs/${encodeURIComponent(runId)}/retry`, { method: "POST" });
  return harnessJson(r, "no se pudo reintentar");
}

// ---- Workflow insights. El análisis corre en background: `analyzeWorkflows` sólo devuelve el
// id y la UI sondea `getWorkflowAnalysis`. Los GET devuelven null/[] ante un fallo de red (como
// `getTestsMatrix`); los POST lanzan con el mensaje del server. `status=""` sería un 400, así
// que el filtro vacío se omite en vez de mandarse.
export async function analyzeWorkflows(range: { from?: string; to?: string } = {}): Promise<{ analysisId: string }> {
  const r = await fetch("/api/workflows/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(range),
  });
  return harnessJson(r, "no se pudo iniciar el análisis");
}

export async function getWorkflowAnalysis(id: string): Promise<WorkflowAnalysis | null> {
  try {
    const r = await fetch(`/api/workflows/analyses/${encodeURIComponent(id)}`);
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

export async function getWorkflowProposals(status?: ProposalStatus): Promise<WorkflowProposal[]> {
  try {
    const r = await fetch(`/api/workflows/proposals${status ? `?status=${encodeURIComponent(status)}` : ""}`);
    return r.ok ? r.json() : [];
  } catch {
    return [];
  }
}

/** 201 con el item de catálogo recién creado; 409 si la propuesta ya no está en `proposed`. */
export async function acceptWorkflowProposal(id: string, name?: string): Promise<WorkflowCatalogItem> {
  const r = await fetch(`/api/workflows/proposals/${encodeURIComponent(id)}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(name ? { name } : {}),
  });
  return harnessJson(r, "no se pudo aceptar la propuesta");
}

export async function dismissWorkflowProposal(id: string): Promise<WorkflowProposal> {
  const r = await fetch(`/api/workflows/proposals/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
  return harnessJson(r, "no se pudo descartar la propuesta");
}
