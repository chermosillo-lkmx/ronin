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
