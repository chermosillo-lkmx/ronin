import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("electron-builder empaqueta y desempaqueta scripts", () => {
  const config = readFileSync(
    fileURLToPath(new URL("../../../electron-builder.yml", import.meta.url)),
    "utf8",
  );
  const files = /^files:\n((?: {2}-.+\n)*)/m.exec(config)?.[1] ?? "";
  const asarUnpack = /^asarUnpack:\n((?: {2}-.+\n)*)/m.exec(config)?.[1] ?? "";

  assert.match(files, /^\s+- scripts\/\*\*\/\*\s*$/m);
  assert.match(asarUnpack, /^\s+- scripts\/\*\*\/\*\s*$/m);
});
