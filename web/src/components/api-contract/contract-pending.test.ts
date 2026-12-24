import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { contractPending, pendingBadgeText, pollPendingOnce } from "./contract-pending.js";
import { FlowProgress } from "../sessions/FlowProgress.js";
import { SessionRows } from "../sessions/SessionContext.js";
import { contractFixture, moduleFixture } from "./fixtures.js";
import type { SessionFlow, TmuxSessionInfo } from "../../types.js";

const flow: SessionFlow = { done: 0, total: 2, stages: [
  { key: "api-design", label: "Definir API", status: "current" },
  { key: "impl", label: "Implementar", status: "pending" },
] };

test("pendingBadgeText: singular y plural", () => {
  assert.equal(pendingBadgeText(1), "1 pendiente de César en el contrato");
  assert.equal(pendingBadgeText(3), "3 pendientes de César en el contrato");
});

test("pending badge count: la etapa «Definir API» lleva el contador con texto accesible", () => {
  const html = renderToString(createElement(FlowProgress, { flow, now: 0, apiPending: 2 }));
  assert.match(html, /<span class="ron-contract-badge"><span aria-hidden="true">2<\/span><span class="ron-sr">2 pendientes de César en el contrato<\/span><\/span>/);
  // Sólo en la etapa api-design, una vez.
  assert.equal([...html.matchAll(/ron-contract-badge/g)].length, 1);
  assert.ok(html.indexOf("ron-contract-badge") > html.indexOf("Definir API"));
  assert.ok(html.indexOf("ron-contract-badge") < html.indexOf("Implementar"));
});

test("pending badge count: sin pendientes no hay badge", () => {
  assert.doesNotMatch(renderToString(createElement(FlowProgress, { flow, now: 0, apiPending: 0 })), /ron-contract-badge/);
  assert.doesNotMatch(renderToString(createElement(FlowProgress, { flow, now: 0 })), /ron-contract-badge/);
});

test("pending badge count: la sesión en la lista lleva el contador", () => {
  const session: TmuxSessionInfo = { name: "s-api", kind: "managed", windows: 1, panes: [], createdAt: 0, attached: false, adopted: false, flow };
  contractPending.set("s-api", 3);
  try {
    const html = renderToString(createElement(SessionRows, { sessions: [session], selected: null, onSelect: () => {}, onEditPresentation: () => {} }));
    assert.match(html, /ron-contract-badge/);
    assert.match(html, /3 pendientes de César en el contrato/);
  } finally {
    contractPending.set("s-api", 0);
  }
  const none = renderToString(createElement(SessionRows, { sessions: [session], selected: null, onSelect: () => {}, onEditPresentation: () => {} }));
  assert.doesNotMatch(none, /ron-contract-badge/);
});

test("pollPendingOnce: cuenta sólo sesiones con «Definir API» y módulo publicado", async () => {
  const sessions = [
    { name: "a", flow },
    { name: "b", flow: { ...flow, stages: [{ key: "impl", label: "Impl", status: "current" as const }] } },
    { name: "c", flow },
  ];
  const asked: string[] = [];
  await pollPendingOnce(sessions, {
    getSessionContract: async (name) => { asked.push(name); return name === "a" ? contractFixture() : contractFixture({ kind: "none" } as never); },
    builderGet: async <T,>() => moduleFixture() as T,
  });
  assert.deepEqual(asked, ["a", "c"]);
  assert.equal(contractPending.get("a"), 2);
  assert.equal(contractPending.get("c"), 0);
  contractPending.set("a", 0);
});
