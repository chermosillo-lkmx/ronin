import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  cancelGate,
  gatesSnapshot,
  passGate,
  type GatePanelError,
} from "./gate-panel.js";
import type { DriverDeps, GateSlots, GateStage } from "./verify-driver.js";
import type { VerifyState } from "./stages.js";

const SHA = "a".repeat(40);
const STAGES: GateStage[] = [
  { key: "tests", label: "Pruebas", verifyCmd: "npm test" },
  { key: "pre-merge", label: "Gate", verifyCmd: "./scripts/unit-gate.sh", maxRetries: 3, mergeGate: true },
  { key: "done", label: "Fin" },
];

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const states = new Map<string, VerifyState>();
  const events: unknown[] = [];
  const killed: number[] = [];
  let heads = [{ repo: "api", sha: SHA, dirty: false }];
  let reached = "pre-merge";
  const deps: DriverDeps & Record<string, unknown> = {
    listSessions: async () => [],
    launchOf: (session: string) => session === "missing" ? null : ({ mode: "workflow", repo: "api", worktree: `/wt/${session}` }),
    flowFor: () => STAGES,
    cycleFor: (session: string) => session,
    detect: () => reached,
    provisionOf: () => null,
    readState: (cycle: string, stage: string) => states.get(`${cycle}:${stage}`) ?? null,
    writeState: (cycle: string, stage: string, state: VerifyState) => void states.set(`${cycle}:${stage}`, state),
    run: async () => ({ ok: true, code: 0, output: "" }),
    heads: async () => heads,
    cacheHit: async () => false,
    gateConfig: () => ({ timeoutMs: 1, env: {} }),
    notify: async () => true,
    recordEvent: (event: unknown) => void events.push(event),
    killProcessGroup: (pid: number) => void killed.push(pid),
  };
  const slots: GateSlots = {
    max: 2,
    maxLight: 3,
    inFlight: new Map(),
    lane: new Map(),
    runs: new Map(),
    marked: new Map(),
  };
  return {
    deps,
    slots,
    states,
    events,
    killed,
    setHeads: (value: typeof heads) => { heads = value; },
    setReached: (value: string) => { reached = value; },
  };
}

function code(error: unknown): string | undefined {
  return (error as GatePanelError)?.code;
}

test("gatesSnapshot: muestra corridas, cola ordenada y cupos por carril", () => {
  const f = fixture();
  f.slots.lane!.set("s1:pre-merge", "heavy");
  f.slots.lane!.set("otra:tests", "light");
  f.slots.runs!.set("s1:pre-merge", {
    session: "s1", stageKey: "pre-merge", cycle: "s1", cmd: "./scripts/unit-gate.sh",
    lane: "heavy", mergeGate: true, attempts: 1, maxRetries: 3, startedAt: 1_000, pid: 99,
  });
  f.slots.marked!.set("s3:tests", { cycle: "s3", stageKey: "tests" });
  f.slots.marked!.set("s2:tests", { cycle: "s2", stageKey: "tests" });
  f.states.set("s3:tests", { attempts: 0, status: "pending", queued: true, queuedAt: 900 });
  f.states.set("s2:tests", { attempts: 0, status: "pending", queued: true, queuedAt: 800 });

  assert.deepEqual(gatesSnapshot(f.deps as any, f.slots, 2_500), {
    running: [{
      session: "s1", stage: "pre-merge", lane: "heavy", cmd: "./scripts/unit-gate.sh",
      startedAt: 1_000, elapsedMs: 1_500, attempt: 2, maxRetries: 3, mergeGate: true,
    }],
    queue: [
      { session: "s2", stage: "tests", lane: "light", cmd: "npm test", queuedAt: 800, mergeGate: false },
      { session: "s3", stage: "tests", lane: "light", cmd: "npm test", queuedAt: 900, mergeGate: false },
    ],
    slots: {
      heavy: { max: 2, used: 1, free: 1 },
      light: { max: 3, used: 1, free: 2 },
    },
  });
});

