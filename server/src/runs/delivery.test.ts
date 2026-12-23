import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJournal } from "../perf/journal.js";
import { extractDelivery, legacyDelivery, readDeliveryFiles, recordDelivery } from "./delivery.js";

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
  recordDelivery(journal, "cowork-a", wt, cycle, 42);
  recordDelivery(journal, "cowork-b", join(root, "no"), join(root, "no"), 42);
  const evs = journal.read(0);
  assert.equal(evs.length, 1);
  assert.equal((evs[0] as any).type, "delivery");
  assert.equal((evs[0] as any).at, 42);

  const wroot = join(root, "worktrees");
  mkdirSync(join(wroot, "h1", "cowork-a"), { recursive: true });
  writeFileSync(join(wroot, "h1", "cowork-a", "EVIDENCIA-X.md"), FIXTURE);
  assert.equal(legacyDelivery("cowork-a", wroot)!.prs.length, 2);
  assert.equal(legacyDelivery("cowork-z", wroot), null);
  assert.equal(legacyDelivery("cowork-a", join(root, "inexistente")), null);
});
