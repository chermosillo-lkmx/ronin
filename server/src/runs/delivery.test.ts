import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal } from "../perf/journal.js";
import { changedPaths, createLegacyDelivery, extractDelivery, legacyDelivery, readDeliveryFiles, recordDelivery, runContextOf } from "./delivery.js";

const FIXTURE = `
# Evidencia — VIEW-HEADER (cowork-pw-view-header) — dev

## Veredicto
**Listo en el develop del fork.** PR [#113](https://github.com/chermosillo-lkmx/app/pull/113) (\`8349098\`) y PR [#114](https://github.com/chermosillo-lkmx/app/pull/114) (\`57c67f5\`) están mergeados a \`chermosillo-lkmx/app\` develop.
**No** se mergeó a \`procedureworks/app\` (QA): queda ofrecido.

## Causa (por qué faltaba)
- \`app/resources/views/instance/policy/show.blade.php:6-15\`: la página show era sólo una tarjeta. No tenía header, Back ni acciones.
- \`control/show.blade.php:5-8\`, \`risk-assessment/show.blade.php:6-10\` y \`user/show.blade.php:7-58\` no tenían Back. plan, form, bia, vendor, risk-register, service-provider-review y task tenían headers parciales e inconsistentes.
- \`instance/ui/template.blade.php:57\`: el \`h1\` sólo se renderiza si se pasa \`$title\`, y las páginas show no lo pasaban.
`.replace(/^\n/, "");

test("extractDelivery: PRs únicos en orden y resumen = cuerpo de Veredicto", () => {
  const d = extractDelivery([FIXTURE], 5)!;
  assert.deepEqual(d.prs, ["https://github.com/chermosillo-lkmx/app/pull/113", "https://github.com/chermosillo-lkmx/app/pull/114"]);
  assert.ok(d.summary!.startsWith("**Listo en el develop del fork.**"));
  assert.ok(d.summary!.endsWith("queda ofrecido."));
  assert.ok(!d.summary!.includes("Causa"));
  assert.equal(d.at, 5);
});

test("extractDelivery: recorta a 800 y sin Veredicto usa el primer párrafo", () => {
  assert.equal(extractDelivery([`## Veredicto\n${"x".repeat(900)}\n## Otro`], 1)!.summary!.length, 800);
  const d = extractDelivery(["\n\nPrimer párrafo\ncontinúa\n\nSegundo"], 1)!;
  assert.equal(d.summary, "Primer párrafo\ncontinúa");
  assert.deepEqual(d.prs, []);
});

test("extractDelivery: sin PRs ni texto es null", () => {
  assert.equal(extractDelivery([], 1), null);
  assert.equal(extractDelivery(["  \n "], 1), null);
});

test("readDeliveryFiles, recordDelivery y legacyDelivery leen de disco temporal", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-"));
  const wt = join(root, "wt");
  const cycle = join(root, "cycle");
  mkdirSync(wt);
  mkdirSync(join(cycle, "evidence"), { recursive: true });
  writeFileSync(join(wt, "EVIDENCIA-X.md"), FIXTURE);
  writeFileSync(join(cycle, "evidence", "summary.md"), "Resumen del ciclo");
  assert.equal(readDeliveryFiles(wt, cycle).length, 2);
  assert.equal(readDeliveryFiles(null, join(root, "nada")).length, 0);
  mkdirSync(join(root, "j"));
  const journal = createJournal(join(root, "j"));
  recordDelivery(journal, "cowork-a", wt, cycle, null, 42);
  recordDelivery(journal, "cowork-b", join(root, "no"), join(root, "no"), null, 42);
  const evs = journal.read(0);
  assert.equal(evs.length, 1);
  assert.equal((evs[0] as any).type, "delivery");
  assert.equal((evs[0] as any).at, 42);

  const wroot = join(root, "worktrees");
  mkdirSync(join(wroot, "h1", "cowork-a"), { recursive: true });
  writeFileSync(join(wroot, "h1", "cowork-a", "EVIDENCIA-X.md"), FIXTURE);
  assert.equal(legacyDelivery("cowork-a", null, wroot)!.prs.length, 2);
  assert.equal(legacyDelivery("cowork-z", null, wroot), null);
  assert.equal(legacyDelivery("cowork-a", null, join(root, "inexistente")), null);
});

