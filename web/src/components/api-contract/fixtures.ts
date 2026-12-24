// Datos de prueba compartidos por los tests de la sección «Contrato API». No los importa la app.
import type { BuilderEndpoint, BuilderModule, BuilderStatus, SessionContract } from "../../types";

export const runningBuilder: BuilderStatus = { state: "running-own", dir: "/b", hint: "python3 server.py" };

export function contractFixture(over: Partial<SessionContract> = {}): SessionContract {
  return { kind: "module", module: "lie_321", prDone: false, isApiRepo: true, builder: runningBuilder, ...over } as SessionContract;
}

export function endpointFixture(over: Partial<BuilderEndpoint> = {}): BuilderEndpoint {
  return {
    id: "fills_search",
    spec: {
      id: "fills_search", method: "POST", path: "/api/v1/fills/searches", summary: "Busca rellenos.",
      group: "Fills", permission: "fills:search", change: "new",
      body: { example: { line_id: "x" }, fields: [{ name: "line_id", type: "uuid", required: true, description: "La línea" }] },
      response: { status: 202, example: { search_id: "s" }, fields: [{ name: "search_id", type: "uuid" }] },
      errors: [{ status: 404, type: "LINE_NOT_FOUND", when: "No existe la línea" }],
      tables: [{ name: "fill", effect: "insert" }],
      rules: ["Una búsqueda por línea."],
      liebre_api_calls: ["ant-ms-i18n: resolver el error"],
      open_questions: ["¿Paginar?"],
    },
    previous_spec: null,
    revision: 1,
    status: "in_review",
    history: [{ revision: 1, at: "2026-12-23T10:00:00Z", note: "First version.", spec: {} }],
    comments: [],
    ...over,
  };
}

export function moduleFixture(over: Partial<BuilderModule> = {}): BuilderModule {
  return {
    id: "lie_321",
    title: "LIE-321 Rellenos",
    summary: "Rellena asientos.",
    notes: "Viene del ticket LIE-321.",
    status: "in_review",
    version: 3,
    endpoints: [
      endpointFixture(),
      endpointFixture({ id: "fills_get", status: "approved", spec: { ...endpointFixture().spec, id: "fills_get", method: "GET", path: "/api/v1/fills/{fill_id}" } }),
    ],
    tables: [{
      id: "t:fill", change: "new", revision: 1, status: "in_review", previous_spec: null, before: null,
      spec: { name: "fill", columns: [{ name: "id", type: "uuid", null: false }, { name: "line_id", type: "uuid", null: false, fk: { table: "line", column: "id" } }] },
      history: [], comments: [],
    }, {
      id: "t:line", change: "change", revision: 1, status: "approved", previous_spec: null,
      before: [{ name: "id", type: "uuid", null: false }, { name: "old", type: "text", null: true }],
      spec: { name: "line", columns: [{ name: "id", type: "uuid", null: false }, { name: "amount", type: "numeric", null: false }] },
      history: [], comments: [],
    }],
    comments: [{ id: "c1", at: "2026-12-23T10:00:00Z", author: "analyst", kind: "comment", text: "Publiqué el módulo.", revision: 0, handled: true }],
    ...over,
  };
}