test("cancelGate: una corrida con pid sólo marca stop y mata ese grupo registrado", async () => {
  const f = fixture();
  const run = {
    session: "s1", stageKey: "tests", cycle: "s1", cmd: "npm test", lane: "light" as const,
    mergeGate: false, attempts: 0, maxRetries: 2, startedAt: 1, pid: 321,
  };
  f.slots.runs!.set("s1:tests", run);
  await cancelGate(f.deps as any, f.slots, "s1", "tests", "Ana");
  assert.equal(run.stop, "cancel");
  assert.deepEqual(f.killed, [321]);
  assert.deepEqual(f.events, [{ type: "gate-cancel", key: "s1", title: "tests", repo: "api", source: "session", text: "Ana: cancelado por el usuario" }]);
});

test("cancelGate: una corrida sin pid no intenta matar nada", async () => {
  const f = fixture();
  f.slots.runs!.set("s1:tests", {
    session: "s1", stageKey: "tests", cycle: "s1", cmd: "npm test", lane: "light",
    mergeGate: false, attempts: 0, maxRetries: 2, startedAt: 1,
  });
  await assert.rejects(() => cancelGate(f.deps as any, f.slots, "s1", "tests", "Ana"), (error) => code(error) === "GATE_NOT_STARTED");
  assert.deepEqual(f.killed, []);
});

test("cancelGate: no cambia un override que ya está deteniendo la corrida", async () => {
  const f = fixture();
  f.slots.runs!.set("s1:tests", {
    session: "s1", stageKey: "tests", cycle: "s1", cmd: "npm test", lane: "light",
    mergeGate: false, attempts: 0, maxRetries: 2, startedAt: 1, pid: 321, stop: "override",
  });
  f.states.set("s1:tests", { attempts: 0, status: "passed", reason: "override manual", at: 10, override: { by: "Ana", at: 10 } });
  await assert.rejects(() => cancelGate(f.deps as any, f.slots, "s1", "tests", "Beto"), (error) => code(error) === "GATE_ACTION_IN_PROGRESS");
  assert.deepEqual(f.killed, []);
  assert.equal(f.slots.runs!.get("s1:tests")?.stop, "override");
});

test("cancelGate: un gate normal en cola queda pending cancelado y sale de marked", async () => {
  const f = fixture();
  f.states.set("s1:tests", { attempts: 1, status: "pending", queued: true, queuedAt: 10 });
  f.slots.marked!.set("s1:tests", { cycle: "s1", stageKey: "tests" });
  await cancelGate(f.deps as any, f.slots, "s1", "tests", "Ana");
  assert.deepEqual(f.states.get("s1:tests"), { attempts: 1, status: "pending", reason: "cancelado por el usuario" });
  assert.equal(f.slots.marked!.has("s1:tests"), false);
});

test("cancelGate: un gate de merge en cola queda failed sin shas y se avisa", async () => {
  const f = fixture();
  const notices: string[] = [];
  f.deps.notify = async (_session, text) => { notices.push(text); return true; };
  f.states.set("s1:pre-merge", { attempts: 1, status: "pending", queued: true, queuedAt: 10, shas: { api: SHA } });
  f.slots.marked!.set("s1:pre-merge", { cycle: "s1", stageKey: "pre-merge" });
  await cancelGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana", 50);
  await Promise.all([...(f.slots.entregas ?? [])]);
  assert.deepEqual(f.states.get("s1:pre-merge"), {
    attempts: 1, status: "failed", reason: "cancelado por el usuario", at: 50, notify: "sent",
  });
  assert.match(notices[0] ?? "", /cancelado por el usuario \(no gasta intento\)/);
});

test("cancelGate: un gate que no está activo responde GATE_NOT_ACTIVE", async () => {
  const f = fixture();
  await assert.rejects(() => cancelGate(f.deps as any, f.slots, "s1", "tests", "Ana"), (error) => code(error) === "GATE_NOT_ACTIVE");
});

test("passGate: override normal escribe metadata, detiene la corrida y registra evento", async () => {
  const f = fixture();
  const run = {
    session: "s1", stageKey: "tests", cycle: "s1", cmd: "npm test", lane: "light" as const,
    mergeGate: false, attempts: 1, maxRetries: 2, startedAt: 1, pid: 654,
  };
  f.slots.runs!.set("s1:tests", run);
  f.states.set("s1:tests", { attempts: 1, status: "pending", running: true });
  await passGate(f.deps as any, f.slots, "s1", "tests", "Ana", 100);
  assert.deepEqual(f.states.get("s1:tests"), {
    attempts: 1, status: "passed", reason: "override manual", at: 100, override: { by: "Ana", at: 100 },
  });
  assert.equal(run.stop, "override");
  assert.deepEqual(f.killed, [654]);
  assert.deepEqual(f.events, [{ type: "gate-pass", key: "s1", title: "tests", repo: "api", source: "session", text: "Ana: override manual" }]);
});

