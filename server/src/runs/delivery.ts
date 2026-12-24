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
 * nada de `/ : . = ( [ #` justo antes (no es parte de una URL, una ruta, un parámetro ni un enlace
 * markdown) y nada de palabra después del número (`a/b#3-intro` es un ancla, no un PR). Además se
 * descarta (ver `shortFormIsPr`) si el repo termina en extensión de archivo o si la precede una
 * palabra de cierre (`closes o/r#45` referencia un issue).
 */
const PR_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?<![\w./:#=(\[-])([A-Za-z0-9][\w-]*)\/((?=[\w.-]*[A-Za-z0-9])[\w.-]+)#(\d+)(?![\w-])/g;
const FILE_EXT = /\.(?:md|mdx|markdown|txt|ts|tsx|js|jsx|mjs|cjs|json|ya?ml|html?|css|scss|py|rb|go|rs|sh|php|java|kt|swift|c|h|cpp|vue|svelte|lock|log)$/i;
const CLOSING_BEFORE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[^\w\n]*(?:\w+[^\w\n]+){0,2}$/i;

function shortFormIsPr(text: string, index: number, repo: string): boolean {
  if (FILE_EXT.test(repo)) return false;
  return !CLOSING_BEFORE.test(text.slice(Math.max(0, index - 60), index));
}
const SUMMARY_MAX = 800;

const HEADING = /^#{1,6}\s/;
const BOLD_VERDICT = /^\*\*(?:Veredicto|Verdict)\s*:?\s*\*\*\s*:?\s*/i;

/** Cuerpo de la sección `## Veredicto` / `## Verdict`, hasta el siguiente `##`. */
function verdictBody(text: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^##\s+(?:Veredicto|Verdict)\b/i.test(l));
  if (start < 0) return null;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##(?!#)/.test(line)) break;
    body.push(line);
  }
  return body.join("\n").trim() || null;
}

const paragraphs = (text: string): string[] => text.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.length > 0);

/** Párrafo que empieza (en alguna línea) con `**Veredicto:**` / `**Verdict:**`, sin la etiqueta. */
function boldVerdict(text: string): string | null {
  for (const p of paragraphs(text)) {
    const lines = p.split("\n");
    const i = lines.findIndex((l) => BOLD_VERDICT.test(l));
    if (i >= 0) return [lines[i]!.replace(BOLD_VERDICT, ""), ...lines.slice(i + 1)].join("\n").trim() || null;
  }
  return null;
}

/** Primer párrafo que no sea sólo encabezados markdown. */
function firstParagraph(text: string): string | null {
  return paragraphs(text).find((p) => !p.split("\n").every((l) => HEADING.test(l))) ?? null;
}

