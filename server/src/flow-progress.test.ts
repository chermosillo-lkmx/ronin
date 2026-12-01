import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readCycleRecord, readFlowProgress } from "./flow-progress.js";
import type { WorkflowConfig } from "./workflow.js";

const FLUJO: WorkflowConfig = {
  stages: [
    { key: "planning", label: "Plan", icon: "📋", instruction: "…", executor: "claude" },
    { key: "implementing", label: "Impl", icon: "🤖", instruction: "…", executor: "codex" },
    { key: "tests", label: "Pruebas", icon: "✅", instruction: "…" },
    { key: "done", label: "Evidencia", icon: "✓", instruction: "…" },
  ],
};

function cicloTemporal(): string {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-"));
  writeFileSync(join(dir, "flow.json"), JSON.stringify(FLUJO));
  return dir;
}

/** Toca un centinela con un mtime concreto, como haría el agente al cerrar la etapa. */
function centinela(dir: string, key: string, at: number): void {
  writeFileSync(join(dir, key), "");
  utimesSync(join(dir, key), at / 1000, at / 1000);
}

test("readFlowProgress: cumplidas por centinela, en curso la primera sin él", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "planning", 1_700_000_000_000);
    centinela(dir, "implementing", 1_700_000_600_000);

    const flujo = readFlowProgress(dir)!;
    assert.deepEqual(flujo.stages.map((s) => s.status), ["done", "done", "current", "pending"]);
    assert.equal(flujo.done, 2);
    assert.equal(flujo.total, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: la etapa cumplida lleva el mtime de su centinela", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "planning", 1_700_000_000_000);
    const flujo = readFlowProgress(dir)!;
    assert.equal(flujo.stages[0]!.at, 1_700_000_000_000);
    // La que está en curso empezó cuando terminó la anterior: ese es el reloj honesto.
    assert.equal(flujo.stages[1]!.at, 1_700_000_000_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: sin ningún centinela, la primera etapa es la que está en curso", () => {
  const dir = cicloTemporal();
  try {
    const flujo = readFlowProgress(dir)!;
    assert.deepEqual(flujo.stages.map((s) => s.status), ["current", "pending", "pending", "pending"]);
    assert.equal(flujo.done, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: con todas cumplidas no queda ninguna en curso", () => {
  const dir = cicloTemporal();
  try {
    for (const [i, k] of ["planning", "implementing", "tests", "done"].entries())
      centinela(dir, k, 1_700_000_000_000 + i * 60_000);

    const flujo = readFlowProgress(dir)!;
    assert.deepEqual(flujo.stages.map((s) => s.status), ["done", "done", "done", "done"]);
    assert.equal(flujo.done, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: una verificación fallida marca la etapa en curso, no la tumba entera", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "planning", 1_700_000_000_000);
    centinela(dir, "implementing", 1_700_000_600_000);
    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({ attempts: 2, status: "failed" }));

    const flujo = readFlowProgress(dir)!;
    assert.equal(flujo.stages[2]!.status, "failed");
    assert.equal(flujo.stages[2]!.attempts, 2);
    assert.equal(flujo.stages[3]!.status, "pending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: una etapa saltada se queda gris, no se pinta como cumplida", () => {
  // El agente toca los centinelas en orden, pero puede saltarse uno. Pintarlo verde afirmaría
  // que corrió; dejarlo gris encima de una verde se ve raro y es la verdad.
  const dir = cicloTemporal();
  try {
    centinela(dir, "planning", 1_700_000_000_000);
    centinela(dir, "tests", 1_700_000_600_000); // implementing nunca dejó constancia

    const flujo = readFlowProgress(dir)!;
    assert.deepEqual(flujo.stages.map((s) => s.status), ["done", "pending", "done", "current"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: el subdirectorio evidence/ no se confunde con un centinela", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-"));
  try {
    writeFileSync(join(dir, "flow.json"), JSON.stringify({
      stages: [{ key: "evidence", label: "Evidencia", instruction: "…" }],
    }));
    mkdirSync(join(dir, "evidence"));
    assert.equal(readFlowProgress(dir)!.stages[0]!.status, "current");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: sin flow.json no hay flujo que enseñar", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-"));
  try {
    assert.equal(readFlowProgress(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: un ciclo inexistente no lanza", () => {
  assert.equal(readFlowProgress(join(tmpdir(), "no-existe-jamas-flow-progress")), null);
});

test("readFlowProgress: toma el nombre del workflow del registro de lanzamiento", () => {
  const dir = cicloTemporal();
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ workflowName: "Claude plan → Codex impl" }));
    assert.equal(readFlowProgress(dir)!.workflow, "Claude plan → Codex impl");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Un cycle dir VACÍO existe de verdad: se vieron tres en la máquina del operador. Sólo puede
 * aparecer si el lanzamiento se cortó entre ensureCycleDir y writeFlow (session-launch.ts:179 y
 * 181). La sesión cuenta como gestionada porque el dir existe, pero Ronin no sabe qué corre, y
 * sin esta señal la UI le esconde «Adoptar» — la única acción que le escribiría un flujo.
 */
test("readCycleRecord: un ciclo vacío queda marcado como no registrado", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-"));
  try {
    const rec = readCycleRecord(dir);
    assert.equal(rec.flow, null);
    assert.equal(rec.unrecorded, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCycleRecord: una terminal normal NO está sin registrar, sólo no tiene flujo", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-"));
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ mode: "terminal" }));
    const rec = readCycleRecord(dir);
    assert.equal(rec.flow, null);
    assert.equal(rec.unrecorded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCycleRecord: una sesión con flujo trae su avance y no está sin registrar", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "planning", 1_700_000_000_000);
    const rec = readCycleRecord(dir);
    assert.equal(rec.flow?.done, 1);
    assert.equal(rec.unrecorded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCycleRecord: un ciclo inexistente no se anuncia como sin registrar", () => {
  // Sin dir la sesión ni siquiera es gestionada: ofrecer adoptarla sería ruido.
  const rec = readCycleRecord(join(tmpdir(), "no-existe-jamas-cycle-record"));
  assert.equal(rec.unrecorded, false);
});

test("T13 readFlowProgress: gate normal sin entregar pide atención en su etapa", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-normal-gate-"));
  try {
    writeFileSync(join(dir, "flow.json"), JSON.stringify({
      ...FLUJO,
      stages: FLUJO.stages.map((stage) => stage.key === "tests"
        ? { ...stage, verifyCmd: "tests-gate", maxRetries: 2 }
        : stage),
    }));
    // Es un gate normal (sin mergeGate) y el worker ya tocó su centinela: la etapa sale `done`,
    // pero el aviso fallido tiene que verse igual.
    centinela(dir, "planning", 1_700_000_000_000);
    centinela(dir, "implementing", 1_700_000_100_000);
    centinela(dir, "tests", 1_700_000_200_000);
    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({ attempts: 0, status: "passed", notify: "failed" }));
    const flujo = readFlowProgress(dir)!;
    assert.equal(flujo.stages[2]!.attention, "gate-sin-entregar");
    assert.equal(flujo.stages.filter((s) => s.attention).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: un veredicto entregado (notify sent) no pide atención", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "tests", 1_700_000_200_000);
    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({ attempts: 0, status: "passed", notify: "sent" }));
    assert.equal(readFlowProgress(dir)!.stages.some((s) => "attention" in s), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: un PASS manual expone el override y un PASS real no", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "tests", 1_700_000_200_000);
    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({
      attempts: 0,
      status: "passed",
      reason: "override manual",
      override: { by: "Ana", at: 1_700_000_300_000 },
    }));
    assert.deepEqual(readFlowProgress(dir)!.stages[2]!.override, {
      by: "Ana",
      at: 1_700_000_300_000,
    });

    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({ attempts: 0, status: "passed" }));
    assert.equal(readFlowProgress(dir)!.stages[2]!.override, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: gate-sin-entregar se apaga en cuanto el worker tocó un centinela posterior", () => {
  const dir = cicloTemporal();
  try {
    centinela(dir, "tests", 1_700_000_200_000);
    centinela(dir, "done", 1_700_000_300_000);
    writeFileSync(join(dir, "verify-tests.json"), JSON.stringify({ attempts: 0, status: "passed", notify: "failed" }));
    assert.equal(readFlowProgress(dir)!.stages.some((s) => "attention" in s), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Gate de merge: su estado se ve aunque el centinela de la etapa ya exista ----

const FLUJO_MERGE: WorkflowConfig = {
  stages: [
    { key: "implementing", label: "Impl", icon: "🤖", instruction: "…" },
    { key: "pre-merge", label: "Gate pre-merge", icon: "🛡", instruction: "…", verifyCmd: "unit-gate", maxRetries: 3, mergeGate: true },
    { key: "pr", label: "PR", icon: "⤵️", instruction: "…" },
  ],
  verifyAfter: [],
};

function cicloMerge(estado: object | null, sentinelas: string[] = ["implementing", "pre-merge"]): string {
  const dir = mkdtempSync(join(tmpdir(), "flow-progress-merge-"));
  writeFileSync(join(dir, "flow.json"), JSON.stringify(FLUJO_MERGE));
  sentinelas.forEach((k, i) => centinela(dir, k, 1_700_000_000_000 + i * 1000));
  if (estado) writeFileSync(join(dir, "verify-pre-merge.json"), JSON.stringify(estado));
  return dir;
}

test("readFlowProgress: gate de merge fallido con su centinela tocado sale failed, con intentos y razón", () => {
  const dir = cicloMerge({ attempts: 1, status: "failed", reason: "timeout", notify: "sent" });
  try {
    const etapa = readFlowProgress(dir)!.stages[1]!;
    assert.equal(etapa.status, "failed");
    assert.equal(etapa.attempts, 1);
    assert.equal(etapa.gate, "failed");
    assert.equal(etapa.reason, "timeout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readFlowProgress: gate de merge en cola o corriendo se dice aunque la etapa esté cumplida", () => {
  const enCola = cicloMerge({ attempts: 0, status: "pending", queued: true });
  const corriendo = cicloMerge({ attempts: 0, status: "pending", running: true, queued: false });
  try {
    const a = readFlowProgress(enCola)!.stages[1]!;
    assert.equal(a.gate, "queued");
    assert.equal(a.status, "done");
    const b = readFlowProgress(corriendo)!.stages[1]!;
    assert.equal(b.gate, "running");
  } finally {
    rmSync(enCola, { recursive: true, force: true });
    rmSync(corriendo, { recursive: true, force: true });
  }
});

test("readFlowProgress: gate de merge passed o sin estado no añade nada", () => {
  const passed = cicloMerge({ attempts: 0, status: "passed", notify: "sent" });
  const nada = cicloMerge(null);
  try {
    for (const dir of [passed, nada]) {
      const etapa = readFlowProgress(dir)!.stages[1]!;
      assert.equal(etapa.status, "done");
      assert.equal("gate" in etapa, false);
    }
  } finally {
    rmSync(passed, { recursive: true, force: true });
    rmSync(nada, { recursive: true, force: true });
  }
});

test("readFlowProgress: gate de merge con los intentos agotados pide atención gate-agotado", () => {
  const agotado = cicloMerge({ attempts: 3, status: "failed", notify: "sent" });
  const conIntentos = cicloMerge({ attempts: 2, status: "failed", notify: "sent" });
  try {
    assert.equal(readFlowProgress(agotado)!.stages[1]!.attention, "gate-agotado");
    assert.equal("attention" in readFlowProgress(conIntentos)!.stages[1]!, false);
  } finally {
    rmSync(agotado, { recursive: true, force: true });
    rmSync(conIntentos, { recursive: true, force: true });
  }
});
