import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { DEFAULT_GATE_RETRIES, selectGate, startVerifyDriver, tickOnce, verdictMessage, type DriverDeps, type GateReport, type GateSlots, type GateStage } from "./verify-driver.js";
import * as verifyDriver from "./verify-driver.js";
import { readVerifyState, writeVerifyState, type VerifyState } from "./stages.js";

const STAGES: GateStage[] = [
  { key: "planning", label: "Plan" },
  { key: "implementing", label: "Impl" },
  { key: "tests", label: "Pruebas", verifyCmd: "correr-pruebas", maxRetries: 2, heavy: true },
  { key: "curl", label: "Curl" },
  { key: "done", label: "Evidencia" },
];

const sinEstado = () => null;

/** Los desenlaces del gate de merge llevan `at` (reloj real): se comprueba que exista y se quita. */
function sinAt<T extends { at?: number } | undefined>(state: T): Omit<NonNullable<T>, "at"> {
  assert.equal(typeof state?.at, "number");
  const { at: _at, ...resto } = state as NonNullable<T>;
  return resto;
}
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

test("selectGate: sin etapa alcanzada no hay nada que ejecutar", () => {
  assert.equal(selectGate(STAGES, null, sinEstado), null);
});

test("selectGate: una etapa anterior al gate no lo dispara", () => {
  assert.equal(selectGate(STAGES, "implementing", sinEstado), null);
});

test("selectGate: al alcanzar la etapa con verifyCmd, ése es el gate", () => {
  const gate = selectGate(STAGES, "tests", sinEstado);
  assert.deepEqual(gate, { key: "tests", cmd: "correr-pruebas", maxRetries: 2, attempts: 0, mergeGate: false, heavy: true });
});

test("selectGate: el gate sigue vigente aunque el worker se haya adelantado", () => {
  // El worker es autónomo: puede tocar `curl` sin esperar a nadie. El gate de `tests`
  // no se cancela por eso — se sigue debiendo.
  assert.equal(selectGate(STAGES, "curl", sinEstado)?.key, "tests");
});

test("selectGate: un gate resuelto (passed o failed) ya no se vuelve a correr", () => {
  const passed = (): VerifyState => ({ attempts: 0, status: "passed" });
  const failed = (): VerifyState => ({ attempts: 2, status: "failed" });
  assert.equal(selectGate(STAGES, "curl", passed), null);
  assert.equal(selectGate(STAGES, "curl", failed), null);
});

test("selectGate: pendiente conserva los intentos ya gastados", () => {
  const pending = (): VerifyState => ({ attempts: 1, status: "pending" });
  assert.equal(selectGate(STAGES, "tests", pending)?.attempts, 1);
});

test("selectGate: con varios gates pendientes gana el más temprano del flujo", () => {
  const dos: GateStage[] = [
    { key: "tests", label: "Pruebas", verifyCmd: "a" },
    { key: "curl", label: "Curl", verifyCmd: "b" },
  ];
  assert.equal(selectGate(dos, "curl", sinEstado)?.cmd, "a");
});

test("selectGate: sin maxRetries declarado usa el default del driver", () => {
  const sinRetries: GateStage[] = [{ key: "tests", label: "Pruebas", verifyCmd: "a" }];
  assert.equal(selectGate(sinRetries, "tests", sinEstado)?.maxRetries, DEFAULT_GATE_RETRIES);
});

test("isHeavyStage: heavy explícito gana y, sin bandera, sólo unit-gate.sh es pesado", () => {
  assert.equal(typeof (verifyDriver as any).isHeavyStage, "function");
  const isHeavyStage = (verifyDriver as any).isHeavyStage as (stage: GateStage) => boolean;
  assert.equal(isHeavyStage({ key: "a", label: "A", verifyCmd: "i18n-gate.sh", heavy: true } as GateStage), true);
  assert.equal(isHeavyStage({ key: "b", label: "B", verifyCmd: "/repo/scripts/unit-gate.sh --all", heavy: false } as GateStage), false);
  assert.equal(isHeavyStage({ key: "c", label: "C", verifyCmd: "env X=1 ./scripts/unit-gate.sh" } as GateStage), false);
  assert.equal(isHeavyStage({ key: "d", label: "D", verifyCmd: "./scripts/unit-gate.sh --all" }), true);
  assert.equal(isHeavyStage({ key: "e", label: "E", verifyCmd: "bash scripts/i18n-gate.sh" }), false);
});

// ---- tickOnce: el bucle en sí ----

/**
 * Las pruebas de veredicto: un tick con cupo de sobra que espera a que terminen sus corridas y
 * devuelve los informes. Las marcas de lanzamiento (`running: true`) no son veredicto — se filtran
 * aquí y las cubren las pruebas de concurrencia.
 */
async function tick(d: DriverDeps, armed: Map<string, boolean>): Promise<GateReport[]> {
  const informes: GateReport[] = [];
  const slots: GateSlots = { max: 99, inFlight: new Map() };
  const sinMarcas: DriverDeps = { ...d, writeState: (c, k, state) => { if (state.running !== true) d.writeState(c, k, state); } };
  await tickOnce(sinMarcas, armed, slots, (r) => void informes.push(r));
  await Promise.all([...slots.inFlight.values()]);
  return informes;
}

function deps(over: Partial<DriverDeps> & { cycle: string }): DriverDeps {
  const escrito: VerifyState[] = [];
  return {
    listSessions: async () => [{ name: "cowork-x", busy: false }],
    launchOf: () => ({ mode: "workflow", repo: "api", worktree: "/wt" }),
    flowFor: () => STAGES,
    cycleFor: () => over.cycle,
    detect: () => "tests",
    readState: () => null,
    writeState: (_c, _k, state) => void escrito.push(state),
    run: async () => ({ ok: true, code: 0, output: "verde" }),
    provisionOf: () => null,
    heads: async () => [{ repo: "api", sha: SHA_A, dirty: false }],
    cacheHit: async () => false,
    gateConfig: () => ({ timeoutMs: 45 * 60_000, env: { UNIT_GATE_REPORTS_DIR: "reports/ronin-gate" } }),
    ...over,
  };
}

