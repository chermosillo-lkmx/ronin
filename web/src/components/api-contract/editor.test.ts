import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { BuilderRequestError, builderItemPath, createBuilderActions, isStaleRevisionError } from "../../api.js";
import type { BuilderEndpointSpec, BuilderModule } from "../../types.js";
import { createDraftStore, draftKey } from "./contract-drafts.js";
import { approveShown, openEndpointEdit, openTableEdit, reapplyEdit, saveEndpointEdit, saveTableEdit, submitComment } from "./contract-editing.js";
import { EndpointEditor } from "./EndpointEditor.js";
import { ContractActions, ModuleActions } from "./ContractActions.js";
import { CommentBox } from "./CommentBox.js";
import { TableEditor } from "./TableEditor.js";
import { fromEditableSpec, fromEditableTable, pathNamingProblems, rebaseSpec, toEditableSpec, toEditableTable } from "./endpoint-form.js";
import { endpointFixture, moduleFixture } from "./fixtures.js";

interface Call { path: string; body: unknown }

/** Acciones del builder con un `post`/`get` falsos: registran lo que se manda. */
function fakeActions({ post, get }: {
  post?: (path: string, body: unknown) => unknown;
  get?: (path: string) => unknown;
} = {}) {
  const calls: Call[] = [];
  const actions = createBuilderActions(
    (async (path: string, body: unknown) => { calls.push({ path, body }); return post ? post(path, body) : moduleFixture(); }) as never,
    (async (path: string) => (get ? get(path) : moduleFixture())) as never,
  );
  return { actions, calls };
}

const unescape = (html: string) => html.replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const KEY = draftKey("s1", "lie_321", "fills_search");

function fullSpec(): BuilderEndpointSpec {
  return {
    ...endpointFixture().spec,
    description: "Larga.",
    path: "/api/v1/lines/{line_id}/fills/searches",
    path_params: [{ name: "line_id", type: "uuid", description: "La línea" }],
    query_params: [{ name: "page", type: "int", required: false }],
    owner_module: "lie_100",
    reason: "Vive allá",
    x_extra: { keep: true },
  } as BuilderEndpointSpec;
}

// ---- formulario ----

test("form round-trip de un endpoint completo", () => {
  const spec = fullSpec();
  const out = fromEditableSpec(toEditableSpec(spec));
  assert.ok("spec" in out, JSON.stringify(out));
  assert.deepEqual(out.spec, spec);
  // Sin body (null) y sin ejemplo de respuesta también regresan igual.
  const bare = { ...endpointFixture().spec, body: null, response: { status: 204 } } as BuilderEndpointSpec;
  const back = fromEditableSpec(toEditableSpec(bare));
  assert.ok("spec" in back);
  assert.deepEqual(back.spec, bare);
});

test("editar en el formulario cambia el spec; el id no se edita", () => {
  const form = toEditableSpec(fullSpec());
  form.summary = "Otro resumen.";
  form.rules = "Una.\n\n  Dos.  \n";
  form.response_status = "201";
  form.errors.push({ status: "409", type: "DUP", when: "", raw: {} });
  const out = fromEditableSpec(form);
  assert.ok("spec" in out);
  assert.equal(out.spec.id, "fills_search");
  assert.equal(out.spec.summary, "Otro resumen.");
  assert.deepEqual(out.spec.rules, ["Una.", "Dos."]);
  assert.equal(out.spec.response.status, 201);
  assert.deepEqual(out.spec.errors?.at(-1), { status: 409, type: "DUP" });
});

test("invalid JSON example blocks save with message", async () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture());
  const draft = store.get(KEY).edit!;
  store.update(KEY, { edit: { ...draft, note: "ajuste", form: { ...draft.form, body_example: "{nope" } } });
  const out = fromEditableSpec(store.get(KEY).edit!.form);
  assert.ok("errors" in out);
  assert.match(out.errors.body_example!, /JSON no válido/);

  const { actions, calls } = fakeActions();
  const result = await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: false });
  assert.equal(result.kind, "invalid");
  assert.equal(calls.length, 0);
  assert.equal(store.get(KEY).edit!.form.body_example, "{nope", "el borrador se queda");
});

