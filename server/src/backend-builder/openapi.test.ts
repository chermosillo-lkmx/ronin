import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import {
  builderShape,
  compareShapes,
  uncheckedAspects,
  createOpenApiFetcher,
  localOpenApiUrl,
  operationContract,
  type EndpointShape,
  type OpenApiFetch,
} from "./openapi.js";
import { createContractRouter, openApiCheck, type OpenApiCheckDeps } from "./routes.js";

const FIXTURES = join(import.meta.dirname, "fixtures");
const fixture = (name: string): Record<string, any> => JSON.parse(readFileSync(join(FIXTURES, `openapi-${name}.json`), "utf8"));

/** El endpoint de hoy tal como lo publica el agente en `current` (forma del builder). */
const current = () => ({
  id: "create_payment",
  method: "POST",
  path: "/api/v1/businesses/{business_id}/invoices/{invoice_id}/payments",
  summary: "Registra un pago.",
  path_params: [{ name: "business_id", type: "uuid" }, { name: "invoice_id", type: "uuid" }],
  query_params: [{ name: "dry_run", type: "boolean", required: false }],
  body: {
    example: { amount: 100.5, paid_at: "2026-12-01" },
    fields: [
      { name: "amount", type: "number", required: true },
      { name: "paid_at", type: "date", required: true },
      { name: "note", type: "string", required: false },
      { name: "tags", type: "string[]" },
    ],
  },
  response: {
    status: 201,
    example: { id: "…", amount: 100.5, status: "pending" },
    fields: [{ name: "id", type: "uuid" }, { name: "amount", type: "number" }, { name: "status", type: "string" }],
  },
  errors: [{ status: 404, type: "INVOICE_NOT_FOUND", when: "La factura no existe." }],
  permission: "business:invoices:update",
});

function serviceShape(doc: unknown, method = "POST", path = current().path, status?: number): EndpointShape {
  const shape = operationContract(doc, method, path, status);
  assert.ok(!("error" in shape), `esperaba una operación, llegó ${JSON.stringify(shape)}`);
  return shape;
}

test("operationContract + compareShapes: fixture tipo FastAPI coincide con el endpoint de hoy", () => {
  const doc = fixture("fastapi");
  const service = serviceShape(doc);
  assert.equal(service.method, "POST");
  assert.equal(service.response.status, 201);
  assert.deepEqual(service.errors, [404, 422]);
  assert.deepEqual(
    service.body.map((field) => [field.name, field.required]),
    [["amount", true], ["paid_at", true], ["note", false], ["tags", false]],
  );
  const mine = builderShape(current());
  assert.ok(mine);
  assert.equal(mine.permission, "business:invoices:update");
  assert.deepEqual(compareShapes(mine, service), []);
});

test("compareShapes: campo del body agregado, quitado y cambiado", () => {
  const doc = fixture("fastapi");
  const schema = doc.components.schemas.PaymentCreate;
  schema.properties.currency = { type: "string", title: "Currency" };
  schema.required.push("currency");
  delete schema.properties.note;
  schema.properties.amount = { type: "string", title: "Amount" };
  const diffs = compareShapes(builderShape(current())!, serviceShape(doc));
  assert.deepEqual(diffs, [
    { where: "body.amount", kind: "changed", current: "number, requerido", service: "string, requerido" },
    { where: "body.note", kind: "removed", current: "string, opcional" },
    { where: "body.currency", kind: "added", service: "string, requerido" },
  ]);
});

test("compareShapes: requerido distinto y tipo de arreglo por familia de sus elementos", () => {
  const doc = fixture("fastapi");
  const schema = doc.components.schemas.PaymentCreate;
  schema.required = ["amount"];
  schema.properties.tags = { type: "array", items: { type: "integer" } };
  const diffs = compareShapes(builderShape(current())!, serviceShape(doc));
  assert.deepEqual(diffs, [
    { where: "body.paid_at", kind: "changed", current: "date, requerido", service: "date, opcional" },
    { where: "body.tags", kind: "changed", current: "string[], opcional", service: "array<integer>, opcional" },
  ]);
});