test("tickOnce: corre el gate en el WORKTREE de la sesión, no en la raíz del repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const vistos: { cmd: string; cwd: string }[] = [];
    const d = deps({ cycle: dir, run: async (cmd, cwd) => { vistos.push({ cmd, cwd }); return { ok: true, code: 0, output: "" }; } });
    const informes = await tick(d, new Map());

    assert.deepEqual(vistos, [{ cmd: "correr-pruebas", cwd: "/wt" }]);
    assert.deepEqual(informes.map((i) => [i.session, i.stageKey, i.status]), [["cowork-x", "tests", "passed"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A4: tickOnce pide el flow congelado usando sesión y repo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-flow-"));
  try {
    const llamadas: Array<[string, string]> = [];
    const d = deps({
      cycle: dir,
      flowFor: ((session: string, repo: string) => {
        llamadas.push([session, repo]);
        return session === "cowork-x" ? STAGES : [];
      }) as DriverDeps["flowFor"],
    });
    const informes = await tick(d, new Map());

    assert.deepEqual(llamadas, [["cowork-x", "api"]]);
    assert.deepEqual(informes.map((informe) => informe.stageKey), ["tests"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: nunca corre mientras el worker está ocupado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const d = deps({ cycle: dir, listSessions: async () => [{ name: "cowork-x", busy: true }], run: async () => { corridas++; return { ok: true, code: 0, output: "" }; } });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: un fallo con reintentos disponibles deja el gate pendiente, no fallido", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const guardado: VerifyState[] = [];
    const d = deps({
      cycle: dir,
      run: async () => ({ ok: false, code: 1, output: "177 fallos" }),
      writeState: (_c, _k, state) => void guardado.push(state),
    });
    const [informe] = await tick(d, new Map());

    assert.equal(informe.status, "pending");
    assert.equal(informe.output, "177 fallos");
    assert.deepEqual(guardado, [{ attempts: 1, status: "pending" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: agotados los reintentos el gate queda failed y no se vuelve a intentar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const guardado: VerifyState[] = [];
    const d = deps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "pending" }),
      run: async () => ({ ok: false, code: 1, output: "sigue rojo" }),
      writeState: (_c, _k, state) => void guardado.push(state),
    });
    const armado = new Map([["cowork-x:tests", true]]);
    const [informe] = await tick(d, armado);

    assert.equal(informe.status, "failed");
    assert.deepEqual(guardado, [{ attempts: 2, status: "failed" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: un reintento espera a estar armado — un reinicio no quema los intentos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const d = deps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "pending" }),
      run: async () => { corridas++; return { ok: true, code: 0, output: "" }; },
    });
    assert.deepEqual(await tick(d, new Map()), []); // ocioso, con intentos, sin armar → se salta
    assert.equal(corridas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: el worker ocupado ARMA el reintento para cuando vuelva a quedar ocioso", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const armado = new Map<string, boolean>();
    const d = deps({
      cycle: dir,
      listSessions: async () => [{ name: "cowork-x", busy: true }],
      readState: () => ({ attempts: 1, status: "pending" }),
    });
    await tick(d, armado);
    assert.equal(armado.get("cowork-x:tests"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: ignora terminales normales y sesiones sin lanzamiento gestionado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const terminal = deps({ cycle: dir, launchOf: () => ({ mode: "terminal", repo: "api" }), run: async () => { corridas++; return { ok: true, code: 0, output: "" }; } });
    assert.deepEqual(await tick(terminal, new Map()), []);

    const ajena = deps({ cycle: dir, launchOf: () => null, run: async () => { corridas++; return { ok: true, code: 0, output: "" }; } });
    assert.deepEqual(await tick(ajena, new Map()), []);
    assert.equal(corridas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: una sesión de workflow sin worktree no corre nada (no hay qué probar)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const d = deps({ cycle: dir, launchOf: () => ({ mode: "workflow", repo: "api" }), run: async () => { corridas++; return { ok: true, code: 0, output: "" }; } });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: un fallo del propio driver no tumba el resto de las sesiones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const d = deps({
      cycle: dir,
      listSessions: async () => [{ name: "rota", busy: false }, { name: "cowork-x", busy: false }],
      launchOf: (session) => {
        if (session === "rota") throw new Error("launch.json ilegible");
        return { mode: "workflow", repo: "api", worktree: "/wt" };
      },
    });
    const informes = await tick(d, new Map());
    assert.deepEqual(informes.map((i) => i.session), ["cowork-x"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


/**
 * Provisión del entorno: mientras se instala, el worktree no tiene con qué correr las pruebas.
 * Y si la instalación falló, el gate NO debe inventar un rojo — un entorno roto es un problema de
 * setup, no un veredicto sobre el código.
 */
test("tickOnce: no corre el gate mientras el entorno se está provisionando", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const d = deps({
      cycle: dir,
      provisionOf: () => ({ status: "running", startedAt: 1 }),
      run: async () => { corridas++; return { ok: true, code: 0, output: "" }; },
    });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: con la provisión fallida se salta el gate y no se le toca el estado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corridas = 0;
    const escrito: unknown[] = [];
    const d = deps({
      cycle: dir,
      provisionOf: () => ({ status: "failed", startedAt: 1, finishedAt: 2, output: "pip falló" }),
      run: async () => { corridas++; return { ok: false, code: 1, output: "" }; },
      writeState: (_c, _k, state) => void escrito.push(state),
    });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas, 0);
    assert.deepEqual(escrito, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: con la provisión lista el gate corre normal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const d = deps({ cycle: dir, provisionOf: () => ({ status: "ok", startedAt: 1, finishedAt: 2 }) });
    const informes = await tick(d, new Map());
    assert.deepEqual(informes.map((i) => i.status), ["passed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- mergeGate: árbol limpio, caché por SHA, re-arme por commit nuevo ----

const MERGE: GateStage[] = [
  { key: "implementing", label: "Impl" },
  { key: "pre-merge", label: "Gate pre-merge", verifyCmd: "unit-gate", maxRetries: 3, mergeGate: true, heavy: true },
  { key: "pr", label: "PR" },
];
const limpio = (sha: string) => [{ repo: "api", sha, dirty: false }];

function mergeDeps(over: Partial<DriverDeps> & { cycle: string }): { d: DriverDeps; escrito: VerifyState[]; corridas: { cmd: string; cwd: string; opts: unknown }[] } {
  const escrito: VerifyState[] = [];
  const corridas: { cmd: string; cwd: string; opts: unknown }[] = [];
  const d = deps({
    flowFor: () => MERGE,
    detect: () => "pre-merge",
    writeState: (_c, _k, state) => void escrito.push(state),
    run: async (cmd, cwd, opts) => { corridas.push({ cmd, cwd, opts }); return { ok: true, code: 0, output: "verde" }; },
    heads: async () => limpio(SHA_A),
    ...over,
  });
  return { d, escrito, corridas };
}

test("selectGate: mergeGate failed se re-arma cuando cambia el SHA", () => {
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => limpio(SHA_B))?.key, "pre-merge");
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => limpio(SHA_B))?.mergeGate, true);
});

test("selectGate: mergeGate failed con el mismo SHA no vuelve a correr", () => {
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => limpio(SHA_A)), null);
});

test("selectGate: mergeGate failed sin headsFor conserva el comportamiento de antes (se salta)", () => {
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", failed), null);
});

test("selectGate: mergeGate failed por árbol sucio (sin shas) se re-arma en cuanto el árbol está limpio", () => {
  const sucio = (): VerifyState => ({ attempts: 0, status: "failed", reason: "hay cambios sin commitear" });
  assert.equal(selectGate(MERGE, "pre-merge", sucio, () => limpio(SHA_A))?.key, "pre-merge");
  // Con el árbol todavía sucio no se re-arma: no hay nada nuevo que probar.
  assert.equal(selectGate(MERGE, "pre-merge", sucio, () => [{ repo: "api", sha: SHA_A, dirty: true }]), null);
});

test("selectGate: mergeGate failed no se re-arma si los HEADs no se pueden leer", () => {
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => null), null);
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => []), null);
});

test("selectGate: mergeGate con los reintentos agotados (commits distintos) queda failed aunque cambie el SHA", () => {
  const agotado = (): VerifyState => ({ attempts: 3, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", agotado, () => limpio(SHA_B)), null);
});

test("selectGate: mergeGate passed se vuelve a considerar con un commit nuevo (la caché decide si corre)", () => {
  const passed = (): VerifyState => ({ attempts: 0, status: "passed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", passed, () => limpio(SHA_A)), null);
  assert.equal(selectGate(MERGE, "pre-merge", passed, () => limpio(SHA_B))?.key, "pre-merge");
  assert.equal(selectGate(MERGE, "pre-merge", passed, () => [{ repo: "api", sha: SHA_B, dirty: true }]), null);
  assert.equal(selectGate(MERGE, "pre-merge", passed), null);
});

test("selectGate: un gate sin mergeGate failed no se re-arma aunque cambie el SHA", () => {
  const failed = (): VerifyState => ({ attempts: 2, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(STAGES, "curl", failed, () => limpio(SHA_B)), null);
});

test("tickOnce: mergeGate con árbol sucio: failed con reason y sin llamar a run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let cache = 0;
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }],
      readState: () => ({ attempts: 1, status: "pending" }),
      cacheHit: async () => { cache++; return true; },
    });
    const informes = await tick(d, new Map());
    assert.equal(corridas.length, 0);
    assert.equal(cache, 0);
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "hay cambios sin commitear", attempts: 1 }]);
    assert.deepEqual(informes.map((i) => i.status), ["failed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate sucio con SHAs de un PASS cacheado sigue siendo failed, nunca passed", async () => {
  // cacheHit ignora `dirty`: el driver tiene que mirar la suciedad ANTES de consultar la caché.
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }],
      readState: () => null,
      cacheHit: async () => true,
    });
    await tick(d, new Map());
    assert.equal(corridas.length, 0);
    assert.equal(escrito.length, 1);
    assert.equal(escrito[0].status, "failed");
    assert.equal(escrito[0].reason, "hay cambios sin commitear");
    assert.equal(escrito[0].shas, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate con cacheHit: passed sin llamar a run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const previo: VerifyState = { attempts: 0, status: "passed", shas: { api: SHA_A } };
    const vistos: unknown[][] = [];
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      heads: async () => limpio(SHA_B),
      readState: () => previo,
      cacheHit: async (...args) => { vistos.push(args); return true; },
    });
    const informes = await tick(d, new Map());
    assert.equal(corridas.length, 0);
    assert.deepEqual(vistos, [[previo, limpio(SHA_B), "/wt", ["e2e_dev/"]]]);
    assert.equal(escrito.length, 1);
    const { at, ...resto } = escrito[0];
    assert.equal(typeof at, "number");
    assert.deepEqual(resto, { attempts: 0, status: "passed", shas: { api: SHA_B }, durationMs: 0, reason: "caché" });
    assert.deepEqual(informes.map((i) => i.status), ["passed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main-health: inicia medición de cada merge-base canónica deduplicada antes de run sin esperarla", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const eventos: string[] = [];
    const nunca = new Promise<never>(() => undefined);
    const heads = [
      { repo: "api", sha: SHA_A, dirty: false },
      { repo: "data", sha: SHA_B, dirty: false },
      { repo: "api", sha: SHA_C, dirty: false },
    ];
    const { d } = mergeDeps({
      cycle: dir,
      heads: async () => heads,
      mainMergeBase: async (worktree, head) => {
        eventos.push(`base:${worktree}:${head.repo}:${head.sha}`);
        return head.repo === "data"
          ? { repo: "ant-liebre-data", sha: SHA_D }
          : { repo: "ant-liebre-api", sha: SHA_C };
      },
      ensureMainMeasured: (repo, sha) => {
        eventos.push(`ensure:${repo}:${sha}`);
        return nunca;
      },
      run: async () => {
        eventos.push("run");
        return { ok: true, code: 0, output: "verde" };
      },
    });

    await tick(d, new Map());

    assert.deepEqual(eventos, [
      `base:/wt:api:${SHA_A}`,
      `ensure:ant-liebre-api:${SHA_C}`,
      `base:/wt:data:${SHA_B}`,
      `ensure:ant-liebre-data:${SHA_D}`,
      `base:/wt:api:${SHA_C}`,
      "run",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main-health: fallos, null, base no canónica y rechazo tardío no impiden el merge gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let rejectLate!: (error: Error) => void;
    const late = new Promise<void>((_resolve, reject) => { rejectLate = reject; });
    const errores: unknown[] = [];
    const ensures: string[] = [];
    let runs = 0;
    const heads = [
      { repo: "throw-base", sha: SHA_A, dirty: false },
      { repo: "null-base", sha: SHA_B, dirty: false },
      { repo: "invalid-base", sha: SHA_C, dirty: false },
      { repo: "unsafe-repo", sha: "1".repeat(40), dirty: false },
      { repo: "throw-ensure", sha: SHA_D, dirty: false },
      { repo: "late-ensure", sha: "e".repeat(40), dirty: false },
    ];
    const { d } = mergeDeps({
      cycle: dir,
      heads: async () => heads,
      mainMergeBase: async (_worktree, head) => {
        if (head.repo === "throw-base") throw new Error("merge-base roto");
        if (head.repo === "null-base") return null;
        if (head.repo === "invalid-base") return { repo: "repo", sha: "ABCDEF" };
        if (head.repo === "unsafe-repo") return { repo: "a..b", sha: "f".repeat(40) };
        return { repo: head.repo, sha: "f".repeat(40) };
      },
      ensureMainMeasured: (repo, sha) => {
        ensures.push(`${repo}:${sha}`);
        if (repo === "throw-ensure") throw new Error("ensure roto");
        return late;
      },
      logError: (error) => { errores.push(error); },
      run: async () => { runs += 1; return { ok: true, code: 0, output: "verde" }; },
    });

    await tick(d, new Map());
    assert.equal(runs, 1);
    assert.deepEqual(ensures, [
      `throw-ensure:${"f".repeat(40)}`,
      `late-ensure:${"f".repeat(40)}`,
    ]);
    assert.equal(errores.length, 2, "merge-base y ensure síncrono se registran best-effort");

    rejectLate(new Error("ensure tardío"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(errores.length, 3, "el rechazo tardío tiene catch terminal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main-health: no consulta merge-base en gate normal, busy, dirty, cache hit ni HEADs vacíos/inválidos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let bases = 0;
    let ensures = 0;
    const hooks = {
      mainMergeBase: async () => { bases += 1; return { repo: "api", sha: SHA_C }; },
      ensureMainMeasured: () => { ensures += 1; },
    };
    await tick(deps({ cycle: dir, ...hooks }), new Map());
    await tick(mergeDeps({
      cycle: dir,
      ...hooks,
      listSessions: async () => [{ name: "cowork-x", busy: true }],
    }).d, new Map());
    await tick(mergeDeps({
      cycle: dir,
      ...hooks,
      heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }],
    }).d, new Map());
    await tick(mergeDeps({ cycle: dir, ...hooks, cacheHit: async () => true }).d, new Map());
    await tick(mergeDeps({ cycle: dir, ...hooks, heads: async () => [] }).d, new Map());
    await tick(mergeDeps({
      cycle: dir,
      ...hooks,
      heads: async () => [{ repo: "api", sha: "ABC123", dirty: false }],
    }).d, new Map());

    assert.equal(bases, 0);
    assert.equal(ensures, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate: PASS se guarda con los SHAs leídos ANTES de correr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const llamadas: string[] = [];
    const { d, escrito } = mergeDeps({
      cycle: dir,
      heads: async () => { llamadas.push("heads"); return limpio(SHA_A); },
      run: async () => { llamadas.push("run"); return { ok: true, code: 0, output: "verde" }; },
    });
    await tick(d, new Map());
    assert.equal(llamadas[0], "heads"); // la foto de HEADs se toma antes de correr
    assert.equal(escrito.length, 1);
    assert.equal(escrito[0].status, "passed");
    assert.deepEqual(escrito[0].shas, { api: SHA_A });
    assert.equal(typeof escrito[0].durationMs, "number");
    assert.equal(typeof escrito[0].at, "number");
    assert.equal(escrito[0].reason, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate: un commit durante la corrida no deja passed (ni con los SHAs viejos ni con los nuevos)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let commiteado = false;
    const { d, escrito } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "pending" }),
      heads: async () => (commiteado ? limpio(SHA_B) : limpio(SHA_A)),
      run: async () => { commiteado = true; return { ok: true, code: 0, output: "verde" }; },
    });
    await tick(d, new Map());
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "el árbol cambió durante la corrida", attempts: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate: árbol limpio antes y sucio después de un PASS → no passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corrio = false;
    const { d, escrito } = mergeDeps({
      cycle: dir,
      heads: async () => (corrio ? [{ repo: "api", sha: SHA_A, dirty: true }] : limpio(SHA_A)),
      run: async () => { corrio = true; return { ok: true, code: 0, output: "verde" }; },
    });
    await tick(d, new Map());
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "el árbol cambió durante la corrida", attempts: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate: HEADs ilegibles después de un PASS → no passed", async () => {
  for (const despues of [null, []]) {
    const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
    try {
      let corrio = false;
      const { d, escrito } = mergeDeps({
        cycle: dir,
        heads: async () => (corrio ? despues : limpio(SHA_A)),
        run: async () => { corrio = true; return { ok: true, code: 0, output: "verde" }; },
      });
      await tick(d, new Map());
      assert.equal(escrito.length, 1);
      assert.equal(escrito[0].status, "failed");
      assert.equal(escrito[0].shas, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("tickOnce: mergeGate un FAIL también re-lee los HEADs; si no cambiaron, gasta el intento con sus SHAs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let lecturas = 0;
    const { d, escrito } = mergeDeps({
      cycle: dir,
      heads: async () => { lecturas++; return limpio(SHA_A); },
      run: async () => ({ ok: false, code: 1, output: "rojo" }),
    });
    await tick(d, new Map());
    assert.equal(lecturas, 2);
    assert.equal(escrito[0].status, "failed");
    assert.equal(escrito[0].attempts, 1);
    assert.deepEqual(escrito[0].shas, { api: SHA_A });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate heads null → failed con reason, sin gastar intento, sin run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const errores: unknown[] = [];
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "pending" }),
      heads: async () => null,
      logError: (e) => void errores.push(e),
    });
    const informes = await tick(d, new Map());
    assert.equal(corridas.length, 0);
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "no se pudieron leer los HEADs del worktree", attempts: 1 }]);
    assert.deepEqual(informes.map((i) => i.status), ["failed"]);
    assert.equal(errores.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate heads vacío → failed con reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({ cycle: dir, heads: async () => [], logError: () => {} });
    await tick(d, new Map());
    assert.equal(corridas.length, 0);
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "no encontré repos con tests en el worktree", attempts: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate HEADs ilegibles no repite logError ni reescribe en ticks sucesivos; legibles después → se re-arma y corre", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const errores: unknown[] = [];
    let estado: VerifyState | null = null;
    let heads: Awaited<ReturnType<DriverDeps["heads"]>> = null;
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      heads: async () => heads,
      readState: () => estado,
      writeState: (_c, _k, state) => { estado = state; escrito.push(state); },
      logError: (e) => void errores.push(e),
    });
    await tick(d, new Map());
    await tick(d, new Map());
    await tick(d, new Map());
    assert.equal(errores.length, 1);
    assert.equal(escrito.length, 1);
    assert.equal(corridas.length, 0);

    heads = limpio(SHA_A);
    await tick(d, new Map());
    assert.equal(corridas.length, 1);
    assert.equal(escrito.length, 2);
    assert.equal(escrito[1].status, "passed");
    assert.deepEqual(escrito[1].shas, { api: SHA_A });
    assert.equal(errores.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: con el worker en una etapa anterior al gate de merge no se leen HEADs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let lecturas = 0;
    const { d, corridas } = mergeDeps({ cycle: dir, detect: () => "implementing", heads: async () => { lecturas++; return limpio(SHA_A); } });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(lecturas, 0);
    assert.equal(corridas.length, 0);
    // Sin etapa alcanzada tampoco.
    const { d: d2 } = mergeDeps({ cycle: dir, detect: () => null, heads: async () => { lecturas++; return limpio(SHA_A); } });
    await tick(d2, new Map());
    assert.equal(lecturas, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate passed en A → commit B limpio no-e2e → corre → FAIL: failed, attempts+1, shas B", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "passed", shas: { api: SHA_A } }),
      heads: async () => limpio(SHA_B),
      cacheHit: async () => false, // el diff A→B toca código de producto
      run: async (cmd, cwd, opts) => { corridas.push({ cmd, cwd, opts }); return { ok: false, code: 1, output: "rojo" }; },
    });
    await tick(d, new Map());
    assert.equal(corridas.length, 1);
    assert.equal(escrito.length, 1);
    assert.equal(escrito[0].status, "failed");
    assert.equal(escrito[0].attempts, 2);
    assert.deepEqual(escrito[0].shas, { api: SHA_B });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate FAIL queda failed con sus SHAs y gasta un intento (maxRetries cuenta commits)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito } = mergeDeps({ cycle: dir, run: async () => ({ ok: false, code: 1, output: "rojo" }) });
    await tick(d, new Map());
    assert.equal(escrito.length, 1);
    assert.equal(escrito[0].status, "failed");
    assert.equal(escrito[0].attempts, 1);
    assert.deepEqual(escrito[0].shas, { api: SHA_A });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate failed con el mismo SHA no vuelve a correr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 1, status: "failed", shas: { api: SHA_A } }),
    });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas.length, 0);
    assert.deepEqual(escrito, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate failed se re-arma cuando cambia el SHA (sin esperar al armado en memoria)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({
      cycle: dir,
      heads: async () => limpio(SHA_B),
      readState: () => ({ attempts: 1, status: "failed", shas: { api: SHA_A } }),
    });
    await tick(d, new Map());
    assert.equal(corridas.length, 1);
    assert.equal(escrito[0].status, "passed");
    assert.equal(escrito[0].attempts, 1);
    assert.deepEqual(escrito[0].shas, { api: SHA_B });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: mergeGate nunca corre con el worker ocupado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const { d, escrito, corridas } = mergeDeps({ cycle: dir, listSessions: async () => [{ name: "cowork-x", busy: true }] });
    assert.deepEqual(await tick(d, new Map()), []);
    assert.equal(corridas.length, 0);
    assert.deepEqual(escrito, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: run recibe timeoutMs del repo o, si falta, el global, y env con UNIT_GATE_REPORTS_DIR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    const repos: string[] = [];
    const config = { timeoutMs: 90 * 60_000, env: { UNIT_GATE_REPORTS_DIR: "reports/ronin-gate", UNIT_GATE_XDIST: "4" } };
    // Merge gate y gate normal: los dos toman el timeout y el entorno de gateConfig(repo).
    for (const stages of [MERGE, STAGES]) {
      const { d, corridas } = mergeDeps({
        cycle: dir,
        flowFor: () => stages,
        detect: () => (stages === MERGE ? "pre-merge" : "tests"),
        gateConfig: (repo) => { repos.push(repo); return config; },
      });
      await tick(d, new Map());
      // Los ganchos de pid (onSpawn/onExit) son de métricas; el timeout y el entorno no cambian.
      assert.deepEqual(corridas.map((c) => { const { onSpawn: _s, onExit: _e, ...rest } = c.opts as Record<string, unknown>; return rest; }), [config]);
    }
    assert.deepEqual(repos, ["api", "api"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tickOnce: un gate sin mergeGate no lee HEADs ni consulta la caché", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let git = 0;
    const d = deps({
      cycle: dir,
      heads: async () => { git++; return limpio(SHA_A); },
      cacheHit: async () => { git++; return true; },
    });
    const informes = await tick(d, new Map());
    assert.equal(git, 0);
    assert.deepEqual(informes.map((i) => i.status), ["passed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- concurrencia: un cupo global de corridas y una cola visible ----

function diferido<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

type Resultado = Awaited<ReturnType<DriverDeps["run"]>>;

/**
 * Varias sesiones de workflow sin disco: el estado vive en un Map por `ciclo:etapa` (el ciclo es el
 * nombre de la sesión) y cada corrida queda colgada en un diferido hasta que la prueba la suelta.
 */
function flota(over: Partial<DriverDeps> & { sesiones: string[] }) {
  const estados = new Map<string, VerifyState>();
  const escrituras: Array<[string, VerifyState]> = [];
  const corridas = new Map<string, ReturnType<typeof diferido<Resultado>>>();
  const lanzadas: string[] = [];
  const informes: GateReport[] = [];
  let sesiones = over.sesiones;
  const d = deps({
    cycle: "",
    listSessions: async () => sesiones.map((name) => ({ name, busy: false })),
    launchOf: (s) => ({ mode: "workflow", repo: "api", worktree: `/wt/${s}` }),
    cycleFor: (s) => s,
    readState: (c, k) => estados.get(`${c}:${k}`) ?? null,
    writeState: (c, k, state) => { estados.set(`${c}:${k}`, state); escrituras.push([c, state]); },
    run: (_cmd, cwd) => {
      const s = cwd.replace("/wt/", "");
      lanzadas.push(s);
      const x = diferido<Resultado>();
      corridas.set(s, x);
      return x.promise;
    },
    ...over,
  });
  const slots: GateSlots = { max: 2, inFlight: new Map() };
  return {
    d,
    slots,
    estados,
    escrituras,
    corridas,
    lanzadas,
    informes,
    estado: (s: string, k = "tests") => estados.get(`${s}:${k}`),
    setSesiones: (xs: string[]) => { sesiones = xs; },
    tick: (armed = new Map<string, boolean>()) => tickOnce(d, armed, slots, (r) => void informes.push(r)),
    /** Suelta la corrida de `s` y espera a que su desenlace quede escrito. */
    terminar: async (s: string, ok = true, k = "tests") => {
      const enVuelo = slots.inFlight.get(`${s}:${k}`);
      corridas.get(s)!.resolve({ ok, code: ok ? 0 : 1, output: ok ? "verde" : "rojo" });
      await enVuelo;
    },
  };
}

test("panel: una corrida en vuelo expone sus datos y pid, y desaparece al terminar", async () => {
  const resultado = diferido<Resultado>();
  const f = flota({
    sesiones: ["s1"],
    run: (_cmd, _cwd, opts) => {
      opts.onSpawn?.(4321);
      return resultado.promise;
    },
  });

  await f.tick();
  const corrida = (f.slots as any).runs?.get("s1:tests");
  assert.equal(typeof corrida?.startedAt, "number");
  assert.deepEqual({ ...corrida, startedAt: 0 }, {
    session: "s1",
    stageKey: "tests",
    cycle: "s1",
    cmd: "correr-pruebas",
    lane: "heavy",
    mergeGate: false,
    attempts: 0,
    maxRetries: 2,
    startedAt: 0,
    pid: 4321,
  });

  resultado.resolve({ ok: true, code: 0, output: "verde" });
  await f.slots.inFlight.get("s1:tests");
  assert.equal((f.slots as any).runs?.has("s1:tests"), false);
});

test("panel: queuedAt se escribe al entrar a la cola y se conserva en ticks siguientes", async () => {
  let ahora = 100;
  const f = flota({ sesiones: ["s1", "s2", "s3"], now: () => ahora });
  await f.tick();
  assert.equal((f.estado("s3") as any)?.queuedAt, 100);

  ahora = 200;
  const escrituras = f.escrituras.length;
  await f.tick();
  assert.equal((f.estado("s3") as any)?.queuedAt, 100);
  assert.equal(f.escrituras.length, escrituras);
});

test("panel: una cola heredada sin queuedAt recibe fecha al verla el driver", async () => {
  const f = flota({ sesiones: ["s1", "s2", "s3"], now: () => 250 });
  f.estados.set("s3:tests", { attempts: 0, status: "pending", queued: true });
  await f.tick();
  assert.equal(f.estado("s3")?.queuedAt, 250);
});

test("panel: un override durante cacheHit impide que el tick lance una foto obsoleta", async () => {
  const cache = diferido<boolean>();
  const entered = diferido<void>();
  const f = flota({
    sesiones: ["m1"],
    flowFor: () => MERGE,
    detect: () => "pre-merge",
    heads: async () => limpio(SHA_A),
    cacheHit: async () => { entered.resolve(); return cache.promise; },
  });
  const ticking = f.tick();
  await entered.promise;
  const override: VerifyState = { attempts: 0, status: "passed", reason: "override manual", at: 50, override: { by: "Ana", at: 50 }, shas: { api: SHA_A } };
  f.estados.set("m1:pre-merge", override);
  cache.resolve(false);
  await ticking;
  assert.deepEqual(f.lanzadas, []);
  assert.deepEqual(f.estado("m1", "pre-merge"), override);
});

test("panel: un override durante cacheHit positivo tampoco se pisa con el PASS de caché", async () => {
  const cache = diferido<boolean>();
  const entered = diferido<void>();
  const f = flota({
    sesiones: ["m1"],
    flowFor: () => MERGE,
    detect: () => "pre-merge",
    heads: async () => limpio(SHA_A),
    cacheHit: async () => { entered.resolve(); return cache.promise; },
  });
  const ticking = f.tick();
  await entered.promise;
  const override: VerifyState = { attempts: 0, status: "passed", reason: "override manual", at: 50, override: { by: "Ana", at: 50 }, shas: { api: SHA_A } };
  f.estados.set("m1:pre-merge", override);
  cache.resolve(true);
  await ticking;
  assert.deepEqual(f.lanzadas, []);
  assert.deepEqual(f.estado("m1", "pre-merge"), override);
});

test("panel: si un override precede a onSpawn, mata sólo el pid que onSpawn entregue", async () => {
  const result = diferido<Resultado>();
  const killed: number[] = [];
  let spawn: ((pid: number) => void) | undefined;
  const f = flota({
    sesiones: ["s1"],
    run: (_cmd, _cwd, opts) => { spawn = opts.onSpawn; return result.promise; },
    killProcessGroup: (pid: number) => void killed.push(pid),
  } as Parameters<typeof flota>[0]);
  await f.tick();
  const run = f.slots.runs!.get("s1:tests")!;
  run.stop = "override";
  spawn?.(777);
  assert.deepEqual(killed, [777]);
  result.resolve({ ok: false, code: 143, output: "terminado" });
  await f.slots.inFlight.get("s1:tests");
});

test("panel: un callback de métricas que falla no impide matar un spawn tardío", async () => {
  const result = diferido<Resultado>();
  const killed: number[] = [];
  let spawn: ((pid: number) => void) | undefined;
  const f = flota({
    sesiones: ["s1"],
    run: (_cmd, _cwd, opts) => { spawn = opts.onSpawn; return result.promise; },
    onGateSpawn: () => { throw new Error("métricas caídas"); },
    killProcessGroup: (pid: number) => void killed.push(pid),
  } as Parameters<typeof flota>[0]);
  await f.tick();
  f.slots.runs!.get("s1:tests")!.stop = "override";
  spawn?.(778);
  assert.deepEqual(killed, [778]);
  result.resolve({ ok: false, code: 143, output: "terminado" });
  await f.slots.inFlight.get("s1:tests");
});

test("panel: cancelar una corrida normal no gasta intento y avisa al worker", async () => {
  const resultado = diferido<Resultado>();
  const avisos: string[] = [];
  const f = flota({
    sesiones: ["s1"],
    run: () => resultado.promise,
    notify: async (_session, text) => { avisos.push(text); return true; },
  });
  await f.tick();
  (f.slots as any).runs.get("s1:tests").stop = "cancel";
  resultado.resolve({ ok: true, code: 0, output: "verde que ya no cuenta" });
  await f.slots.inFlight.get("s1:tests");

  assert.deepEqual(f.estado("s1"), {
    attempts: 0,
    status: "pending",
    reason: "cancelado por el usuario",
  });
  await f.tick();
  await Promise.all([...(f.slots.entregas ?? [])]);
  assert.deepEqual(avisos, [
    "TESTS-GATE: FAIL — cancelado por el usuario (no gasta intento) — fallo de infraestructura, no de tu código; termina tu turno para re-correr — salida en s1/verify-tests.log",
  ]);
});

test("panel: cancelar una corrida de merge queda failed sin shas, no gasta intento y avisa", async () => {
  const resultado = diferido<Resultado>();
  const avisos: string[] = [];
  const f = flota({
    sesiones: ["m1"],
    flowFor: () => MERGE,
    detect: () => "pre-merge",
    heads: async () => limpio(SHA_A),
    run: () => resultado.promise,
    notify: async (_session, text) => { avisos.push(text); return true; },
  });
  await f.tick();
  (f.slots as any).runs.get("m1:pre-merge").stop = "cancel";
  resultado.resolve({ ok: true, code: 0, output: "verde que ya no cuenta" });
  await f.slots.inFlight.get("m1:pre-merge");
  await Promise.all([...(f.slots.entregas ?? [])]);

  assert.deepEqual(sinAt(f.estado("m1", "pre-merge")), {
    attempts: 0,
    status: "failed",
    reason: "cancelado por el usuario",
    notify: "sent",
  });
  assert.equal((f.estado("m1", "pre-merge") as any)?.shas, undefined);
  assert.match(avisos[0] ?? "", /cancelado por el usuario \(no gasta intento\)/);
});

test("panel: una corrida marcada override no pisa el passed escrito por el operador", async () => {
  const resultado = diferido<Resultado>();
  const f = flota({ sesiones: ["s1"], run: () => resultado.promise });
  await f.tick();
  const override = {
    attempts: 0,
    status: "passed" as const,
    reason: "override manual",
    at: 50,
    override: { by: "Ana", at: 50 },
  };
  f.estados.set("s1:tests", override as VerifyState);
  (f.slots as any).runs.get("s1:tests").stop = "override";
  resultado.resolve({ ok: false, code: 1, output: "rojo tardío" });
  await f.slots.inFlight.get("s1:tests");
  assert.deepEqual(f.estado("s1"), override);
});

test("panel: mensajes de override distinguen gate normal y pre-merge", () => {
  assert.equal(typeof (verifyDriver as any).avisarAlWorker, "function");
  const state = {
    attempts: 0,
    status: "passed",
    reason: "override manual",
    override: { by: "Ana", at: 10 },
  } as VerifyState;
  assert.equal(
    (verifyDriver as any).normalGateMessage("tests", state, "/ciclo", "curl", 2),
    "TESTS-GATE: PASS (override manual) — continúa con curl",
  );
  assert.equal(
    verdictMessage("pre-merge", state, "/ciclo", "pr"),
    "UNIT-GATE: PASS (override manual por Ana) — continúa con pr",
  );
});

test("carril: un gate ligero arranca aunque el carril pesado esté lleno", async () => {
  const pesado: GateStage[] = [{ key: "tests", label: "Unit", verifyCmd: "./scripts/unit-gate.sh" }];
  const ligero: GateStage[] = [{ key: "tests", label: "i18n", verifyCmd: "./scripts/i18n-gate.sh" }];
  const f = flota({ sesiones: ["heavy", "light"], flowFor: (s) => s === "heavy" ? pesado : ligero });
  f.slots.max = 1;
  Object.assign(f.slots, { maxLight: 1, lane: new Map() });
  await f.tick();
  assert.deepEqual(f.lanzadas, ["heavy", "light"]);
  assert.deepEqual([...(f.slots as any).lane.values()], ["heavy", "light"]);
});

test("carril: max=1 encola el segundo pesado", async () => {
  const pesado: GateStage[] = [{ key: "tests", label: "Unit", verifyCmd: "unit-gate.sh" }];
  const f = flota({ sesiones: ["h1", "h2"], flowFor: () => pesado });
  f.slots.max = 1;
  Object.assign(f.slots, { maxLight: 4, lane: new Map() });
  await f.tick();
  assert.deepEqual(f.lanzadas, ["h1"]);
  assert.equal(f.estado("h2")?.queued, true);
});

test("carril: maxLight=1 encola el segundo ligero", async () => {
  const ligero: GateStage[] = [{ key: "tests", label: "i18n", verifyCmd: "i18n-gate.sh" }];
  const f = flota({ sesiones: ["l1", "l2"], flowFor: () => ligero });
  f.slots.max = 2;
  Object.assign(f.slots, { maxLight: 1, lane: new Map() });
  await f.tick();
  assert.deepEqual(f.lanzadas, ["l1"]);
  assert.equal(f.estado("l2")?.queued, true);
});

test("concurrencia: con max 2 y 3 sesiones listas, corren 2 y la tercera queda queued", async () => {
  const f = flota({ sesiones: ["s1", "s2", "s3"] });
  await f.tick(); // no espera a las corridas: vuelve con dos colgadas
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
  assert.deepEqual([...f.slots.inFlight.keys()], ["s1:tests", "s2:tests"]);
  assert.deepEqual(f.estado("s1"), { attempts: 0, status: "pending", running: true, queued: false });
  assert.deepEqual(f.estado("s2"), { attempts: 0, status: "pending", running: true, queued: false });
  assert.deepEqual({ ...f.estado("s3"), queuedAt: 0 }, { attempts: 0, status: "pending", queued: true, queuedAt: 0 });
  assert.deepEqual(f.informes, []);

  // Otro tick con los cupos llenos: nada nuevo corre y la cola no se reescribe.
  const antes = f.escrituras.length;
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
  assert.equal(f.escrituras.length, antes);
});

test("concurrencia: al terminar una, el siguiente tick lanza la encolada", async () => {
  const f = flota({ sesiones: ["s1", "s2", "s3"] });
  await f.tick();
  await f.terminar("s1");

  // El desenlace limpia `running` y se informa una vez, con la misma forma de siempre.
  assert.deepEqual(f.estado("s1"), { attempts: 0, status: "passed" });
  assert.deepEqual(f.informes, [{ session: "s1", stageKey: "tests", status: "passed", attempts: 0, output: "verde" }]);
  assert.equal(f.slots.inFlight.has("s1:tests"), false);

  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s2", "s3"]);
  assert.deepEqual(f.estado("s3"), { attempts: 0, status: "pending", running: true, queued: false });
});

test("concurrencia: una sesión ya en vuelo no se lanza dos veces", async () => {
  const f = flota({ sesiones: ["s1"] });
  await f.tick();
  const antes = f.escrituras.length;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.equal(f.escrituras.length, antes); // en vuelo: ni se relanza ni se reescribe
  assert.deepEqual(f.estado("s1"), { attempts: 0, status: "pending", running: true, queued: false });
});

test("concurrencia: el desenlace se calcula contra el estado del lanzamiento, no contra uno más nuevo", async () => {
  const f = flota({ sesiones: ["s1"] });
  await f.tick();
  // Algo reescribe el estado a media corrida: el desenlace no lo vuelve a leer ni cuenta doble.
  f.estados.set("s1:tests", { attempts: 5, status: "pending", running: true });
  await f.terminar("s1", false);
  assert.deepEqual(f.estado("s1"), { attempts: 1, status: "pending" });
  assert.deepEqual(f.informes.map((i) => [i.status, i.attempts]), [["pending", 1]]);
});

test("concurrencia: sesión que desaparece del inventario sale de la cola sin consumir cupo", async () => {
  const f = flota({ sesiones: ["s1", "s2", "s3"] });
  await f.tick();
  assert.equal(f.estado("s3")?.queued, true);

  f.setSesiones(["s1", "s2"]);
  await f.tick();
  assert.notEqual(f.estado("s3")?.queued, true); // ya no está en la cola
  assert.equal(f.estado("s3")?.running, undefined);

  // Con un cupo libre no se lanza a la desaparecida.
  await f.terminar("s1");
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
  assert.equal(f.slots.inFlight.size, 1);
});

test("concurrencia: una sesión que deja de ser de workflow también sale de la cola", async () => {
  let terminal = false;
  const f = flota({
    sesiones: ["s1", "s2"],
    launchOf: (s) => (s === "s2" && terminal ? { mode: "terminal", repo: "api" } : { mode: "workflow", repo: "api", worktree: `/wt/${s}` }),
  });
  f.slots.max = 1;
  await f.tick();
  assert.equal(f.estado("s2")?.queued, true);
  terminal = true;
  await f.tick();
  assert.notEqual(f.estado("s2")?.queued, true);
});

test("concurrencia: una corrida huérfana (running sin proceso) se vuelve a encolar sin gastar intento", async () => {
  // Ronin se reinició a media corrida: en disco quedó `running: true` y nadie la tiene en vuelo.
  // Aunque sea un reintento (attempts 1) no espera al armado: la corrida ya estaba autorizada.
  const f = flota({ sesiones: ["s1", "s2"] });
  f.estados.set("s1:tests", { attempts: 1, status: "pending", running: true, queued: false });
  f.estados.set("s2:tests", { attempts: 1, status: "pending", running: true, queued: false });
  f.slots.max = 1;
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.deepEqual(f.estado("s1"), { attempts: 1, status: "pending", running: true, queued: false });
  // Sin cupo, la otra huérfana queda en la cola (no "corriendo" sin proceso).
  assert.deepEqual({ ...f.estado("s2"), queuedAt: 0 }, { attempts: 1, status: "pending", queued: true, queuedAt: 0 });

  await f.terminar("s1", false);
  assert.deepEqual(f.estado("s1"), { attempts: 2, status: "failed" }); // un solo intento gastado
});

test("concurrencia: una huérfana que ya no puede correr (worker ocupado) pierde la marca running", async () => {
  const f = flota({ sesiones: ["s1"], listSessions: async () => [{ name: "s1", busy: true }] });
  f.estados.set("s1:tests", { attempts: 0, status: "pending", running: true });
  await f.tick();
  assert.deepEqual(f.lanzadas, []);
  assert.deepEqual(f.estado("s1"), { attempts: 0, status: "pending" });
});

test("concurrencia: caché y árbol sucio del gate de merge no esperan cupo", async () => {
  // Decidir no gasta cupo: sólo una corrida real lo hace.
  const f = flota({
    sesiones: ["s1", "s2", "m-cache", "m-sucio"],
    flowFor: (s) => (s.startsWith("m-") ? MERGE : STAGES),
    detect: (c) => (c.startsWith("m-") ? "pre-merge" : "tests"),
    heads: async (wt) => (wt.endsWith("sucio") ? [{ repo: "api", sha: SHA_A, dirty: true }] : limpio(SHA_A)),
    cacheHit: async () => true,
  });
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
  assert.equal(f.estado("m-cache", "pre-merge")?.status, "passed");
  assert.equal(f.estado("m-cache", "pre-merge")?.queued, undefined);
  assert.equal(f.estado("m-sucio", "pre-merge")?.status, "failed");
  assert.equal(f.estado("m-sucio", "pre-merge")?.queued, undefined);
  assert.deepEqual(f.informes.map((i) => i.session).sort(), ["m-cache", "m-sucio"]);
});

test("concurrencia: gate de merge y gate normal comparten el mismo cupo; el merge re-valida HEADs al terminar", async () => {
  let commiteado = false;
  const f = flota({
    sesiones: ["s1", "m1"],
    flowFor: (s) => (s.startsWith("m") ? MERGE : STAGES),
    detect: (c) => (c.startsWith("m") ? "pre-merge" : "tests"),
    heads: async () => (commiteado ? limpio(SHA_B) : limpio(SHA_A)),
  });
  f.slots.max = 1;
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.equal(f.estado("m1", "pre-merge")?.queued, true);

  await f.terminar("s1");
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "m1"]);
  commiteado = true; // un commit a media corrida
  await f.terminar("m1", true, "pre-merge");
  assert.deepEqual(sinAt(f.estado("m1", "pre-merge")), { status: "failed", reason: "el árbol cambió durante la corrida", attempts: 0 });
});

test("concurrencia: un run que lanza no tumba el driver, se registra y libera el cupo", async () => {
  const errores: unknown[] = [];
  const f = flota({ sesiones: ["s1"], run: async () => { throw new Error("spawn falló"); }, logError: (e) => void errores.push(e) });
  await f.tick();
  await Promise.all([...f.slots.inFlight.values()]);
  assert.equal(f.slots.inFlight.size, 0);
  assert.equal(errores.length, 1);
  assert.equal(f.estado("s1")?.running, undefined);
  assert.deepEqual(f.informes, []);
});

test("startVerifyDriver: el cupo se lee en cada tick (maxConcurrent sin reiniciar)", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    let max = 1;
    const f = flota({ sesiones: ["s1", "s2", "s3"], maxConcurrent: () => max });
    const handle = startVerifyDriver(f.d, 1000);
    // Drena hasta que el tick termine (las tres sesiones decididas), con tope: no depende de
    // cuántos `await` tenga el tick.
    const hasta = async (listo: () => boolean) => {
      for (let i = 0; i < 1000 && !listo(); i++) await new Promise((r) => setImmediate(r));
      assert.ok(listo(), "el tick no terminó");
    };
    mock.timers.tick(1000);
    await hasta(() => f.estado("s3")?.queued === true);
    assert.deepEqual(f.lanzadas, ["s1"]);
    max = 3;
    mock.timers.tick(1000);
    await hasta(() => f.lanzadas.length === 3);
    assert.deepEqual(f.lanzadas, ["s1", "s2", "s3"]);
    handle.stop();
  } finally {
    mock.timers.reset();
  }
});

test("startVerifyDriver: expone el panel ligado a los slots vivos", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const f = flota({ sesiones: [] });
    const handle = startVerifyDriver(f.d, 1000) as ReturnType<typeof startVerifyDriver> & { panel?: { snapshot(): unknown } };
    assert.equal(typeof handle.panel?.snapshot, "function");
    assert.deepEqual(handle.panel?.snapshot(), {
      running: [],
      queue: [],
      slots: {
        heavy: { max: 2, used: 0, free: 2 },
        light: { max: 4, used: 0, free: 4 },
      },
      skips: [],
    });
    handle.stop();
  } finally {
    mock.timers.reset();
  }
});

