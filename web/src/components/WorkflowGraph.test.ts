import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { WorkflowGraph } from "./WorkflowGraph.js";
import type { WfStage } from "../types.js";

const STAGES: WfStage[] = [
  { key: "plan", label: "Plan", icon: "📋" },
  { key: "impl", label: "Implementar", icon: "⌨️" },
  { key: "tests", label: "Tests", icon: "🧪" },
];

test("WorkflowGraph sin callbacks se conserva de sólo lectura", () => {
  const html = renderToString(createElement(WorkflowGraph, { stages: STAGES, verifyAfter: ["impl"] }));

  assert.doesNotMatch(html, /wf-graph-add/);
  assert.doesNotMatch(html, /wf-graph-node-interactive/);
  assert.doesNotMatch(html, /role="button"/);
});

test("WorkflowGraph con callbacks muestra inserciones y expone etapas interactivas, no verify", () => {
  const html = renderToString(
    createElement(WorkflowGraph, {
      stages: STAGES,
      verifyAfter: ["impl"],
      onInsertStage: () => {},
      onStageClick: () => {},
    }),
  );

  assert.equal(html.split('aria-label="Insertar etapa después de').length - 1, STAGES.length - 1);
  assert.equal(html.split('aria-label="Agregar etapa al final"').length - 1, 1);
  for (const stage of STAGES) assert.match(html, new RegExp(`data-stage-key="${stage.key}"[^>]*wf-graph-node-interactive`));
  assert.match(html, /data-stage-key="verify:impl"/);
  assert.doesNotMatch(html, /data-stage-key="verify:impl"[^>]*wf-graph-node-interactive/);
});

test("WorkflowGraph muestra el ejecutor y el modelo, y hace visible la herencia", () => {
  const html = renderToString(createElement(WorkflowGraph, {
    stages: [
      { key: "impl", label: "Implementar", icon: "⌨️", executor: "codex", model: "gpt-5.3-codex" },
      { key: "curl", label: "Curl", icon: "🌐" },
    ],
    verifyAfter: [],
  }));

  assert.match(html, /codex · gpt-5\.3-codex/);
  assert.match(html, /hereda del flujo/);
});

test("WorkflowGraph usa las constantes de geometría compartidas", () => {
  const graphSource = readFileSync(new URL("./WorkflowGraph.tsx", import.meta.url), "utf8");

  assert.match(graphSource, /from "\.\/workflow-layout"/);
});

test("WorkflowGraph decide el ajuste automático en el mismo efecto de layout (sin reinicio en un efecto posterior)", () => {
  const graphSource = readFileSync(new URL("./WorkflowGraph.tsx", import.meta.url), "utf8");
  assert.match(graphSource, /shouldAutoFit\(fitGuardRef\.current, stages\.length\)/);
  assert.doesNotMatch(graphSource, /useEffect\(\(\) => \{\s*touchedRef\.current = false;\s*\}, \[stages\.length\]\)/);
});

test("B3 v2: WorkflowGraph pinta dos nodos verify independientes", () => {
  const html = renderToString(createElement(WorkflowGraph, { stages: STAGES, verifyAfter: ["impl", "tests"] }));
  assert.match(html, /data-stage-key="verify:impl"/);
  assert.match(html, /data-stage-key="verify:tests"/);
  assert.equal(html.split("wf-graph-node-verify").length - 1, 2);
});

test("WorkflowGraph muestra controles de zoom y un contenido transformable sin estilos en línea", () => {
  const html = renderToString(createElement(WorkflowGraph, { stages: STAGES, verifyAfter: ["impl"], onInsertStage: () => {}, onStageClick: () => {} }));
  for (const label of ["Alejar", "Acercar", "Ajustar a la vista", "Tamaño real"]) assert.match(html, new RegExp(`<button[^>]*aria-label="${label}"`));
  assert.match(html, /100 %/);
  assert.match(html, /class="wf-graph-content"[^>]*transform="/);
  assert.match(html, /aria-label="grafo del workflow"/);
  assert.doesNotMatch(html, /style=/);
});

const GATE_STAGES: WfStage[] = [
  { key: "impl", label: "Implementar", icon: "⌨️", executor: "codex" },
  { key: "wcag", label: "WCAG 2.2 AA", icon: "♿", verifyCmd: "x", maxRetries: 2, summary: "Accesible" },
];

function nodeHtml(html: string, key: string): string {
  const start = html.indexOf(`data-stage-key="${key}"`);
  const next = html.indexOf("data-stage-key=", start + 10);
  return html.slice(start, next === -1 ? undefined : next);
}

test("WorkflowGraph marca los gates: clase, título, intentos y leyenda", () => {
  const html = renderToString(createElement(WorkflowGraph, { stages: GATE_STAGES, verifyAfter: [] }));
  const gate = nodeHtml(html, "wcag");
  assert.match(gate, /^data-stage-key="wcag"[^>]*wf-graph-node-gate/);
  assert.match(gate, /class="ron-exec-graph-title"[^>]*>◆/);
  assert.match(gate, /Ronin · gate · 2 intentos/);
  assert.doesNotMatch(gate, /reintento/);
  assert.match(gate, /<title>[^<]*Bloquea el avance si falla[^<]*Accesible[^<]*Hasta 2 intentos; al agotarlos pide intervención humana/);
  assert.match(gate, /ron-exec-badge-ronin/);
  const impl = nodeHtml(html, "impl");
  assert.match(impl, /codex/);
  assert.doesNotMatch(impl, /wf-graph-node-gate/);
  assert.match(html, /class="wf-graph-legend"[^>]*>◆ gate: bloquea el avance si falla/);
  assert.doesNotMatch(html, /wf-graph-gate-dot/);
  assert.match(html, /role="group"[^>]*aria-label="grafo del workflow"|aria-label="grafo del workflow"/);
  assert.doesNotMatch(html, /role="img"/);
  assert.doesNotMatch(html, /aria-live/);
});

test("WorkflowGraph: maxRetries son intentos totales; singulariza 1 intento y usa 2 por omisión", () => {
  const one = renderToString(createElement(WorkflowGraph, { stages: [{ key: "g", label: "G", icon: "x", verifyCmd: "x", maxRetries: 1 }], verifyAfter: [] }));
  assert.match(one, /Ronin · gate · 1 intento</);
  assert.match(one, /Hasta 1 intento;/);
  const def = renderToString(createElement(WorkflowGraph, { stages: [{ key: "g", label: "G", icon: "x", verifyCmd: "x" }], verifyAfter: [] }));
  assert.match(def, /Ronin · gate · 2 intentos</);
});

test("T9: el subtítulo largo de un gate se comprime para no salirse del nodo; el corto no", () => {
  const html = renderToString(createElement(WorkflowGraph, {
    stages: [
      { key: "security", label: "Gate de seguridad", icon: "🔒", verifyCmd: "npm audit" },
      { key: "impl", label: "Implementar", icon: "⌨️", executor: "codex" },
    ],
    verifyAfter: [],
  }));
  assert.match(html, /<text[^>]*textLength="138"[^>]*lengthAdjust="spacingAndGlyphs"[^>]*>Ronin · gate · 2 intentos<\/text>/);
  assert.doesNotMatch(html, /textLength="[^"]*"[^>]*>codex<\/text>/);
});