test("compareShapes: familias de texto y número; formatos distintos sí cuentan", () => {
  const doc = fixture("fastapi");
  const mine = current();
  mine.response.fields = [{ name: "id", type: "string" }, { name: "amount", type: "integer" }, { name: "status", type: "string" }];
  assert.deepEqual(compareShapes(builderShape(mine)!, serviceShape(doc)), []);
  mine.response.fields[0] = { name: "id", type: "date" };
  assert.deepEqual(compareShapes(builderShape(mine)!, serviceShape(doc)), [
    { where: "response.id", kind: "changed", current: "date", service: "uuid" },
  ]);
});

test("compareShapes: el status de respuesta difiere", () => {
  const doc = fixture("fastapi");
  const responses = doc.paths["/api/v1/businesses/{businessId}/invoices/{invoice}/payments"].post.responses;
  responses["200"] = responses["201"];
  delete responses["201"];
  const service = serviceShape(doc);
  assert.equal(service.response.status, 200);
  assert.deepEqual(compareShapes(builderShape(current())!, service), [
    { where: "response.status", kind: "changed", current: "201", service: "200" },
  ]);
});

test("operationContract: path params por posición aunque cambien los nombres", () => {
  const doc = fixture("fastapi");
  const service = serviceShape(doc);
  assert.deepEqual(service.pathParams.map((field) => field.name), ["businessId", "invoice"]);
  assert.equal(service.path, "/api/v1/businesses/{businessId}/invoices/{invoice}/payments");
  // Mismo path con otros nombres: coincide. Con un tipo distinto en la 2.ª posición: difiere ahí.
  const mine = current();
  mine.path_params[1] = { name: "invoice_id", type: "integer" };
  assert.deepEqual(compareShapes(builderShape(mine)!, service), [
    { where: "path_params[1]", kind: "changed", current: "invoice_id: integer", service: "invoice: uuid" },
  ]);
  // Un segmento literal distinto no encaja.
  assert.deepEqual(operationContract(doc, "POST", "/api/v1/businesses/{b}/invoices/{i}/refunds"), { error: "operation-not-found" });
});

test("operationContract: resuelve $ref (body, respuesta, enum) y un $ref circular → unresolvable", () => {
  const service = serviceShape(fixture("fastapi"));
  assert.deepEqual(service.response.fields, [
    { name: "id", type: "uuid" },
    { name: "amount", type: "number" },
    { name: "status", type: "string" },
  ]);
  const listed = serviceShape(fixture("fastapi"), "GET");
  assert.deepEqual(listed.response.fields.map((field) => field.name), ["id", "amount", "status"]);
  assert.deepEqual(operationContract(fixture("cycle"), "GET", "/api/v1/nodes/{id}"), { error: "unresolvable" });
  const dangling = fixture("fastapi");
  delete dangling.components.schemas.PaymentStatus;
  assert.deepEqual(operationContract(dangling, "POST", current().path), { error: "unresolvable" });
  const external = fixture("fastapi");
  external.components.schemas.PaymentOut.properties.id = { $ref: "https://evil.example/schema.json" };
  assert.deepEqual(operationContract(external, "POST", current().path), { error: "unresolvable" });
});

test("operationContract: operación que no existe → operation-not-found", () => {
  const doc = fixture("fastapi");
  assert.deepEqual(operationContract(doc, "DELETE", current().path), { error: "operation-not-found" });
  assert.deepEqual(operationContract(doc, "GET", "/api/v1/otra"), { error: "operation-not-found" });
  assert.deepEqual(operationContract({ openapi: "3.1.0" }, "GET", "/api/v1/health"), { error: "operation-not-found" });
  assert.deepEqual(operationContract("no es un doc", "GET", "/api/v1/health"), { error: "operation-not-found" });
});

// ---- fetch del OpenAPI ----

type FakeFetch = OpenApiFetch & { calls: string[] };
function fakeFetch(reply: (url: string, init: RequestInit | undefined) => Promise<Response>): FakeFetch {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    return reply(String(input), init);
  }) as FakeFetch;
  fn.calls = calls;
  return fn;
}

