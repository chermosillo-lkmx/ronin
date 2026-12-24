import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { dataPath } from "./data-dir.js";
import { DEFAULT_ENGINE, sanitizeEngine, type EngineChoice } from "./engine-config.js";

const SETTINGS_FILE = dataPath("settings.json");

/** Ajustes globales del gate de pruebas previo al merge. */
export interface GateSettings { timeoutMin: number; maxConcurrent: number; maxConcurrentLight: number; }
export const DEFAULT_GATE_SETTINGS: GateSettings = { timeoutMin: 45, maxConcurrent: 2, maxConcurrentLight: 4 };
/** Rango válido del timeout del gate (minutos); también lo usa el override por repo. */
export const GATE_TIMEOUT_RANGE = { min: 5, max: 240 } as const;
const GATE_CONCURRENT_RANGE = { min: 1, max: 8 } as const;
const GATE_CONCURRENT_LIGHT_RANGE = { min: 1, max: 16 } as const;

/** Entero dentro de [min, max]; cualquier otro tipo o valor fuera de rango → undefined (cae al default). */
export function boundedInt(v: unknown, { min, max }: { min: number; max: number }): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
}

const SIMPLE_MAIN_HEALTH_REPO = /^[A-Za-z0-9._-]+$/;

/** Nombres configurados cuyo path efectivo LIEBRE_ROOT/repo es un checkout git contenido en el root. */
export function discoverMainHealthRepos(
  repos: string[],
  liebreRoot: string,
  exists: (path: string) => boolean,
  realPath: (path: string) => string,
): string[] {
  let root: string;
  try {
    root = resolve(realPath(liebreRoot));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  return repos.filter((repo) => {
    if (repo === "." || repo === ".." || !SIMPLE_MAIN_HEALTH_REPO.test(repo) || seen.has(repo)) return false;
    seen.add(repo);
    try {
      const cwd = resolve(realPath(join(liebreRoot, repo)));
      const fromRoot = relative(root, cwd);
      return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot) && exists(join(cwd, ".git"));
    } catch {
      return false;
    }
  });
}

export interface MainHealthRepoDiscovery {
  listRepos(): string[];
  liebreRoot: string;
  exists(path: string): boolean;
  realPath(path: string): string;
}

export const DEFAULT_MAIN_HEALTH_REPOS: readonly string[] = [
  "ant-liebre-api",
  "ant-ms-cfdis",
  "ant-liebre-data-extraction-contpaqi",
  "ant-ms-permissions",
  "ant-ms-i18n",
];

/** Alcance explícito de main-health; no depende de los checkouts presentes. */
export function defaultMainHealthRepos(): string[] {
  return [...DEFAULT_MAIN_HEALTH_REPOS];
}

export interface MainHealthSettings {
  enabled: boolean;
  intervalMin: number;
  repos: string[];
  commentOnPr: boolean;
  remoteClaim: boolean;
  autoFix: boolean;
  leaseMin: number;
  aliases: Record<string, string>;
}

export const DEFAULT_MAIN_HEALTH_ALIASES: Readonly<Record<string, string>> = {
  "ant-liebre-api": "api",
  "ant-ms-cfdis": "cfdis",
  "ant-liebre-data-extraction-contpaqi": "dex",
  "ant-ms-i18n": "i18n",
  "ant-ms-permissions": "perms",
};

export const DEFAULT_MAIN_HEALTH_SETTINGS: Readonly<Omit<MainHealthSettings, "repos" | "aliases">> = {
  enabled: true,
  intervalMin: 60,
  commentOnPr: false,
  remoteClaim: true,
  autoFix: true,
  leaseMin: 30,
};
export const MAIN_HEALTH_INTERVAL_RANGE = { min: 1, max: 1_440 } as const;
export const MAIN_HEALTH_LEASE_RANGE = { min: 1, max: 1_440 } as const;

const SAFE_MAIN_HEALTH_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_MAIN_HEALTH_ALIAS = /^[a-z0-9][a-z0-9-]{0,39}$/;

function uniqueSafeRepoNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const text = typeof item === "string" ? item.trim() : "";
    if (text !== "." && text !== ".." && SIMPLE_MAIN_HEALTH_REPO.test(text) && !out.includes(text)) out.push(text);
  }
  return out;
}

function sanitizeAliases(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const aliases: Record<string, string> = {};
  for (const [rawRepo, rawAlias] of Object.entries(value)) {
    const repo = rawRepo.trim();
    const alias = typeof rawAlias === "string" ? rawAlias.trim() : "";
    if (SAFE_MAIN_HEALTH_REPO.test(repo) && SAFE_MAIN_HEALTH_ALIAS.test(alias) && !Object.hasOwn(aliases, repo)) aliases[repo] = alias;
  }
  return aliases;
}

