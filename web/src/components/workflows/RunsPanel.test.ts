import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { RunsPanel, runVerdict, runsBody } from "./RunsPanel.js";
import type { RunSummary } from "../../types.js";

const T0 = Date.UTC(2026, 10, 20, 15);
const runs: RunSummary[] = [
  { session: "cowork-pw-sec-g01-g02", repo: "procedureworks", workflowId: "wf-1", startedAt: T0, closed: false, outcome: "blocked", blockedAt: "security", blockedLabel: "Gate de seguridad" },
  { session: "cowork-pw-view-header", repo: "procedureworks", workflowId: "wf-1", ticket: "PW-42", startedAt: T0 - 86_400_000, endedAt: T0 - 86_400_000 + 95 * 60_000, closed: true, outcome: "delivered" },
];

const count = (html: string, s: string) => html.split(s).length - 1;

test("RunsPanel lista las ejecuciones con veredicto y botón de exportar", () => {
  const html = renderToString(createElement(RunsPanel, { workflowId: "wf-1", initialRuns: runs }));
  assert.match(html, /<section[^>]*class="wf-runs"[^>]*aria-label="Ejecuciones"/);
  assert.ok(html.includes("Bloqueado en Gate de seguridad"));
  assert.equal(count(html, "Exportar reporte"), 2);
  assert.ok(html.includes("wf-run-blocked"));
  assert.ok(html.includes("wf-run-delivered"));
  assert.ok(html.includes("PW-42"));
  assert.ok(html.includes("cowork-pw-sec-g01-g02"));
  assert.ok(html.includes("1 h 35 min"));
  assert.ok(!html.includes("style="));
});

test("RunsPanel sin ejecuciones muestra el mensaje vacío", () => {
  const html = renderToString(createElement(RunsPanel, { workflowId: "wf-1", initialRuns: [] }));
  assert.ok(html.includes("Sin ejecuciones registradas de este workflow en los últimos 6 meses."));
  assert.equal(count(html, "Exportar reporte"), 0);
});

test("runVerdict usa el texto exacto del servidor", () => {
  const base = { session: "s", repo: "r", startedAt: 0, closed: false };
  assert.equal(runVerdict({ ...base, outcome: "delivered" }), "Entregado");
  assert.equal(runVerdict({ ...base, outcome: "delivered-intervention" }), "Entregado con intervención humana");
  assert.equal(runVerdict({ ...base, outcome: "blocked", blockedAt: "security" }), "Bloqueado en security");
  assert.equal(runVerdict({ ...base, outcome: "blocked", blockedAt: "security", blockedLabel: "Gate de seguridad" }), "Bloqueado en Gate de seguridad");
  assert.equal(runVerdict({ ...base, outcome: "done-no-pr" }), "Terminado sin PR registrado");
  assert.equal(runVerdict({ ...base, outcome: "running" }), "En curso");
  assert.equal(runVerdict({ ...base, outcome: "closed-unfinished" }), "Cerrado sin terminar");
});

test("attachmentFilename lee el nombre del header o devuelve null", async () => {
  const { attachmentFilename } = await import("../../api.js");
  assert.equal(attachmentFilename('attachment; filename="reporte-cowork-x-2026-12-16.html"'), "reporte-cowork-x-2026-12-16.html");
  assert.equal(attachmentFilename("attachment"), null);
  assert.equal(attachmentFilename(null), null);
});

test("runsBody: un error de la lista no muestra también el mensaje vacío", () => {
  assert.equal(runsBody(null, null), "loading");
  assert.equal(runsBody(null, "boom"), "error");
  assert.equal(runsBody([], "boom"), "error");
  assert.equal(runsBody([], null), "empty");
  assert.equal(runsBody(runs, null), "list");
});

test("downloadRunReport libera la URL del blob 5 s después, no de inmediato", async (t) => {
  const { downloadRunReport, REPORT_URL_REVOKE_MS } = await import("../../api.js");
  assert.equal(REPORT_URL_REVOKE_MS, 5000);
  const revoked: string[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fetch: g.fetch, document: g.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  t.after(() => { g.fetch = saved.fetch; g.document = saved.document; URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  g.fetch = async () => new Response("<html></html>", { headers: { "content-disposition": 'attachment; filename="r.html"' } });
  g.document = { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } };
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = (u: string) => { revoked.push(u); };
  await downloadRunReport("s");
  t.mock.timers.tick(4999);
  assert.deepEqual(revoked, []);
  t.mock.timers.tick(1);
  assert.deepEqual(revoked, ["blob:x"]);
});