test("rejects non-local service url: otro host, https, credenciales o basura no llegan a fetch", async () => {
  for (const url of ["http://10.0.0.5:8000", "http://evil.example:8000", "https://localhost:8000", "http://user:pw@127.0.0.1:8000", "http://127.0.0.1.evil.example:80", "file:///etc/passwd", "no es url", ""]) {
    assert.equal(localOpenApiUrl(url), null, url);
  }
  assert.equal(localOpenApiUrl("http://127.0.0.1:8000"), "http://127.0.0.1:8000/openapi.json");
  assert.equal(localOpenApiUrl("http://localhost:8000/"), "http://localhost:8000/openapi.json");
  assert.equal(localOpenApiUrl("http://localhost:8000/api/?x=1#y"), "http://localhost:8000/api/openapi.json");

  const fetch = fakeFetch(async () => new Response("{}"));
  const fetcher = createOpenApiFetcher({ fetch });
  assert.deepEqual(await fetcher("http://evil.example:8000"), { ok: false, why: "no-url" });
  assert.deepEqual(fetch.calls, []);

  const deps = routeDeps({ serviceUrl: "http://evil.example:8000", fetch });
  const result = await openApiCheck({ session: "s1", module: "pagos", endpoint: "create_payment" }, deps);
  assert.deepEqual(result, { status: 200, body: { state: "unverified", why: "no-url" } });
  assert.deepEqual(fetch.calls, []);
});

test("fetch: JSON inválido, timeout, conexión rechazada, error HTTP y cuerpo enorme → nunca un doc", async () => {
  const invalid = createOpenApiFetcher({ fetch: fakeFetch(async () => new Response("<html>no</html>")) });
  assert.deepEqual(await invalid("http://127.0.0.1:8000"), { ok: false, why: "invalid-json" });

  const hanging = fakeFetch((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  const slow = createOpenApiFetcher({ fetch: hanging, timeoutMs: 20 });
  assert.deepEqual(await slow("http://127.0.0.1:8000"), { ok: false, why: "timeout" });

  const refused = createOpenApiFetcher({ fetch: fakeFetch(async () => { throw new TypeError("fetch failed: ECONNREFUSED"); }) });
  assert.deepEqual(await refused("http://127.0.0.1:8000"), { ok: false, why: "unreachable" });

  const http500 = createOpenApiFetcher({ fetch: fakeFetch(async () => new Response("{}", { status: 500 })) });
  assert.deepEqual(await http500("http://127.0.0.1:8000"), { ok: false, why: "unreachable" });

  const big = "x".repeat(1024 * 1024);
  const huge = createOpenApiFetcher({
    fetch: fakeFetch(async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode(big)); },
    }))),
  });
  assert.deepEqual(await huge("http://127.0.0.1:8000"), { ok: false, why: "invalid-json" });

  const fine = fakeFetch(async () => new Response(JSON.stringify(fixture("fastapi"))));
  const good = createOpenApiFetcher({ fetch: fine });
  const result = await good("http://localhost:8000");
  assert.equal(result.ok, true);
  assert.deepEqual(fine.calls, ["http://localhost:8000/openapi.json"]);
});

test("fetch: caché de 10 s por URL", async () => {
  let now = 1_000_000;
  const fetch = fakeFetch(async () => new Response(JSON.stringify({ paths: {} })));
  const fetcher = createOpenApiFetcher({ fetch, now: () => now });
  await fetcher("http://127.0.0.1:8000");
  await fetcher("http://127.0.0.1:8000/");
  assert.equal(fetch.calls.length, 1);
  await fetcher("http://127.0.0.1:9000");
  assert.equal(fetch.calls.length, 2);
  now += 9_999;
  await fetcher("http://127.0.0.1:8000");
  assert.equal(fetch.calls.length, 2);
  now += 1;
  await fetcher("http://127.0.0.1:8000");
  assert.equal(fetch.calls.length, 3);
});

// ---- ruta ----

function routeDeps(options: {
  serviceUrl?: string;
  repo?: string | null;
  endpoint?: Record<string, unknown>;
  builderStatus?: number;
  fetch?: OpenApiFetch;
  builderCalls?: string[];
}): OpenApiCheckDeps {
  return {
    readSettings: () => ({
      backendBuilderDir: "/bb",
      apiRepos: [{ repo: "ant-liebre-api", ...(options.serviceUrl ? { serviceUrl: options.serviceUrl } : {}) }],
    }),
    cycleDirForSession: (session) => `/tmp/no-existe-${session}`,
    readCycleRepo: () => (options.repo === undefined ? "ant-liebre-api" : options.repo),
    builder: async (path) => {
      options.builderCalls?.push(path);
      if (options.builderStatus && options.builderStatus !== 200) return { status: options.builderStatus, body: { error: "x" } };
      return {
        status: 200,
        body: { id: "pagos", endpoints: [options.endpoint ?? { id: "create_payment", spec: { ...current(), change: "change" }, current: current(), revision: 2, status: "in_review" }] },
      };
    },
    fetchOpenApi: createOpenApiFetcher({ fetch: options.fetch ?? fakeFetch(async () => new Response(JSON.stringify(fixture("fastapi")))) }),
  };
}