test("concurrencia: un gate de merge passed que sale de la cola sin correr queda como estaba", async () => {
  let ocupado = false;
  const f = flota({
    sesiones: ["s1", "m1"],
    listSessions: async () => [{ name: "s1", busy: false }, { name: "m1", busy: ocupado }],
    flowFor: (s) => (s.startsWith("m") ? MERGE : STAGES),
    detect: (c) => (c.startsWith("m") ? "pre-merge" : "tests"),
    heads: async () => limpio(SHA_B),
  });
  const passedA: VerifyState = { attempts: 0, status: "passed", shas: { api: SHA_A }, durationMs: 5, at: 1 };
  f.estados.set("m1:pre-merge", passedA);
  f.slots.max = 1;
  await f.tick();
  assert.deepEqual({ ...f.estado("m1", "pre-merge"), queuedAt: 0 }, { ...passedA, queued: true, queuedAt: 0 });
  ocupado = true;
  await f.tick();
  assert.deepEqual(f.estado("m1", "pre-merge"), passedA);
});

test("concurrencia: una huérfana encolada conserva su autorización y corre en cuanto hay cupo", async () => {
  const f = flota({ sesiones: ["s1", "s2"] });
  f.estados.set("s1:tests", { attempts: 1, status: "pending", running: true });
  f.estados.set("s2:tests", { attempts: 1, status: "pending", running: true });
  f.slots.max = 1;
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.equal(f.estado("s2")?.queued, true);
  await f.terminar("s1");
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
});

