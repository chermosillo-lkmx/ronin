import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createDraftStore, draftKey, useContractDraft, type DraftStore } from "./contract-drafts.js";
import { ApiContractSection } from "./ApiContractSection.js";
import { contractFixture, moduleFixture } from "./fixtures.js";
import type { BuilderModule } from "../../types.js";

test("draftKey es `session:module:item`", () => {
  assert.equal(draftKey("s1", "lie_321", "fills_search"), "s1:lie_321:fills_search");
  assert.equal(draftKey("s1", "lie_321", "__module__"), "s1:lie_321:__module__");
});

test("la tienda guarda, avisa y borra por llave", () => {
  const store = createDraftStore();
  const seen: string[] = [];
  const off = store.subscribe(() => seen.push("x"));
  store.update("a:b:c", { comment: "hola" });
  assert.deepEqual(store.get("a:b:c"), { comment: "hola" });
  assert.deepEqual(store.get("a:b:d"), {});
  store.clear("a:b:c");
  assert.deepEqual(store.get("a:b:c"), {});
  off();
  store.update("a:b:c", { comment: "otra" });
  assert.equal(seen.length, 2);
});

/** Un cuadro de comentario mínimo que lee su borrador de la tienda, como lo hará la sección. */
function DraftHarness({ module, store }: { module: BuilderModule; store: DraftStore }) {
  const [draft] = useContractDraft(draftKey("s1", module.id, "fills_search"), store);
  return createElement("div", null,
    createElement("h4", null, module.title),
    createElement("textarea", { "aria-label": "Comentario", value: draft.comment ?? "", readOnly: true }));
}

test("poll does not reset an open draft", () => {
  const store = createDraftStore();
  const before = moduleFixture();
  store.update(draftKey("s1", before.id, "fills_search"), { comment: "falta paginar" });
  const first = renderToString(createElement(DraftHarness, { module: before, store }));
  assert.match(first, /falta paginar/);

  // Llega el poll: un módulo NUEVO (otra versión, otro título) y la sección se vuelve a pintar.
  const polled = moduleFixture({ title: "LIE-321 v4", version: 4 });
  renderToString(createElement(ApiContractSection, {
    session: { name: "s1" },
    initial: { session: "s1", contract: contractFixture(), module: polled, error: null },
    drafts: store,
  }));
  const second = renderToString(createElement(DraftHarness, { module: polled, store }));
  assert.match(second, /LIE-321 v4/);
  assert.match(second, /falta paginar/);
  assert.deepEqual(store.get("s1:lie_321:fills_search"), { comment: "falta paginar" });
});

test("drafts survive session switch", async () => {
  const { openEndpointEdit } = await import("./contract-editing.js");
  const store = createDraftStore();
  const key = draftKey("s1", "lie_321", "fills_search");
  openEndpointEdit(store, key, moduleFixture().endpoints[0]!);
  const draft = store.get(key).edit!;
  store.update(key, { comment: "a medias", edit: { ...draft, note: "Nota de César", form: { ...draft.form, permission: "fills:write" } } });

  const section = (name: string) => renderToString(createElement(ApiContractSection, {
    session: { name },
    initial: { session: name, contract: contractFixture(), module: moduleFixture(), error: null },
    drafts: store,
  }));
  const first = section("s1");
  assert.match(first, /fills:write/);
  assert.match(first, /Nota de César/);
  // Otra sesión: no ve el borrador de s1.
  const other = section("s2");
  assert.doesNotMatch(other, /fills:write/);
  assert.doesNotMatch(other, /Nota de César/);
  // De vuelta en s1 (el inspector se volvió a montar): el borrador sigue.
  const back = section("s1");
  assert.match(back, /fills:write/);
  assert.match(back, /Nota de César/);
  assert.match(back, /a medias/);
  assert.equal(store.get(key).edit!.form.permission, "fills:write");
});
