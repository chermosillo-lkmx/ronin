import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PerfJournal } from "../perf/journal.js";
import { evidenceDir } from "../stages.js";
import type { Delivery } from "./model.js";

/**
 * PR como URL completa de GitHub, o en forma corta `owner/repo#N` (que se normaliza al URL del PR).
 * La forma corta exige owner que empiece con letra o número, repo con al menos una letra o número,
 * nada de `/`, `:` ni `.` justo antes (no es parte de una URL o ruta) y nada de palabra después del
 * número (`a/b#3-intro` es un ancla, no un PR).
 */
const PR_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?<![\w./:#-])([A-Za-z0-9][\w-]*)\/((?=[\w.-]*[A-Za-z0-9])[\w.-]+)#(\d+)(?![\w-])/g;
const SUMMARY_MAX = 800;

function verdictBody(text: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^##\s+Veredicto\b/i.test(l));
  if (start < 0) return null;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##(?!#)/.test(line)) break;
    body.push(line);
  }
  return body.join("\n").trim() || null;
}

function firstParagraph(text: string): string | null {
  return text.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p.length > 0) ?? null;
}

/** PRs (únicos, en orden de aparición) y resumen de la evidencia; null si no hay ni lo uno ni lo otro. */
export function extractDelivery(texts: string[], at: number): Delivery | null {
  const prs: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(PR_RE)) {
      const url = m[1] !== undefined ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : m[0];
      if (!prs.includes(url)) prs.push(url);
    }
  }
  let summary: string | null = null;
  for (const text of texts) {
    summary = verdictBody(text);
    if (summary) break;
  }
  if (!summary) for (const text of texts) {
    summary = firstParagraph(text);
    if (summary) break;
  }
  if (summary && summary.length > SUMMARY_MAX) summary = summary.slice(0, SUMMARY_MAX);
  if (prs.length === 0 && !summary) return null;
  return { prs, ...(summary ? { summary } : {}), at };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Lanzamiento de la corrida: sólo cuenta la evidencia escrita desde entonces. */
export interface RunContext { createdAt: number; ticket?: string }

/** `createdAt` e `inputs.ticket` de un launch.json (o de un evento `launch`); null si no hay `createdAt`. */
export function runContextOf(launch: unknown): RunContext | null {
  if (!launch || typeof launch !== "object") return null;
  const l = launch as { createdAt?: unknown; ticket?: unknown; inputs?: { ticket?: unknown } };
  if (typeof l.createdAt !== "number" || !Number.isFinite(l.createdAt)) return null;
  const raw = typeof l.ticket === "string" ? l.ticket : l.inputs && typeof l.inputs === "object" ? l.inputs.ticket : undefined;
  const ticket = typeof raw === "string" ? raw.trim() : "";
  return { createdAt: l.createdAt, ...(ticket ? { ticket } : {}) };
}

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["--literal-pathspecs", "-C", dir, ...args], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * Archivos que el repo ya trae y la corrida no tocó: seguidos por git, sin cambios en el árbol y
 * cuyo último commit es anterior al lanzamiento (o cualquiera, si no se sabe cuándo se lanzó). El
 * checkout del worktree les da mtime ≈ lanzamiento, así que el mtime solo no los distingue. Si git
 * no está o el directorio no es un repo, no excluye nada. Nunca lanza.
 */
function committedForeign(dir: string, names: string[], since: number | undefined): Set<string> {
  const foreign = new Set<string>();
  try {
    const tracked = git(dir, ["ls-files", "-z", "--", ...names]).split("\0").filter(Boolean);
    if (tracked.length === 0) return foreign;
    const changed = new Set(
      git(dir, ["status", "--porcelain", "-z", "--", ...tracked]).split("\0").filter((e) => e.length > 3).map((e) => e.slice(3)),
    );
    for (const name of tracked) {
      if (changed.has(name)) continue;
      if (since !== undefined) {
        const ct = Number(git(dir, ["log", "-1", "--format=%ct", "--", name]).trim());
        if (Number.isFinite(ct) && ct > 0 && ct * 1000 >= since) continue;
      }
      foreign.add(name);
    }
  } catch {
    /* sin git: sólo cuenta el mtime */
  }
  return foreign;
}

