import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createBuilderSupervisor, type BuilderSupervisorDeps } from "./supervisor.js";

class FakeChild extends EventEmitter {
  killed: string[] = [];
  kill(signal?: string) { this.killed.push(signal ?? "SIGTERM"); return true; }
}

function harness(over: Partial<BuilderSupervisorDeps> & { probes?: boolean[] } = {}) {
  const spawned: Array<{ cmd: string; args: string[]; opts: any; child: FakeChild }> = [];
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean }> = [];
  let clock = 0;
  const probes = over.probes ?? [];
  const deps: BuilderSupervisorDeps = {
    dir: "/b",
    probe: async () => (probes.length ? probes.shift()! : false),
    spawn: ((cmd: string, args: string[], opts: any) => {
      const child = new FakeChild();
      spawned.push({ cmd, args, opts, child });
      return child;
    }) as any,
    now: () => clock,
    setTimeout: ((fn: () => void, ms: number) => { const t = { ms, fn, cleared: false }; timers.push(t); return t; }) as any,
    clearTimeout: ((t: any) => { t.cleared = true; }) as any,
    existsDir: () => true,
    env: { PATH: "/login/path" },
    ...over,
  };
  delete (over as any).probes;
  return { sup: createBuilderSupervisor(deps), spawned, timers, advance: (ms: number) => { clock += ms; } };
}
const flush = () => new Promise((r) => setImmediate(r));

test("puerto ya respondiendo: running-external, sin spawn y stop no mata nada", async () => {
  const h = harness({ probe: async () => true });
  await h.sup.start();
  assert.equal(h.sup.status().state, "running-external");
  assert.equal(h.spawned.length, 0);
  h.sup.stop();
  assert.equal(h.sup.status().state, "stopped");
});

test("sin respuesta: arranca python3 server.py con cwd y PATH, y pasa a running-own", async () => {
  const h = harness({ probes: [false, true] });
  await h.sup.start();
  assert.equal(h.spawned.length, 1);
  assert.equal(h.spawned[0].cmd, "python3");
  assert.deepEqual(h.spawned[0].args, ["server.py"]);
  assert.equal(h.spawned[0].opts.cwd, "/b");
  assert.equal(h.spawned[0].opts.env.PATH, "/login/path");
  assert.equal(h.sup.status().state, "running-own");
});

