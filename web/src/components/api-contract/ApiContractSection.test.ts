import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { ApiContractSection, type ContractSectionProps } from "./ApiContractSection.js";
import { createDraftStore } from "./contract-drafts.js";
import { createContractPoller, mergeSnapshot, type ContractSnapshot } from "./useContractPolling.js";
import { contractFixture, endpointFixture, moduleFixture, runningBuilder } from "./fixtures.js";
import type { BuilderModule, OpenApiCheck, SessionContract, SessionFlow } from "../../types.js";

const apiFlow = (status: "pending" | "current" | "done" | "failed" = "current"): SessionFlow => ({
  done: 0, total: 2, stages: [{ key: "api-design", label: "Definir API", status }, { key: "impl", label: "Implementar", status: "pending" }],
});

function render(contract: SessionContract | null, module: BuilderModule | null = null, extra: Partial<ContractSectionProps> = {}, error: string | null = null, hint?: string): string {
  // renderToString escapa comillas y apóstrofos; los tests comparan contra el texto plano.
  return renderToString(createElement(ApiContractSection, {
    session: { name: "s1", flow: apiFlow() },
    initial: { session: "s1", contract, module, error, ...(hint ? { hint } : {}) },
    drafts: createDraftStore(),
    ...extra,
  })).replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("sin etapa api-design y contrato `none` la sección no aparece", () => {
  const html = renderToString(createElement(ApiContractSection, {
    session: { name: "s1", flow: { done: 0, total: 1, stages: [{ key: "impl", label: "Impl", status: "current" }] } },
    initial: { session: "s1", contract: contractFixture({ kind: "none" } as never), module: null, error: null },
    drafts: createDraftStore(),
  }));
  assert.equal(html, "");
});

test("sin etapa api-design pero con contrato publicado, la sección aparece", () => {
  const html = render(contractFixture(), moduleFixture(), { session: { name: "s1" } });
  assert.match(html, /Contrato API/);
  assert.match(html, /LIE-321 Rellenos/);
});

test("`none`: «Esta sesión aún no publica contrato» y el estado de la etapa", () => {
  const html = render(contractFixture({ kind: "none" } as never));
  assert.match(html, /Esta sesión aún no publica contrato/);
  assert.match(text(html), /«Definir API»: en curso/);
});

test("`skip`: la razón y «Rechazar skip» habilitado", () => {
  const html = render(contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna" } as never));
  assert.match(html, /Sólo cambia una consulta interna/);
  assert.match(html, /<button[^>]*>Rechazar skip<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*disabled[^>]*>Rechazar skip/);
});

test("`skip` después del PR: botón deshabilitado con el texto de AFTER_PR", () => {
  const html = render(contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna", prDone: true } as never));
  assert.match(html, /<button[^>]*disabled[^>]*>Rechazar skip<\/button>/);
  assert.match(html, /Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega\./);
  assert.match(html, /aria-describedby="ron-contract-skip-blocked-s1"/);
});

test("`skip` ya rechazado: muestra quién y por qué, y el botón queda deshabilitado", () => {
  const html = render(contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna", rejected: { reason: "sí cambia el body", by: "César", at: 1 } } as never));
  assert.match(text(html), /Rechazado por César: sí cambia el body/);
  assert.match(html, /<button[^>]*disabled[^>]*>Rechazar skip<\/button>/);
});

test("builder `failed`: el error y cómo arrancarlo", () => {
  const html = render(contractFixture({ builder: { ...runningBuilder, state: "failed", error: "no hay python3", hint: "cd tools/backend-builder && python3 server.py" } }));
  assert.match(html, /no hay python3/);
  assert.match(html, /cd tools\/backend-builder &amp;&amp; python3 server.py|cd tools\/backend-builder && python3 server.py/);
});

test("builder que no responde al leer el módulo: error y pista", () => {
  const html = render(contractFixture(), null, {}, "el builder no responde", "python3 server.py");
  assert.match(html, /el builder no responde/);
  assert.match(html, /python3 server.py/);
});

test("`module`: resumen, notas, hilo, listas con estado y enlaces al builder", () => {
  const html = render(contractFixture({ builderUrl: "http://127.0.0.1:9123" }), moduleFixture());
  const plain = text(html);
  assert.match(html, /LIE-321 Rellenos/);
  assert.match(html, /Rellena asientos\./);
  assert.match(html, /Viene del ticket LIE-321\./);
  assert.match(plain, /el agente.*Publiqué el módulo\./);
  assert.match(plain, /POST \/api\/v1\/fills\/searches/);
  assert.match(plain, /En revisión/);
  assert.match(plain, /Aprobado/);
  assert.match(plain, /fill/);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:9123\/#lie_321\/fills_search"[^>]*target="_blank"[^>]*>Abrir en el builder/);
  assert.doesNotMatch(html, /8071/);
  assert.match(plain, /2 pendientes/);
});

test("endpoint: método, ruta, permiso, cambio, parámetros, body, respuesta, errores, tablas, reglas, llamadas y preguntas", () => {
  const plain = text(render(contractFixture(), moduleFixture()));
  for (const piece of ["fills:search", "Nuevo", "line_id", "uuid", "requerido", "202", "LINE_NOT_FOUND", "No existe la línea", "insert", "Una búsqueda por línea.", "ant-ms-i18n: resolver el error", "¿Paginar?"]) {
    assert.ok(plain.includes(piece), `falta ${piece}`);
  }
});

test("endpoint con `previous_spec`: diferencias, nota y autor César", () => {
  const base = endpointFixture();
  const endpoint = endpointFixture({
    revision: 2,
    previous_spec: { ...base.spec, summary: "Antes." },
    spec: { ...base.spec, summary: "Después." },
    change_note: "Aclaré el resumen",
    history: [...base.history, { revision: 2, at: "", note: "Aclaré el resumen", spec: {}, author: "david" }],
  });
  const plain = text(render(contractFixture(), moduleFixture({ endpoints: [endpoint] })));
  assert.match(plain, /Cambios de la revisión 2/);
  assert.match(plain, /Por César: Aclaré el resumen/);
  assert.match(plain, /~ cambiado summary/);
  assert.match(plain, /Antes\./);
  assert.match(plain, /Después\./);
});

test("endpoint con `previous_spec` del agente dice «el agente»", () => {
  const base = endpointFixture();
  const endpoint = endpointFixture({ revision: 2, previous_spec: { ...base.spec, summary: "Antes." }, change_note: "x" });
  assert.match(text(render(contractFixture(), moduleFixture({ endpoints: [endpoint] }))), /Por el agente: x/);
});

const changed = () => {
  const base = endpointFixture();
  return endpointFixture({
    spec: { ...base.spec, change: "change", permission: "fills:write" },
    current: { ...base.spec, change: "change", body: { fields: [{ name: "old_field", type: "string" }] } },
  });
};

test("`change` con `current`: Hoy contra Se va a construir con marcas y texto", () => {
  const html = render(contractFixture(), moduleFixture({ endpoints: [changed()] }), { initialCheck: { state: "match", unchecked: [] } });
  const plain = text(html);
  assert.match(plain, /Hoy/);
  assert.match(plain, /Se va a construir/);
  assert.match(plain, /Cambio/);
  assert.match(html, /aria-hidden="true">\+<\/span><span class="ron-sr">agregado<\/span>/);
  assert.match(html, /aria-hidden="true">−<\/span><span class="ron-sr">quitado<\/span>/);
  assert.match(html, /aria-hidden="true">~<\/span><span class="ron-sr">cambiado<\/span>/);
  assert.match(plain, /Coincide con el servicio corriendo/);
});

test("`change` con OpenAPI que difiere: la línea, las diferencias y el botón para ver al servicio", () => {
  const check: OpenApiCheck = {
    state: "differs", unchecked: ["permission"],
    diffs: [{ where: "body.old_field", kind: "removed", current: "string" }],
    service: { method: "POST", path: "/api/v1/fills/searches", pathParams: [], queryParams: [], body: [], bodyIsArray: false, response: { status: 202, fields: [], isArray: false }, errors: [] },
  };
  const html = render(contractFixture(), moduleFixture({ endpoints: [changed()] }), { initialCheck: check });
  const plain = text(html);
  assert.match(plain, /El servicio dice otra cosa \(sin comparar permiso: el servicio no los expone\)/);
  assert.match(plain, /body\.old_field/);
  assert.match(html, /<button[^>]*aria-expanded="false"[^>]*>Ver lo que dice el servicio<\/button>/);
});

test("`change` sin verificar: copia exacta", () => {
  const plain = text(render(contractFixture(), moduleFixture({ endpoints: [changed()] }), { initialCheck: { state: "unverified", why: "unreachable" } }));
  assert.match(plain, /Sin verificar contra el servicio \(no está corriendo\)/);
  assert.doesNotMatch(plain, /Coincide/);
});

test("`change` sin `current`: «El agente no publicó cómo es hoy»", () => {
  const base = endpointFixture();
  const endpoint = endpointFixture({ spec: { ...base.spec, change: "change" } });
  const plain = text(render(contractFixture(), moduleFixture({ endpoints: [endpoint] })));
  assert.match(plain, /El agente no publicó cómo es hoy/);
  assert.doesNotMatch(plain, /Se va a construir/);
});

test("tabla elegida: columnas, cambio contra la base y enlace al builder", () => {
  const html = render(contractFixture({ builderUrl: "http://127.0.0.1:9123" }), moduleFixture(), { initialSelected: "t:line" });
  const plain = text(html);
  assert.match(plain, /line/);
  assert.match(plain, /amount/);
  assert.match(html, /aria-hidden="true">−<\/span><span class="ron-sr">quitado<\/span>/);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:9123\/#lie_321\/t:line"/);
});

test("no style= in markup, en ningún estado", () => {
  const all = [
    render(contractFixture({ kind: "none" } as never)),
    render(contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna" } as never)),
    render(contractFixture(), moduleFixture()),
    render(contractFixture(), moduleFixture({ endpoints: [changed()] }), { initialCheck: { state: "match", unchecked: [] } }),
    render(contractFixture(), moduleFixture(), { initialSelected: "t:line" }),
  ];
  for (const html of all) assert.doesNotMatch(html, /style=/);
});

test("encabezados en orden: nunca saltan un nivel", () => {
  const html = render(contractFixture(), moduleFixture({ endpoints: [changed()] }), { initialCheck: { state: "match", unchecked: [] } });
  const levels = [...html.matchAll(/<h([1-6])/g)].map((m) => Number(m[1]));
  assert.equal(levels[0], 3);
  for (let i = 1; i < levels.length; i++) assert.ok(levels[i]! <= levels[i - 1]! + 1, `salto h${levels[i - 1]} → h${levels[i]}`);
});

test("poll ok → falla → ok: la vista del módulo y el elemento elegido no cambian; el aviso es cortés", async () => {
  const good = { session: "s1", contract: contractFixture(), module: moduleFixture(), error: null };
  const results = [
    good,
    { session: "s1", contract: contractFixture(), module: null, error: "el builder no responde", hint: "python3 server.py" },
    { session: "s1", contract: null, module: null, error: "No se pudo leer el contrato de la sesión" },
    good,
  ];
  const seen: ContractSnapshot[] = [];
  let state: ContractSnapshot | null = null;
  let i = 0;
  const timers = { set: () => 0, clear: () => {} };
  const poller = createContractPoller({ load: async () => results[i++]!, onResult: (next) => { state = mergeSnapshot(state, next); seen.push(state); }, intervalMs: 3000, timers });
  poller.setVisible(true);
  for (let n = 0; n < 4; n++) { await new Promise((r) => setImmediate(r)); if (n < 3) await poller.refresh(); }
  poller.stop();
  assert.equal(seen.length, 4);

  const view = (snapshot: ContractSnapshot) => renderToString(createElement(ApiContractSection, {
    session: { name: "s1" }, initial: snapshot, initialSelected: "fills_get", drafts: createDraftStore(),
  }));
  const module = (html: string) => html.slice(html.indexOf("ron-contract-module"));
  const [ok1, failModule, failContract, ok2] = seen.map(view);
  for (const html of [failModule, failContract]) {
    assert.match(html, /role="status"[^>]*>.*No se pudo actualizar; mostrando lo último/);
    assert.doesNotMatch(html, /El builder no responde:/);
    assert.equal(module(html), module(ok1!));
    assert.match(html, /aria-current="true"[^>]*><span class="ron-contract-method GET">GET<\/span><span class="ron-contract-item-path">\/api\/v1\/fills\/\{fill_id\}/);
  }
  assert.match(failModule!, /python3 server.py/);
  assert.equal(ok2, ok1);
  assert.doesNotMatch(ok2!, /No se pudo actualizar/);
});

test("sin módulo bueno anterior, un fallo sí muestra que el builder no responde", () => {
  const html = render(contractFixture(), null, {}, "el builder no responde", "python3 server.py");
  assert.match(html, /El builder no responde: el builder no responde/);
  assert.doesNotMatch(html, /mostrando lo último/);
});

test("el kanji EVA queda fuera del nombre accesible del encabezado", () => {
  const html = render(contractFixture({ kind: "none" } as never));
  assert.match(html, /<span class="ron-contract-kanji" aria-hidden="true">契約設計<\/span><h3[^>]*>Contrato API<\/h3>/);
});

test("`skip` rechazado por `david` dice César", () => {
  const plain = text(render(contractFixture({ kind: "skip", reason: "Sólo cambia una consulta interna", rejected: { reason: "sí cambia", by: "david", at: 1 } } as never)));
  assert.match(plain, /Rechazado por César: sí cambia/);
});

test("EVA no pone en mayúsculas las rutas (distinguen mayúsculas) y los estilos de casilla quedan dentro de .ron-contract", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./api-contract.css", import.meta.url), "utf8");
  const rule = /:root\[data-ronin-theme="eva"\] \.ron-contract :is\(([^)]*)\) \{([^}]*)\}/g;
  const literal = [...css.matchAll(rule)].find((match) => /text-transform:\s*none/.test(match[2]));
  assert.ok(literal, "regla EVA con text-transform: none");
  for (const target of [".ron-contract-detail-title code", ".ron-contract-item-path", ".ron-contract-cvn code"]) {
    assert.ok(literal[1].split(",").map((s) => s.trim()).includes(target), target);
  }
  assert.match(literal[2], /letter-spacing:\s*normal/);
  // Ninguna regla de .ron-ce-check sin el prefijo de la sección.
  assert.doesNotMatch(css, /(^|\n|\})\s*\.ron-ce-check/);
});