test("concurrencia: un reintento armado que espera en la cola corre en cuanto hay cupo, también tras un reinicio", async () => {
  const f = flota({ sesiones: ["s1", "s2"] });
  f.estados.set("s2:tests", { attempts: 1, status: "pending" });
  f.slots.max = 1;
  await f.tick(new Map([["s2:tests", true]]));
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.equal(f.estado("s2")?.queued, true);
  await f.terminar("s1");
  // Armado en memoria vacío (como tras un reinicio): `queued` en disco basta.
  await f.tick(new Map());
  assert.deepEqual(f.lanzadas, ["s1", "s2"]);
});

test("concurrencia: dos gates de la misma sesión nunca corren a la vez en el mismo worktree", async () => {
  // B (normal, más temprano) corre; mientras, el gate de merge A —con el worker en él— se re-arma
  // por un commit nuevo. A no se lanza hasta que B termine.
  const FLUJO: GateStage[] = [
    { key: "tests", label: "Pruebas", verifyCmd: "correr-pruebas" },
    { key: "pre-merge", label: "Gate", verifyCmd: "unit-gate", mergeGate: true },
  ];
  let heads = limpio(SHA_A);
  const f = flota({ sesiones: ["s1"], flowFor: () => FLUJO, detect: () => "pre-merge", heads: async () => heads });
  f.estados.set("s1:pre-merge", { attempts: 0, status: "passed", shas: { api: SHA_A } });
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.ok(f.slots.inFlight.has("s1:tests"));

  heads = limpio(SHA_B);
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1"]);
  assert.equal(f.estado("s1", "pre-merge")?.running, undefined);

  await f.terminar("s1");
  await f.tick();
  assert.deepEqual(f.lanzadas, ["s1", "s1"]);
  assert.ok(f.slots.inFlight.has("s1:pre-merge"));
});