test("si el hijo cae reinicia con backoff 1s, 2s, 4s… tope 60s y reinicia el backoff tras 60s arriba", async () => {
  const h = harness({ probe: async () => h.spawned.length > 0 });
  await h.sup.start();
  const delays: number[] = [];
  for (let i = 0; i < 8; i++) {
    h.spawned.at(-1)!.child.emit("exit", 1, null);
    const t = h.timers.at(-1)!;
    delays.push(t.ms);
    t.fn();
    await flush();
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  h.advance(60_000);
  h.spawned.at(-1)!.child.emit("exit", 1, null);
  assert.equal(h.timers.at(-1)!.ms, 1000);
});

test("python3 ausente (ENOENT) o carpeta ausente: failed con error y hint, sin bucle", async () => {
  const h = harness();
  void h.sup.start();
  await flush();
  const before = h.timers.length;
  h.spawned[0].child.emit("error", Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" }));
  const s = h.sup.status();
  assert.equal(s.state, "failed");
  assert.match(s.error ?? "", /python3/);
  assert.equal(s.hint, "Arráncalo a mano: cd /b && python3 server.py");
  assert.equal(h.timers.filter((t) => t.ms !== 15000).length, before - h.timers.filter((t) => t.ms === 15000).length);

  const m = harness({ existsDir: () => false });
  await m.sup.start();
  assert.equal(m.sup.status().state, "failed");
  assert.match(m.sup.status().error ?? "", /\/b/);
  assert.equal(m.spawned.length, 0);
  assert.equal(m.timers.filter((t) => t.ms !== 15000).length, 0);
});

test("stop mata sólo al hijo propio con SIGTERM y cancela reinicios pendientes", async () => {
  const h = harness({ probe: async () => h.spawned.length > 0 });
  await h.sup.start();
  h.sup.stop();
  assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);

  const g = harness({ probe: async () => g.spawned.length > 0 });
  await g.sup.start();
  g.spawned[0].child.emit("exit", 1, null);
  const t = g.timers.at(-1)!;
  g.sup.stop();
  assert.equal(t.cleared, true);
  t.fn();
  await flush();
  assert.equal(g.spawned.length, 1);
});

const health = (h: ReturnType<typeof harness>) => h.timers.filter((t) => t.ms === 15000 && !t.cleared).at(-1)!;

test("externo que deja de responder: lanza el propio y pasa a running-own", async () => {
  let external = true;
  const h = harness({ probe: async () => external || h.spawned.length > 0 });
  await h.sup.start();
  assert.equal(h.sup.status().state, "running-external");
  external = false;
  const t = health(h);
  t.fn();
  await flush(); await flush();
  assert.equal(h.spawned.length, 1);
  assert.equal(h.sup.status().state, "running-own");
});

test("propio colgado: failed 'no responde' y vuelve a running-own; sin segundo spawn", async () => {
  let answering = true;
  const h = harness({ probe: async () => answering && h.spawned.length > 0 });
  await h.sup.start();
  assert.equal(h.sup.status().state, "running-own");
  answering = false;
  health(h).fn(); await flush(); await flush();
  assert.equal(h.sup.status().state, "failed");
  assert.match(h.sup.status().error ?? "", /no responde/);
  health(h).fn(); await flush(); await flush();
  assert.equal(h.spawned.length, 1);
  answering = true;
  health(h).fn(); await flush(); await flush();
  assert.equal(h.sup.status().state, "running-own");
  assert.equal(h.spawned.length, 1);
});

test("fallo por carpeta ausente: reintenta no antes de 60 s", async () => {
  let exists = false;
  const h = harness({ existsDir: () => exists });
  await h.sup.start();
  exists = true;
  h.advance(30_000);
  health(h).fn(); await flush();
  assert.equal(h.sup.status().state, "failed");
  h.advance(30_000);
  void (async () => { health(h).fn(); })();
  await flush(); await flush();
  assert.equal(h.spawned.length, 1);
});

test("stop limpia la vigilancia y escala a SIGKILL a los 3 s si el hijo no salió", async () => {
  const h = harness({ probe: async () => h.spawned.length > 0 });
  await h.sup.start();
  const hb = health(h);
  h.sup.stop();
  assert.equal(hb.cleared, true);
  const kill = h.timers.at(-1)!;
  assert.equal(kill.ms, 3000);
  kill.fn();
  assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM", "SIGKILL"]);
});

test("stop no manda SIGKILL si el hijo ya salió", async () => {
  const h = harness({ probe: async () => h.spawned.length > 0 });
  await h.sup.start();
  h.sup.stop();
  h.spawned[0].child.emit("exit", 0, "SIGTERM");
  h.timers.at(-1)!.fn();
  assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);
});

test("spawn lanzado por la vigilancia que falla con ENOENT no se reintenta antes de 60 s", async () => {
  let external = true;
  const h = harness({ probe: async () => external });
  await h.sup.start();
  h.advance(100_000);
  external = false;
  health(h).fn(); await flush(); await flush();
  assert.equal(h.spawned.length, 1);
  h.spawned[0].child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  assert.equal(h.sup.status().state, "failed");
  h.timers.filter((t) => t.ms === 250 && !t.cleared).forEach((t) => { t.cleared = true; t.fn(); });
  await flush(); await flush();
  h.advance(30_000);
  health(h).fn(); await flush(); await flush();
  assert.equal(h.spawned.length, 1);
  h.advance(31_000);
  health(h).fn(); await flush(); await flush();
  assert.equal(h.spawned.length, 2);
});

test("stop devuelve una promesa que espera la salida del hijo propio (y resuelve ya si no hay hijo)", async () => {
  const ext = harness({ probe: async () => true });
  await ext.sup.start();
  await ext.sup.stop();
  assert.equal(ext.spawned.length, 0);

  const h = harness({ probe: async () => h.spawned.length > 0 });
  await h.sup.start();
  let done = false;
  const stopping = h.sup.stop().then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  h.spawned[0].child.emit("exit", 0, "SIGTERM");
  await stopping;
  assert.equal(done, true);
});
