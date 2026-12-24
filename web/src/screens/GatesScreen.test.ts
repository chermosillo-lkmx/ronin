import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("GatesScreen permite cancelar una entrada de la cola", () => {
  const source = readFileSync(new URL("./GatesScreen.tsx", import.meta.url), "utf8");
  assert.match(source, /snapshot\.queue\.map[\s\S]*setConfirmation\(\{ action: "cancel", gate \}\)/);
});

test("GatesScreen permite pasar (override) una entrada de la cola", () => {
  const source = readFileSync(new URL("./GatesScreen.tsx", import.meta.url), "utf8");
  const cola = source.slice(source.indexOf("snapshot.queue.map"));
  assert.match(cola, /setConfirmation\(\{ action: "pass", gate \}\)/);
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GatesScreen, SkipRejectDialog } from "./GatesScreen";
import type { GatesSnapshot } from "../types";

const SNAPSHOT: GatesSnapshot = {
  running: [],
  queue: [],
  slots: { heavy: { max: 2, used: 0, free: 2 }, light: { max: 4, used: 0, free: 4 } },
  skips: [
    { session: "cowork-libre", reason: "solo cambia la lógica interna del cálculo", at: 1_000, rejectable: true },
    {
      session: "cowork-tarde", reason: "sin cambios de rutas ni respuestas en este ciclo", rejectable: false,
      blockedReason: "Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega.",
    },
  ],
};

test("GatesScreen lista los skips de contrato con su motivo y Rechazar skip", () => {
  const html = renderToStaticMarkup(createElement(GatesScreen, { initial: SNAPSHOT }));
  assert.match(html, /Skips de contrato · 2/);
  assert.match(html, /cowork-libre[\s\S]*solo cambia la lógica interna del cálculo[\s\S]*<button[^>]*>Rechazar skip<\/button>/);
  const tarde = html.slice(html.indexOf("cowork-tarde"));
  assert.match(tarde, /<button[^>]*disabled=""[^>]*>Rechazar skip<\/button>/);
  assert.match(tarde, /Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega\./);
  assert.doesNotMatch(html.slice(html.indexOf("Skips de contrato")), /style=/);
});

test("GatesScreen sin skips muestra la fila vacía", () => {
  const html = renderToStaticMarkup(createElement(GatesScreen, { initial: { ...SNAPSHOT, skips: [] } }));
  assert.match(html, /Skips de contrato · 0/);
  assert.match(html, /Ninguna sesión declaró un skip de contrato\./);
});

test("el diálogo de rechazo exige un motivo", () => {
  const props = { skip: SNAPSHOT.skips[0]!, reason: "", busy: false, onReason: () => {}, onCancel: () => {}, onConfirm: () => {} };
  const empty = renderToStaticMarkup(createElement(SkipRejectDialog, props));
  assert.match(empty, /<textarea(?=[^>]*required="")(?=[^>]*id="ron-gates-skip-reason")/);
  assert.match(empty, /<label[^>]*for="ron-gates-skip-reason"/);
  assert.match(empty, /<button[^>]*disabled=""[^>]*>Rechazar skip<\/button>/);
  const blank = renderToStaticMarkup(createElement(SkipRejectDialog, { ...props, reason: "   " }));
  assert.match(blank, /<button[^>]*disabled=""[^>]*>Rechazar skip<\/button>/);
  const filled = renderToStaticMarkup(createElement(SkipRejectDialog, { ...props, reason: "falta el campo x" }));
  assert.doesNotMatch(filled, /<button[^>]*disabled=""[^>]*>Rechazar skip<\/button>/);
  assert.match(filled, /solo cambia la lógica interna del cálculo/);
});

test("el error de rechazar skip se ve dentro del diálogo (no detrás del fondo modal)", () => {
  const props = { skip: SNAPSHOT.skips[0]!, reason: "falta x", busy: false, onReason: () => {}, onCancel: () => {}, onConfirm: () => {} };
  const ok = renderToStaticMarkup(createElement(SkipRejectDialog, props));
  assert.doesNotMatch(ok, /role="alert"/);
  assert.doesNotMatch(ok, /aria-describedby/);
  const html = renderToStaticMarkup(createElement(SkipRejectDialog, { ...props, error: "HTTP 409: ya pasó la etapa PR" }));
  const dialog = html.slice(html.indexOf('role="dialog"'));
  assert.match(dialog, /<p[^>]*id="ron-gates-skip-error"[^>]*role="alert"[^>]*>HTTP 409: ya pasó la etapa PR<\/p>/);
  assert.match(dialog, /<textarea(?=[^>]*aria-describedby="ron-gates-skip-error")(?=[^>]*aria-invalid="true")/);
  const source = readFileSync(new URL("./GatesScreen.tsx", import.meta.url), "utf8");
  assert.match(source, /error=\{skipError\}/, "GatesScreen pasa el error al diálogo");
  const section = readFileSync(new URL("../components/api-contract/ApiContractSection.tsx", import.meta.url), "utf8");
  assert.match(section, /error=\{error\}/, "SkipView pasa el error al diálogo");
});

test("los diálogos de gates usan el manejo de foco compartido (Escape, Tab atrapado, foco de vuelta)", () => {
  const source = readFileSync(new URL("./GatesScreen.tsx", import.meta.url), "utf8");
  const dialogs = source.match(/<section ref=\{focus\.ref\} onKeyDown=\{focus\.onKeyDown\}[^>]*role="dialog" aria-modal="true"/g) ?? [];
  assert.equal(dialogs.length, 2);
  assert.equal((source.match(/useDialogFocus<HTMLElement>\(\(\) => \{ if \(!busy\) onCancel\(\); \}\)/g) ?? []).length, 2);
});
