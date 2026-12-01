import assert from "node:assert/strict";
import test from "node:test";
import { confirmText, formatElapsed, laneLabel, slotSummary } from "./model.js";

test("formatElapsed produce un contador corto y estable", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(59_000), "59s");
  assert.equal(formatElapsed(61_000), "1m 1s");
  assert.equal(formatElapsed(3_661_000), "1h 1m");
  assert.equal(formatElapsed(-10_000), "0s");
});

test("laneLabel y slotSummary traducen carriles y cupos", () => {
  assert.equal(laneLabel("heavy"), "pesado");
  assert.equal(laneLabel("light"), "ligero");
  assert.equal(slotSummary({ max: 3, used: 2, free: 1 }), "2 usados · 1 libre de 3");
  assert.equal(slotSummary({ max: 1, used: 0, free: 1 }), "0 usados · 1 libre de 1");
});

test("confirmText explica cancelación y el riesgo explícito del override pre-merge", () => {
  const normal = { session: "cowork-a", stage: "tests", mergeGate: false };
  const merge = { session: "cowork-a", stage: "pre-merge", mergeGate: true };
  assert.match(confirmText("cancel", normal), /cancelado por el usuario/);
  assert.match(confirmText("pass", normal), /override manual/);
  const preMerge = confirmText("pass", merge);
  assert.match(preMerge, /guarda los SHAs del HEAD actual como aprobados/);
  assert.match(preMerge, /quedará marcado como override manual/);
});