test("concurrencia: un logError que lanza en el rechazo de una corrida no deja una promesa rechazada", async () => {
  const f = flota({ sesiones: ["s1"], run: async () => { throw new Error("spawn falló"); }, logError: () => { throw new Error("log roto"); } });
  await f.tick();
  const enVuelo = [...f.slots.inFlight.values()];
  assert.equal(enVuelo.length, 1);
  await enVuelo[0]; // rechazaría si el error del log se escapara
  assert.equal(f.slots.inFlight.size, 0);
});

// ---- Task 7: Ronin le entrega al worker el veredicto del gate de merge ----

test("verdictMessage PASS: sha corto del primer sub-repo, minutos y la etapa siguiente", () => {
  const state: VerifyState = { attempts: 0, status: "passed", shas: { api: SHA_A, web: SHA_B }, durationMs: 4 * 60_000 + 10_000, at: 1 };
  assert.equal(verdictMessage("pre-merge", state, "/ciclo", "pr"), "UNIT-GATE: PASS (aaaaaaa, 4 min) — continúa con pr");
});

test("verdictMessage PASS por caché: dice (caché) en lugar de la duración", () => {
  const state: VerifyState = { attempts: 0, status: "passed", shas: { api: SHA_B }, durationMs: 0, at: 1, reason: "caché" };
  assert.equal(verdictMessage("pre-merge", state, "/ciclo", "pr"), "UNIT-GATE: PASS (bbbbbbb, caché) — continúa con pr");
});

test("verdictMessage PASS sin etapa siguiente: continúa con la siguiente etapa", () => {
  const state: VerifyState = { attempts: 0, status: "passed", shas: { api: SHA_A }, durationMs: 20_000, at: 1 };
  assert.equal(verdictMessage("pre-merge", state, "/ciclo", null), "UNIT-GATE: PASS (aaaaaaa, 1 min) — continúa con la siguiente etapa");
});

test("verdictMessage FAIL con reason: apunta al verify json del ciclo y al log del gate", () => {
  const state: VerifyState = { attempts: 0, status: "failed", reason: "hay cambios sin commitear" };
  assert.equal(
    verdictMessage("pre-merge", state, "/ciclo", "pr", "/wt"),
    "UNIT-GATE: FAIL — hay cambios sin commitear — lee /ciclo/verify-pre-merge.log (salida del gate), /ciclo/verify-pre-merge.json y unit-gate.log en /wt/<sub-repo>/reports/ronin-gate/; arregla con tests dirigidos, commitea y vuelve a tocar el sentinela",
  );
});

test("verdictMessage FAIL sin reason: sin el tramo de la razón", () => {
  const state: VerifyState = { attempts: 1, status: "failed", shas: { api: SHA_A } };
  assert.equal(
    verdictMessage("pre-merge", state, "/ciclo", "pr", "/wt"),
    "UNIT-GATE: FAIL — lee /ciclo/verify-pre-merge.log (salida del gate), /ciclo/verify-pre-merge.json y unit-gate.log en /wt/<sub-repo>/reports/ronin-gate/; arregla con tests dirigidos, commitea y vuelve a tocar el sentinela",
  );
});

/**
 * Una sesión con gate de merge y estado en memoria. `notify` responde con lo que diga `entrega`
 * (true, false o lanzar). `tick` espera corridas Y entregas: así las pruebas no duermen.
 */
function avisos(over: Partial<DriverDeps> & { entrega?: () => Promise<boolean>; cycle?: string } = {}) {
  let estado: VerifyState | null = null;
  const escritos: VerifyState[] = [];
  const mensajes: Array<[string, string]> = [];
  const { entrega = async () => true, ...resto } = over;
  const { d, corridas } = mergeDeps({
    cycle: "/ciclo",
    readState: () => estado,
    writeState: (_c, _k, state) => { estado = state; escritos.push(state); },
    notify: (session, text) => { mensajes.push([session, text]); return entrega(); },
    ...resto,
  });
  const slots: GateSlots = { max: 99, inFlight: new Map() };
  return {
    d,
    slots,
    escritos,
    mensajes,
    corridas,
    estado: () => estado,
    setEstado: (s: VerifyState | null) => { estado = s; },
    tick: async () => {
      await tickOnce(d, new Map(), slots);
      await Promise.all([...slots.inFlight.values()]);
      await Promise.all([...(slots.entregas ?? [])]);
    },
  };
}

test("notify: mergeGate passed → notify se llama una vez y el estado queda notify:\"sent\"", async () => {
  const a = avisos();
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.equal(a.mensajes[0][0], "cowork-x");
  assert.match(a.mensajes[0][1], /^UNIT-GATE: PASS \(aaaaaaa, \d+ min\) — continúa con pr$/);
  assert.equal(a.estado()?.status, "passed");
  assert.equal(a.estado()?.notify, "sent");
});

test("notify: un segundo tick no vuelve a notificar", async () => {
  const a = avisos();
  await a.tick();
  await a.tick();
  await a.tick();
  assert.equal(a.corridas.length, 1);
  assert.equal(a.mensajes.length, 1);
});

test("notify: entrega fallida → notify:\"failed\" y no se reintenta en el siguiente tick", async () => {
  const a = avisos({ entrega: async () => false });
  await a.tick();
  assert.equal(a.estado()?.notify, "failed");
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.equal(a.estado()?.notify, "failed");
});

test("notify: una entrega que lanza cuenta como fallida y nunca sale del tick", async () => {
  const a = avisos({ entrega: async () => { throw new Error("tmux murió"); }, logError: () => {} });
  await a.tick();
  assert.equal(a.estado()?.notify, "failed");
});

test("notify: un notify que lanza de forma síncrona también cuenta como fallido", async () => {
  const a = avisos({ entrega: () => { throw new Error("síncrono"); }, logError: () => {} });
  await a.tick();
  assert.equal(a.estado()?.notify, "failed");
});

test("notify: la entrega no bloquea el tick (el desenlace queda escrito antes de que se entregue)", async () => {
  const x = diferido<boolean>();
  const a = avisos({ entrega: () => x.promise, cacheHit: async () => true });
  await tickOnce(a.d, new Map(), a.slots); // si esperara la entrega, esto no volvería nunca
  assert.equal(a.estado()?.status, "passed");
  assert.equal(a.estado()?.notify, undefined);
  x.resolve(true);
  await Promise.all([...(a.slots.entregas ?? [])]);
  assert.equal(a.estado()?.notify, "sent");
});

test("notify: PASS por caché, árbol sucio y FAIL de corrida notifican con su texto", async () => {
  const cache = avisos({ cacheHit: async () => true });
  await cache.tick();
  assert.deepEqual(cache.mensajes.map(([, t]) => t), ["UNIT-GATE: PASS (aaaaaaa, caché) — continúa con pr"]);

  const sucio = avisos({ heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }] });
  await sucio.tick();
  await sucio.tick();
  assert.equal(sucio.mensajes.length, 1);
  assert.match(sucio.mensajes[0][1], /^UNIT-GATE: FAIL — hay cambios sin commitear — lee \/ciclo\/verify-pre-merge\.log/);
  assert.equal(sucio.estado()?.notify, "sent");

  const rojo = avisos({ run: async () => ({ ok: false, code: 1, output: "rojo" }) });
  await rojo.tick();
  await rojo.tick();
  assert.equal(rojo.mensajes.length, 1);
  assert.match(rojo.mensajes[0][1], /^UNIT-GATE: FAIL — lee \/ciclo\/verify-pre-merge\.log \(salida del gate\), \/ciclo\/verify-pre-merge\.json y unit-gate\.log en \/wt\//);
});

test("notify: HEADs ilegibles avisan una sola vez aunque pasen varios ticks", async () => {
  const a = avisos({ heads: async () => null, logError: () => {} });
  await a.tick();
  await a.tick();
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — no se pudieron leer los HEADs del worktree — /);
});

test("notify: el árbol cambió durante la corrida → se avisa el FAIL", async () => {
  let n = 0;
  const a = avisos({ heads: async () => (n++ === 0 ? limpio(SHA_A) : limpio(SHA_B)) });
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — el árbol cambió durante la corrida \(no gasta intento\) — fallo de infraestructura/);
});

test("notify: un desenlace nuevo tras re-armar (SHA nuevo) vuelve a notificar", async () => {
  let heads = limpio(SHA_A);
  let corridas = 0;
  const a = avisos({ heads: async () => heads, run: async () => { corridas++; return { ok: false, code: 1, output: "rojo" }; } });
  await a.tick();
  heads = limpio(SHA_B);
  await a.tick();
  assert.equal(corridas, 2);
  assert.equal(a.mensajes.length, 2);
  assert.deepEqual(a.estado()?.shas, { api: SHA_B });
  assert.equal(a.estado()?.notify, "sent");
});

test("notify: una entrega que llega tarde no marca un desenlace más nuevo", async () => {
  const x = diferido<boolean>();
  const a = avisos({ entrega: () => x.promise, cacheHit: async () => true });
  await tickOnce(a.d, new Map(), a.slots);
  // Mientras la entrega espera, el gate se re-arma y escribe otro desenlace.
  a.setEstado({ attempts: 1, status: "failed", shas: { api: SHA_B }, at: 99 });
  x.resolve(true);
  await Promise.all([...(a.slots.entregas ?? [])]);
  assert.equal(a.estado()?.notify, undefined);
});

const NORMAL_WCAG: GateStage[] = [
  { key: "implementing", label: "Impl" },
  { key: "wcag", label: "WCAG", verifyCmd: "wcag-gate", maxRetries: 2, heavy: true },
  { key: "pre-merge", label: "Pre-merge" },
];

type ResultadoNormal = { ok: boolean; code: number | null; output: string; timedOut?: boolean };

/** Gate normal con estado mutable para recorrer varios ticks (corrida, entrega y re-arme). */
function avisosNormales(over: {
  busy?: boolean;
  reached?: string;
  estado?: VerifyState | null;
  entrega?: () => Promise<boolean>;
  run?: () => Promise<ResultadoNormal>;
  now?: number;
} = {}) {
  let busy = over.busy ?? false;
  let reached = over.reached ?? "wcag";
  let estado = over.estado ?? null;
  let ahora = over.now ?? 1_000;
  const escritos: VerifyState[] = [];
  const mensajes: string[] = [];
  let corridas = 0;
  const armed = new Map<string, boolean>();
  const slots: GateSlots = { max: 99, inFlight: new Map() };
  const d = deps({
    cycle: "/ciclo",
    flowFor: () => NORMAL_WCAG,
    detect: () => reached,
    listSessions: async () => [{ name: "cowork-x", busy }],
    readState: (_c, stageKey) => stageKey === "wcag" ? estado : null,
    writeState: (_c, stageKey, state) => {
      if (stageKey !== "wcag") return;
      estado = state;
      escritos.push(state);
    },
    run: async () => {
      corridas++;
      return over.run?.() ?? { ok: true, code: 0, output: "WCAG-GATE: PASS\n" };
    },
    notify: async (_session, text) => {
      mensajes.push(text);
      return over.entrega?.() ?? true;
    },
    now: () => ahora,
  });
  return {
    d,
    slots,
    armed,
    escritos,
    mensajes,
    estado: () => estado,
    corridas: () => corridas,
    setBusy: (value: boolean) => { busy = value; },
    setReached: (value: string) => { reached = value; },
    setEstado: (value: VerifyState | null) => { estado = value; },
    setNow: (value: number) => { ahora = value; },
    clearEscritos: () => { escritos.length = 0; },
    tick: async () => {
      await tickOnce(d, armed, slots);
      await Promise.all([...slots.inFlight.values()]);
      await Promise.all([...(slots.entregas ?? [])]);
    },
  };
}

