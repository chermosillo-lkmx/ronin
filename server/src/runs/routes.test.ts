import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { PW_STAGES, PW_WORKFLOW_ID, REAL_EVENTS, SYN_OVERRIDE } from "./fixtures.js";
import type { Delivery } from "./model.js";
import { createRunsRouter } from "./routes.js";

async function withServer(
  run: (request: (path: string) => Promise<Response>, legacyCalls: string[], lookups: { created: number; runs: Map<string, unknown> }) => Promise<void>,
  legacy: Delivery | null = null,
): Promise<void> {
  const legacyCalls: string[] = [];
  const lookups = { created: 0, runs: new Map<string, unknown>() };
  const app = express();
  app.use("/api/runs", createRunsRouter({
    readEvents: () => [...REAL_EVENTS, ...SYN_OVERRIDE],
    currentStages: (id) => (id === PW_WORKFLOW_ID ? PW_STAGES : null),
    legacyLookup: () => {
      lookups.created++;
      return (session, run) => { legacyCalls.push(session); lookups.runs.set(session, run); return legacy; };
    },
    now: () => Date.UTC(2026, 11, 16, 12),
  }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run((path) => fetch(`http://127.0.0.1:${port}/api/runs${path}`), legacyCalls, lookups);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("GET /api/runs lista las corridas del workflow, la más reciente primero", async () => {
  await withServer(async (request) => {
    const response = await request(`?workflowId=${PW_WORKFLOW_ID}`);
    assert.equal(response.status, 200);
    const body = await response.json() as { items: { session: string; outcome: string; blockedLabel?: string }[] };
    assert.equal(body.items.length, 3);
    assert.equal(body.items[0].session, "cowork-pw-sec-g01-g02");
    assert.equal(body.items[0].outcome, "blocked");
    assert.equal(body.items[0].blockedLabel, "Gate de seguridad");
  });
});

test("GET /api/runs sin workflowId responde 400", async () => {
  await withServer(async (request) => {
    assert.equal((await request("")).status, 400);
    assert.equal((await request("?workflowId=")).status, 400);
  });
});

test("GET /api/runs/:session/report valida la sesión y responde 404 si no existe", async () => {
  await withServer(async (request) => {
    assert.equal((await request("/..%2Fetc/report")).status, 400);
    assert.equal((await request("/cowork-no-existe/report")).status, 404);
  });
});

test("GET /api/runs/:session/report descarga el HTML como adjunto", async () => {
  await withServer(async (request, legacyCalls) => {
    const response = await request("/cowork-pw-sec-g01-g02/report");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.ok((response.headers.get("content-disposition") ?? "").includes('attachment; filename="reporte-cowork-pw-sec-g01-g02-'));
    assert.match(response.headers.get("content-disposition") ?? "", /reporte-cowork-pw-sec-g01-g02-\d{4}-\d{2}-\d{2}\.html"$/);
    const html = await response.text();
    assert.match(html, /^<!DOCTYPE html>/i);
    // Sin evento `delivery`: se consulta la entrega heredada.
    assert.deepEqual(legacyCalls, ["cowork-pw-sec-g01-g02"]);
  });
});

test("GET /api/runs/:session/report no consulta la entrega heredada si hay evento delivery", async () => {
  await withServer(async (request, legacyCalls) => {
    const response = await request("/syn-override/report");
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes("pull/200"));
    assert.deepEqual(legacyCalls, []);
  });
});

test("R24: GET /api/runs aplica la entrega heredada como el reporte: sin evento delivery, sale delivered", async () => {
  const legacy: Delivery = { prs: ["https://github.com/chermosillo-lkmx/app/pull/113"], summary: "Listo", at: Date.UTC(2026, 10, 27, 14) };
  await withServer(async (request, legacyCalls) => {
    const body = await (await request(`?workflowId=${PW_WORKFLOW_ID}`)).json() as { items: { session: string; outcome: string }[] };
    const viewHeader = body.items.find((r) => r.session === "cowork-pw-view-header");
    assert.equal(viewHeader?.outcome, "delivered");
    assert.ok(legacyCalls.includes("cowork-pw-view-header"));
    // El veredicto del panel coincide con el del reporte de la misma sesión.
    const html = await (await request("/cowork-pw-view-header/report")).text();
    assert.ok(html.includes("Entregado"));
  }, legacy);
});

test("R24: GET /api/runs no consulta la entrega heredada de una sesión con evento delivery", async () => {
  await withServer(async (request, legacyCalls) => {
    const body = await (await request("?workflowId=wf-sintetico")).json() as { items: { session: string; outcome: string }[] };
    assert.ok(body.items.some((r) => r.session === "syn-override"));
    assert.ok(!legacyCalls.includes("syn-override"));
  });
});

test("entrega heredada: un buscador por petición y recibe el lanzamiento de la sesión", async () => {
  await withServer(async (request, legacyCalls, lookups) => {
    await request(`?workflowId=${PW_WORKFLOW_ID}`);
    assert.equal(lookups.created, 1, "el listado de worktrees se cachea por petición");
    assert.ok(legacyCalls.length >= 2);
    assert.deepEqual(lookups.runs.get("cowork-pw-view-header"), { createdAt: 1795736337965 });
    await request("/cowork-pw-view-header/report");
    assert.equal(lookups.created, 2);
  });
});
