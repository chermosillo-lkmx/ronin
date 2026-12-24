import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Lo que la sesión declaró en la etapa «Definir API» (`<cycle>/api-design.json`), leído igual que
 * `scripts/api-design-gate.sh`: `module` gana a `skip`; un skip puede traer el rechazo del operador
 * (`api-design-skip-rejected.json`). `prDone`: el sentinela `pr` ya existe en el ciclo.
 */
export type ContractState = (
  | { kind: "none" }
  | { kind: "module"; module: string }
  | { kind: "skip"; reason: string; rejected?: SkipRejection }
) & { prDone: boolean };

export interface SkipRejection {
  reason: string;
  by: string;
  at: number;
}

export const API_DESIGN_FILE = "api-design.json";
export const SKIP_REJECTED_FILE = "api-design-skip-rejected.json";
export const PR_SENTINEL = "pr";

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const trimmed = (value: unknown): string => typeof value === "string" ? value.trim() : "";

function readRejection(cycle: string): SkipRejection | undefined {
  const raw = readJsonObject(join(cycle, SKIP_REJECTED_FILE));
  const reason = trimmed(raw?.reason);
  if (!raw || !reason) return undefined;
  return {
    reason,
    by: typeof raw.by === "string" ? raw.by : "",
    at: typeof raw.at === "number" ? raw.at : 0,
  };
}

export function readContractState(cycle: string): ContractState {
  let prDone = false;
  try {
    prDone = statSync(join(cycle, PR_SENTINEL)).isFile();
  } catch {
    /* sin sentinela */
  }
  const spec = readJsonObject(join(cycle, API_DESIGN_FILE));
  const module = trimmed(spec?.module);
  if (module) return { kind: "module", module, prDone };
  const skip = trimmed(spec?.skip);
  if (!skip) return { kind: "none", prDone };
  const rejected = readRejection(cycle);
  return rejected ? { kind: "skip", reason: skip, rejected, prDone } : { kind: "skip", reason: skip, prDone };
}

/** mtime (ms) de `api-design.json`, o undefined si no existe. */
export function contractDeclaredAt(cycle: string): number | undefined {
  try {
    return statSync(join(cycle, API_DESIGN_FILE)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Escribe el rechazo del skip. Lanza si no se pudo escribir: sin él el gate no fallaría. */
export function writeSkipRejection(cycle: string, rejection: SkipRejection): void {
  if (!existsSync(cycle)) throw new Error(`no existe el ciclo ${cycle}`);
  writeFileSync(join(cycle, SKIP_REJECTED_FILE), JSON.stringify(rejection));
}