test("naming pre-check: snake_case y banned_path_words, con el texto del builder", () => {
  assert.deepEqual(pathNamingProblems("/api/v1/fills/{fill_id}"), []);
  const problems = pathNamingProblems("/api/v1/fill-items/cfg/Lines");
  assert.ok(problems.includes("path segment 'fill-items' uses '-': use snake_case ('fill_items')"), problems.join("|"));
  assert.ok(problems.includes("path segment 'cfg' uses the abbreviation 'cfg': write 'config'"), problems.join("|"));
  assert.ok(problems.includes("path segment 'Lines' must be snake_case (lower case letters, digits and _) or a {snake_case} parameter"));
  const form = toEditableSpec(endpointFixture().spec);
  form.path = "/api/v1/fill-items";
  const out = fromEditableSpec(form);
  assert.ok("errors" in out);
  assert.match(out.errors.path!, /uses '-'/);
  form.path = "/api/v1/fills/";
  const trailing = fromEditableSpec(form);
  assert.ok("errors" in trailing && /trailing slash/.test(trailing.errors.path!));
});

test("faltan campos obligatorios y status inválido: errores por campo", () => {
  const form = toEditableSpec(endpointFixture().spec);
  form.summary = " ";
  form.response_status = "dos";
  form.tables.push({ name: "", effect: "borra", note: "", raw: {} });
  const out = fromEditableSpec(form);
  assert.ok("errors" in out);
  assert.ok(out.errors.summary);
  assert.ok(out.errors.response_status);
  assert.ok(out.errors["tables.1.name"]);
  assert.ok(out.errors["tables.1.effect"]);
});

// ---- guardar ----

test("«Guardar» posts approve:false with revision + note", async () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture({ revision: 3 }));
  const draft = store.get(KEY).edit!;
  store.update(KEY, { edit: { ...draft, note: "Paginar", form: { ...draft.form, summary: "Busca con página." } } });
  const { actions, calls } = fakeActions();
  const result = await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: false });
  assert.equal(result.kind, "saved");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "api/modules/lie_321/endpoints/fills_search/edit");
  const body = calls[0]!.body as { spec: BuilderEndpointSpec; revision: number; note: string; approve: boolean };
  assert.equal(body.approve, false);
  assert.equal(body.revision, 3);
  assert.equal(body.note, "Paginar");
  assert.equal(body.spec.summary, "Busca con página.");
  assert.equal(store.get(KEY).edit, undefined, "al guardar se cierra el editor");
});

test("«Guardar y aprobar» posts approve:true", async () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture());
  store.update(KEY, { edit: { ...store.get(KEY).edit!, note: "Listo" } });
  const { actions, calls } = fakeActions();
  await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: true });
  assert.equal((calls[0]!.body as { approve: boolean }).approve, true);
});

test("sin nota no se guarda: error junto a la nota", async () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture());
  const { actions, calls } = fakeActions();
  const result = await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: false });
  assert.equal(result.kind, "invalid");
  assert.ok(result.kind === "invalid" && result.errors.note);
  assert.equal(calls.length, 0);
});

test("un 400 del builder (no de revisión) se muestra y el borrador se queda", async () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture());
  store.update(KEY, { edit: { ...store.get(KEY).edit!, note: "x" } });
  const { actions } = fakeActions({ post: () => { throw new BuilderRequestError("No hay cambios.", 400); } });
  const result = await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: false });
  assert.deepEqual(result, { kind: "error", message: "No hay cambios." });
  assert.ok(store.get(KEY).edit);
});