function sanitizeMainHealth(raw: unknown): Partial<MainHealthSettings> {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const intervalMin = boundedInt(value.intervalMin, MAIN_HEALTH_INTERVAL_RANGE);
  const leaseMin = boundedInt(value.leaseMin, MAIN_HEALTH_LEASE_RANGE);
  const repos = uniqueSafeRepoNames(value.repos);
  const aliases = sanitizeAliases(value.aliases);
  return {
    ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}),
    ...(intervalMin !== undefined ? { intervalMin } : {}),
    ...(repos !== undefined ? { repos } : {}),
    ...(typeof value.commentOnPr === "boolean" ? { commentOnPr: value.commentOnPr } : {}),
    ...(typeof value.remoteClaim === "boolean" ? { remoteClaim: value.remoteClaim } : {}),
    ...(typeof value.autoFix === "boolean" ? { autoFix: value.autoFix } : {}),
    ...(leaseMin !== undefined ? { leaseMin } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
  };
}

export function defaultMainHealthSettings(repos: string[]): MainHealthSettings {
  return { ...DEFAULT_MAIN_HEALTH_SETTINGS, repos: [...repos], aliases: { ...DEFAULT_MAIN_HEALTH_ALIASES } };
}

export function readMainHealthSettings(
  file = SETTINGS_FILE,
  discoverRepos: () => string[] = defaultMainHealthRepos,
): MainHealthSettings {
  const defaults = defaultMainHealthSettings(discoverRepos());
  const stored = load(file).mainHealth;
  return {
    ...defaults,
    ...stored,
    repos: [...(stored?.repos ?? defaults.repos)],
    aliases: { ...(stored?.aliases ?? defaults.aliases) },
  };
}

/** Repo cuyo contrato de API se define con el backend builder; `serviceUrl` es el servicio local para contrastar. */
export interface ApiRepo { repo: string; serviceUrl?: string }
export interface BackendBuilderSettings { backendBuilderDir: string; apiRepos: ApiRepo[] }

export const DEFAULT_API_REPOS: readonly string[] = [
  "ant-liebre-api",
  "ant-liebre-api-private",
  "ant-liebre-backoffice",
  "ant-ms-cfdis",
  "ant-ms-i18n",
  "ant-ms-permissions",
  "messaging-gateway",
  "monorepo",
];

export function defaultBackendBuilderDir(): string {
  return join(homedir(), "code/claude-cowork/tools/backend-builder");
}

/** Sólo servicios locales: `http://127.0.0.1:<puerto>` o `http://localhost:<puerto>` con ruta opcional. */
export function isLocalServiceUrl(value: string): boolean {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/[^\s?#@\\]*)?$/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.username === "" && Number(/:(\d+)/.exec(value)![1]) <= 65535;
  } catch { return false; }
}

/** Limpia la lista; con `strict` un URL inválido lanza (la ruta responde 400), si no se descarta. */
function sanitizeApiRepos(raw: unknown, strict: boolean): ApiRepo[] {
  if (!Array.isArray(raw)) return [];
  const out: ApiRepo[] = [];
  const bad: string[] = [];
  for (const item of raw) {
    const repo = typeof item?.repo === "string" ? item.repo.trim() : "";
    if (!repo || out.some((entry) => entry.repo === repo)) continue;
    const url = typeof item?.serviceUrl === "string" ? item.serviceUrl.trim() : "";
    if (url && !isLocalServiceUrl(url)) { bad.push(`${repo}: ${url}`); if (!strict) out.push({ repo }); continue; }
    out.push(url ? { repo, serviceUrl: url } : { repo });
  }
  if (strict && bad.length) throw new Error(`URL de servicio inválida (sólo http://127.0.0.1:<puerto> o http://localhost:<puerto>): ${bad.join("; ")}`);
  return out;
}

/**
 * Carpeta del builder: `~` y `~/…` se expanden al home; el resultado debe ser una ruta absoluta
 * (el supervisor y el `verifyCmd` de «Definir API» la usan tal cual). Relativa → `undefined`.
 */
export function normalizeBackendBuilderDir(value: string): string | undefined {
  const trimmed = value.trim();
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  return expanded && isAbsolute(expanded) ? resolve(expanded) : undefined;
}

function sanitizeBackendBuilder(raw: any, strict: boolean): Partial<BackendBuilderSettings> {
  const rawDir = typeof raw?.backendBuilderDir === "string" ? raw.backendBuilderDir.trim() : "";
  const dir = rawDir ? normalizeBackendBuilderDir(rawDir) : undefined;
  if (rawDir && !dir && strict) {
    throw new Error(`Carpeta del builder inválida: ${rawDir} (usa una ruta absoluta, p. ej. /Users/tú/code/claude-cowork/tools/backend-builder, o empieza con ~/)`);
  }
  return {
    ...(dir ? { backendBuilderDir: dir } : {}),
    ...(Array.isArray(raw?.apiRepos) ? { apiRepos: sanitizeApiRepos(raw.apiRepos, strict) } : {}),
  };
}

