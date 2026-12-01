import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runVerify, verifyOutcome, verifyRunDecision } from "./verify.js";
import * as verifyModule from "./verify.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("killProcessGroup: envía SIGTERM y remata con SIGKILL si el grupo sigue vivo", async () => {
  const killProcessGroup = (verifyModule as typeof verifyModule & {
    killProcessGroup?: (pid: number, graceMs?: number, members?: () => Set<string>) => void;
  }).killProcessGroup;
  assert.equal(typeof killProcessGroup, "function");

  const originalKill = process.kill;
  const signals: Array<[number, NodeJS.Signals | 0]> = [];
  process.kill = ((pid: number, signal: NodeJS.Signals | 0) => {
    signals.push([pid, signal]);
    return true;
  }) as typeof process.kill;
  try {
    killProcessGroup!(321, 5, () => new Set(["321:inicio"]));
    assert.deepEqual(signals, [[-321, "SIGTERM"]]);
    await delay(20);
    assert.deepEqual(signals, [[-321, "SIGTERM"], [-321, 0], [-321, "SIGKILL"]]);
  } finally {
    process.kill = originalKill;
  }
});

test("killProcessGroup: no remata un PGID reciclado durante la gracia", async () => {
  const killProcessGroup = (verifyModule as typeof verifyModule & {
    killProcessGroup?: (pid: number, graceMs?: number, members?: () => Set<string>) => void;
  }).killProcessGroup;
  assert.equal(typeof killProcessGroup, "function");

  const originalKill = process.kill;
  const signals: Array<[number, NodeJS.Signals | 0]> = [];
  let reads = 0;
  process.kill = ((pid: number, signal: NodeJS.Signals | 0) => {
    signals.push([pid, signal]);
    return true;
  }) as typeof process.kill;
  try {
    killProcessGroup!(321, 5, () => new Set([reads++ === 0 ? "321:original" : "321:reciclado"]));
    await delay(20);
    assert.deepEqual(signals, [[-321, "SIGTERM"]]);
  } finally {
    process.kill = originalKill;
  }
});

test("killProcessGroup: no toca un grupo que ya no conserva la propiedad capturada en onSpawn", async () => {
  const killProcessGroup = (verifyModule as typeof verifyModule & {
    killProcessGroup?: (
      pid: number,
      graceMs?: number,
      members?: () => Set<string>,
      ownedAtSpawn?: Set<string>,
    ) => void;
  }).killProcessGroup;
  assert.equal(typeof killProcessGroup, "function");

  const originalKill = process.kill;
  const signals: Array<[number, NodeJS.Signals | 0]> = [];
  process.kill = ((pid: number, signal: NodeJS.Signals | 0) => {
    signals.push([pid, signal]);
    return true;
  }) as typeof process.kill;
  try {
    killProcessGroup!(321, 5, () => new Set(["321:reciclado"]), new Set(["321:propio"]));
    await delay(20);
    assert.deepEqual(signals, []);
  } finally {
    process.kill = originalKill;
  }
});

test("verifyRunDecision: paces retries by the worker's busy/idle cycle (survives restart)", () => {
  // first attempt (no state): idle → run
  assert.equal(verifyRunDecision(false, 0, false), "run");
  // busy first time → skip (never verify mid-work)
  assert.equal(verifyRunDecision(true, 0, false), "skip");
  // after a fail, restart drops in-memory arming → idle+attempts>0+unarmed → SKIP (no double-run)
  assert.equal(verifyRunDecision(false, 1, false), "skip");
  // worker goes busy (fixing) → ARM the retry
  assert.equal(verifyRunDecision(true, 1, false), "arm");
  // worker idle again + armed → run the retry once
  assert.equal(verifyRunDecision(false, 1, true), "run");
});

test("verifyOutcome: pass → passed (advance)", () => {
  assert.deepEqual(verifyOutcome(true, 0, 2), { attempts: 0, status: "passed" });
});

test("verifyOutcome: fail with retries left → pending (retry)", () => {
  assert.deepEqual(verifyOutcome(false, 0, 2), { attempts: 1, status: "pending" });
});

test("verifyOutcome: fail exhausting the limit → failed (held, no false-green)", () => {
  assert.deepEqual(verifyOutcome(false, 1, 2), { attempts: 2, status: "failed" });
});

test("verifyOutcome: maxRetries=0 → first fail is terminal", () => {
  assert.deepEqual(verifyOutcome(false, 0, 0), { attempts: 1, status: "failed" });
});

