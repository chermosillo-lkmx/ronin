import assert from "node:assert/strict";
import test from "node:test";
import { THEME_STORAGE_KEY, applyRoninTheme, readRoninTheme, terminalThemeFor, writeRoninTheme } from "./ronin-theme.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    data,
  };
}

test("sin preferencia guardada el tema es nocturne (EVA está apagado por defecto)", () => {
  assert.equal(readRoninTheme(memoryStorage()), "nocturne");
});

test("lee eva cuando está guardado y descarta valores desconocidos", () => {
  assert.equal(readRoninTheme(memoryStorage({ [THEME_STORAGE_KEY]: "eva" })), "eva");
  assert.equal(readRoninTheme(memoryStorage({ [THEME_STORAGE_KEY]: "rosa" })), "nocturne");
});

test("un almacenamiento que lanza no rompe la lectura ni la escritura", () => {
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(readRoninTheme(broken), "nocturne");
  assert.doesNotThrow(() => writeRoninTheme(broken, "eva"));
});

test("writeRoninTheme persiste el valor", () => {
  const storage = memoryStorage();
  writeRoninTheme(storage, "eva");
  assert.equal(storage.data.get(THEME_STORAGE_KEY), "eva");
});

test("applyRoninTheme pone y quita el atributo del documento", () => {
  const attrs = new Map<string, string>();
  const root = {
    setAttribute: (key: string, value: string) => { attrs.set(key, value); },
    removeAttribute: (key: string) => { attrs.delete(key); },
  };
  applyRoninTheme(root, "eva");
  assert.equal(attrs.get("data-ronin-theme"), "eva");
  applyRoninTheme(root, "nocturne");
  assert.equal(attrs.has("data-ronin-theme"), false);
});

test("las terminales cambian de paleta con el tema", () => {
  assert.deepEqual(terminalThemeFor("nocturne"), { background: "#0d1117", foreground: "#d7dee8", cursor: "#7ee787" });
  const eva = terminalThemeFor("eva");
  assert.equal(eva.background, "#060405");
  assert.equal(eva.cursor, "#f08724");
});