interface StoredSettings { allowedRoots?: string[]; engine?: EngineChoice; gate?: Partial<GateSettings>; mainHealth?: Partial<MainHealthSettings>; backendBuilder?: Partial<BackendBuilderSettings>; }

function sanitizeGate(raw: any): Partial<GateSettings> {
  const timeoutMin = boundedInt(raw?.timeoutMin, GATE_TIMEOUT_RANGE);
  const maxConcurrent = boundedInt(raw?.maxConcurrent, GATE_CONCURRENT_RANGE);
  const maxConcurrentLight = boundedInt(raw?.maxConcurrentLight, GATE_CONCURRENT_LIGHT_RANGE);
  return { ...(timeoutMin !== undefined ? { timeoutMin } : {}), ...(maxConcurrent !== undefined ? { maxConcurrent } : {}), ...(maxConcurrentLight !== undefined ? { maxConcurrentLight } : {}) };
}

function load(file = SETTINGS_FILE): StoredSettings {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return {
      ...(Array.isArray(raw?.allowedRoots) ? { allowedRoots: raw.allowedRoots.filter((root: unknown): root is string => typeof root === "string") } : {}),
      ...(raw && typeof raw === "object" && "engine" in raw ? { engine: sanitizeEngine(raw.engine) } : {}),
      ...(raw?.gate && typeof raw.gate === "object" ? { gate: sanitizeGate(raw.gate) } : {}),
      ...(raw?.mainHealth && typeof raw.mainHealth === "object" ? { mainHealth: sanitizeMainHealth(raw.mainHealth) } : {}),
      ...(raw?.backendBuilder && typeof raw.backendBuilder === "object" ? { backendBuilder: sanitizeBackendBuilder(raw.backendBuilder, false) } : {}),
    };
  } catch { return {}; }
}

export function readAllowedRoots(file = SETTINGS_FILE): string[] { return load(file).allowedRoots ?? []; }
export function readEngine(file = SETTINGS_FILE): EngineChoice { return load(file).engine ?? { ...DEFAULT_ENGINE }; }
/** Defaults del gate; un valor ausente, de otro tipo o fuera de rango cae al predeterminado. */
export function readGateSettings(file = SETTINGS_FILE): GateSettings {
  const gate = load(file).gate;
  return {
    timeoutMin: gate?.timeoutMin ?? DEFAULT_GATE_SETTINGS.timeoutMin,
    maxConcurrent: gate?.maxConcurrent ?? DEFAULT_GATE_SETTINGS.maxConcurrent,
    maxConcurrentLight: gate?.maxConcurrentLight ?? DEFAULT_GATE_SETTINGS.maxConcurrentLight,
  };
}
export function saveAllowedRoots(input: unknown, file = SETTINGS_FILE): string[] {
  if (!Array.isArray(input)) throw new Error("se esperaba una lista de raíces (rutas absolutas existentes)");
  const roots: string[] = [];
  for (const value of input) {
    const root = typeof value === "string" ? value.trim() : String(value);
    if (!isAbsolute(root) || !existsSync(root)) throw new Error(`raíz inválida: ${root} (debe existir y ser absoluta)`);
    const resolved = realpathSync(root);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  writeFileSync(file, JSON.stringify({ ...load(file), allowedRoots: roots }, null, 2) + "\n");
  return roots;
}

export function saveEngine(input: unknown, file = SETTINGS_FILE): EngineChoice {
  const engine = sanitizeEngine(input);
  writeFileSync(file, JSON.stringify({ ...load(file), engine }, null, 2) + "\n");
  return engine;
}

/** Carpeta del builder y repos de API; lo ausente o inválido cae al predeterminado. */
export function readBackendBuilderSettings(file = SETTINGS_FILE): BackendBuilderSettings {
  const stored = load(file).backendBuilder;
  return {
    backendBuilderDir: stored?.backendBuilderDir ?? defaultBackendBuilderDir(),
    apiRepos: stored?.apiRepos ? stored.apiRepos.map((entry) => ({ ...entry })) : DEFAULT_API_REPOS.map((repo) => ({ repo })),
  };
}

export function saveBackendBuilderSettings(input: unknown, file = SETTINGS_FILE): BackendBuilderSettings {
  if (!input || typeof input !== "object") throw new Error("se esperaba { backendBuilderDir, apiRepos }");
  const current = readBackendBuilderSettings(file);
  const next = sanitizeBackendBuilder(input, true);
  const backendBuilder: BackendBuilderSettings = {
    backendBuilderDir: next.backendBuilderDir ?? current.backendBuilderDir,
    apiRepos: next.apiRepos ?? current.apiRepos,
  };
  writeFileSync(file, JSON.stringify({ ...load(file), backendBuilder }, null, 2) + "\n");
  return backendBuilder;
}