test("runVerify: exit 0 → ok", async () => {
  const r = await runVerify("exit 0", process.cwd());
  assert.equal(r.ok, true);
  assert.equal(r.code, 0);
});

test("runVerify: env se mezcla con process.env (no lo reemplaza)", async () => {
  const r = await runVerify('printf "%s|%s" "$RONIN_TEST_VAR" "${PATH:+conpath}"', process.cwd(), 5000, { RONIN_TEST_VAR: "hola" });
  assert.equal(r.ok, true);
  assert.equal(r.output, "hola|conpath");
});

test("runVerify: non-zero exit → not ok, code captured", async () => {
  const r = await runVerify("exit 3", process.cwd());
  assert.equal(r.ok, false);
  assert.equal(r.code, 3);
});

test("runVerify: captures stdout + stderr in output", async () => {
  const r = await runVerify("echo out; echo err 1>&2; exit 1", process.cwd());
  assert.equal(r.ok, false);
  assert.match(r.output, /out/);
  assert.match(r.output, /err/);
});

test("runVerify: timeout → not ok (default-deny), kills the process group", async () => {
  const start = Date.now();
  const r = await runVerify("sleep 5", process.cwd(), 250);
  assert.equal(r.ok, false); // never a false-green on timeout
  assert.ok(Date.now() - start < 3000); // returned promptly, didn't wait the full 5s
});

test("runVerify: a missing cwd → not ok (default-deny), never throws", async () => {
  const r = await runVerify("echo hi", "/nonexistent/dir/xyz");
  assert.equal(r.ok, false);
});

test("runVerify: timeout kills the whole process GROUP — a backgrounded grandchild dies too (D2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cowork-gc-"));
  const marker = join(dir, "grandchild-ran");
  try {
    // A backgrounded grandchild that would touch the marker after 2s. If only the shell were
    // killed, the detached grandchild survives and the marker appears; group-kill prevents it.
    await runVerify(`(sleep 2 && touch ${marker}) & wait`, dir, 300);
    await delay(2500); // wait past when the grandchild would have fired
    assert.equal(existsSync(marker), false); // grandchild was killed with the group
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runVerify: un timeout con salida larga conserva la marca [timeout] al final y lo dice en timedOut", async () => {
  const r = await runVerify("yes ruido | head -c 20000; sleep 5", process.cwd(), 400);
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.match(r.output, /\[timeout\]$/);
  assert.ok(r.output.length < 8200);
});

test("runVerify: timeout envía SIGTERM y espera el teardown del hijo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cowork-term-"));
  const marker = join(dir, "teardown");
  try {
    // El trap del shell queda listo sin depender del arranque de otro runtime bajo carga.
    const r = await runVerify(`trap 'touch ${JSON.stringify(marker)}; exit 0' TERM; while :; do sleep 1; done`, dir, 300, {}, 300);
    assert.equal(r.timedOut, true);
    assert.equal(existsSync(marker), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runVerify: hijo que ignora SIGTERM muere por SIGKILL tras la gracia", async () => {
  const start = Date.now();
  const r = await runVerify("trap '' TERM; while :; do sleep 1; done", process.cwd(), 300, {}, 300);
  const elapsed = Date.now() - start;
  assert.equal(r.timedOut, true);
  assert.ok(elapsed >= 550, `terminó antes de la gracia: ${elapsed} ms`);
  assert.ok(elapsed < 5000, `duró demasiado: ${elapsed} ms`);
});

test("runVerify: si el líder sale durante la gracia, el SIGKILL igual alcanza a los nietos que ignoran SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cowork-nieto-"));
  const pidFile = join(dir, "nieto.pid");
  try {
    const r = await runVerify(
      `(trap '' TERM; exec sleep 30) >/dev/null 2>&1 </dev/null & echo $! > ${JSON.stringify(pidFile)}; trap 'exit 0' TERM; while :; do sleep 0.1; done`,
      dir, 300, {}, 300,
    );
    assert.equal(r.timedOut, true);
    const nieto = Number(readFileSync(pidFile, "utf8").trim());
    await delay(700);
    let vivo = true;
    try { process.kill(nieto, 0); } catch { vivo = false; }
    if (vivo) process.kill(nieto, "SIGKILL");
    assert.equal(vivo, false, "el nieto sobrevivió al plazo de gracia");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
