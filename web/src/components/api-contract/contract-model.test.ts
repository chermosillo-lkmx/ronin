import assert from "node:assert/strict";
import test from "node:test";
import { builderUrl, changeAuthor, domId, hasApiDesignStage, openApiLine, pendingForCesar } from "./contract-model.js";
import { moduleFixture } from "./fixtures.js";

test("pendingForCesar cuenta endpoints y tablas en `in_review`", () => {
  const module = moduleFixture();
  assert.equal(pendingForCesar(module), 2);
  assert.equal(pendingForCesar({ ...module, tables: undefined }), 1);
  assert.equal(pendingForCesar(null), 0);
});

test("changeAuthor: César si el último historial es de `david`; si no, el agente", () => {
  assert.equal(changeAuthor([{ revision: 1, at: "", note: "", spec: {} }, { revision: 2, at: "", note: "", spec: {}, author: "david" }]), "César");
  assert.equal(changeAuthor([{ revision: 1, at: "", note: "", spec: {}, author: "david" }, { revision: 2, at: "", note: "", spec: {} }]), "el agente");
  assert.equal(changeAuthor([]), "el agente");
});

test("builderUrl: el origen lo dice el server (puerto del config.json); el ancla es #<módulo>/<endpoint o t:tabla>", () => {
  const origin = "http://127.0.0.1:9123";
  assert.equal(builderUrl(origin, "lie_321"), "http://127.0.0.1:9123/#lie_321");
  assert.equal(builderUrl(origin, "lie_321", "fills_search"), "http://127.0.0.1:9123/#lie_321/fills_search");
  assert.equal(builderUrl(origin, "lie_321", "t:journal_entry"), "http://127.0.0.1:9123/#lie_321/t:journal_entry");
  // Sólo loopback; cualquier otra cosa (o nada) → sin enlace.
  for (const bad of [undefined, "", "http://evil.com:8071", "javascript:alert(1)", "http://127.0.0.1:8071/x"]) {
    assert.equal(builderUrl(bad, "lie_321"), null, String(bad));
  }
});

test("openApiLine: coincide sin nada pendiente de comparar", () => {
  assert.deepEqual(openApiLine({ state: "match", unchecked: [] }), { tone: "ok", text: "Coincide con el servicio corriendo" });
});

test("openApiLine: nunca un «Coincide» a secas si algo no se comparó", () => {
  assert.equal(openApiLine({ state: "match", unchecked: ["errors", "permission"] }).text,
    "Coincide con el servicio corriendo (sin comparar errores ni permiso: el servicio no los expone)");
  assert.equal(openApiLine({ state: "match", unchecked: ["permission"] }).text,
    "Coincide con el servicio corriendo (sin comparar permiso: el servicio no los expone)");
});

test("openApiLine: difiere, con y sin calificativo", () => {
  const service = { method: "GET", path: "/a", pathParams: [], queryParams: [], body: [], bodyIsArray: false, response: { status: 200, fields: [], isArray: false }, errors: [] };
  assert.deepEqual(openApiLine({ state: "differs", diffs: [], service, unchecked: [] }), { tone: "warn", text: "El servicio dice otra cosa" });
  assert.equal(openApiLine({ state: "differs", diffs: [], service, unchecked: ["errors"] }).text,
    "El servicio dice otra cosa (sin comparar errores: el servicio no los expone)");
});

test("openApiLine: sin verificar por cada motivo, salvo operación no encontrada o irresoluble", () => {
  for (const why of ["no-url", "unreachable", "timeout", "invalid-json"] as const) {
    assert.deepEqual(openApiLine({ state: "unverified", why }), { tone: "muted", text: "Sin verificar contra el servicio (no está corriendo)" });
  }
  for (const why of ["operation-not-found", "unresolvable"] as const) {
    assert.deepEqual(openApiLine({ state: "unverified", why }), { tone: "muted", text: "No se pudo comparar con el servicio" });
  }
  assert.deepEqual(openApiLine(null), { tone: "muted", text: "No se pudo comparar con el servicio" });
});

test("hasApiDesignStage mira la etapa `api-design` del flujo", () => {
  assert.equal(hasApiDesignStage(undefined), false);
  assert.equal(hasApiDesignStage({ done: 0, total: 1, stages: [{ key: "api-design", label: "Definir API", status: "pending" }] }), true);
  assert.equal(hasApiDesignStage({ done: 0, total: 1, stages: [{ key: "impl", label: "Impl", status: "pending" }] }), false);
});

test("domId limpia nombres libres para usarlos como id", () => {
  assert.equal(domId("ron-contract-title", "mi sesión.1"), "ron-contract-title-mi-sesi-n-1");
  assert.equal(domId("ron-contract-tb", "s1", "t:line"), "ron-contract-tb-s1-t-line");
});
