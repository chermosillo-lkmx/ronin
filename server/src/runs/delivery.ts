import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PerfJournal } from "../perf/journal.js";
import { evidenceDir } from "../stages.js";
import type { Delivery } from "./model.js";

const PR_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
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
  for (const text of texts) for (const m of text.match(PR_RE) ?? []) if (!prs.includes(m)) prs.push(m);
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

function evidenciaFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => /^EVIDENCIA-.*\.md$/.test(n)).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/** Contenidos de `<worktree>/EVIDENCIA-*.md` y `<cycle>/evidence/summary.md` que existan. */
export function readDeliveryFiles(worktree: string | null, cycle: string): string[] {
  const paths = [...(worktree ? evidenciaFiles(worktree) : []), join(evidenceDir(cycle), "summary.md")];
  return paths.map(readText).filter((t): t is string => t !== null && t.trim() !== "");
}

/** Entrega de una sesión ya limpiada: busca su EVIDENCIA-*.md en ~/.cowork/worktrees/*\/<session>/. Nunca lanza. */
export function legacyDelivery(session: string, worktreesRoot: string = join(homedir(), ".cowork", "worktrees")): Delivery | null {
  try {
    if (!/^[\w.-]+$/.test(session)) return null;
    const files: string[] = [];
    for (const hash of readdirSync(worktreesRoot)) files.push(...evidenciaFiles(join(worktreesRoot, hash, session)));
    const texts = files.map(readText).filter((t): t is string => t !== null);
    const at = Math.max(0, ...files.map((f) => { try { return Math.round(statSync(f).mtimeMs); } catch { return 0; } }));
    return extractDelivery(texts, at);
  } catch {
    return null;
  }
}

export function recordDelivery(journal: PerfJournal, session: string, worktree: string, cycle: string, now: number = Date.now()): void {
  const delivery = extractDelivery(readDeliveryFiles(worktree, cycle), now);
  if (!delivery) return;
  journal.append({ type: "delivery", session, prs: delivery.prs, ...(delivery.summary ? { summary: delivery.summary } : {}), at: delivery.at });
}