test("isStaleRevisionError reconoce el mensaje del builder", () => {
  assert.equal(isStaleRevisionError(new BuilderRequestError("El endpoint cambió. Revisa la versión nueva antes de guardar.", 400)), true);
  assert.equal(isStaleRevisionError(new BuilderRequestError("revision mismatch", 400)), true);
  assert.equal(isStaleRevisionError(new BuilderRequestError("No hay cambios.", 400)), false);
  assert.equal(isStaleRevisionError(new Error("El endpoint cambió.")), false);
});

test("edit conflict keeps the draft", async () => {
  const store = createDraftStore();
  const seen = endpointFixture({ revision: 1 });
  openEndpointEdit(store, KEY, seen);
  const mine = store.get(KEY).edit!;
  store.update(KEY, { edit: { ...mine, note: "Otro permiso", form: { ...mine.form, permission: "fills:write" } } });
  const before = structuredClone(store.get(KEY).edit!);

  // Entre medio, el agente publicó la revisión 2: otro resumen y otra regla.
  const agentSpec = { ...seen.spec, summary: "Busca rellenos por línea.", rules: ["Dos búsquedas por línea."] };
  const newer: BuilderModule = moduleFixture({ endpoints: [endpointFixture({ revision: 2, spec: agentSpec })] });
  const { actions, calls } = fakeActions({
    post: () => { throw new BuilderRequestError("El endpoint cambió. Revisa la versión nueva antes de guardar.", 400); },
    get: () => newer,
  });
  const result = await saveEndpointEdit({ store, key: KEY, actions, module: "lie_321", endpointId: "fills_search", approve: true });
  assert.equal(result.kind, "conflict");
  const after = store.get(KEY).edit!;
  assert.deepEqual(after.form, before.form, "el borrador queda intacto");
  assert.equal(after.note, "Otro permiso");
  assert.equal(after.baseRevision, 1);
  assert.equal(after.conflict?.revision, 2);

  // El panel de conflicto lista lo que cambió el agente.
  const html = unescape(renderToString(createElement(EndpointEditor, { session: "s1", module: "lie_321", endpoint: newer.endpoints[0]!, store, actions })));
  assert.match(html, /Lo que cambió el agente/);
  assert.match(html, /summary/);
  assert.match(html, /rules/);
  assert.match(html, /Reaplicar mi edición/);
  assert.match(html, /fills:write/, "el formulario sigue con lo de César");

  // Reaplicar: lo que César cambió gana; lo demás toma lo nuevo. No se manda nada.
  const reapplied = reapplyEdit(store, KEY);
  assert.equal(reapplied.kind, "rebased");
  assert.equal(calls.length, 1, "reaplicar no guarda solo");
  const rebased = store.get(KEY).edit!;
  assert.equal(rebased.baseRevision, 2);
  assert.equal(rebased.conflict, undefined);
  const merged = fromEditableSpec(rebased.form);
  assert.ok("spec" in merged);
  assert.equal(merged.spec.permission, "fills:write");
  assert.equal(merged.spec.summary, "Busca rellenos por línea.");
  assert.deepEqual(merged.spec.rules, ["Dos búsquedas por línea."]);

  // Hasta que César vuelve a hacer clic: entonces sí, con la revisión nueva.
  const ok = fakeActions();
  await saveEndpointEdit({ store, key: KEY, actions: ok.actions, module: "lie_321", endpointId: "fills_search", approve: true });
  assert.equal((ok.calls[0]!.body as { revision: number }).revision, 2);
});

test("una revisión nueva del poll no pisa el formulario: se avisa como conflicto", () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture({ revision: 1 }));
  store.update(KEY, { edit: { ...store.get(KEY).edit!, form: { ...store.get(KEY).edit!.form, summary: "Lo mío" } } });
  // Abrir otra vez (otro render con el endpoint nuevo) no reemplaza el borrador.
  const polled = endpointFixture({ revision: 2, spec: { ...endpointFixture().spec, summary: "Lo del agente" } });
  openEndpointEdit(store, KEY, polled);
  assert.equal(store.get(KEY).edit!.form.summary, "Lo mío");
  const html = unescape(renderToString(createElement(EndpointEditor, { session: "s1", module: "lie_321", endpoint: polled, store, actions: fakeActions().actions })));
  assert.match(html, /Lo que cambió el agente/);
  assert.match(html, /revisión 2/);
  assert.match(html, /Lo mío/);
});

