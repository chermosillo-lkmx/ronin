import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { GatePanelError, type GatePanel } from "./gate-panel.js";
import { createGatesRouter } from "./gate-routes.js";

interface RequestResult {
  status: number;
  body: any;
}

async function withServer(
  panel: GatePanel | null,
  run: (request: (path: string, init?: RequestInit) => Promise<RequestResult>) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use("/api/gates", createGatesRouter({ panel: () => panel }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run(async (path, init) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/gates${path}`, init);
      return { status: response.status, body: await response.json() };
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function fakePanel(over: Partial<GatePanel> = {}): GatePanel {
  return {
    snapshot: () => ({
      running: [], queue: [],
      slots: { heavy: { max: 2, used: 0, free: 2 }, light: { max: 4, used: 0, free: 4 } },
      skips: [],
    }),
    cancel: async () => {},
    pass: async () => {},
    rejectSkip: async () => {},
    ...over,
  };
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("GET devuelve snapshot o GATES_DISABLED cuando no hay driver", async () => {
  await withServer(fakePanel(), async (request) => {
    const response = await request("");
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.running, []);
    assert.deepEqual(response.body.slots.heavy, { max: 2, used: 0, free: 2 });
  });
  await withServer(null, async (request) => {
    assert.deepEqual(await request(""), {
      status: 503,
      body: { error: "los gates están desactivados", code: "GATES_DISABLED" },
    });
  });
});

test("POST valida sesión, etapa, confirmación y by antes de actuar", async () => {
  await withServer(fakePanel(), async (request) => {
    assert.deepEqual(await request("/..%2Fx/tests/cancel", post({ confirm: true })), {
      status: 400, body: { error: "nombre de sesión inválido", code: "INVALID_SESSION" },
    });
    assert.deepEqual(await request("/cowork-x/A%20B/cancel", post({ confirm: true })), {
      status: 400, body: { error: "etapa inválida", code: "INVALID_STAGE" },
    });
    assert.deepEqual(await request("/cowork-x/tests/cancel", post({})), {
      status: 400, body: { error: "confirmación requerida", code: "CONFIRMATION_REQUIRED" },
    });
    assert.deepEqual(await request("/cowork-x/tests/cancel", post({ confirm: true, by: "x".repeat(65) })), {
      status: 400, body: { error: "operador inválido", code: "INVALID_BY" },
    });
    assert.deepEqual(await request("/cowork-x/tests/cancel", post({ confirm: true, by: "Ana\nRoot" })), {
      status: 400, body: { error: "operador inválido", code: "INVALID_BY" },
    });
  });
});

test("POST usa operador por defecto y llama cancel/pass con confirm true", async () => {
  const calls: unknown[] = [];
  const panel = fakePanel({
    cancel: async (...args) => { calls.push(["cancel", ...args]); },
    pass: async (...args) => { calls.push(["pass", ...args]); },
  });
  await withServer(panel, async (request) => {
    assert.deepEqual(await request("/cowork-x/tests/cancel", post({ confirm: true })), { status: 200, body: { ok: true } });
    assert.deepEqual(await request("/cowork-x/pre-merge/pass", post({ confirm: true, by: "Ana" })), { status: 200, body: { ok: true } });
  });
  assert.deepEqual(calls, [
    ["cancel", "cowork-x", "tests", "operador (UI)"],
    ["pass", "cowork-x", "pre-merge", "Ana"],
  ]);
});

test("POST propaga GATE_NOT_FOUND y conflictos del panel con {error, code}", async () => {
  const panel = fakePanel({
    cancel: async () => { throw new GatePanelError(404, "GATE_NOT_FOUND", "La etapa no tiene gate"); },
    pass: async () => { throw new GatePanelError(409, "GATE_DIRTY_TREE", "El worktree tiene cambios sin commitear"); },
  });
  await withServer(panel, async (request) => {
    assert.deepEqual(await request("/cowork-x/tests/cancel", post({ confirm: true })), {
      status: 404, body: { error: "La etapa no tiene gate", code: "GATE_NOT_FOUND" },
    });
    assert.deepEqual(await request("/cowork-x/pre-merge/pass", post({ confirm: true })), {
      status: 409, body: { error: "El worktree tiene cambios sin commitear", code: "GATE_DIRTY_TREE" },
    });
  });
});

test("POST reject-skip valida el motivo y delega al panel", async () => {
  const calls: unknown[] = [];
  const panel = fakePanel({ rejectSkip: async (...args) => void calls.push(args) });
  await withServer(panel, async (request) => {
    assert.deepEqual(await request("/s1/api-design/reject-skip", post({ reason: "  falta x  " })), { status: 200, body: { ok: true } });
    assert.deepEqual(await request("/s1/api-design/reject-skip", post({ reason: "falta y", by: "Ana" })), { status: 200, body: { ok: true } });
    assert.equal((await request("/s1/api-design/reject-skip", post({ reason: "   " }))).body.code, "INVALID_REASON");
    assert.equal((await request("/s1/api-design/reject-skip", post({}))).status, 400);
    assert.equal((await request("/s1/api-design/reject-skip", post({ reason: "x".repeat(501) }))).status, 400);
    assert.equal((await request("/s1/api-design/reject-skip", post({ reason: "x", by: "b".repeat(65) }))).body.code, "INVALID_BY");
    assert.equal((await request("/bad%20name/api-design/reject-skip", post({ reason: "x" }))).body.code, "INVALID_SESSION");
  });
  assert.deepEqual(calls, [["s1", "operador (UI)", "falta x"], ["s1", "Ana", "falta y"]]);
});

test("POST reject-skip traduce los errores del panel", async () => {
  const panel = fakePanel({
    rejectSkip: async () => { throw new GatePanelError(409, "AFTER_PR", "Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega."); },
  });
  await withServer(panel, async (request) => {
    assert.deepEqual(await request("/s1/api-design/reject-skip", post({ reason: "falta x" })), {
      status: 409,
      body: { error: "Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega.", code: "AFTER_PR" },
    });
  });
  await withServer(null, async (request) => {
    assert.equal((await request("/s1/api-design/reject-skip", post({ reason: "falta x" }))).status, 503);
  });
});