const query = { session: "s1", module: "pagos", endpoint: "create_payment" };

test("openApiCheck: match, differs con la forma del servicio, y unverified sin match", async () => {
  const builderCalls: string[] = [];
  assert.deepEqual(await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", builderCalls })), { status: 200, body: { state: "match", unchecked: ["permission"] } });
  assert.deepEqual(builderCalls, ["api/modules/pagos"]);

  const doc = fixture("fastapi");
  delete doc.components.schemas.PaymentCreate.properties.note;
  const differs = await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch: fakeFetch(async () => new Response(JSON.stringify(doc))) }));
  assert.equal(differs.status, 200);
  assert.equal((differs.body as { state: string }).state, "differs");
  assert.deepEqual((differs.body as { diffs: unknown }).diffs, [{ where: "body.note", kind: "removed", current: "string, opcional" }]);
  assert.deepEqual((differs.body as { unchecked: unknown }).unchecked, ["permission"]);
  assert.equal((differs.body as { service: EndpointShape }).service.path, "/api/v1/businesses/{businessId}/invoices/{invoice}/payments");

  for (const [doc, why] of [[fixture("cycle"), "operation-not-found"], [{ paths: {} }, "operation-not-found"]] as const) {
    const result = await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch: fakeFetch(async () => new Response(JSON.stringify(doc))) }));
    assert.deepEqual(result, { status: 200, body: { state: "unverified", why } });
  }
  const cyclic = fixture("fastapi");
  cyclic.components.schemas.PaymentStatus = { $ref: "#/components/schemas/PaymentStatus" };
  assert.deepEqual(
    await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch: fakeFetch(async () => new Response(JSON.stringify(cyclic))) })),
    { status: 200, body: { state: "unverified", why: "unresolvable" } },
  );
  assert.deepEqual(
    await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch: fakeFetch(async () => { throw new TypeError("ECONNREFUSED"); }) })),
    { status: 200, body: { state: "unverified", why: "unreachable" } },
  );
});

test("openApiCheck: sin URL (o repo fuera de la lista) → unverified no-url sin tocar builder ni red", async () => {
  const fetch = fakeFetch(async () => new Response("{}"));
  const builderCalls: string[] = [];
  assert.deepEqual(await openApiCheck(query, routeDeps({ fetch, builderCalls })), { status: 200, body: { state: "unverified", why: "no-url" } });
  assert.deepEqual(await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", repo: null, fetch, builderCalls })), { status: 200, body: { state: "unverified", why: "no-url" } });
  assert.deepEqual(await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", repo: "otro", fetch, builderCalls })), { status: 200, body: { state: "unverified", why: "no-url" } });
  assert.deepEqual(fetch.calls, []);
  assert.deepEqual(builderCalls, []);
});

test("openApiCheck: parámetros inválidos → 400; módulo, endpoint o current ausentes; builder caído", async () => {
  const fetch = fakeFetch(async () => new Response("{}"));
  const deps = routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch });
  for (const bad of [
    { ...query, session: "../etc" },
    { ...query, module: "../x" },
    { ...query, module: "Pagos" },
    { ...query, endpoint: "a/b" },
    { ...query, endpoint: undefined },
    { session: ["a", "b"], module: "pagos", endpoint: "e" },
  ]) {
    assert.equal((await openApiCheck(bad as Record<string, unknown>, deps)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(await openApiCheck({ ...query, endpoint: "otro" }, deps), { status: 404, body: { error: "ENDPOINT_NOT_FOUND" } });
  assert.deepEqual(
    await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch, endpoint: { id: "create_payment", spec: current(), current: null } })),
    { status: 409, body: { error: "NO_CURRENT" } },
  );
  assert.deepEqual(await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch, builderStatus: 404 })), { status: 404, body: { error: "MODULE_NOT_FOUND" } });
  assert.deepEqual(await openApiCheck(query, routeDeps({ serviceUrl: "http://127.0.0.1:8000", fetch, builderStatus: 502 })), { status: 502, body: { error: "BUILDER_UNAVAILABLE" } });
  assert.deepEqual(fetch.calls, []);
});