test("rebaseSpec: campo a campo, con orden de llaves distinto", () => {
  const seen = { a: 1, b: { x: 1, y: 2 }, c: [1], d: "quitar" };
  const mine = { b: { y: 2, x: 1 }, a: 5, c: [1] };
  const next = { a: 1, b: { x: 9, y: 2 }, c: [2], d: "quitar", e: "nuevo" };
  assert.deepEqual(rebaseSpec(seen, mine, next), { a: 5, b: { x: 9, y: 2 }, c: [2], e: "nuevo" });
});

test("el editor tiene etiquetas, errores enlazados y los dos botones", () => {
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture());
  const html = unescape(renderToString(createElement(EndpointEditor, {
    session: "s1", module: "lie_321", endpoint: endpointFixture(), store, actions: fakeActions().actions,
    initialErrors: { path: "path segment 'fill-items' uses '-': use snake_case ('fill_items')" },
  })));
  assert.match(html, />Guardar<\/button>/);
  assert.match(html, />Guardar y aprobar<\/button>/);
  for (const label of ["Método", "Ruta", "Resumen", "Grupo", "Permiso", "Status", "Ejemplo del body (JSON)", "Ejemplo de la respuesta (JSON)", "Reglas (una por línea)", "Nota para el agente"]) {
    assert.match(html, new RegExp(`<label[^>]*>${label.replace(/[()]/g, "\\$&")}`), label);
  }
  const inputs = html.match(/<(input|textarea|select)\b[^>]*>/g) ?? [];
  for (const tag of inputs) {
    const id = /id="([^"]+)"/.exec(tag)?.[1];
    const named = /aria-label="/.test(tag) || (id && html.includes(`for="${id}"`));
    assert.ok(named, `sin etiqueta: ${tag}`);
  }
  assert.match(html, /id="ron-ce-s1-fills_search-path"[^>]*aria-describedby="[^"]*ron-ce-s1-fills_search-path-err/);
  assert.match(html, /id="ron-ce-s1-fills_search-path-err"[^>]*>path segment 'fill-items'/);
  assert.match(html, /aria-invalid="true"/);
  assert.doesNotMatch(html, /style=/);
});

// ---- acciones ----

test("rutas del builder: tablas con `t:` crudo y el resto codificado", () => {
  assert.equal(builderItemPath("lie_321", "fills_search"), "api/modules/lie_321/endpoints/fills_search");
  assert.equal(builderItemPath("lie_321", "t:fill"), "api/modules/lie_321/tables/t:fill");
  assert.equal(builderItemPath("lie 321", "a/b"), "api/modules/lie%20321/endpoints/a%2Fb");
  assert.equal(builderItemPath("m", "t:a/b"), "api/modules/m/tables/t:a%2Fb");
});

test("approve sends the displayed revision", async () => {
  const { actions, calls } = fakeActions();
  await approveShown(actions, "lie_321", endpointFixture({ revision: 4 }));
  assert.deepEqual(calls, [{ path: "api/modules/lie_321/endpoints/fills_search/approve", body: { revision: 4 } }]);
  await approveShown(actions, "lie_321", moduleFixture().tables![0]!);
  assert.deepEqual(calls[1], { path: "api/modules/lie_321/tables/t:fill/approve", body: { revision: 1 } });
  const html = unescape(renderToString(createElement(ContractActions, {
    session: "s1", module: "lie_321", item: endpointFixture({ revision: 4 }), kind: "endpoint", store: createDraftStore(), actions,
  })));
  assert.match(html, /Aprobar revisión 4/);
});

