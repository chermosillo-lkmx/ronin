import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "i18n-gate.sh");

test("worktree sin repos de servicio ni catálogo termina SIN-GATE", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-sin-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = spawnSync("bash", [GATE, root], {
    encoding: "utf8",
    env: { ...process.env, I18N_GATE_MAIN_ROOT: root },
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /· no hay repos de servicio bajo .*: nada que gatear/);
  assert.match(result.stdout, /I18N-GATE: SIN-GATE\s*$/);
});

test("un repo Node sin proyecto Python (p. ej. Ronin) con cambios no es un servicio a gatear: SIN-GATE", (t) => {
  // El gate revisa raises/AppError de Python. Ronin corre el gate en su propio worktree (package.json,
  // código en server/ y desktop/): antes caía en «no sé dónde está el código de producto» → FAIL.
  const root = mkdtempSync(join(tmpdir(), "i18n-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(root, "package.json"), "{}\n");
  mkdirSync(join(root, "server"));
  writeFileSync(join(root, "server", "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  writeFileSync(join(root, "server", "b.ts"), "export const b = 2;\n"); // cambio sin rastrear

  const result = spawnSync("bash", [GATE, root], {
    encoding: "utf8",
    env: { ...process.env, I18N_GATE_MAIN_ROOT: root, I18N_GATE_BASE: "main" },
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stdout, /❌/);
  assert.match(result.stdout, /I18N-GATE: SIN-GATE\s*$/);
});