test("T1 notify: PASS de gate normal avisa una vez y queda sent", async () => {
  const a = avisosNormales();
  await a.tick(); // corre; el desenlace se entrega en el tick siguiente
  assert.deepEqual(a.mensajes, []);
  await a.tick();
  assert.deepEqual(a.mensajes, ["WCAG-GATE: PASS — continúa con pre-merge"]);
  assert.equal(a.estado()?.gate, "WCAG-GATE");
  assert.equal(a.estado()?.notify, "sent");
  await a.tick();
  await a.tick();
  assert.equal(a.corridas(), 1);
  assert.equal(a.mensajes.length, 1);
});

test("T2 notify: FAIL de gate normal con intentos restantes pide corregir y terminar turno", async () => {
  const a = avisosNormales({ estado: { attempts: 1, status: "pending", gate: "WCAG-GATE" } });
  await a.tick();
  assert.deepEqual(a.mensajes, [
    "WCAG-GATE: FAIL (intento 1/2) — lee /ciclo/verify-wcag.log (salida del gate), corrige, commitea y termina tu turno; Ronin vuelve a correr el gate",
  ]);
  assert.equal(a.estado()?.notify, "sent");
});

test("T3 notify: FAIL de gate normal agotado pide intervención humana", async () => {
  const a = avisosNormales({ estado: { attempts: 2, status: "failed", gate: "WCAG-GATE" } });
  await a.tick();
  assert.deepEqual(a.mensajes, [
    "WCAG-GATE: FAIL — intentos agotados (2/2); pide intervención humana — salida en /ciclo/verify-wcag.log, veredicto en /ciclo/verify-wcag.json",
  ]);
});

test("T4 notify: SIN-GATE normal conserva el prefijo de la última línea del gate", async () => {
  const a = avisosNormales({ run: async () => ({ ok: true, code: 0, output: "· nada que gatear\nI18N-GATE: SIN-GATE\n" }) });
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes, ["I18N-GATE: SIN-GATE — continúa con pre-merge"]);
  assert.equal(a.estado()?.gate, "I18N-GATE");
});

test("T5 notify: timeout de gate normal explica infraestructura y no gastar intento", async () => {
  const a = avisosNormales({ run: async () => ({ ok: false, code: null, output: "lento\n[timeout]", timedOut: true }) });
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes, [
    "WCAG-GATE: FAIL — timeout (no gasta intento) — fallo de infraestructura, no de tu código; termina tu turno para re-correr — salida en /ciclo/verify-wcag.log",
  ]);
  assert.equal(a.estado()?.attempts, 0);
});

test("T6 notify: gate normal sin línea de veredicto usa el prefijo de la etapa", async () => {
  const a = avisosNormales({ run: async () => ({ ok: true, code: 0, output: "todo verde, sin pie de gate" }) });
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes, ["WCAG-GATE: PASS — continúa con pre-merge"]);
  assert.equal(a.estado()?.gate, undefined);
});

test("T7 notify: desenlace normal espera a que el worker quede ocioso en la misma etapa", async () => {
  const corrida = diferido<ResultadoNormal>();
  const a = avisosNormales({ run: () => corrida.promise });
  await tickOnce(a.d, a.armed, a.slots);
  a.setBusy(true);
  corrida.resolve({ ok: true, code: 0, output: "WCAG-GATE: PASS\n" });
  await Promise.all([...a.slots.inFlight.values()]);

  await a.tick();
  assert.deepEqual(a.mensajes, []);
  assert.equal(a.estado()?.notify, undefined);
  a.setBusy(false);
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes, ["WCAG-GATE: PASS — continúa con pre-merge"]);
});

test("T8 notify: gate normal no interrumpe ni escribe si el worker ya está en otra etapa", async () => {
  const a = avisosNormales();
  await a.tick();
  a.setReached("done");
  a.clearEscritos();
  await a.tick();
  assert.deepEqual(a.mensajes, []);
  assert.deepEqual(a.escritos, []);
  assert.equal(a.estado()?.notify, undefined);
});

test("T9 notify: entrega fallida de gate normal queda failed y no se reintenta", async () => {
  const a = avisosNormales({
    estado: { attempts: 0, status: "passed", gate: "WCAG-GATE" },
    entrega: async () => false,
  });
  await a.tick();
  assert.equal(a.estado()?.notify, "failed");
  await a.tick();
  assert.equal(a.mensajes.length, 1);
});

test("T10 notify: FAIL normal avisado se re-arma sólo tras ocupado y vuelve a avisar", async () => {
  const resultados: ResultadoNormal[] = [
    { ok: false, code: 1, output: "WCAG-GATE: FAIL\n" },
    { ok: true, code: 0, output: "WCAG-GATE: PASS\n" },
  ];
  const a = avisosNormales({ run: async () => resultados.shift()! });
  await a.tick();
  await a.tick();
  assert.equal(a.corridas(), 1);
  assert.equal(a.mensajes.length, 1);

  await a.tick(); // ocioso sin haber trabajado: no arma, corre ni re-avisa
  assert.equal(a.corridas(), 1);
  assert.equal(a.mensajes.length, 1);

  a.setBusy(true);
  await a.tick();
  a.setBusy(false);
  await a.tick(); // re-corre el gate armado
  assert.equal(a.corridas(), 2);
  await a.tick(); // entrega el desenlace nuevo
  assert.deepEqual(a.mensajes, [
    "WCAG-GATE: FAIL (intento 1/2) — lee /ciclo/verify-wcag.log (salida del gate), corrige, commitea y termina tu turno; Ronin vuelve a correr el gate",
    "WCAG-GATE: PASS — continúa con pre-merge",
  ]);
});

test("notify: un FAIL normal que termina con el worker ocupado no se arma antes de avisarse", async () => {
  const primera = diferido<ResultadoNormal>();
  const resultados: Array<Promise<ResultadoNormal>> = [
    primera.promise,
    Promise.resolve({ ok: true, code: 0, output: "WCAG-GATE: PASS\n" }),
  ];
  const a = avisosNormales({ run: () => resultados.shift()! });

  await tickOnce(a.d, a.armed, a.slots);
  a.setBusy(true);
  primera.resolve({ ok: false, code: 1, output: "WCAG-GATE: FAIL\n" });
  await Promise.all([...a.slots.inFlight.values()]);

  await a.tick(); // ocupado antes de recibir el FAIL: todavía no es trabajo correctivo
  assert.equal(a.armed.get("cowork-x:wcag"), undefined);
  assert.deepEqual(a.mensajes, []);

  a.setBusy(false);
  await a.tick(); // este ciclo sólo entrega el FAIL
  assert.equal(a.corridas(), 1);
  assert.deepEqual(a.mensajes, [
    "WCAG-GATE: FAIL (intento 1/2) — lee /ciclo/verify-wcag.log (salida del gate), corrige, commitea y termina tu turno; Ronin vuelve a correr el gate",
  ]);
  await a.tick(); // seguir ocioso no re-corre
  assert.equal(a.corridas(), 1);

  a.setBusy(true);
  await a.tick(); // ahora sí: ocupado después del aviso arma el reintento
  assert.equal(a.armed.get("cowork-x:wcag"), true);
  a.setBusy(false);
  await a.tick();
  assert.equal(a.corridas(), 2);
});

test("notify: un FAIL normal con el worker ya en otra etapa se sigue re-corriendo por ocupado→ocioso (sin aviso)", async () => {
  // El aviso no se manda porque el worker ya siguió; esperar ese aviso dejaría el gate debido para siempre.
  const a = avisosNormales({ reached: "pre-merge", estado: { attempts: 1, status: "pending", gate: "WCAG-GATE" } });
  a.setBusy(true);
  await a.tick();
  a.setBusy(false);
  await a.tick();
  assert.equal(a.corridas(), 1);
  // pre-merge sin verifyCmd recibe su SIN-GATE (regla aparte); el gate wcag no interrumpe.
  assert.deepEqual(a.mensajes.filter((m) => m.startsWith("WCAG-GATE")), []);
});

test("notify: un FAIL normal cuya entrega falló se sigue re-corriendo por ocupado→ocioso", async () => {
  const a = avisosNormales({ estado: { attempts: 1, status: "pending", gate: "WCAG-GATE", notifiedAt: 900, notify: "failed" } });
  a.setBusy(true);
  await a.tick();
  a.setBusy(false);
  await a.tick();
  assert.equal(a.corridas(), 1);
});

test("T11 notify: stale normal cuenta desde notifiedAt y nunca desde at", async () => {
  const perdido = avisosNormales({
    busy: true,
    now: 10 * 60_000,
    estado: { attempts: 0, status: "passed", gate: "WCAG-GATE", at: 1, notifiedAt: 1 },
  });
  await perdido.tick();
  assert.equal(perdido.estado()?.notify, "failed");
  assert.deepEqual(perdido.mensajes, []);

  const esperando = avisosNormales({
    busy: true,
    now: 10 * 60_000,
    estado: { attempts: 0, status: "passed", gate: "WCAG-GATE", at: 1 },
  });
  await esperando.tick();
  assert.equal(esperando.estado()?.notify, undefined);
  assert.deepEqual(esperando.escritos, []);
});

test("T12 notify: el merge conserva verdictMessage y no recibe aviso doble", async () => {
  const a = avisos({ cacheHit: async () => true });
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes.map(([, text]) => text), ["UNIT-GATE: PASS (aaaaaaa, caché) — continúa con pr"]);
});

test("notify: con el estado real en disco (otro orden de claves al releer) también queda marcado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-notify-"));
  try {
    const a = avisos({
      cycle: dir,
      readState: readVerifyState,
      writeState: writeVerifyState,
      heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }],
    });
    await a.tick();
    assert.equal(a.mensajes.length, 1);
    assert.equal(readVerifyState(dir, "pre-merge")?.notify, "sent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Task 7, ronda 1: entregas perdidas por reinicio ----

test("notify: un desenlace viejo sin notify (entrega perdida en un reinicio) queda notify:\"failed\" sin reenviar", async () => {
  const a = avisos({ now: () => 10 * 60_000 + 1_000 });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, durationMs: 5, at: 1_000 });
  await a.tick();
  assert.equal(a.mensajes.length, 0);
  assert.equal(a.estado()?.notify, "failed");
  assert.equal(a.estado()?.status, "passed");
  await a.tick();
  assert.equal(a.escritos.length, 1); // se marca una sola vez
});

test("notify: un desenlace reciente sin notify no se marca (su entrega puede seguir en curso en otro proceso)", async () => {
  const a = avisos({ now: () => 30_000 });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, durationMs: 5, at: 1_000 });
  await a.tick();
  assert.equal(a.estado()?.notify, undefined);
  assert.equal(a.escritos.length, 0);
});

test("notify: una entrega en curso en este proceso no se da por perdida aunque pase el plazo", async () => {
  const x = diferido<boolean>();
  let ahora = Date.now();
  const a = avisos({ entrega: () => x.promise, cacheHit: async () => true, now: () => ahora });
  await tickOnce(a.d, new Map(), a.slots);
  ahora += 60 * 60_000;
  await tickOnce(a.d, new Map(), a.slots);
  assert.equal(a.estado()?.notify, undefined);
  x.resolve(true);
  await Promise.all([...(a.slots.entregas ?? [])]);
  assert.equal(a.estado()?.notify, "sent");
});

test("notify: los desenlaces sin corrida (sucio, HEADs ilegibles, árbol cambiado) también llevan `at`", async () => {
  const sucio = avisos({ heads: async () => [{ repo: "api", sha: SHA_A, dirty: true }] });
  await sucio.tick();
  assert.equal(typeof sucio.estado()?.at, "number");
  const ilegible = avisos({ heads: async () => null, logError: () => {} });
  await ilegible.tick();
  assert.equal(typeof ilegible.estado()?.at, "number");
  let n = 0;
  const cambiado = avisos({ heads: async () => (n++ === 0 ? limpio(SHA_A) : limpio(SHA_B)) });
  await cambiado.tick();
  assert.equal(cambiado.estado()?.reason, "el árbol cambió durante la corrida");
  assert.equal(typeof cambiado.estado()?.at, "number");
});

test("notify: un gate normal viejo sin notifiedAt no se marca como entrega perdida", async () => {
  const escritos: VerifyState[] = [];
  const d = deps({
    cycle: "/c",
    detect: () => "curl",
    now: () => 10 ** 9,
    readState: () => ({ attempts: 0, status: "passed", at: 1 }),
    writeState: (_c, _k, s) => void escritos.push(s),
  });
  await tickOnce(d, new Map(), { max: 99, inFlight: new Map() });
  assert.deepEqual(escritos, []);
});

// ---- Revisión final: SIN-GATE, intentos agotados, log del gate, re-arme tras el merge, provisión ----

const SIN_GATE: GateStage[] = [
  { key: "implementing", label: "Impl" },
  { key: "pre-merge", label: "Gate pre-merge" },
  { key: "pr", label: "PR" },
];