test("pedir cambios, pedir algo nuevo, dar de alta endpoint y tabla", async () => {
  const { actions, calls } = fakeActions({ post: (path) => (path.endsWith("add-endpoint") ? { ...moduleFixture(), added: "get-fills" } : moduleFixture()) });
  await actions.requestChanges("lie_321", "t:fill", "Falta el índice");
  await actions.requestItem("lie_321", "requirement", "Auditar");
  const added = await actions.addEndpoint("lie_321", { method: "GET", path: "/api/v1/fills", summary: "Lista" });
  await actions.addTable("lie_321", "fill_line");
  await actions.comment("lie_321", null, "Del módulo");
  await actions.comment("lie_321", "fills_search", "Del endpoint");
  assert.equal(added.added, "get-fills");
  assert.deepEqual(calls, [
    { path: "api/modules/lie_321/tables/t:fill/request-changes", body: { text: "Falta el índice" } },
    { path: "api/modules/lie_321/request", body: { kind: "requirement", text: "Auditar" } },
    { path: "api/modules/lie_321/add-endpoint", body: { method: "GET", path: "/api/v1/fills", summary: "Lista" } },
    { path: "api/modules/lie_321/add-table", body: { name: "fill_line" } },
    { path: "api/modules/lie_321/comment", body: { text: "Del módulo" } },
    { path: "api/modules/lie_321/endpoints/fills_search/comment", body: { text: "Del endpoint" } },
  ]);
  const html = unescape(renderToString(createElement(ModuleActions, { session: "s1", module: moduleFixture(), store: createDraftStore(), actions })));
  for (const label of ["Pedir algo nuevo", "Dar de alta un endpoint", "Dar de alta una tabla", "Comentar en el módulo"]) assert.match(html, new RegExp(label));
  assert.match(html, /<option value="table"[ >]/);
  assert.match(html, /<option value="endpoint"[ >]/);
  assert.match(html, /<option value="requirement"[ >]/);
});

test("comment with pasted image uploads then posts the comment referencing the returned name", async () => {
  const { actions, calls } = fakeActions({ post: (path) => (path === "api/images" ? { name: "0123456789abcdef.png" } : moduleFixture()) });
  await submitComment(actions, {
    module: "lie_321", item: "fills_search", text: "Así se ve",
    images: [{ dataUrl: "data:image/png;base64,AAAA", type: "image/png", size: 3 }],
  });
  assert.deepEqual(calls[0], { path: "api/images", body: { data: "data:image/png;base64,AAAA" } });
  assert.deepEqual(calls[1], { path: "api/modules/lie_321/endpoints/fills_search/comment", body: { text: "Así se ve\n![imagen](images/0123456789abcdef.png)" } });
  // Sólo imagen, en el módulo.
  await submitComment(actions, { module: "lie_321", item: null, text: "  ", images: [{ dataUrl: "data:image/png;base64,AAAA", type: "image/png", size: 3 }] });
  assert.deepEqual(calls[3], { path: "api/modules/lie_321/comment", body: { text: "![imagen](images/0123456789abcdef.png)" } });
  // Vacío: no manda nada.
  await assert.rejects(submitComment(actions, { module: "lie_321", item: null, text: " ", images: [] }), /Escribe el comentario/);
  assert.equal(calls.length, 4);
});

test("CommentBox: etiqueta, borrador de la tienda y vista de imágenes pegadas", () => {
  const store = createDraftStore();
  const key = draftKey("s1", "lie_321", "fills_search");
  store.update(key, { comment: "a medias", images: [{ dataUrl: "data:image/png;base64,AAAA", type: "image/png", size: 3 }] });
  const html = unescape(renderToString(createElement(CommentBox, { session: "s1", module: "lie_321", item: "fills_search", label: "Comentar", store, actions: fakeActions().actions })));
  assert.match(html, /<label[^>]*>Comentar/);
  assert.match(html, /a medias/);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /Quitar imagen 1/);
});

// ---- tablas ----