test("extractDelivery: forma corta owner/repo#N se normaliza al URL del PR y se deduplica", () => {
  assert.deepEqual(extractDelivery(["PR chermosillo-lkmx/app#112 is merged"], 1)!.prs, ["https://github.com/chermosillo-lkmx/app/pull/112"]);
  assert.deepEqual(extractDelivery(["Ver liebre-ai/ant-liebre-api#2324."], 1)!.prs, ["https://github.com/liebre-ai/ant-liebre-api/pull/2324"]);
  const both = extractDelivery(["https://github.com/o/r/pull/7 y o/r#7, luego o/r#8"], 1)!;
  assert.deepEqual(both.prs, ["https://github.com/o/r/pull/7", "https://github.com/o/r/pull/8"]);
});

test("extractDelivery: la forma corta no confunde rutas, anclas ni URLs", () => {
  for (const text of [
    "ver https://example.com/a/b#3",
    "docs/guia.md#seccion",
    "ancla a/b#3-intro",
    "x:o/r#3",
    "../o/r#3",
    "./..#4",
  ]) assert.deepEqual(extractDelivery([text], 1)!.prs, [], text);
});

function git(cwd: string, args: string[], date?: string): void {
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
  execFileSync("git", ["-C", cwd, ...args], { env, stdio: "ignore" });
}
const OLD_PR = "## Veredicto\nViejo: https://github.com/ajeno/repo/pull/1\n";
const NEW_PR = "## Veredicto\nNuevo: https://github.com/o/r/pull/50\n";

test("evidencia ajena: un EVIDENCIA-*.md ya commiteado en el repo no se atribuye a la corrida", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-git-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  git(wt, ["init", "-q", "-b", "main"]);
  writeFileSync(join(wt, "EVIDENCIA-VIEJA.md"), OLD_PR);
  git(wt, ["add", "."]);
  git(wt, ["commit", "-q", "-m", "viejo"], "2020-01-01T00:00:00Z");
  git(wt, ["checkout", "-q", "-b", "ronin/corrida"]);
  // El checkout del worktree deja mtime ≈ ahora: el mtime solo no basta.
  const run = { createdAt: Date.now() - 60_000 };
  const cycle = join(root, "cycle");
  assert.deepEqual(readDeliveryFiles(wt, cycle, run), [], "commiteado y sin cambios: ajeno");
  writeFileSync(join(wt, "EVIDENCIA-NUEVA.md"), NEW_PR);
  assert.deepEqual(readDeliveryFiles(wt, cycle, run), [NEW_PR], "nuevo sin seguimiento: propio");
  assert.deepEqual(extractDelivery(readDeliveryFiles(wt, cycle, run), 1)!.prs, ["https://github.com/o/r/pull/50"]);
  // Commiteado por la propia corrida (después del lanzamiento): propio.
  git(wt, ["add", "EVIDENCIA-NUEVA.md"]);
  git(wt, ["commit", "-q", "-m", "evidencia"]);
  assert.deepEqual(readDeliveryFiles(wt, cycle, run), [NEW_PR]);
  // Un archivo commiteado viejo pero modificado por la corrida sí cuenta.
  writeFileSync(join(wt, "EVIDENCIA-VIEJA.md"), OLD_PR + "editado\n");
  assert.equal(readDeliveryFiles(wt, cycle, run).length, 2);
});

test("evidencia ajena: archivo anterior al lanzamiento se ignora (sin git también)", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-mtime-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, "EVIDENCIA-VIEJA.md"), OLD_PR);
  const old = new Date("2025-01-01T00:00:00Z");
  utimesSync(join(wt, "EVIDENCIA-VIEJA.md"), old, old);
  writeFileSync(join(wt, "EVIDENCIA-NUEVA.md"), NEW_PR);
  const run = { createdAt: Date.UTC(2026, 0, 1) };
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), run), [NEW_PR]);
  mkdirSync(join(root, "cycle", "evidence"), { recursive: true });
  writeFileSync(join(root, "cycle", "evidence", "summary.md"), "viejo");
  utimesSync(join(root, "cycle", "evidence", "summary.md"), old, old);
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), run), [NEW_PR], "summary.md anterior al lanzamiento tampoco");
});

