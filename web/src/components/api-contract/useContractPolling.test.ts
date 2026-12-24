import assert from "node:assert/strict";
import test from "node:test";
import { BuilderRequestError } from "../../api.js";
import { createContractPoller, loadContractSnapshot, mergeSnapshot, type PollTimers } from "./useContractPolling.js";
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

test("refresh() durante una carga en vuelo no se pierde: hace UNA carga más al terminar", async () => {
  const { timers } = fakeTimers();
  const releases: Array<(n: number) => void> = [];
  let loads = 0;
  const poller = createContractPoller({ load: () => { loads++; return new Promise<number>((r) => { releases.push(r); }); }, onResult: () => {}, intervalMs: 3000, timers });
  poller.setVisible(true);
  assert.equal(loads, 1);
  void poller.refresh();
  void poller.refresh();
  assert.equal(loads, 1);
  releases[0]!(1);
  await tick();
  assert.equal(loads, 2);
  releases[1]!(2);
  await tick();
  assert.equal(loads, 2);
  poller.stop();
});

test("mergeSnapshot: un poll fallido conserva el contrato y el módulo buenos de la sesión", () => {
  const good = { session: "s1", contract: contractFixture(), module: moduleFixture(), error: null };
  const failedModule = { session: "s1", contract: contractFixture(), module: null, error: "el builder no responde", hint: "python3 server.py" };
  const merged = mergeSnapshot(good, failedModule);
  assert.equal(merged.module, good.module);
  assert.equal(merged.error, "el builder no responde");
  assert.equal(merged.hint, "python3 server.py");
  const failedContract = { session: "s1", contract: null, module: null, error: "No se pudo leer el contrato de la sesión" };
  const kept = mergeSnapshot(good, failedContract);
  assert.equal(kept.contract, good.contract);
  assert.equal(kept.module, good.module);
  // Un poll bueno reemplaza todo y limpia el error.
  assert.deepEqual(mergeSnapshot(kept, good), good);
  // Otra sesión u otro módulo no heredan nada.
  assert.equal(mergeSnapshot({ ...good, session: "s2" }, failedModule).module, null);
  assert.equal(mergeSnapshot(good, { ...failedModule, contract: contractFixture({ module: "otro" } as never) }).module, null);
});
