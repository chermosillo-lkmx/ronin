import assert from "node:assert/strict";
import test from "node:test";
import { BuilderRequestError } from "../../api.js";
import { createContractPoller, loadContractSnapshot, type PollTimers } from "./useContractPolling.js";
import { contractFixture, moduleFixture, runningBuilder } from "./fixtures.js";

function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: PollTimers = {
    set: (fn) => { const id = next++; pending.set(id, fn); return id; },
    clear: (id) => { pending.delete(id as number); },
  };
  const fire = () => { const all = [...pending.values()]; pending.clear(); all.forEach((fn) => fn()); };
  return { timers, pending, fire };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("el poller carga al hacerse visible y vuelve a cargar cada intervalo", async () => {
  const { timers, pending, fire } = fakeTimers();
  let loads = 0;
  const results: number[] = [];
  const poller = createContractPoller({ load: async () => ++loads, onResult: (n) => results.push(n), intervalMs: 3000, timers });
  assert.equal(loads, 0);
  poller.setVisible(true);
  await tick();
  assert.deepEqual(results, [1]);
  assert.equal(pending.size, 1);
  fire();
  await tick();
  assert.deepEqual(results, [1, 2]);
  poller.stop();
});

test("polling stops when not visible", async () => {
  const { timers, pending, fire } = fakeTimers();
  let loads = 0;
  const poller = createContractPoller({ load: async () => ++loads, onResult: () => {}, intervalMs: 3000, timers });
  poller.setVisible(true);
  await tick();
  assert.equal(loads, 1);
  poller.setVisible(false);
  assert.equal(pending.size, 0);
  fire();
  await tick();
  assert.equal(loads, 1);
  // Al volver a ser visible carga de inmediato.
  poller.setVisible(true);
  await tick();
  assert.equal(loads, 2);
  poller.stop();
  assert.equal(pending.size, 0);
});

test("una carga que llega después de ocultarse no reprograma otra", async () => {
  const { timers, pending } = fakeTimers();
  let release: (n: number) => void = () => {};
  const poller = createContractPoller({ load: () => new Promise<number>((r) => { release = r; }), onResult: () => {}, intervalMs: 3000, timers });
  poller.setVisible(true);
  poller.setVisible(false);
  release(1);
  await tick();
  assert.equal(pending.size, 0);
  poller.stop();
});

test("loadContractSnapshot: con módulo pide el módulo al builder", async () => {
  const paths: string[] = [];
  const snapshot = await loadContractSnapshot("s1", {
    getSessionContract: async () => contractFixture(),
    builderGet: async <T,>(path: string) => { paths.push(path); return moduleFixture() as T; },
  });
  assert.deepEqual(paths, ["api/modules/lie_321"]);
  assert.equal(snapshot.module?.id, "lie_321");
  assert.equal(snapshot.error, null);
});

test("loadContractSnapshot: el builder caído deja el error y su pista, sin módulo", async () => {
  const snapshot = await loadContractSnapshot("s1", {
    getSessionContract: async () => contractFixture(),
    builderGet: async () => { throw new BuilderRequestError("el builder no responde", 502, "python3 server.py"); },
  });
  assert.equal(snapshot.module, null);
  assert.equal(snapshot.error, "el builder no responde");
  assert.equal(snapshot.hint, "python3 server.py");
});

test("loadContractSnapshot: builder `failed` no intenta leer el módulo", async () => {
  let asked = false;
  const snapshot = await loadContractSnapshot("s1", {
    getSessionContract: async () => contractFixture({ builder: { ...runningBuilder, state: "failed", error: "sin python3" } }),
    builderGet: async () => { asked = true; return null as never; },
  });
  assert.equal(asked, false);
  assert.equal(snapshot.module, null);
});

test("loadContractSnapshot: sin módulo (none/skip) no pide nada al builder", async () => {
  let asked = false;
  const snapshot = await loadContractSnapshot("s1", {
    getSessionContract: async () => contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna sin rutas" } as never),
    builderGet: async () => { asked = true; return null as never; },
  });
  assert.equal(asked, false);
  assert.equal(snapshot.contract?.kind, "skip");
});