test("evidencia: con ticket conocido se prefieren los EVIDENCIA-<ticket>*", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-ticket-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, "EVIDENCIA-OTRO-9.md"), OLD_PR);
  writeFileSync(join(wt, "EVIDENCIA-PW-1-final.md"), NEW_PR);
  const run = { createdAt: Date.now() - 60_000, ticket: "PW-1" };
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), run), [NEW_PR]);
  // Sin archivo con el nombre del ticket, se usan los demás propios.
  assert.equal(readDeliveryFiles(wt, join(root, "cycle"), { ...run, ticket: "PW-77" }).length, 2);
});

test("legacyDelivery y createLegacyDelivery aplican la misma regla y listan la raíz una vez", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-legacy-"));
  const dir = join(root, "h1", "cowork-a");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "EVIDENCIA-VIEJA.md"), OLD_PR);
  const old = new Date("2025-01-01T00:00:00Z");
  utimesSync(join(dir, "EVIDENCIA-VIEJA.md"), old, old);
  const run = { createdAt: Date.UTC(2026, 0, 1) };
  assert.equal(legacyDelivery("cowork-a", run, root), null);
  writeFileSync(join(dir, "EVIDENCIA-NUEVA.md"), NEW_PR);
  assert.deepEqual(legacyDelivery("cowork-a", run, root)!.prs, ["https://github.com/o/r/pull/50"]);
  const lookup = createLegacyDelivery(root);
  assert.deepEqual(lookup("cowork-a", run)!.prs, ["https://github.com/o/r/pull/50"]);
  mkdirSync(join(root, "h2", "cowork-a"), { recursive: true });
  writeFileSync(join(root, "h2", "cowork-a", "EVIDENCIA-OTRA.md"), "## Veredicto\nhttps://github.com/o/r/pull/51\n");
  assert.equal(lookup("cowork-a", run)!.prs.length, 1, "el listado de la raíz se cachea por lookup");
  assert.equal(createLegacyDelivery(root)("cowork-a", run)!.prs.length, 2);
  assert.equal(lookup("../x", run), null);
});

test("runContextOf: createdAt e inputs.ticket del launch.json; si no, null", () => {
  assert.deepEqual(runContextOf({ createdAt: 5, inputs: { ticket: " PW-1 " } }), { createdAt: 5, ticket: "PW-1" });
  assert.deepEqual(runContextOf({ createdAt: 5, inputs: { ticket: "" } }), { createdAt: 5 });
  assert.equal(runContextOf({ inputs: {} }), null);
  assert.equal(runContextOf(null), null);
  assert.equal(runContextOf("x"), null);
});

test("I-1: evidencia commiteada por upstream y mezclada después del lanzamiento no es de la corrida", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-upstream-"));
  const up = join(root, "up");
  mkdirSync(up);
  git(up, ["init", "-q", "-b", "main"]);
  writeFileSync(join(up, "README.md"), "x\n");
  git(up, ["add", "."]);
  git(up, ["commit", "-q", "-m", "base"], "2020-01-01T00:00:00Z");
  const wt = join(root, "wt");
  execFileSync("git", ["clone", "-q", up, wt], { stdio: "ignore" });
  git(wt, ["checkout", "-q", "-b", "ronin/corrida"]);
  const run = { createdAt: Date.now() - 60_000 };
  writeFileSync(join(wt, "EVIDENCIA-PROPIA.md"), NEW_PR);
  git(wt, ["add", "EVIDENCIA-PROPIA.md"]);
  git(wt, ["commit", "-q", "-m", "evidencia propia"]);
  // Otra sesión entrega en upstream después del lanzamiento; la corrida lo mezcla.
  writeFileSync(join(up, "EVIDENCIA-OTHER.md"), OLD_PR);
  git(up, ["add", "."]);
  git(up, ["commit", "-q", "-m", "evidencia de otra sesión"]);
  git(wt, ["fetch", "-q", "origin"]);
  git(wt, ["merge", "-q", "--no-edit", "origin/main"]);
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), run), [NEW_PR]);
});

test("I-1: sin base determinable, los archivos commiteados sin cambios se excluyen", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-nobase-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  git(wt, ["init", "-q", "-b", "trabajo"]);
  writeFileSync(join(wt, "EVIDENCIA-PROPIA.md"), NEW_PR);
  git(wt, ["add", "."]);
  git(wt, ["commit", "-q", "-m", "evidencia"]);
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), { createdAt: Date.now() - 60_000 }), []);
  // Con la base registrada en launch.json (antes del commit), sí es propia.
  git(wt, ["checkout", "-q", "--orphan", "base-vacia"]);
  git(wt, ["rm", "-rq", "--cached", "."]);
  git(wt, ["commit", "-q", "--allow-empty", "-m", "base"]);
  const base = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  git(wt, ["checkout", "-q", "-f", "trabajo"]);
  git(wt, ["merge", "-q", "--allow-unrelated-histories", "--no-edit", base]);
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), { createdAt: Date.now() - 60_000, base }), [NEW_PR]);
});

