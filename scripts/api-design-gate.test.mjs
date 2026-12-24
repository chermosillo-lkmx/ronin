import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "api-design-gate.sh");
const SKIP = "solo cambia la lógica interna del cálculo de impuestos";

/** Ciclo temporal + `epv` falso: `status` aprueba el módulo y `export` deja el handoff en EPV_DATA_DIR. */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "api-design-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cycle = join(root, "cycle");
  const data = join(root, "data");
  mkdirSync(cycle);
  mkdirSync(join(data, "handoff"), { recursive: true });
  const epv = join(root, "epv");
  writeFileSync(epv, `#!/usr/bin/env bash
case "$1" in
  status) echo "$2: validated, 1 endpoint(s)";;
  export) echo '{"module":"'"$2"'"}' > "$EPV_DATA_DIR/handoff/$2.json"; echo ok;;
  *) echo "nada";;
esac
`);
  chmodSync(epv, 0o755);
  const run = () => spawnSync("bash", [GATE, cycle], { encoding: "utf8", env: { ...process.env, EPV: epv, EPV_DATA_DIR: data } });
  return { cycle, run };
}

test("skip rechazado: FAIL con el motivo y la instrucción de definir el contrato", (t) => {
  const { cycle, run } = setup(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  writeFileSync(join(cycle, "api-design-skip-rejected.json"), JSON.stringify({ reason: "falta el campo x", by: "operador (UI)", at: 1 }));

  const result = run();

  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /API-DESIGN-GATE: FAIL — skip rechazado: falta el campo x; define el contrato con epv \(skill define-endpoints\)/);
  assert.doesNotMatch(result.stdout, /PASS/);
});

test("skip sin rechazo sigue pasando", (t) => {
  const { cycle, run } = setup(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));

  const result = run();

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`Sin contrato nuevo: ${SKIP}`));
  assert.match(result.stdout, /API-DESIGN-GATE: PASS \(skip\)\s*$/);
});

test("con module el archivo de rechazo se ignora", (t) => {
  const { cycle, run } = setup(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ module: "facturas" }));
  writeFileSync(join(cycle, "api-design-skip-rejected.json"), JSON.stringify({ reason: "falta el campo x" }));

  const result = run();

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /API-DESIGN-GATE: PASS\s*$/);
  assert.ok(existsSync(join(cycle, "api-handoff.json")));
});