test("SIN-GATE: pre-merge sin verifyCmd → avisa una vez SIN-GATE con la etapa siguiente, sin correr ni leer HEADs", async () => {
  let lecturas = 0;
  const a = avisos({ flowFor: () => SIN_GATE, heads: async () => { lecturas++; return limpio(SHA_A); } });
  await a.tick();
  await a.tick();
  assert.deepEqual(a.mensajes.map(([, t]) => t), ["UNIT-GATE: SIN-GATE — este flujo no tiene gate de unitarias configurado; continúa con pr"]);
  assert.equal(a.corridas.length, 0);
  assert.equal(lecturas, 0);
  assert.equal(a.estado()?.status, "sin-gate");
  assert.notEqual(a.estado()?.status, "passed");
  assert.equal(a.estado()?.notify, "sent");
});

test("SIN-GATE: ni con el worker ocupado, ni antes de pre-merge, ni después de pasarla", async () => {
  const ocupado = avisos({ flowFor: () => SIN_GATE, listSessions: async () => [{ name: "cowork-x", busy: true }] });
  await ocupado.tick();
  const antes = avisos({ flowFor: () => SIN_GATE, detect: () => "implementing" });
  await antes.tick();
  const despues = avisos({ flowFor: () => SIN_GATE, detect: () => "pr" });
  await despues.tick();
  for (const a of [ocupado, antes, despues]) {
    assert.deepEqual(a.mensajes, []);
    assert.deepEqual(a.escritos, []);
  }
});

test("SIN-GATE: una entrega fallida queda notify:\"failed\" y no se reintenta", async () => {
  const a = avisos({ flowFor: () => SIN_GATE, entrega: async () => false });
  await a.tick();
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.equal(a.estado()?.notify, "failed");
});

test("verdictMessage FAIL con los intentos agotados pide intervención humana (prefijo intacto)", () => {
  const state: VerifyState = { attempts: 3, status: "failed", shas: { api: SHA_A } };
  const msg = verdictMessage("pre-merge", state, "/ciclo", "pr", "/wt", 3);
  assert.match(msg, /^UNIT-GATE: FAIL — intentos agotados \(3\/3\); pide intervención humana/);
  assert.doesNotMatch(msg, /vuelve a tocar el sentinela/);
});

test("intentos agotados: el último FAIL de corrida avisa intentos agotados", async () => {
  const a = avisos({ run: async () => ({ ok: false, code: 1, output: "rojo" }) });
  a.setEstado({ attempts: 2, status: "failed", shas: { api: SHA_B } });
  await a.tick();
  assert.equal(a.estado()?.attempts, 3);
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — intentos agotados \(3\/3\); pide intervención humana/);
});

test("log del gate: la salida de la corrida se guarda en verify-<etapa>.log y el FAIL apunta a él", async () => {
  const logs: Array<[string, string, string]> = [];
  const a = avisos({ run: async () => ({ ok: false, code: 1, output: "FAILED test_x" }), writeLog: (c, k, out) => void logs.push([c, k, out]) });
  await a.tick();
  assert.deepEqual(logs, [["/ciclo", "pre-merge", "FAILED test_x"]]);
  assert.match(a.mensajes[0][1], /\/ciclo\/verify-pre-merge\.log/);
  assert.match(a.mensajes[0][1], /\/ciclo\/verify-pre-merge\.json/);
});

test("timeout del gate de merge no gasta intento y explica que es infraestructura", async () => {
  const a = avisos({ run: async () => ({ ok: false, code: null, output: "corriendo…\n[timeout]", timedOut: true }) });
  await a.tick();
  assert.equal(a.estado()?.status, "failed");
  assert.equal(a.estado()?.reason, "timeout");
  assert.equal(a.estado()?.attempts, 0);
  assert.deepEqual(a.estado()?.shas, { api: SHA_A });
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — timeout \(no gasta intento\) — fallo de infraestructura, no de tu código; re-toca el sentinela para re-correr con el mismo commit — salida en \/ciclo\/verify-pre-merge\.log/);
});

test("timeout del gate de merge se re-arma con el mismo SHA al re-tocar el sentinela; un FAIL normal no", async () => {
  const timeout = avisos({ heads: async () => limpio(SHA_A), sentinelAt: tocados({ "pre-merge": 300 }) });
  timeout.setEstado({ attempts: 1, status: "failed", reason: "timeout", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await timeout.tick();
  assert.equal(timeout.corridas.length, 1);
  assert.equal(timeout.estado()?.status, "passed");
  assert.equal(timeout.estado()?.attempts, 1);

  const codigo = avisos({ heads: async () => limpio(SHA_A), sentinelAt: tocados({ "pre-merge": 300 }) });
  codigo.setEstado({ attempts: 1, status: "failed", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await codigo.tick();
  assert.equal(codigo.corridas.length, 0);
});

test("timeout de gate normal no suma intento ni se relanza sin un nuevo armado", async () => {
  let estado: VerifyState | null = null;
  let busy = false;
  let corridas = 0;
  const d = deps({
    cycle: "/c",
    listSessions: async () => [{ name: "cowork-x", busy }],
    readState: () => estado,
    writeState: (_c, _k, state) => { estado = state; },
    run: async () => {
      corridas++;
      return corridas === 1
        ? { ok: false, code: null, output: "lento\n[timeout]", timedOut: true }
        : { ok: true, code: 0, output: "verde" };
    },
  });
  const armed = new Map<string, boolean>();
  const slots: GateSlots = { max: 99, inFlight: new Map() };

  await tickOnce(d, armed, slots);
  await Promise.all([...slots.inFlight.values()]);
  assert.deepEqual(estado, { attempts: 0, status: "pending", reason: "timeout" });
  await tickOnce(d, armed, slots);
  assert.equal(corridas, 1);

  busy = true;
  await tickOnce(d, armed, slots);
  busy = false;
  await tickOnce(d, armed, slots);
  await Promise.all([...slots.inFlight.values()]);
  assert.equal(corridas, 2);
  assert.deepEqual(estado, { attempts: 0, status: "passed" });
});

test("log del gate: también se guarda la salida de un gate normal", async () => {
  const logs: string[] = [];
  const d = deps({ cycle: "/c", writeLog: (_c, k, out) => void logs.push(`${k}:${out}`) });
  await tick(d, new Map());
  assert.deepEqual(logs, ["tests:verde"]);
});

test("SIN-GATE de un gate normal se persiste passed con reason sin-gate", async () => {
  const guardado: VerifyState[] = [];
  const d = deps({
    cycle: "/c",
    run: async () => ({ ok: true, code: 0, output: "· nada que gatear\nI18N-GATE: SIN-GATE\n" }),
    writeState: (_c, _k, state) => void guardado.push(state),
  });
  const [informe] = await tick(d, new Map());
  assert.deepEqual(guardado, [{ attempts: 0, status: "passed", gate: "I18N-GATE", reason: "sin-gate" }]);
  assert.equal(informe.status, "passed");
});

test("selectGate: un gate de merge resuelto no se re-arma cuando el worker ya pasó a la etapa siguiente", () => {
  const passed = (): VerifyState => ({ attempts: 0, status: "passed", shas: { api: SHA_A } });
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pr", passed, () => limpio(SHA_B)), null);
  assert.equal(selectGate(MERGE, "pr", failed, () => limpio(SHA_B)), null);
  assert.equal(selectGate(MERGE, "pre-merge", passed, () => limpio(SHA_B))?.key, "pre-merge");
});

test("tras el merge: worker en la etapa siguiente con SHA nuevo → no lee HEADs, no corre, no avisa", async () => {
  let lecturas = 0;
  const a = avisos({ detect: () => "pr", heads: async () => { lecturas++; return limpio(SHA_B); } });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: Date.now(), notify: "sent" });
  await a.tick();
  assert.equal(lecturas, 0);
  assert.equal(a.corridas.length, 0);
  assert.deepEqual(a.mensajes, []);
  assert.deepEqual(a.escritos, []);
});

test("tras el merge: un gate de merge sin resolver sigue debiéndose aunque el worker se haya adelantado", async () => {
  const a = avisos({ detect: () => "pr" });
  await a.tick();
  assert.equal(a.corridas.length, 1);
  assert.equal(a.estado()?.status, "passed");
});

test("provisión fallida en el gate de merge → failed con reason, sin gastar intento, avisa y registra una vez", async () => {
  const errores: unknown[] = [];
  const a = avisos({
    provisionOf: () => ({ status: "failed", startedAt: 1, finishedAt: 2, output: "pip falló" }),
    logError: (e) => void errores.push(e),
  });
  await a.tick();
  await a.tick();
  assert.equal(a.corridas.length, 0);
  assert.equal(a.estado()?.status, "failed");
  assert.equal(a.estado()?.reason, "el entorno del worktree no se pudo preparar");
  assert.equal(a.estado()?.attempts, 0);
  assert.equal(a.estado()?.shas, undefined);
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — el entorno del worktree no se pudo preparar \(no gasta intento\) — fallo de infraestructura/);
  assert.equal(errores.length, 1);
});

test("provisión fallida: antes de alcanzar el gate de merge no se escribe nada", async () => {
  const a = avisos({ detect: () => "implementing", provisionOf: () => ({ status: "failed", startedAt: 1, finishedAt: 2, output: "x" }) });
  await a.tick();
  assert.deepEqual(a.escritos, []);
  assert.deepEqual(a.mensajes, []);
});

// ---- Vuelta a pre-merge desde pr/merge: el sentinela re-tocado re-habilita el gate ----

const MERGE_CURL: GateStage[] = [...MERGE, { key: "curl", label: "Curl" }];
/** mtimes de sentinelas por etapa (ms); ausente = sentinela sin tocar. */
const tocados = (m: Record<string, number>) => (_c: string, k: string): number | null => m[k] ?? null;

test("selectGate: con enGate, un gate de merge resuelto se re-arma aunque la etapa más lejana sea otra", () => {
  const passed = (): VerifyState => ({ attempts: 0, status: "passed", shas: { api: SHA_A } });
  const enPreMerge = (k: string) => k === "pre-merge";
  assert.equal(selectGate(MERGE, "pr", passed, () => limpio(SHA_B), enPreMerge)?.key, "pre-merge");
  assert.equal(selectGate(MERGE, "pr", passed, () => limpio(SHA_A), enPreMerge), null);
  assert.equal(selectGate(MERGE, "pr", passed, () => limpio(SHA_B), () => false), null);
});

test("vuelve a pre-merge desde pr con SHA nuevo → corre y notifica", async () => {
  let lecturas = 0;
  const a = avisos({
    detect: () => "pr",
    heads: async () => { lecturas++; return limpio(SHA_B); },
    sentinelAt: tocados({ implementing: 100, "pre-merge": 300, pr: 200 }),
  });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notify: "sent" });
  await a.tick();
  assert.ok(lecturas >= 1);
  assert.equal(a.corridas.length, 1);
  assert.equal(a.estado()?.status, "passed");
  assert.deepEqual(a.estado()?.shas, { api: SHA_B });
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: PASS \(bbbbbbb, /);
});

test("vuelve a pre-merge desde pr con el mismo SHA aprobado → no corre pero re-entrega una vez el veredicto vigente", async () => {
  const ahora = 10 * 60_000;
  const a = avisos({
    detect: () => "pr",
    heads: async () => limpio(SHA_A),
    sentinelAt: tocados({ implementing: 100, "pre-merge": 300, pr: 200 }),
    now: () => ahora,
  });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, durationMs: 60_000, at: 150, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 0);
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: PASS \(aaaaaaa, 1 min\) — continúa con pr$/);
  assert.equal(a.estado()?.status, "passed");
  assert.deepEqual(a.estado()?.shas, { api: SHA_A });
  assert.equal(a.estado()?.notify, "sent");
  assert.equal(a.estado()?.notifiedAt, ahora);
  // Una sola vez: el re-toque ya quedó respondido.
  await a.tick();
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.equal(a.corridas.length, 0);
});

test("re-entrega: con intentos agotados y SHA nuevo responde intentos agotados, sin correr", async () => {
  const a = avisos({
    detect: () => "pr",
    heads: async () => limpio(SHA_B),
    sentinelAt: tocados({ "pre-merge": 300, pr: 200 }),
    now: () => 1000,
  });
  a.setEstado({ attempts: 3, status: "failed", shas: { api: SHA_A }, at: 150, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 0);
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — intentos agotados \(3\/3\)/);
});

test("re-entrega: no se repite si el sentinela es anterior al último aviso, ni con el worker ocupado", async () => {
  const viejo = avisos({ detect: () => "pr", heads: async () => limpio(SHA_A), sentinelAt: tocados({ "pre-merge": 300, pr: 200 }) });
  viejo.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notifiedAt: 400, notify: "sent" });
  await viejo.tick();
  assert.deepEqual(viejo.mensajes, []);

  const ocupado = avisos({ listSessions: async () => [{ name: "cowork-x", busy: true }], detect: () => "pr", sentinelAt: tocados({ "pre-merge": 300, pr: 200 }) });
  ocupado.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notify: "sent" });
  await ocupado.tick();
  assert.deepEqual(ocupado.mensajes, []);
});

