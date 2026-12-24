import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { InspectorResizer, finishDrag, widthForDrag, widthForKey } from "./InspectorResizer";

const W = 1600;

test("marcado: ARIA completo y sin style=", () => {
  const html = renderToString(createElement(InspectorResizer, { width: 320, onChange() {}, onReset() {} }));
  assert.match(html, /role="separator"/);
  assert.match(html, /aria-orientation="vertical"/);
  assert.match(html, /aria-label="Ancho del inspector"/);
  assert.match(html, /aria-valuenow="320"/);
  assert.match(html, /aria-valuemin="280"/);
  assert.match(html, /aria-valuemax="/);
  assert.match(html, /tabindex="0"/);
  assert.doesNotMatch(html, /style=/);
});

test("teclas: flechas ±16 (izquierda ensancha)", () => {
  assert.equal(widthForKey("ArrowLeft", 320, W), 336);
  assert.equal(widthForKey("ArrowRight", 320, W), 304);
});

test("teclas: Home/End dan mínimo/máximo, y se acota", () => {
  assert.equal(widthForKey("Home", 400, W), 280);
  assert.equal(widthForKey("End", 400, W), Math.min(0.7 * W, W - 314 - 360));
  assert.equal(widthForKey("ArrowRight", 280, W), 280);
  assert.equal(widthForKey("ArrowLeft", 526, 1200), 526);
});

test("teclas: otras teclas no hacen nada", () => {
  assert.equal(widthForKey("a", 320, W), null);
});

test("arrastre: mover a la izquierda ensancha", () => {
  assert.equal(widthForDrag(320, 1000, 940, W), 380);
  assert.equal(widthForDrag(320, 1000, 1100, W), 280);
});

test("finishDrag es idempotente: persiste una sola vez, al soltar", () => {
  const first = finishDrag({ x: 1000, width: 320, last: 380 });
  assert.deepEqual(first, { state: null, commit: 380 });
  assert.deepEqual(finishDrag(first.state), { state: null, commit: null });
});

test("el separador queda fuera del contenedor con scroll", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../DesktopApp.tsx", import.meta.url), "utf8");
  const resizer = src.indexOf("<InspectorResizer");
  const scroll = src.indexOf('<div className="ronin-inspector-scroll">');
  assert.ok(resizer > -1 && scroll > resizer);
  assert.match(src, /<\/ViewErrorBoundary><\/div><\/aside>/);
});

test("desmontar a media arrastre quita data-resizing de .ronin-desktop", async () => {
  const { cleanupResizing } = await import("./InspectorResizer");
  const removed: string[] = [];
  const desktop = { removeAttribute: (name: string) => { removed.push(name); } };
  const drag = { current: { x: 1000, width: 320, last: 380 } as { x: number; width: number; last: number } | null };
  const held = { current: desktop as typeof desktop | null };
  cleanupResizing(drag, held);
  assert.deepEqual(removed, ["data-resizing"]);
  assert.equal(drag.current, null);
  assert.equal(held.current, null);
  // Sin arrastre en curso no toca nada.
  cleanupResizing(drag, { current: desktop });
  assert.deepEqual(removed, ["data-resizing"]);
  // Y el componente lo llama al desmontarse.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./InspectorResizer.tsx", import.meta.url), "utf8");
  assert.match(src, /useEffect\(\(\) => \(\) => cleanupResizing\(drag, desktop\), \[\]\)/);
});