/**
 * `EVIDENCIA-*.md` de esta corrida: escritos desde el lanzamiento y que no sean archivos que el
 * repo ya traía commiteados (un repo puede versionar evidencias de otras corridas). Con ticket,
 * si hay `EVIDENCIA-<ticket>*` se usan sólo esos. Nunca lanza.
 */
function evidenciaFiles(dir: string, run: RunContext | null): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^EVIDENCIA-.*\.md$/.test(n)).sort();
  } catch {
    return [];
  }
  if (run) names = names.filter((n) => (mtimeMs(join(dir, n)) ?? -1) >= run.createdAt);
  if (names.length === 0) return [];
  const foreign = committedForeign(dir, names, run?.createdAt);
  names = names.filter((n) => !foreign.has(n));
  const ticket = run?.ticket?.toLowerCase();
  if (ticket) {
    const named = names.filter((n) => n.slice("EVIDENCIA-".length).toLowerCase().startsWith(ticket));
    if (named.length > 0) names = named;
  }
  return names.map((n) => join(dir, n));
}

/** Contenidos de `<worktree>/EVIDENCIA-*.md` y `<cycle>/evidence/summary.md` de esta corrida que existan. */
export function readDeliveryFiles(worktree: string | null, cycle: string, run: RunContext | null = null): string[] {
  const summary = join(evidenceDir(cycle), "summary.md");
  const ownSummary = !run || (mtimeMs(summary) ?? -1) >= run.createdAt;
  const paths = [...(worktree ? evidenciaFiles(worktree, run) : []), ...(ownSummary ? [summary] : [])];
  return paths.map(readText).filter((t): t is string => t !== null && t.trim() !== "");
}

export type LegacyLookup = (session: string, run: RunContext | null) => Delivery | null;

const DEFAULT_WORKTREES_ROOT = (): string => join(homedir(), ".cowork", "worktrees");

/**
 * Buscador de entregas de sesiones ya limpiadas: su EVIDENCIA-*.md en `<root>/*\/<session>/`. El
 * listado de `<root>` se lee una vez por buscador (uno por petición). Nunca lanza.
 */
export function createLegacyDelivery(worktreesRoot: string = DEFAULT_WORKTREES_ROOT()): LegacyLookup {
  let hashes: string[] | null = null;
  return (session, run) => {
    try {
      if (!/^[\w.-]+$/.test(session) || /^\.+$/.test(session)) return null;
      hashes ??= readdirSync(worktreesRoot);
      const files: string[] = [];
      for (const hash of hashes) files.push(...evidenciaFiles(join(worktreesRoot, hash, session), run));
      const texts = files.map(readText).filter((t): t is string => t !== null);
      const at = Math.max(0, ...files.map((f) => Math.round(mtimeMs(f) ?? 0)));
      return extractDelivery(texts, at);
    } catch {
      return null;
    }
  };
}

/** Entrega de una sesión ya limpiada (ver `createLegacyDelivery`). Nunca lanza. */
export function legacyDelivery(session: string, run: RunContext | null, worktreesRoot: string = DEFAULT_WORKTREES_ROOT()): Delivery | null {
  return createLegacyDelivery(worktreesRoot)(session, run);
}

export function recordDelivery(
  journal: PerfJournal, session: string, worktree: string, cycle: string, run: RunContext | null, now: number = Date.now(),
): void {
  const delivery = extractDelivery(readDeliveryFiles(worktree, cycle, run), now);
  if (!delivery) return;
  journal.append({ type: "delivery", session, prs: delivery.prs, ...(delivery.summary ? { summary: delivery.summary } : {}), at: delivery.at });
}
