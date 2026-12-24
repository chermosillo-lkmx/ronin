import { strict as assert } from "node:assert";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import type { WorkflowConfig } from "../workflow.js";
import { canonicalApiDesignStage, withApiDesignStage } from "./api-design-stage.js";

const BUILDER = "/opt/x/tools/backend-builder";
const APIS = [{ repo: "ant-liebre-api" }, { repo: "monorepo" }];
const withImpl = (): WorkflowConfig => ({
  stages: [
    { key: "planning", label: "Plan", icon: "P" },
    { key: "implementing", label: "Impl", icon: "I", role: "impl" },
  ],
  verifyAfter: ["implementing"],
});

test("canonical stage has the contract fields and an absolute verifyCmd", () => {
  const s = canonicalApiDesignStage(BUILDER);
  assert.equal(s.key, "api-design");
  assert.equal(s.label, "Definir API");
  assert.equal(s.icon, "📐");
  assert.equal(s.executor, "claude");
  assert.equal(s.maxRetries, 10);
  assert.equal(s.verifyCmd, "/opt/x/scripts/api-design-gate.sh");
  assert.ok(isAbsolute(s.verifyCmd!));
  assert.match(s.instruction!, /api-design\.json/);
  assert.match(s.instruction!, /validated/);
  assert.equal(s.summary, "Contrato del API (rutas, body, respuesta, errores y tablas) aprobado por César antes de planear.");
});

test("inserted first for an API repo with an impl stage, without mutating the input", () => {
  const cfg = withImpl();
  const before = structuredClone(cfg);
  const out = withApiDesignStage(cfg, "ant-liebre-api", APIS, BUILDER);
  assert.deepEqual(out.stages.map((s) => s.key), ["api-design", "planning", "implementing"]);
  assert.deepEqual(out.verifyAfter, ["implementing"]);
  assert.deepEqual(cfg, before);
  assert.notEqual(out, cfg);
});

test("same object when repo is outside the list, undefined, or no impl stage", () => {
  const cfg = withImpl();
  assert.equal(withApiDesignStage(cfg, "ant-liebre-data-extraction-contpaqi", APIS, BUILDER), cfg);
  assert.equal(withApiDesignStage(cfg, undefined, APIS, BUILDER), cfg);
  const noImpl: WorkflowConfig = { stages: [{ key: "review", label: "R", icon: "R" }], verifyAfter: [] };
  assert.equal(withApiDesignStage(noImpl, "monorepo", APIS, BUILDER), noImpl);
});

test("left identical when api-design already exists", () => {
  const cfg = withImpl();
  cfg.stages.unshift({ key: "api-design", label: "Mío", icon: "X", instruction: "custom" });
  const before = JSON.stringify(cfg);
  const out = withApiDesignStage(cfg, "monorepo", APIS, BUILDER);
  assert.equal(out, cfg);
  assert.equal(JSON.stringify(out), before);
});

test("la instrucción usa el epv de la carpeta configurada y manda la revisión al inspector de Ronin", () => {
  const s = canonicalApiDesignStage("/srv/otro builder/tools/backend-builder", "http://127.0.0.1:9123");
  assert.match(s.instruction!, /`\/srv\/otro builder\/tools\/backend-builder\/epv`/);
  assert.doesNotMatch(s.instruction!, /~\/code\/claude-cowork/);
  assert.doesNotMatch(s.instruction!, /8071/);
  assert.match(s.instruction!, /inspector de Ronin/);
  assert.match(s.instruction!, /http:\/\/127\.0\.0\.1:9123/);
  // Sin URL explícita, la del puerto que dice el config.json del builder (8071 si no hay).
  assert.match(canonicalApiDesignStage(BUILDER).instruction!, /`\/opt\/x\/tools\/backend-builder\/epv`[\s\S]*http:\/\/127\.0\.0\.1:8071/);
});