test("passGate: avisa el override a las métricas con endedAt = override.at", async () => {
  const f = fixture();
  const outcomes: any[] = [];
  f.deps.onGateOutcome = (e: unknown) => void outcomes.push(e);
  f.states.set("s1:tests", { attempts: 2, status: "failed" });
  await passGate(f.deps as any, f.slots, "s1", "tests", "Ana", 100);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0], {
    session: "s1", stage: "tests", status: "passed", attempts: 2, ran: false, endedAt: 100,
    reason: "override manual", override: { by: "Ana", at: 100 },
  });
});

test("passGate: un registrador de métricas que lanza no rompe el override", async () => {
  const f = fixture();
  f.deps.onGateOutcome = () => { throw new Error("boom"); };
  f.states.set("s1:tests", { attempts: 2, status: "failed" });
  await passGate(f.deps as any, f.slots, "s1", "tests", "Ana", 100);
  assert.equal(f.states.get("s1:tests")?.status, "passed");
  assert.equal(f.events.length, 1);
});

test("passGate: pre-merge guarda los SHAs del HEAD limpio y avisa", async () => {
  const f = fixture();
  const notices: string[] = [];
  f.deps.notify = async (_session, text) => { notices.push(text); return true; };
  await passGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana", 100);
  await Promise.all([...(f.slots.entregas ?? [])]);
  assert.deepEqual(f.states.get("s1:pre-merge"), {
    attempts: 0,
    status: "passed",
    reason: "override manual",
    at: 100,
    override: { by: "Ana", at: 100 },
    shas: { api: SHA },
    notify: "sent",
  });
  assert.equal(notices[0], "UNIT-GATE: PASS (override manual por Ana) — continúa con done");
});

test("passGate: una cancelación concurrente no adelanta el override de un gate en cola", async () => {
  const f = fixture();
  const heads = deferred<Array<{ repo: string; sha: string; dirty: boolean }>>();
  const entered = deferred<void>();
  f.deps.heads = async () => { entered.resolve(); return heads.promise; };
  f.states.set("s1:pre-merge", { attempts: 0, status: "pending", queued: true, queuedAt: 10 });
  f.slots.marked!.set("s1:pre-merge", { cycle: "s1", stageKey: "pre-merge" });

  const passing = passGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana", 100);
  await entered.promise;
  await assert.rejects(
    () => cancelGate(f.deps as any, f.slots, "s1", "pre-merge", "Beto", 101),
    (error) => code(error) === "GATE_ACTION_IN_PROGRESS",
  );
  heads.resolve([{ repo: "api", sha: SHA, dirty: false }]);
  await passing;
  assert.equal(f.states.get("s1:pre-merge")?.status, "passed");
  assert.equal(f.states.get("s1:pre-merge")?.reason, "override manual");
});

test("passGate: pre-merge rechaza árbol sucio o HEADs ilegibles", async () => {
  const f = fixture();
  f.setHeads([{ repo: "api", sha: SHA, dirty: true }]);
  await assert.rejects(() => passGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana"), (error) => code(error) === "GATE_DIRTY_TREE");
  f.setHeads([]);
  await assert.rejects(() => passGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana"), (error) => code(error) === "GATE_HEADS_UNREADABLE");
});

test("passGate: rechaza PASS existente, etapa no alcanzada y etapa sin gate", async () => {
  const f = fixture();
  f.states.set("s1:tests", { attempts: 0, status: "passed" });
  await assert.rejects(() => passGate(f.deps as any, f.slots, "s1", "tests", "Ana"), (error) => code(error) === "GATE_ALREADY_PASSED");
  f.states.delete("s1:tests");
  f.setReached("tests");
  await assert.rejects(() => passGate(f.deps as any, f.slots, "s1", "pre-merge", "Ana"), (error) => code(error) === "GATE_NOT_FOUND");
  await assert.rejects(() => passGate(f.deps as any, f.slots, "s1", "done", "Ana"), (error) => code(error) === "GATE_NOT_FOUND");
});