/** Quita marcas de encabezado al inicio de cada línea y una etiqueta en negritas al inicio. */
function cleanSummary(s: string): string {
  return s.split("\n").map((l) => l.replace(/^#{1,6}\s+/, "")).join("\n").replace(BOLD_VERDICT, "").trim();
}

function pick(texts: string[], from: (t: string) => string | null): string | null {
  for (const t of texts) {
    const v = from(t);
    if (v) return v;
  }
  return null;
}

/** PRs (únicos, en orden de aparición) y resumen de la evidencia; null si no hay ni lo uno ni lo otro. */
export function extractDelivery(texts: string[], at: number): Delivery | null {
  const prs: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(PR_RE)) {
      if (m[1] !== undefined && !shortFormIsPr(text, m.index!, m[2]!)) continue;
      const url = m[1] !== undefined ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : m[0];
      if (!prs.includes(url)) prs.push(url);
    }
  }
  const found = pick(texts, verdictBody) ?? pick(texts, boldVerdict) ?? pick(texts, firstParagraph);
  let summary = found ? cleanSummary(found) || null : null;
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
export interface RunContext {
  createdAt: number;
  ticket?: string;
  /** Rama o commit base registrado al lanzar (`baseCommit`/`baseRef` del launch.json), si lo hay. */
  base?: string;
}

/** `createdAt` e `inputs.ticket` de un launch.json (o de un evento `launch`); null si no hay `createdAt`. */
export function runContextOf(launch: unknown): RunContext | null {
  if (!launch || typeof launch !== "object") return null;
  const l = launch as { createdAt?: unknown; ticket?: unknown; inputs?: { ticket?: unknown }; baseCommit?: unknown; baseRef?: unknown };
  if (typeof l.createdAt !== "number" || !Number.isFinite(l.createdAt)) return null;
  const raw = typeof l.ticket === "string" ? l.ticket : l.inputs && typeof l.inputs === "object" ? l.inputs.ticket : undefined;
  const ticket = typeof raw === "string" ? raw.trim() : "";
  const base = [l.baseCommit, l.baseRef].find((b): b is string => typeof b === "string" && b.trim() !== "")?.trim();
  return { createdAt: l.createdAt, ...(ticket ? { ticket } : {}), ...(base ? { base } : {}) };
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
/** Rutas con cambios según `git status --porcelain -z`: en renombres/copias el origen viene sin prefijo `XY `. */
export function changedPaths(out: string): Set<string> {
  const paths = new Set<string>();
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    paths.add(entry.slice(3));
    if (/[RC]/.test(xy)) i++; // el siguiente token es la ruta de origen
  }
  return paths;
}

const DEFAULT_BRANCHES = ["origin/main", "origin/develop", "origin/master", "main", "develop", "master"];

function commitOf(dir: string, ref: string): string | null {
  try {
    return git(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Commits propios de la corrida: `<base>..HEAD`, con base = merge-base de HEAD y la base registrada
 * al lanzar o, si no hay, la rama por defecto más cercana (origin/HEAD, main, develop…). Así lo que
 * llega de upstream por merge/rebase/pull no cuenta como de la corrida. null si no hay base.
 */
function ownCommits(dir: string, recorded: string | undefined): Set<string> | null {
  const candidates: string[] = [];
  if (recorded) candidates.push(recorded);
  else {
    try {
      const head = git(dir, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).trim();
      if (head) candidates.push(head);
    } catch {
      /* sin origin/HEAD */
    }
    candidates.push(...DEFAULT_BRANCHES);
  }
  let best: string[] | null = null;
  for (const ref of candidates) {
    const commit = commitOf(dir, ref);
    if (!commit) continue;
    let base: string;
    try {
      base = git(dir, ["merge-base", "HEAD", commit]).trim();
    } catch {
      continue;
    }
    if (!base) continue;
    const range = git(dir, ["rev-list", `${base}..HEAD`]).split("\n").filter(Boolean);
    if (!best || range.length < best.length) best = range;
  }
  return best ? new Set(best) : null;
}

/**
 * Archivos que el repo ya trae y la corrida no escribió: seguidos por git, sin cambios en el árbol y
 * cuyo último commit no está en `<base>..HEAD` (o es anterior al lanzamiento). El checkout del
 * worktree les da mtime ≈ lanzamiento, así que el mtime solo no los distingue. Sin base
 * determinable se excluyen todos los seguidos sin cambios. Si git no está o el directorio no es un
 * repo, no excluye nada. Nunca lanza.
 */
function committedForeign(dir: string, names: string[], run: RunContext | null): Set<string> {
  const foreign = new Set<string>();
  try {
    const tracked = git(dir, ["ls-files", "-z", "--", ...names]).split("\0").filter(Boolean);
    if (tracked.length === 0) return foreign;
    const changed = changedPaths(git(dir, ["status", "--porcelain", "-z", "--", ...tracked]));
    const unchanged = tracked.filter((n) => !changed.has(n));
    if (unchanged.length === 0) return foreign;
    const own = ownCommits(dir, run?.base);
    for (const name of unchanged) {
      if (own) {
        const [hash = "", ct = ""] = git(dir, ["log", "-1", "--format=%H %ct", "--", name]).trim().split(" ");
        const at = Number(ct) * 1000;
        if (own.has(hash) && (run === null || (Number.isFinite(at) && at >= run.createdAt))) continue;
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
  const foreign = committedForeign(dir, names, run);
  names = names.filter((n) => !foreign.has(n));
  const ticket = run?.ticket?.toLowerCase();
  if (ticket) {
    const named = names.filter((n) => {
      const rest = n.slice("EVIDENCIA-".length).toLowerCase();
      return rest.startsWith(ticket) && !/[a-z0-9]/i.test(rest.charAt(ticket.length));
    });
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
