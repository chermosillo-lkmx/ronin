import { strict as assert } from "node:assert";
import { test } from "node:test";
import { captureTrigger, dialogKeyDown, type DialogKey, type FocusTarget } from "./dialog-focus";

function key(k: string, shiftKey = false): DialogKey & { prevented: boolean } {
  const event = { key: k, shiftKey, prevented: false, preventDefault() { event.prevented = true; } };
  return event;
}

function items(names: string[], focused: string[]): FocusTarget[] {
  return names.map((name) => ({ focus: () => void focused.push(name) }));
}

test("dialogKeyDown: Escape llama onClose", () => {
  let closed = 0;
  const event = key("Escape");
  dialogKeyDown(event, [], null, () => { closed += 1; });
  assert.equal(closed, 1);
  assert.equal(event.prevented, true);
});

test("dialogKeyDown: Tab en el último vuelve al primero; en medio no interviene", () => {
  const focused: string[] = [];
  const list = items(["motivo", "volver", "rechazar"], focused);
  const middle = key("Tab");
  dialogKeyDown(middle, list, list[1], () => assert.fail("no cierra"));
  assert.equal(middle.prevented, false);
  const last = key("Tab");
  dialogKeyDown(last, list, list[2], () => assert.fail("no cierra"));
  assert.equal(last.prevented, true);
  assert.deepEqual(focused, ["motivo"]);
});

test("dialogKeyDown: Shift+Tab en el primero va al último", () => {
  const focused: string[] = [];
  const list = items(["motivo", "volver", "rechazar"], focused);
  const first = key("Tab", true);
  dialogKeyDown(first, list, list[0], () => {});
  assert.equal(first.prevented, true);
  assert.deepEqual(focused, ["rechazar"]);
});

test("dialogKeyDown: con el foco fuera del diálogo, Tab entra al primero y Shift+Tab al último", () => {
  const focused: string[] = [];
  const list = items(["a", "b"], focused);
  dialogKeyDown(key("Tab"), list, { focus() {} }, () => {});
  dialogKeyDown(key("Tab", true), list, null, () => {});
  assert.deepEqual(focused, ["a", "b"]);
});

test("dialogKeyDown: otras teclas no hacen nada", () => {
  const focused: string[] = [];
  const event = key("a");
  dialogKeyDown(event, items(["a"], focused), null, () => assert.fail("no cierra"));
  assert.equal(event.prevented, false);
  assert.deepEqual(focused, []);
});

test("captureTrigger: al cerrar devuelve el foco al disparador", () => {
  let focused = 0;
  const restore = captureTrigger({ focus: () => { focused += 1; }, isConnected: true });
  restore();
  assert.equal(focused, 1);
});

test("captureTrigger: no enfoca un disparador desconectado ni algo sin focus", () => {
  let focused = 0;
  captureTrigger({ focus: () => { focused += 1; }, isConnected: false })();
  captureTrigger(null)();
  captureTrigger({})();
  assert.equal(focused, 0);
});
