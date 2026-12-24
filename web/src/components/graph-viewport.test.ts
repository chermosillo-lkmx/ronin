import assert from "node:assert/strict";
import test from "node:test";
import { CONTROLS_RESERVE, MAX_SCALE, MIN_SCALE, STEP, clampScale, fitContentWidth, fitViewport, isPanTarget, legendWidth, panBy, wheelMode, zoomAt } from "./graph-viewport.js";

test("constantes de zoom", () => {
  assert.equal(MIN_SCALE, 0.25);
  assert.equal(MAX_SCALE, 3);
  assert.equal(STEP, 1.2);
  assert.equal(clampScale(10), 3);
  assert.equal(clampScale(0.01), 0.25);
  assert.equal(clampScale(1.5), 1.5);
});

test("zoomAt mantiene fijo el punto bajo el cursor", () => {
  assert.deepEqual(zoomAt({ scale: 1, tx: 0, ty: 0 }, 2, 100, 50), { scale: 2, tx: -100, ty: -50 });
});

test("zoomAt acota la escala entre 25 % y 300 %", () => {
  assert.equal(zoomAt({ scale: 1, tx: 0, ty: 0 }, 100, 0, 0).scale, 3);
  assert.equal(zoomAt({ scale: 1, tx: 0, ty: 0 }, 0.001, 0, 0).scale, 0.25);
});

test("panBy desplaza la traslación", () => {
  assert.deepEqual(panBy({ scale: 2, tx: 10, ty: 5 }, -3, 4), { scale: 2, tx: 7, ty: 9 });
});

test("fitViewport reduce para que quepa y centra en vertical", () => {
  const v = fitViewport({ w: 2000, h: 200 }, { w: 1000, h: 400 });
  const expected = (1000 - 48) / 2000;
  assert.ok(Math.abs(v.scale - expected) < 1e-9);
  assert.ok(Math.abs(v.ty - (400 - 200 * v.scale) / 2) < 1e-9);
  assert.ok(Math.abs(v.tx - (1000 - 2000 * v.scale) / 2) < 1e-9);
});

test("fitViewport no amplía contenido pequeño", () => {
  assert.equal(fitViewport({ w: 300, h: 100 }, { w: 1000, h: 400 }).scale, 1);
});

test("isPanTarget excluye nodos e inserciones", () => {
  assert.equal(isPanTarget({ closest: (sel: string) => (sel.includes(".wf-graph-node") ? {} : null) }), false);
  assert.equal(isPanTarget({ closest: () => null }), true);
});

test("fitViewport reserva arriba el alto de los controles de zoom", () => {
  const frame = { w: 1000, h: 400 };
  const v = fitViewport({ w: 300, h: 100 }, frame, 24, CONTROLS_RESERVE);
  assert.ok(CONTROLS_RESERVE >= 44, "los controles miden ~34 px más 10 px de margen");
  assert.ok(v.ty >= CONTROLS_RESERVE, "el contenido no empieza bajo los controles");
  const tall = fitViewport({ w: 300, h: 1000 }, frame, 24, CONTROLS_RESERVE);
  assert.ok(Math.abs(tall.ty - CONTROLS_RESERVE) < 1e-9);
  assert.ok(Math.abs(tall.scale - (400 - CONTROLS_RESERVE - 24) / 1000) < 1e-9);
});

test("fitContentWidth toma la leyenda si es más ancha que la fila", () => {
  const legend = legendWidth("◆ gate: bloquea el avance si falla");
  assert.ok(legend > 182, "la leyenda es más ancha que un solo nodo");
  assert.equal(fitContentWidth(182, legend), legend + 16);
  assert.equal(fitContentWidth(2000, legend), 2016);
  assert.equal(fitContentWidth(182, 0), 198);
});

test("wheelMode: Ctrl/⌘ hace zoom; la rueda sola sólo mueve dentro del lienzo de flujos", () => {
  assert.equal(wheelMode({ ctrlKey: true, metaKey: false }, false), "zoom");
  assert.equal(wheelMode({ ctrlKey: false, metaKey: true }, true), "zoom");
  assert.equal(wheelMode({ ctrlKey: false, metaKey: false }, true), "pan");
  assert.equal(wheelMode({ ctrlKey: false, metaKey: false }, false), "scroll");
});