// ---- fix round 1 ----

const POST_PATH = "/api/v1/businesses/{businessId}/invoices/{invoice}/payments";

test("errores: 404 del builder que el servicio no declara → removed; código nuevo del servicio → added", () => {
  const doc = fixture("fastapi");
  const responses = doc.paths[POST_PATH].post.responses;
  delete responses["404"];
  responses["409"] = { description: "Conflict" };
  const service = serviceShape(doc);
  assert.deepEqual(compareShapes(builderShape(current())!, service), [
    { where: "errors.404", kind: "removed", current: "404" },
    { where: "errors.409", kind: "added", service: "409" },
  ]);
  assert.deepEqual(uncheckedAspects(builderShape(current())!, service), ["permission"]);
});

test("errores: un servicio que sólo declara 422 → errores sin verificar; 422 cuenta sólo si el builder lo declara", () => {
  const doc = fixture("fastapi");
  delete doc.paths[POST_PATH].post.responses["404"];
  const service = serviceShape(doc);
  assert.deepEqual(compareShapes(builderShape(current())!, service), []);
  assert.deepEqual(uncheckedAspects(builderShape(current())!, service), ["errors", "permission"]);

  const mine = current();
  mine.errors.push({ status: 422, type: "VALIDATION", when: "Body inválido." });
  // El servicio de la fixture declara 404 y 422: coincide.
  assert.deepEqual(compareShapes(builderShape(mine)!, serviceShape(fixture("fastapi"))), []);
  const no422 = fixture("fastapi");
  delete no422.paths[POST_PATH].post.responses["422"];
  assert.deepEqual(compareShapes(builderShape(mine)!, serviceShape(no422)), [
    { where: "errors.422", kind: "removed", current: "422" },
  ]);
});

test("permiso: x-permission / x-permissions del servicio se comparan; sin extensión queda sin verificar", () => {
  const doc = fixture("fastapi");
  doc.paths[POST_PATH].post["x-permission"] = "business:invoices:read";
  const service = serviceShape(doc);
  assert.equal(service.permission, "business:invoices:read");
  assert.deepEqual(compareShapes(builderShape(current())!, service), [
    { where: "permission", kind: "changed", current: "business:invoices:update", service: "business:invoices:read" },
  ]);
  assert.deepEqual(uncheckedAspects(builderShape(current())!, service), []);

  const many = fixture("fastapi");
  many.paths[POST_PATH].post["x-permissions"] = ["business:invoices:update"];
  assert.deepEqual(compareShapes(builderShape(current())!, serviceShape(many)), []);
  const both = fixture("fastapi");
  both.paths[POST_PATH].post["x-permissions"] = ["a", "b"];
  assert.equal(serviceShape(both).permission, "a, b");
});

test("forma: lista contra objeto difiere en respuesta y body", () => {
  const doc = fixture("fastapi");
  doc.paths[POST_PATH].post.responses["201"].content["application/json"].schema = { type: "array", items: { $ref: "#/components/schemas/PaymentOut" } };
  const service = serviceShape(doc);
  assert.equal(service.response.isArray, true);
  assert.equal(builderShape(current())!.response.isArray, false);
  assert.deepEqual(compareShapes(builderShape(current())!, service), [
    { where: "response.shape", kind: "changed", current: "objeto", service: "lista" },
  ]);
  // El builder dice lista con un ejemplo arreglo o con `type`.
  const listed = current();
  (listed.response as Record<string, unknown>).example = [{ id: "…", amount: 1, status: "pending" }];
  assert.deepEqual(compareShapes(builderShape(listed)!, service), []);
  const typed = current();
  (typed.response as Record<string, unknown>).type = "array";
  assert.equal(builderShape(typed)!.response.isArray, true);

  const bodyList = current();
  (bodyList.body as Record<string, unknown>).example = [{ amount: 1, paid_at: "2026-12-01" }];
  assert.deepEqual(compareShapes(builderShape(bodyList)!, serviceShape(fixture("fastapi"))), [
    { where: "body.shape", kind: "changed", current: "lista", service: "objeto" },
  ]);
});