test("runContextOf: base registrada (baseCommit o baseRef) del launch.json", () => {
  assert.deepEqual(runContextOf({ createdAt: 5, baseCommit: "abc123" }), { createdAt: 5, base: "abc123" });
  assert.deepEqual(runContextOf({ createdAt: 5, baseRef: "origin/develop" }), { createdAt: 5, base: "origin/develop" });
});

test("M-1: la forma corta rechaza enlaces markdown, archivos, parámetros y referencias de cierre", () => {
  for (const text of ["[texto](guia/setup#2)", "docs/guia.md#12", "ver ?ref=o/r#3", "closes o/r#45", "Fixes: o/r#46", "esto resolves the o/r#47", "src/app.ts#3", "[o/r#9]"]) {
    assert.deepEqual(extractDelivery([text], 1)!.prs, [], text);
  }
  assert.deepEqual(extractDelivery(["PR chermosillo-lkmx/app#112"], 1)!.prs, ["https://github.com/chermosillo-lkmx/app/pull/112"]);
  assert.deepEqual(extractDelivery(["liebre-ai/ant-liebre-api#2324"], 1)!.prs, ["https://github.com/liebre-ai/ant-liebre-api/pull/2324"]);
});

test("M-3: el ticket debe terminar en un separador: PW-1 no elige EVIDENCIA-PW-12.md", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-ticket2-"));
  const wt = join(root, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, "EVIDENCIA-PW-12.md"), OLD_PR);
  writeFileSync(join(wt, "EVIDENCIA-PW-1.md"), NEW_PR);
  const run = { createdAt: Date.now() - 60_000, ticket: "PW-1" };
  assert.deepEqual(readDeliveryFiles(wt, join(root, "cycle"), run), [NEW_PR]);
  writeFileSync(join(wt, "EVIDENCIA-PW-1.md"), "");
  const solo12 = mkdtempSync(join(tmpdir(), "delivery-ticket3-"));
  writeFileSync(join(solo12, "EVIDENCIA-PW-12.md"), OLD_PR);
  writeFileSync(join(solo12, "EVIDENCIA-OTRO.md"), NEW_PR);
  assert.equal(readDeliveryFiles(solo12, join(root, "cycle"), run).length, 2, "sin archivo del ticket, no se prefiere PW-12");
});

test("M-4: status --porcelain -z con renombres: el origen no lleva prefijo XY", () => {
  assert.deepEqual(
    [...changedPaths("R  EVIDENCIA-B.md\0EVIDENCIA-C.md\0 M EVIDENCIA-D.md\0C  EVIDENCIA-E.md\0EVIDENCIA-F.md\0?? EVIDENCIA-G.md\0")].sort(),
    ["EVIDENCIA-B.md", "EVIDENCIA-D.md", "EVIDENCIA-E.md", "EVIDENCIA-G.md"],
  );
});

test("resumen: se saltan los encabezados y se reconoce **Verdict:** / ## Verdict / **Veredicto:**", () => {
  const wcag = "## Evidence (local)\n\n**Verdict:** done. PR chermosillo-lkmx/app#112 is merged.\n\n**Root causes**\n- x\n";
  const d = extractDelivery([wcag], 1)!;
  assert.equal(d.summary, "done. PR chermosillo-lkmx/app#112 is merged.");
  assert.deepEqual(d.prs, ["https://github.com/chermosillo-lkmx/app/pull/112"]);
  assert.equal(extractDelivery(["# Título\n\n## Verdict\nListo y entregado.\n## Otro\nno"], 1)!.summary, "Listo y entregado.");
  assert.equal(extractDelivery(["# Título\n\nIntro.\n\n**Veredicto:** Entregado sin cambios."], 1)!.summary, "Entregado sin cambios.");
  assert.equal(extractDelivery(["# Sólo encabezado\n\n## Otro\n\nPrimer texto real."], 1)!.summary, "Primer texto real.");
  assert.equal(extractDelivery(["## Veredicto\n### Listo\nhecho"], 1)!.summary, "Listo\nhecho");
});
