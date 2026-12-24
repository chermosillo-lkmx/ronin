import assert from "node:assert/strict";
import test from "node:test";
import { alignNamed, diffSpecs, endpointRows } from "./spec-diff.js";

test("diffSpecs: un escalar cambiado da una diferencia `changed` con antes y después", () => {
  assert.deepEqual(diffSpecs({ summary: "a", method: "GET" }, { summary: "b", method: "GET" }), [
    { path: "summary", kind: "changed", before: "a", after: "b" },
  ]);
});

test("diffSpecs: campo agregado y quitado en body y respuesta, emparejados por `name`", () => {
  const before = {
    body: { fields: [{ name: "amount", type: "number" }, { name: "note", type: "string" }] },
    response: { status: 200, fields: [{ name: "id", type: "uuid" }] },
  };
  const after = {
    body: { fields: [{ name: "amount", type: "number" }, { name: "currency", type: "string" }] },
    response: { status: 200, fields: [{ name: "id", type: "uuid" }, { name: "total", type: "number" }] },
  };
  assert.deepEqual(diffSpecs(before, after), [
    { path: "body.fields.note", kind: "removed", before: { name: "note", type: "string" } },
    { path: "body.fields.currency", kind: "added", after: { name: "currency", type: "string" } },
    { path: "response.fields.total", kind: "added", after: { name: "total", type: "number" } },
  ]);
});

test("diffSpecs: un cambio dentro de un campo nombrado es por campo, no por lista", () => {
  const before = { body: { fields: [{ name: "amount", type: "number", required: true }] } };
  const after = { body: { fields: [{ name: "amount", type: "string", required: true }] } };
  assert.deepEqual(diffSpecs(before, after), [
    { path: "body.fields.amount.type", kind: "changed", before: "number", after: "string" },
  ]);
});

test("diffSpecs: un parámetro renombrado es quitado + agregado", () => {
  const before = { path_params: [{ name: "id", type: "uuid" }] };
  const after = { path_params: [{ name: "invoice_id", type: "uuid" }] };
  assert.deepEqual(diffSpecs(before, after), [
    { path: "path_params.id", kind: "removed", before: { name: "id", type: "uuid" } },
    { path: "path_params.invoice_id", kind: "added", after: { name: "invoice_id", type: "uuid" } },
  ]);
});

test("diffSpecs: el ejemplo anidado se compara como texto, en una sola diferencia", () => {
  const before = { body: { example: { a: 1, nested: { b: [1, 2] } } } };
  const after = { body: { example: { a: 1, nested: { b: [1, 3] } } } };
  const diffs = diffSpecs(before, after);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]!.path, "body.example");
  assert.equal(diffs[0]!.kind, "changed");
  assert.deepEqual(diffSpecs({ body: { example: { a: 1 } } }, { body: { example: { a: 1 } } }), []);
});

test("diffSpecs: errores emparejados por `status`; ausente, null, \"\" y [] cuentan igual", () => {
  const before = { errors: [{ status: 404, type: "NOT_FOUND" }], permission: "", rules: [] };
  const after = { errors: [{ status: 404, type: "NOT_FOUND" }, { status: 409, type: "TAKEN" }], rules: null };
  assert.deepEqual(diffSpecs(before, after), [
    { path: "errors.409", kind: "added", after: { status: 409, type: "TAKEN" } },
  ]);
});

test("diffSpecs: listas de texto se comparan enteras", () => {
  assert.deepEqual(diffSpecs({ rules: ["a"] }, { rules: ["a", "b"] }), [
    { path: "rules", kind: "changed", before: ["a"], after: ["a", "b"] },
  ]);
});

test("diffSpecs: sin antes, todo es agregado; idénticos, nada", () => {
  assert.deepEqual(diffSpecs(undefined, { a: 1 }), [{ path: "", kind: "added", after: { a: 1 } }]);
  assert.deepEqual(diffSpecs({ a: { b: 1 } }, { a: { b: 1 } }), []);
});

test("alignNamed: conserva el orden nuevo e intercala lo quitado", () => {
  const rows = alignNamed(
    [{ name: "a", type: "x" }, { name: "b", type: "x" }, { name: "c", type: "x" }],
    [{ name: "a", type: "x" }, { name: "c", type: "y" }, { name: "d", type: "x" }],
  );
  assert.deepEqual(rows.map((r) => [r.key, r.kind]), [["a", "same"], ["b", "removed"], ["c", "changed"], ["d", "added"]]);
});

test("endpointRows: secciones de hoy contra lo nuevo con su marca", () => {
  const current = {
    id: "e", method: "GET", path: "/a/{id}", summary: "s", permission: "p:read",
    path_params: [{ name: "id", type: "uuid" }],
    response: { status: 200, fields: [{ name: "id", type: "uuid" }, { name: "old", type: "string" }] },
    errors: [{ status: 404 }],
  };
  const spec = {
    id: "e", method: "GET", path: "/a/{id}", summary: "s", permission: "p:write",
    path_params: [{ name: "id", type: "uuid" }],
    response: { status: 200, fields: [{ name: "id", type: "uuid" }, { name: "total", type: "number", required: true }] },
    errors: [{ status: 404 }, { status: 409, type: "CONFLICT" }],
  };
  const sections = endpointRows(current, spec);
  const byTitle = Object.fromEntries(sections.map((s) => [s.title, s.rows.map((r) => [r.key, r.kind, r.before ?? null, r.after ?? null])]));
  assert.deepEqual(byTitle["Permiso"], [["permiso", "changed", "p:read", "p:write"]]);
  assert.deepEqual(byTitle["Respuesta"], [
    ["status", "same", "200", "200"],
    ["id", "same", "uuid", "uuid"],
    ["old", "removed", "string", null],
    ["total", "added", null, "number, requerido"],
  ]);
  // El status ya es la clave de la fila: el valor no lo repite («404 404 · TYPE»).
  assert.deepEqual(byTitle["Errores"], [["404", "same", "sin tipo", "sin tipo"], ["409", "added", null, "CONFLICT"]]);
});