test("en curl con SHA nuevo y pre-merge sin re-tocar → no corre, no lee HEADs, no avisa", async () => {
  let lecturas = 0;
  const a = avisos({
    flowFor: () => MERGE_CURL,
    detect: () => "curl",
    heads: async () => { lecturas++; return limpio(SHA_B); },
    sentinelAt: tocados({ implementing: 100, "pre-merge": 200, pr: 300, curl: 400 }),
  });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 250, notify: "sent" });
  await a.tick();
  assert.equal(lecturas, 0);
  assert.equal(a.corridas.length, 0);
  assert.deepEqual(a.mensajes, []);
  assert.deepEqual(a.escritos, []);
});

test("re-tocar pre-merge y luego una etapa posterior (pr, curl…) vuelve a la regla normal", async () => {
  for (const marcas of [{ "pre-merge": 300, pr: 350 }, { "pre-merge": 300, pr: 200, curl: 350 }]) {
    let lecturas = 0;
    const a = avisos({
      flowFor: () => MERGE_CURL,
      detect: () => ("curl" in marcas ? "curl" : "pr"),
      heads: async () => { lecturas++; return limpio(SHA_B); },
      sentinelAt: tocados(marcas),
    });
    a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notify: "sent" });
    await a.tick();
    assert.equal(lecturas, 0);
    assert.equal(a.corridas.length, 0);
    assert.deepEqual(a.mensajes, []);
  }
});

test("re-entrega: una re-entrega reciente sin notify (reinicio a media entrega) no se da por perdida usando el `at` viejo", async () => {
  const a = avisos({ detect: () => "pr", heads: async () => limpio(SHA_A), now: () => 10 * 60_000 });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notifiedAt: 10 * 60_000 - 1000 });
  await a.tick();
  assert.equal(a.estado()?.notify, undefined);
});

test("vuelve a pre-merge con árbol sucio → recibe UNIT-GATE: FAIL — hay cambios sin commitear, una sola vez", async () => {
  for (const previo of [
    { attempts: 1, status: "passed" as const, shas: { api: SHA_A }, at: 150, notify: "sent" as const },
    { attempts: 1, status: "failed" as const, reason: "hay cambios sin commitear", at: 150, notify: "sent" as const },
  ]) {
    const a = avisos({
      detect: () => "pr",
      heads: async () => [{ repo: "api", sha: SHA_B, dirty: true }],
      sentinelAt: tocados({ "pre-merge": 300, pr: 200 }),
      now: () => 1000,
    });
    a.setEstado(previo);
    await a.tick();
    await a.tick();
    await a.tick();
    assert.equal(a.corridas.length, 0);
    assert.equal(a.mensajes.length, 1, previo.status);
    assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — hay cambios sin commitear — /);
    const st = a.estado();
    assert.equal(st?.status, "failed");
    assert.equal(st?.reason, "hay cambios sin commitear");
    assert.equal(st?.attempts, 1);
    assert.equal(st?.shas, undefined);
    assert.equal(st?.notifiedAt, 1000);
    assert.equal(st?.notify, "sent");
  }
});

test("vuelve a pre-merge sucio, luego limpia y vuelve a tocar → corre normal", async () => {
  let sucio = true;
  const marcas: Record<string, number> = { "pre-merge": 300, pr: 200 };
  const a = avisos({
    detect: () => "pr",
    heads: async () => [{ repo: "api", sha: SHA_B, dirty: sucio }],
    sentinelAt: tocados(marcas),
    now: () => 1000,
  });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 150, notify: "sent" });
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  sucio = false;
  marcas["pre-merge"] = 2000;
  await a.tick();
  assert.equal(a.corridas.length, 1);
  assert.equal(a.estado()?.status, "passed");
  assert.deepEqual(a.estado()?.shas, { api: SHA_B });
  assert.equal(a.mensajes.length, 2);
  assert.match(a.mensajes[1][1], /^UNIT-GATE: PASS \(bbbbbbb, /);
});

test("tras el merge con árbol sucio y pre-merge sin re-tocar → no escribe ni avisa", async () => {
  const a = avisos({
    flowFor: () => MERGE_CURL,
    detect: () => "curl",
    heads: async () => [{ repo: "api", sha: SHA_B, dirty: true }],
    sentinelAt: tocados({ "pre-merge": 200, pr: 300, curl: 400 }),
  });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 250, notify: "sent" });
  await a.tick();
  assert.deepEqual(a.escritos, []);
  assert.deepEqual(a.mensajes, []);
});

test("vuelve a pre-merge sucio con intentos agotados → se re-entrega el agotado tal cual, sin pisar el estado", async () => {
  const a = avisos({
    detect: () => "pr",
    heads: async () => [{ repo: "api", sha: SHA_B, dirty: true }],
    sentinelAt: tocados({ "pre-merge": 300, pr: 200 }),
    now: () => 1000,
  });
  a.setEstado({ attempts: 3, status: "failed", shas: { api: SHA_A }, at: 150, notify: "sent" });
  await a.tick();
  await a.tick();
  assert.equal(a.mensajes.length, 1);
  assert.match(a.mensajes[0][1], /^UNIT-GATE: FAIL — intentos agotados \(3\/3\)/);
  assert.deepEqual(a.estado()?.shas, { api: SHA_A });
});

// ---- Re-arme del gate de merge sólo con el sentinela re-tocado (2026-11-03) ----
// Con «cualquier commit limpio re-arma», un worker que commitea un arreglo a medias, rebasa (cada
// commit intermedio del rebase es un SHA limpio) o espera otra cosa en pre-merge gastaba intentos
// sin pedirlos: 1dfkggwffra agotó 3/3 con UN solo toque de pre-merge (intento 2 = commit del
// arreglo, intento 3 = commit intermedio de un rebase, 10 s antes del HEAD final).

test("re-arme: failed + commit nuevo SIN re-tocar pre-merge tras la foto → no corre", async () => {
  const a = avisos({ heads: async () => limpio(SHA_B), sentinelAt: tocados({ "pre-merge": 100 }) });
  a.setEstado({ attempts: 1, status: "failed", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 0);
  assert.equal(a.estado()?.attempts, 1);
});

test("re-arme: failed + commit nuevo con pre-merge re-tocado después del veredicto → corre", async () => {
  const a = avisos({ heads: async () => limpio(SHA_B), sentinelAt: tocados({ "pre-merge": 300 }) });
  a.setEstado({ attempts: 1, status: "failed", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 1);
  assert.equal(a.estado()?.status, "passed");
  assert.deepEqual(a.estado()?.shas, { api: SHA_B });
});

test("re-arme: un toque DURANTE la corrida (después de la foto) también la pide", async () => {
  const a = avisos({ heads: async () => limpio(SHA_B), sentinelAt: tocados({ "pre-merge": 170 }) });
  a.setEstado({ attempts: 1, status: "failed", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 1);
});

test("re-arme: passed + commit nuevo SIN re-tocar → no corre (la etapa pr compara SHAs)", async () => {
  const a = avisos({ heads: async () => limpio(SHA_B), sentinelAt: tocados({ "pre-merge": 100 }) });
  a.setEstado({ attempts: 0, status: "passed", shas: { api: SHA_A }, at: 200, durationMs: 50, notify: "sent" });
  await a.tick();
  assert.equal(a.corridas.length, 0);
});

test("re-arme: failed por árbol sucio → commit limpio sin re-tocar no corre; re-tocado sí", async () => {
  const sucio = (): VerifyState => ({ attempts: 0, status: "failed", reason: "hay cambios sin commitear", at: 200, notify: "sent" });
  const sin = avisos({ heads: async () => limpio(SHA_A), sentinelAt: tocados({ "pre-merge": 150 }) });
  sin.setEstado(sucio());
  await sin.tick();
  assert.equal(sin.corridas.length, 0);
  const con = avisos({ heads: async () => limpio(SHA_A), sentinelAt: tocados({ "pre-merge": 250 }) });
  con.setEstado(sucio());
  await con.tick();
  assert.equal(con.corridas.length, 1);
});

test("selectGate: con retocado=false un gate de merge resuelto no se re-arma aunque cambie el SHA", () => {
  const failed = (): VerifyState => ({ attempts: 1, status: "failed", shas: { api: SHA_A } });
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => limpio(SHA_B), undefined, () => false), null);
  assert.equal(selectGate(MERGE, "pre-merge", failed, () => limpio(SHA_B), undefined, () => true)?.key, "pre-merge");
});

test("tickOnce: mergeGate FAIL con el árbol cambiado a media corrida no gasta intento ni guarda SHAs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-"));
  try {
    let corrio = false;
    const { d, escrito } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 2, status: "pending" }),
      heads: async () => (corrio ? limpio(SHA_B) : limpio(SHA_A)),
      run: async () => { corrio = true; return { ok: false, code: 1, output: "rojo" }; },
    });
    await tick(d, new Map());
    assert.deepEqual(escrito.map(sinAt), [{ status: "failed", reason: "el árbol cambió durante la corrida", attempts: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("árbol cambiado fija at/endedAt al terminar run y excluye la relectura Git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-perf-"));
  const now = mock.method(Date, "now", (() => {
    let value = 100;
    return () => {
      const current = value;
      value += 100;
      return current;
    };
  })());
  try {
    let reads = 0;
    const states: VerifyState[] = [];
    const outcomes: Array<{ startedAt: number; endedAt: number }> = [];
    const { d } = mergeDeps({
      cycle: dir,
      heads: async () => (++reads === 1 ? limpio(SHA_A) : limpio(SHA_B)),
      writeState: (_cycle, _stage, state) => { states.push(state); },
      onGateOutcome: (outcome) => { outcomes.push(outcome); },
    });
    await tick(d, new Map());
    assert.equal(states.at(-1)?.reason, "el árbol cambió durante la corrida");
    assert.equal(states.at(-1)?.at, 200);
    assert.equal(outcomes[0]?.startedAt, 100);
    assert.equal(outcomes[0]?.endedAt, 200);
  } finally {
    now.mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("perf: cada desenlace de gate llega a onGateOutcome con duración real, y el pid del gate a su sesión", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-perf-"));
  try {
    const medidos: any[] = [];
    const pids: string[] = [];
    const { d } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 0, status: "pending" }),
      sentinelAt: () => 1000,
      run: async (_cmd, _cwd, opts) => {
        opts.onSpawn?.(77);
        opts.onExit?.(77);
        return { ok: false, code: 1, output: "rojo" };
      },
      onGateOutcome: (e) => void medidos.push(e),
      onGateSpawn: (s, pid) => void pids.push(`+${s}:${pid}`),
      onGateExit: (s, pid) => void pids.push(`-${s}:${pid}`),
    });
    await tick(d, new Map());
    assert.deepEqual(pids, ["+cowork-x:77", "-cowork-x:77"]);
    assert.equal(medidos.length, 1);
    assert.equal(medidos[0].status, "failed");
    assert.equal(medidos[0].ran, true);
    assert.equal(medidos[0].armedAt, 1000);
    assert.ok(medidos[0].endedAt >= medidos[0].startedAt);

    // Caché: desenlace sin correr (ran:false) y un registrador que lanza no rompe el gate.
    const { d: d2, escrito } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 0, status: "pending" }),
      cacheHit: async () => true,
      onGateOutcome: () => { throw new Error("boom"); },
    });
    const informes = await tick(d2, new Map());
    assert.deepEqual(informes.map((i) => i.status), ["passed"]);
    assert.equal(escrito.at(-1)?.reason, "caché");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verdictLine: devuelve la última línea de veredicto, completa y recortada", () => {
  const linea = "WCAG-GATE: FAIL (fix the new violations in app/reports/wcag/report.md)";
  assert.equal(verifyDriver.verdictLine(`...\n${linea}\n`), linea);
  assert.equal(verifyDriver.verdictLine("UNIT-GATE: PASS\nruido\nUNIT-GATE: FAIL (otra)\nmás ruido\n"), "UNIT-GATE: FAIL (otra)");
  assert.equal(verifyDriver.verdictLine("sin veredicto\nGATE: PASS\n"), undefined);
  assert.equal(verifyDriver.verdictLine(`E2E-GATE: SIN-GATE ${"x".repeat(400)}`)?.length, 300);
});

test("perf: el desenlace de un gate normal lleva el veredicto de la salida", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-verdict-"));
  try {
    const medidos: any[] = [];
    const d = deps({
      cycle: dir,
      run: async () => ({ ok: false, code: 1, output: "log\nWCAG-GATE: FAIL (x)\n" }),
      onGateOutcome: (e) => void medidos.push(e),
    });
    await tick(d, new Map());
    assert.equal(medidos.length, 1);
    assert.equal(medidos[0].verdict, "WCAG-GATE: FAIL (x)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("perf: el desenlace de una corrida del gate de merge lleva el veredicto; caché no", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ronin-gate-verdict-"));
  try {
    const medidos: any[] = [];
    const { d } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 0, status: "pending" }),
      run: async () => ({ ok: false, code: 1, output: "UNIT-GATE: FAIL (y)\n" }),
      onGateOutcome: (e) => void medidos.push(e),
    });
    await tick(d, new Map());
    assert.equal(medidos[0]?.verdict, "UNIT-GATE: FAIL (y)");

    const cache: any[] = [];
    const { d: d2 } = mergeDeps({
      cycle: dir,
      readState: () => ({ attempts: 0, status: "pending" }),
      cacheHit: async () => true,
      onGateOutcome: (e) => void cache.push(e),
    });
    await tick(d2, new Map());
    assert.equal(cache.length, 1);
    assert.equal("verdict" in cache[0], false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
