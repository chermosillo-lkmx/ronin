import assert from "node:assert/strict";
import test from "node:test";
import { MAX_SCALE, MIN_SCALE, STEP, clampScale, fitViewport, isPanTarget, panBy, zoomAt } from "./graph-viewport.js";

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
