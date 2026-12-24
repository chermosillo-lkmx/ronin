import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readContractState, SKIP_REJECTED_FILE, writeSkipRejection } from "./contract-state.js";

const SKIP = "solo cambia la lógica interna del cálculo";

function cycleDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "contract-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("readContractState: sin api-design.json → none", (t) => {
  assert.deepEqual(readContractState(cycleDir(t)), { kind: "none", prDone: false });
});

test("readContractState: ciclo inexistente → none", () => {
  assert.deepEqual(readContractState("/no/existe/ciclo"), { kind: "none", prDone: false });
});

test("readContractState: module", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ module: " facturas " }));
  assert.deepEqual(readContractState(cycle), { kind: "module", module: "facturas", prDone: false });
});

test("readContractState: skip", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  assert.deepEqual(readContractState(cycle), { kind: "skip", reason: SKIP, prDone: false });
});

test("readContractState: skip rechazado", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  writeFileSync(join(cycle, SKIP_REJECTED_FILE), JSON.stringify({ reason: "falta el campo x", by: "ana", at: 5 }));
  assert.deepEqual(readContractState(cycle), {
    kind: "skip",
    reason: SKIP,
    rejected: { reason: "falta el campo x", by: "ana", at: 5 },
    prDone: false,
  });
});

test("readContractState: module gana a skip y el rechazo no aplica", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ module: "facturas", skip: SKIP }));
  writeFileSync(join(cycle, SKIP_REJECTED_FILE), JSON.stringify({ reason: "x", by: "ana", at: 5 }));
  assert.deepEqual(readContractState(cycle), { kind: "module", module: "facturas", prDone: false });
});

test("readContractState: prDone cuando existe el sentinela pr", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  writeFileSync(join(cycle, "pr"), "");
  assert.equal(readContractState(cycle).prDone, true);
  rmSync(join(cycle, "api-design.json"));
  assert.deepEqual(readContractState(cycle), { kind: "none", prDone: true });
});

test("readContractState: JSON malformado → none", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), "{module: ");
  assert.deepEqual(readContractState(cycle), { kind: "none", prDone: false });
  writeFileSync(join(cycle, "api-design.json"), "[1,2]");
  assert.deepEqual(readContractState(cycle), { kind: "none", prDone: false });
});

test("readContractState: rechazo malformado se ignora", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  writeFileSync(join(cycle, SKIP_REJECTED_FILE), "no es json");
  assert.deepEqual(readContractState(cycle), { kind: "skip", reason: SKIP, prDone: false });
});

test("writeSkipRejection escribe {reason, by, at} y readContractState lo lee", (t) => {
  const cycle = cycleDir(t);
  writeFileSync(join(cycle, "api-design.json"), JSON.stringify({ skip: SKIP }));
  writeSkipRejection(cycle, { reason: "falta x", by: "ana", at: 9 });
  const state = readContractState(cycle);
  assert.equal(state.kind, "skip");
  assert.deepEqual(state.kind === "skip" ? state.rejected : null, { reason: "falta x", by: "ana", at: 9 });
});
