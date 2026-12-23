import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCycleSessions, stageSnapshotOf } from "./service.js";

test("listCycleSessions: sólo carpetas cowork-cycle-* con nombre válido", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-s-"));
  for (const n of ["cowork-cycle-cowork-a", "cowork-cycle-cowork-b", "otra", "cowork-cycle-.."]) mkdirSync(join(dir, n));
  assert.deepEqual(listCycleSessions(dir).sort(), ["cowork-a", "cowork-b"]);
  assert.deepEqual(listCycleSessions(join(dir, "no-existe")), []);
});

test("stageSnapshotOf: gate por verifyCmd, reintentos 2 por defecto, executor y summary si vienen", () => {
  const stages = [
    { key: "planning", label: "Plan", icon: "p", executor: "claude" as const },
    { key: "wcag", label: "WCAG 2.2 AA", icon: "w", verifyCmd: "./wcag.sh" },
    { key: "pre-merge", label: "Gate", icon: "g", verifyCmd: "./unit.sh", maxRetries: 3, summary: "Unit antes del merge" },
  ];
  assert.deepEqual(stageSnapshotOf(stages as any), [
    { key: "planning", label: "Plan", gate: false, executor: "claude" },
    { key: "wcag", label: "WCAG 2.2 AA", gate: true, maxRetries: 2 },
    { key: "pre-merge", label: "Gate", gate: true, summary: "Unit antes del merge", maxRetries: 3 },
  ]);
});