test("status: se usa el declarado si el servicio lo tiene (201 aunque haya 200); si no, el 2xx menor y difiere", () => {
  const doc = fixture("fastapi");
  const responses = doc.paths[POST_PATH].post.responses;
  responses["200"] = { description: "otra", content: { "application/json": { schema: { type: "object", properties: { otro: { type: "string" } } } } } };
  const service = serviceShape(doc, "POST", current().path, 201);
  assert.equal(service.response.status, 201);
  assert.deepEqual(compareShapes(builderShape(current())!, service), []);
  assert.equal(serviceShape(doc).response.status, 200);
  const fallback = serviceShape(doc, "POST", current().path, 202);
  assert.equal(fallback.response.status, 200);
  const mine = current();
  mine.response.status = 202;
  assert.deepEqual(compareShapes(builderShape(mine)!, fallback)[0], { where: "response.status", kind: "changed", current: "202", service: "200" });
});

test("requerido: en body y query un `required` ausente del builder vale false; en respuesta no se compara", () => {
  const doc = fixture("fastapi");
  const params = doc.paths[POST_PATH].post.parameters;
  params[1].required = true;
  doc.components.schemas.PaymentCreate.required.push("tags");
  const mine = current();
  mine.query_params = [{ name: "dry_run", type: "boolean" } as { name: string; type: string; required: boolean }];
  assert.deepEqual(compareShapes(builderShape(mine)!, serviceShape(doc)), [
    { where: "query_params.dry_run", kind: "changed", current: "boolean, opcional", service: "boolean, requerido" },
    { where: "body.tags", kind: "changed", current: "string[], opcional", service: "array<string>, requerido" },
  ]);
  const response = current();
  response.response.fields = response.response.fields.map((field) => ({ ...field, required: false }));
  assert.deepEqual(compareShapes(builderShape(response)!, serviceShape(fixture("fastapi"))), []);
});

test("uniones: int|str contra int difiere; la misma unión en otro orden coincide; nunca `any`", () => {
  const doc = fixture("fastapi");
  doc.components.schemas.PaymentOut.properties.amount = { anyOf: [{ type: "integer" }, { type: "string" }, { type: "null" }] };
  const service = serviceShape(doc);
  assert.equal(service.response.fields.find((field) => field.name === "amount")?.type, "integer|string");
  assert.deepEqual(compareShapes(builderShape(current())!, service), [
    { where: "response.amount", kind: "changed", current: "number", service: "integer|string" },
  ]);
  const mine = current();
  mine.response.fields[1] = { name: "amount", type: "str|int" };
  assert.deepEqual(compareShapes(builderShape(mine)!, service), []);
});

test("openApiCheck: path param del builder que no está en su propio path → unresolvable", async () => {
  const today = current();
  today.path_params = [{ name: "business_id", type: "uuid" }, { name: "invoice", type: "uuid" }];
  const result = await openApiCheck(query, routeDeps({
    serviceUrl: "http://127.0.0.1:8000",
    endpoint: { id: "create_payment", spec: today, current: today },
  }));
  assert.deepEqual(result, { status: 200, body: { state: "unverified", why: "unresolvable" } });
});

test("router: un error inesperado → 500 con código fijo, sin el mensaje", async () => {
  const app = express();
  app.use(createContractRouter({
    readSettings: () => ({ backendBuilderDir: "/bb", apiRepos: [{ repo: "ant-liebre-api", serviceUrl: "http://127.0.0.1:8000" }] }),
    builderStatus: () => ({ state: "stopped", dir: "/bb", hint: "h" }),
    cycleDirForSession: (session) => `/tmp/no-existe-${session}`,
    readCycleRepo: () => "ant-liebre-api",
    builder: async () => { throw new Error("secreto /Users/x/data"); },
  }));
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as { port: number };
    const reply = await fetch(`http://127.0.0.1:${port}/openapi-check?session=s1&module=pagos&endpoint=create_payment`);
    assert.equal(reply.status, 500);
    assert.deepEqual(await reply.json(), { error: "OPENAPI_CHECK_FAILED" });
  } finally {
    server.close();
  }
});
