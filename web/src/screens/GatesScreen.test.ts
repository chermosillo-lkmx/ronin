import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("GatesScreen permite cancelar una entrada de la cola", () => {
  const source = readFileSync(new URL("./GatesScreen.tsx", import.meta.url), "utf8");
  assert.match(source, /snapshot\.queue\.map[\s\S]*setConfirmation\(\{ action: "cancel", gate \}\)/);
});