test("tabla: round-trip, edición con nota y conflicto con lo que publicó el agente", async () => {
  const table = moduleFixture().tables![0]!;
  const back = fromEditableTable(toEditableTable(table.spec));
  assert.ok("spec" in back);
  assert.deepEqual(back.spec, table.spec);

  const store = createDraftStore();
  const key = draftKey("s1", "lie_321", table.id);
  openTableEdit(store, key, table);
  const draft = store.get(key).tableEdit!;
  const columns = draft.form.columns.map((c, i) => (i === 1 ? { ...c, null: true } : c));
  store.update(key, { tableEdit: { ...draft, note: "line_id puede faltar", form: { ...draft.form, columns } } });
  const { actions, calls } = fakeActions();
  const saved = await saveTableEdit({ store, key, actions, module: "lie_321", table });
  assert.equal(saved.kind, "saved");
  assert.equal(calls[0]!.path, "api/modules/lie_321/tables/t:fill/edit");
  const body = calls[0]!.body as { spec: { columns: Array<{ null: boolean }> }; text: string };
  assert.equal(body.text, "line_id puede faltar");
  assert.equal(body.spec.columns[1]!.null, true);

  // El agente publicó otra revisión de la tabla: el builder no pide revisión, Ronin no guarda a ciegas.
  openTableEdit(store, key, table);
  store.update(key, { tableEdit: { ...store.get(key).tableEdit!, note: "x" } });
  const moved = { ...table, revision: 2, spec: { ...table.spec, summary: "Otra" } };
  const blocked = await saveTableEdit({ store, key, actions, module: "lie_321", table: moved });
  assert.equal(blocked.kind, "conflict");
  assert.equal(calls.length, 1);
  const html = unescape(renderToString(createElement(TableEditor, { session: "s1", module: "lie_321", table: moved, store, actions })));
  assert.match(html, /Lo que cambió el agente/);
  assert.match(html, /Reaplicar mi edición/);
  assert.match(html, /<label[^>]*>Nota para el agente/);
});

test("conflicto: si el agente publica otra revisión después, el panel y reaplicar usan la más nueva", async () => {
  const { pendingConflict } = await import("./contract-editing.js");
  const store = createDraftStore();
  openEndpointEdit(store, KEY, endpointFixture({ revision: 1 }));
  store.update(KEY, { edit: { ...store.get(KEY).edit!, conflict: { revision: 2, spec: { ...endpointFixture().spec, summary: "v2" } } } });
  const edit = store.get(KEY).edit!;
  // El poll todavía muestra la 1: manda el conflicto (2).
  assert.equal(pendingConflict(edit, endpointFixture({ revision: 1 }))?.revision, 2);
  // Llega la 3: manda la 3.
  const v3 = endpointFixture({ revision: 3, spec: { ...endpointFixture().spec, summary: "v3" } });
  const shown = pendingConflict(edit, v3)!;
  assert.equal(shown.revision, 3);
  reapplyEdit(store, KEY, shown);
  assert.equal(store.get(KEY).edit!.baseRevision, 3);
  assert.equal(store.get(KEY).edit!.form.summary, "v3");
});

// ---- Fix round 1 ----

test("vaciar un campo llega vacío al builder (no se recupera lo de antes)", () => {
  const spec = { ...fullSpec(), path_params: [{ name: "line_id", type: "uuid", required: true, description: "La línea" }] } as BuilderEndpointSpec;
  const form = toEditableSpec(spec);
  form.permission = "";
  form.description = "  ";
  form.rules = "";
  form.errors = [];
  form.path_params = form.path_params.map((row) => ({ ...row, description: "", required: false }));
  form.body_example = "";
  form.response_example = "";
  const out = fromEditableSpec(form);
  assert.ok("spec" in out, JSON.stringify(out));
  const s = out.spec as unknown as Record<string, unknown>;
  assert.equal("permission" in s, false);
  assert.equal("description" in s, false);
  assert.equal("rules" in s, false);
  assert.equal("errors" in s, false);
  assert.deepEqual(out.spec.path_params, [{ name: "line_id", type: "uuid", required: false }]);
  assert.equal(out.spec.body && "example" in out.spec.body, false);
  assert.equal("example" in out.spec.response, false);

  // Vacíos que ya venían vacíos se quedan como venían (ida y vuelta idéntica).
  const blanks = { ...endpointFixture().spec, description: "", rules: [], errors: [], query_params: [{ name: "q", type: "string", required: false, description: "" }] } as BuilderEndpointSpec;
  const back = fromEditableSpec(toEditableSpec(blanks));
  assert.ok("spec" in back);
  assert.deepEqual(back.spec, blanks);
});

