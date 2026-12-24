import assert from "node:assert/strict";
import test from "node:test";
import {
  INSPECTOR_DEFAULT_WIDTH, INSPECTOR_KEY_STEP, INSPECTOR_MIN_WIDTH, INSPECTOR_RESERVED,
  clampInspectorWidth, inspectorMaxWidth, parseStoredInspectorWidth, persistInspectorWidth,
} from "./useInspectorWidth";

test("constantes del brief", () => {
  assert.equal(INSPECTOR_DEFAULT_WIDTH, 320);
  assert.equal(INSPECTOR_KEY_STEP, 16);
  assert.equal(INSPECTOR_MIN_WIDTH, 280);
  assert.equal(INSPECTOR_RESERVED, 52 + 262);
});

test("clamp: debajo del mínimo sube a 280", () => {
  assert.equal(clampInspectorWidth(100, 1600, INSPECTOR_RESERVED), 280);
});

test("clamp: arriba del 70 % de la ventana baja a 0.7 * ventana", () => {
  assert.equal(clampInspectorWidth(2000, 2000, 0), 1400);
});

test("clamp: el centro conserva 360 px", () => {
  assert.equal(clampInspectorWidth(900, 1200, INSPECTOR_RESERVED), 1200 - 314 - 360);
  assert.equal(inspectorMaxWidth(1200, INSPECTOR_RESERVED), 526);
});

test("clamp: ventana diminuta conserva el mínimo", () => {
  assert.equal(clampInspectorWidth(500, 700, INSPECTOR_RESERVED), 280);
  assert.equal(inspectorMaxWidth(700, INSPECTOR_RESERVED), 280);
});

test("clamp: valor dentro de rango se respeta y redondea", () => {
  assert.equal(clampInspectorWidth(400.4, 1600, INSPECTOR_RESERVED), 400);
});

test("almacenamiento: parsea y rechaza basura", () => {
  assert.equal(parseStoredInspectorWidth("410"), 410);
  assert.equal(parseStoredInspectorWidth(null), INSPECTOR_DEFAULT_WIDTH);
  assert.equal(parseStoredInspectorWidth("abc"), INSPECTOR_DEFAULT_WIDTH);
  assert.equal(parseStoredInspectorWidth("NaN"), INSPECTOR_DEFAULT_WIDTH);
  assert.equal(parseStoredInspectorWidth("-5"), INSPECTOR_DEFAULT_WIDTH);
  assert.equal(parseStoredInspectorWidth("Infinity"), INSPECTOR_DEFAULT_WIDTH);
});

test("persistInspectorWidth escribe el ancho y tolera almacenamiento roto", () => {
  const writes: Array<[string, string]> = [];
  persistInspectorWidth(412, { setItem: (k, v) => void writes.push([k, v]) });
  assert.deepEqual(writes, [["cowork-inspector-width", "412"]]);
  assert.doesNotThrow(() => persistInspectorWidth(412, { setItem() { throw new Error("lleno"); } }));
});