test("tabla: vaciar el resumen y la descripción de una columna los quita", () => {
  const spec = { name: "fill", summary: "Rellenos", columns: [{ name: "id", type: "uuid", null: false, description: "Llave" }] };
  const form = toEditableTable(spec);
  form.summary = "";
  form.columns = form.columns.map((c) => ({ ...c, description: "" }));
  const out = fromEditableTable(form);
  assert.ok("spec" in out);
  assert.deepEqual(out.spec, { name: "fill", columns: [{ name: "id", type: "uuid", null: false }] });
});

test("listas sin tocar se mandan tal cual, aunque un elemento tenga saltos de línea", () => {
  const spec = { ...endpointFixture().spec, rules: ["Una regla\ncon dos líneas", "  con espacios  "] } as BuilderEndpointSpec;
  const back = fromEditableSpec(toEditableSpec(spec));
  assert.ok("spec" in back);
  assert.deepEqual(back.spec.rules, spec.rules);
});

test("status de respuesta y de errores: 100–599", () => {
  const form = toEditableSpec(endpointFixture().spec);
  form.response_status = "600";
  form.errors = [{ status: "099", type: "", when: "", raw: {} }, { status: "999", type: "", when: "", raw: {} }, { status: "404", type: "", when: "", raw: {} }];
  const out = fromEditableSpec(form);
  assert.ok("errors" in out);
  assert.ok(out.errors.response_status);
  assert.ok(out.errors["errors.0.status"]);
  assert.ok(out.errors["errors.1.status"]);
  assert.equal(out.errors["errors.2.status"], undefined);
});

test("un nombre de imagen raro del builder no se cita: error y sin comentario", async () => {
  for (const bad of ["../x.png", "0123456789abcdef.svg", "0123456789ABCDEF.png", "x) ![a](http://evil/x.png"]) {
    const { actions, calls } = fakeActions({ post: (path) => (path === "api/images" ? { name: bad } : moduleFixture()) });
    await assert.rejects(
      submitComment(actions, { module: "lie_321", item: null, text: "hola", images: [{ dataUrl: "data:image/png;base64,AAAA", type: "image/png", size: 3 }] }),
      /nombre de imagen/,
    );
    assert.deepEqual(calls.map((c) => c.path), ["api/images"], bad);
  }
});

test("si el comentario falla tras subir, reintentar no vuelve a subir las imágenes", async () => {
  let fail = true;
  const { actions, calls } = fakeActions({
    post: (path) => {
      if (path === "api/images") return { name: "0123456789abcdef.png" };
      if (fail) throw new BuilderRequestError("el builder respondió 502", 502);
      return moduleFixture();
    },
  });
  let kept: Array<{ name?: string }> = [{ }];
  const images = [{ dataUrl: "data:image/png;base64,AAAA", type: "image/png", size: 3 }];
  await assert.rejects(submitComment(actions, { module: "lie_321", item: null, text: "hola", images, onUploaded: (next) => { kept = next; } }), /502/);
  assert.equal(kept[0]!.name, "0123456789abcdef.png");
  fail = false;
  await submitComment(actions, { module: "lie_321", item: null, text: "hola", images: kept as never });
  assert.deepEqual(calls.map((c) => c.path), ["api/images", "api/modules/lie_321/comment", "api/modules/lie_321/comment"]);
  assert.deepEqual(calls[2]!.body, { text: "hola\n![imagen](images/0123456789abcdef.png)" });
});
