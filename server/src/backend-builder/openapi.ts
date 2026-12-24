/**
 * Contraste del endpoint «de hoy» (`current`, publicado por el agente en el builder) con el OpenAPI
 * del servicio que corre en local. Sólo se lee `<serviceUrl>/openapi.json` y sólo en loopback.
 */

export interface Field { name: string; type: string; required?: boolean }
export interface EndpointShape {
  method: string;
  path: string;
  pathParams: Field[];
  queryParams: Field[];
  body: Field[];
  /** El body es una lista (arreglo JSON) y no un objeto. */
  bodyIsArray: boolean;
  response: { status: number; fields: Field[]; isArray: boolean };
  errors: number[];
  permission?: string;
}
/** Lo que no se pudo comparar porque el servicio no lo expone. */
export type UncheckedAspect = "errors" | "permission";
export interface FieldDiff { where: string; kind: "added" | "removed" | "changed"; current?: string; service?: string }
export type UnverifiedWhy = "no-url" | "unreachable" | "timeout" | "invalid-json" | "operation-not-found" | "unresolvable";
export type OpenApiCheck =
  | { state: "match"; unchecked: UncheckedAspect[] }
  | { state: "differs"; diffs: FieldDiff[]; service: EndpointShape; unchecked: UncheckedAspect[] }
  | { state: "unverified"; why: UnverifiedWhy };

// ---- tipos por familia ----

type TypeDesc =
  | { kind: "text"; format?: string }
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "array"; items?: TypeDesc }
  | { kind: "object"; keys?: string[] }
  | { kind: "any" }
  | { kind: "union"; members: TypeDesc[] }
  | { kind: "other"; name: string };

const TEXT = new Set(["string", "str", "text"]);
const TEXT_FORMATS: Record<string, string> = { uuid: "uuid", date: "date", "date-time": "date-time", datetime: "date-time", email: "email" };
const NUMBER = new Set(["integer", "int", "number", "float", "decimal"]);
const BOOLEAN = new Set(["boolean", "bool"]);
const OBJECT = new Set(["object", "dict", "json"]);
const ARRAY = new Set(["array", "list"]);
const ANY = new Set(["", "any", "unknown"]);

/** Parte `a|b` sólo en el nivel de arriba (fuera de `<>`, `[]` y `{}`). */
function splitUnion(type: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < type.length; index++) {
    const char = type[index];
    if ("<[{".includes(char)) depth++;
    else if (">]}".includes(char)) depth--;
    else if (char === "|" && depth === 0) {
      parts.push(type.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(type.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Clave de familia para ordenar y comparar los miembros de una unión. */
function familyKey(desc: TypeDesc): string {
  switch (desc.kind) {
    case "text": return desc.format ? `text:${desc.format}` : "text";
    case "array": return `array<${desc.items ? familyKey(desc.items) : "any"}>`;
    case "object": return desc.keys ? `object{${desc.keys.join(",")}}` : "object";
    case "union": return desc.members.map(familyKey).join("|");
    case "other": return `other:${desc.name}`;
    default: return desc.kind;
  }
}

/** Tipo legible (del builder o el que arma este módulo) → familia comparable. */
function parseType(raw: string): TypeDesc {
  const type = raw.trim().toLowerCase();
  if (ANY.has(type)) return { kind: "any" };
  const parts = splitUnion(type).filter((part) => part !== "null" && part !== "none");
  if (parts.length > 1) {
    const byKey = new Map(parts.map(parseType).map((member) => [familyKey(member), member]));
    const members = [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, member]) => member);
    return members.length === 1 ? members[0] : { kind: "union", members };
  }
  if (parts.length === 1 && parts[0] !== type) return parseType(parts[0]);
  if (type.endsWith("[]")) return { kind: "array", items: parseType(type.slice(0, -2)) };
  const wrapped = /^(?:array|list)\s*[<[](.*)[>\]]$/.exec(type);
  if (wrapped) return { kind: "array", items: parseType(wrapped[1]) };
  const object = /^object\s*\{(.*)\}$/.exec(type);
  if (object) return { kind: "object", keys: object[1].split(",").map((key) => key.trim()).filter(Boolean).sort() };
  if (TEXT.has(type)) return { kind: "text" };
  if (TEXT_FORMATS[type]) return { kind: "text", format: TEXT_FORMATS[type] };
  if (NUMBER.has(type)) return { kind: "number" };
  if (BOOLEAN.has(type)) return { kind: "boolean" };
  if (OBJECT.has(type)) return { kind: "object" };
  if (ARRAY.has(type)) return { kind: "array" };
  return { kind: "other", name: type };
}

function sameDesc(a: TypeDesc, b: TypeDesc): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "union": {
      const other = b as typeof a;
      return a.members.length === other.members.length && a.members.every((member, index) => sameDesc(member, other.members[index]));
    }
    case "text": {
      const other = b as typeof a;
      return !a.format || !other.format || a.format === other.format;
    }
    case "array": {
      const other = b as typeof a;
      return !a.items || !other.items || sameDesc(a.items, other.items);
    }
    case "object": {
      const other = b as typeof a;
      return !a.keys || !other.keys || a.keys.join(",") === other.keys.join(",");
    }
    case "other":
      return a.name === (b as typeof a).name;
    default:
      return true;
  }
}

const sameType = (a: string, b: string): boolean => sameDesc(parseType(a), parseType(b));

// ---- builder → forma ----

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `withRequired`: body y query (un `required` ausente vale false); respuesta y path sin requerido. */
function builderFields(list: unknown, withRequired: boolean): Field[] {
  if (!Array.isArray(list)) return [];
  return list.filter(isRecord).filter((item) => typeof item.name === "string" && item.name).map((item) => ({
    name: String(item.name),
    type: typeof item.type === "string" ? item.type : "",
    ...(withRequired ? { required: item.required === true } : {}),
  }));
}

/** Tipo legible de un valor de ejemplo (cuando el agente no trae `fields`). */
function exampleType(value: unknown): string {
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return value.length ? `array<${exampleType(value[0])}>` : "array";
  if (isRecord(value)) return `object{${Object.keys(value).sort().join(",")}}`;
  return "";
}

function sectionFields(section: unknown, withRequired: boolean): Field[] {
  if (!isRecord(section)) return [];
  if (Array.isArray(section.fields)) return builderFields(section.fields, withRequired);
  const example = Array.isArray(section.example) ? section.example[0] : section.example;
  return isRecord(example)
    ? Object.entries(example).map(([name, value]) => ({ name, type: exampleType(value), ...(withRequired ? { required: false } : {}) }))
    : [];
}

/** ¿El body o la respuesta del builder es una lista? Ejemplo arreglo, o `type`/`list` que lo dicen. */
function sectionIsArray(section: unknown): boolean {
  if (!isRecord(section)) return false;
  if (Array.isArray(section.example)) return true;
  if (section.list === true || section.is_list === true) return true;
  return typeof section.type === "string" && parseType(section.type).kind === "array";
}

const PARAM = /^\{([^}]*)\}$/;

/** Nombres de los `{param}` del path, en orden. */
function templateParams(path: string): string[] {
  return path.split("/").map((segment) => PARAM.exec(segment)?.[1]).filter((name): name is string => name !== undefined);
}

/** Path sin nombres de parámetros ni `/` final: dos paths encajan si esto es igual. */
function pathKey(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return trimmed.split("/").map((segment) => (PARAM.test(segment) ? "{}" : segment)).join("/");
}

/** El endpoint del builder (`spec` o `current`) en la forma comparable; `null` si no tiene método o path. */
export function builderShape(spec: unknown): EndpointShape | null {
  if (!isRecord(spec) || typeof spec.method !== "string" || typeof spec.path !== "string") return null;
  const declared = builderFields(spec.path_params, false);
  const pathParams = templateParams(spec.path).map((name) => declared.find((field) => field.name === name) ?? { name, type: "" });
  const response = isRecord(spec.response) ? spec.response : {};
  const errors = Array.isArray(spec.errors)
    ? spec.errors.filter(isRecord).map((error) => Number(error.status)).filter((status) => Number.isInteger(status))
    : [];
  return {
    method: spec.method.toUpperCase(),
    path: spec.path,
    pathParams,
    queryParams: builderFields(spec.query_params, true),
    body: sectionFields(spec.body, true),
    bodyIsArray: sectionIsArray(spec.body),
    response: { status: Number(response.status) || 0, fields: sectionFields(response, false), isArray: sectionIsArray(response) },
    errors: [...new Set(errors)].sort((a, b) => a - b),
    ...(typeof spec.permission === "string" && spec.permission ? { permission: spec.permission } : {}),
  };
}

/** `path_params` del builder cuyo nombre no aparece en su propio path (no se pueden ubicar por posición). */
export function undeclaredPathParams(spec: unknown): string[] {
  if (!isRecord(spec) || typeof spec.path !== "string") return [];
  const names = new Set(templateParams(spec.path));
  return builderFields(spec.path_params, false).map((field) => field.name).filter((name) => !names.has(name));
}

// ---- OpenAPI → forma ----

class Unresolvable extends Error {}

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];

/** Resuelve un `$ref` local (`#/…`) del doc; externo, roto o en ciclo → `Unresolvable`. */
function deref(doc: unknown, schema: unknown, stack: string[]): { schema: unknown; stack: string[] } {
  let current = schema;
  let refs = stack;
  while (isRecord(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    if (!ref.startsWith("#/") || refs.includes(ref)) throw new Unresolvable(ref);
    refs = [...refs, ref];
    let target: unknown = doc;
    for (const raw of ref.slice(2).split("/")) {
      const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!isRecord(target) || !Object.hasOwn(target, key)) throw new Unresolvable(ref);
      target = target[key];
    }
    current = target;
  }
  return { schema: current, stack: refs };
}

interface ObjectView { properties: Record<string, unknown>; required: string[] }

/** Propiedades de un objeto (con `allOf` fusionado); `null` si no es objeto. Recorre todo para encontrar ciclos. */
function objectView(doc: unknown, input: unknown, stack: string[]): { view: ObjectView; stack: string[] } | null {
  const { schema, stack: refs } = deref(doc, input, stack);
  if (!isRecord(schema)) return null;
  const view: ObjectView = { properties: {}, required: [] };
  let isObject = schema.type === "object" || isRecord(schema.properties);
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      const inner = objectView(doc, part, refs);
      if (!inner) continue;
      isObject = true;
      Object.assign(view.properties, inner.view.properties);
      view.required.push(...inner.view.required);
    }
  }
  if (isRecord(schema.properties)) Object.assign(view.properties, schema.properties);
  if (Array.isArray(schema.required)) view.required.push(...schema.required.filter((name): name is string => typeof name === "string"));
  return isObject ? { view, stack: refs } : null;
}

/** Tipo legible de un schema: `uuid`, `string`, `integer`, `array<…>`, `object{a,b}`, `any`. */
function schemaType(doc: unknown, input: unknown, stack: string[]): string {
  const { schema, stack: refs } = deref(doc, input, stack);
  if (!isRecord(schema)) return "any";
  for (const key of ["anyOf", "oneOf"] as const) {
    const options = schema[key];
    if (!Array.isArray(options)) continue;
    const types = [...new Set(options.map((option) => schemaType(doc, option, refs)).filter((type) => type !== "null"))].sort();
    return types.length === 0 ? "any" : types.join("|");
  }
  const declared = Array.isArray(schema.type) ? schema.type.filter((type) => type !== "null") : [schema.type];
  if (declared.length > 1) {
    return [...new Set(declared.map((member) => schemaType(doc, { ...schema, type: member }, refs)))].sort().join("|");
  }
  const type = declared.length === 1 ? declared[0] : undefined;
  if (type === "array") return `array<${schema.items === undefined ? "any" : schemaType(doc, schema.items, refs)}>`;
  const object = objectView(doc, schema, refs);
  if (object) {
    // Recorrer los hijos detecta ciclos aunque sólo se muestren las llaves.
    for (const child of Object.values(object.view.properties)) schemaType(doc, child, object.stack);
    const keys = Object.keys(object.view.properties).sort();
    return keys.length ? `object{${keys.join(",")}}` : "object";
  }
  if (type === "string") return typeof schema.format === "string" && TEXT_FORMATS[schema.format] ? TEXT_FORMATS[schema.format] : "string";
  if (type === "integer" || type === "number" || type === "boolean" || type === "null") return type;
  return typeof type === "string" ? type : "any";
}

/**
 * Campos de primer nivel de un schema de body o respuesta; un arreglo de objetos aporta los de sus
 * elementos y marca `isArray`. `withRequired`: body (sí) o respuesta (no se compara).
 */
function schemaFields(doc: unknown, input: unknown, withRequired: boolean): { fields: Field[]; isArray: boolean } {
  if (input === undefined) return { fields: [], isArray: false };
  let { schema, stack } = deref(doc, input, []);
  const isArray = isRecord(schema) && (schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array")));
  if (isArray && isRecord(schema) && schema.items !== undefined) ({ schema, stack } = deref(doc, schema.items, stack));
  const object = objectView(doc, schema, stack);
  if (!object) {
    schemaType(doc, schema, stack); // sólo para detectar ciclos
    return { fields: [], isArray };
  }
  const required = new Set(object.view.required);
  const fields = Object.entries(object.view.properties).map(([name, child]) => ({
    name,
    type: schemaType(doc, child, object.stack),
    ...(withRequired ? { required: required.has(name) } : {}),
  }));
  return { fields, isArray };
}

function jsonSchema(doc: unknown, holder: unknown): unknown {
  const { schema } = deref(doc, holder, []);
  if (!isRecord(schema) || !isRecord(schema.content)) return undefined;
  const json = schema.content["application/json"];
  return isRecord(json) ? json.schema : undefined;
}

/**
 * La operación `method path` del doc OpenAPI en la forma comparable. El path del builder encaja con
 * el del servicio por posición de sus `{params}`, no por nombre. `declaredStatus`: el status que
 * declara el builder; se usa esa respuesta si existe y, si no, la 2xx menor.
 */
export function operationContract(
  doc: unknown,
  method: string,
  path: string,
  declaredStatus?: number,
): EndpointShape | { error: "operation-not-found" | "unresolvable" } {
  if (!isRecord(doc) || !isRecord(doc.paths)) return { error: "operation-not-found" };
  const verb = method.toLowerCase();
  if (!METHODS.includes(verb)) return { error: "operation-not-found" };
  const wanted = pathKey(path);
  const match = Object.entries(doc.paths).find(([candidate, item]) => pathKey(candidate) === wanted && isRecord(item) && isRecord(item[verb]));
  if (!match) return { error: "operation-not-found" };
  const [servicePath, item] = match as [string, Record<string, unknown>];
  try {
    const operation = item[verb] as Record<string, unknown>;
    const params = new Map<string, Record<string, unknown>>();
    for (const list of [item.parameters, operation.parameters]) {
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const { schema: param } = deref(doc, raw, []);
        if (isRecord(param) && typeof param.name === "string" && typeof param.in === "string") params.set(`${param.in}:${param.name}`, param);
      }
    }
    const paramField = (param: Record<string, unknown>): Field => ({
      name: String(param.name),
      type: param.schema === undefined ? "any" : schemaType(doc, param.schema, []),
      required: param.required === true,
    });
    const pathParams = templateParams(servicePath).map((name): Field => {
      const schema = params.get(`path:${name}`)?.schema;
      return { name, type: schema === undefined ? "any" : schemaType(doc, schema, []) };
    });
    const queryParams = [...params.values()].filter((param) => param.in === "query").map(paramField);
    const body = operation.requestBody === undefined ? { fields: [], isArray: false } : schemaFields(doc, jsonSchema(doc, operation.requestBody), true);
    const responses = isRecord(operation.responses) ? operation.responses : {};
    const codes = Object.keys(responses).filter((code) => /^\d{3}$/.test(code)).map(Number).sort((a, b) => a - b);
    const success = codes.filter((code) => code >= 200 && code < 300);
    const status = declaredStatus !== undefined && codes.includes(declaredStatus) ? declaredStatus : success[0] ?? 0;
    const response = status ? schemaFields(doc, jsonSchema(doc, responses[String(status)]), false) : { fields: [], isArray: false };
    const permission = typeof operation["x-permission"] === "string"
      ? operation["x-permission"]
      : Array.isArray(operation["x-permissions"])
        ? operation["x-permissions"].filter((item): item is string => typeof item === "string").join(", ")
        : undefined;
    return {
      method: verb.toUpperCase(),
      path: servicePath,
      pathParams,
      queryParams,
      body: body.fields,
      bodyIsArray: body.isArray,
      response: { status, fields: response.fields, isArray: response.isArray },
      errors: codes.filter((code) => code >= 400),
      ...(permission ? { permission } : {}),
    };
  } catch (error) {
    if (error instanceof Unresolvable) return { error: "unresolvable" };
    throw error;
  }
}

// ---- comparación ----

function describe(field: Field): string {
  return field.required === undefined ? field.type : `${field.type}, ${field.required ? "requerido" : "opcional"}`;
}

function compareFields(where: string, current: Field[], service: Field[], diffs: FieldDiff[]): void {
  const theirs = new Map(service.map((field) => [field.name, field]));
  const ours = new Set(current.map((field) => field.name));
  for (const field of current) {
    const other = theirs.get(field.name);
    if (!other) {
      diffs.push({ where: `${where}.${field.name}`, kind: "removed", current: describe(field) });
      continue;
    }
    const requiredDiffers = field.required !== undefined && other.required !== undefined && field.required !== other.required;
    if (!sameType(field.type, other.type) || requiredDiffers) {
      diffs.push({ where: `${where}.${field.name}`, kind: "changed", current: describe(field), service: describe(other) });
    }
  }
  for (const field of service) {
    if (!ours.has(field.name)) diffs.push({ where: `${where}.${field.name}`, kind: "added", service: describe(field) });
  }
}

const shapeName = (isArray: boolean): string => (isArray ? "lista" : "objeto");

/**
 * Errores del servicio que cuentan: sus 4xx/5xx sin el 422 que FastAPI suma siempre, salvo que el
 * builder lo declare. Vacío → el servicio no expone errores y no se comparan.
 */
function serviceErrors(current: EndpointShape, service: EndpointShape): number[] {
  const keep422 = current.errors.includes(422);
  return service.errors.filter((code) => code !== 422 || keep422);
}

/** Lo que no se pudo comparar: errores (el servicio no declara ninguno) y permiso (sin `x-permission`). */
export function uncheckedAspects(current: EndpointShape, service: EndpointShape): UncheckedAspect[] {
  const unchecked: UncheckedAspect[] = [];
  if (serviceErrors(current, service).length === 0) unchecked.push("errors");
  if (!service.permission) unchecked.push("permission");
  return unchecked;
}

/**
 * Diferencias de lo de hoy (`current`) contra lo que dice el servicio. Errores por status y permiso
 * sólo cuando el servicio los expone (ver `uncheckedAspects`).
 */
export function compareShapes(current: EndpointShape, service: EndpointShape): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  if (current.method.toUpperCase() !== service.method.toUpperCase()) {
    diffs.push({ where: "method", kind: "changed", current: current.method, service: service.method });
  }
  if (pathKey(current.path) !== pathKey(service.path)) {
    diffs.push({ where: "path", kind: "changed", current: current.path, service: service.path });
  } else {
    current.pathParams.forEach((field, index) => {
      const other = service.pathParams[index];
      if (other && !sameType(field.type, other.type)) {
        diffs.push({ where: `path_params[${index}]`, kind: "changed", current: `${field.name}: ${field.type}`, service: `${other.name}: ${other.type}` });
      }
    });
  }
  compareFields("query_params", current.queryParams, service.queryParams, diffs);
  if (current.bodyIsArray !== service.bodyIsArray) {
    diffs.push({ where: "body.shape", kind: "changed", current: shapeName(current.bodyIsArray), service: shapeName(service.bodyIsArray) });
  }
  compareFields("body", current.body, service.body, diffs);
  if (current.response.status !== service.response.status) {
    diffs.push({ where: "response.status", kind: "changed", current: String(current.response.status), service: String(service.response.status) });
  }
  if (current.response.isArray !== service.response.isArray) {
    diffs.push({ where: "response.shape", kind: "changed", current: shapeName(current.response.isArray), service: shapeName(service.response.isArray) });
  }
  compareFields("response", current.response.fields, service.response.fields, diffs);
  const errors = serviceErrors(current, service);
  if (errors.length) {
    const ours = current.errors; // un 422 aquí lo declaró el builder: entonces cuenta en ambos lados
    for (const code of ours) if (!errors.includes(code)) diffs.push({ where: `errors.${code}`, kind: "removed", current: String(code) });
    for (const code of errors) if (!ours.includes(code)) diffs.push({ where: `errors.${code}`, kind: "added", service: String(code) });
  }
  if (service.permission && service.permission !== current.permission) {
    diffs.push({ where: "permission", kind: "changed", ...(current.permission ? { current: current.permission } : {}), service: service.permission });
  }
  return diffs;
}

// ---- fetch del OpenAPI ----

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
const TIMEOUT_MS = 1500;
const CACHE_MS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;

/** `<serviceUrl>/openapi.json` si la URL es `http://127.0.0.1|localhost[:port][/path]`; si no, `null`. */
export function localOpenApiUrl(serviceUrl: unknown): string | null {
  if (typeof serviceUrl !== "string" || !serviceUrl.trim()) return null;
  let url: URL;
  try {
    url = new URL(serviceUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !LOCAL_HOSTS.has(url.hostname) || url.username || url.password) return null;
  const base = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${base}/openapi.json`;
}

export type OpenApiFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type OpenApiFetchResult = { ok: true; doc: unknown } | { ok: false; why: "no-url" | "unreachable" | "timeout" | "invalid-json" };

export interface OpenApiFetcherDeps {
  fetch?: OpenApiFetch;
  now?: () => number;
  timeoutMs?: number;
}

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Lector del OpenAPI con caché de 10 s por URL. Nunca lanza; una URL que no es de loopback se
 * rechaza antes de tocar la red.
 */
export function createOpenApiFetcher(deps: OpenApiFetcherDeps = {}): (serviceUrl: unknown) => Promise<OpenApiFetchResult> {
  const doFetch: OpenApiFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const cache = new Map<string, { at: number; result: Promise<OpenApiFetchResult> }>();

  const load = async (url: string): Promise<OpenApiFetchResult> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await doFetch(url, { signal: controller.signal, redirect: "error", headers: { accept: "application/json" } });
      if (!response.ok) return { ok: false, why: "unreachable" };
      const text = await readCapped(response, MAX_BYTES);
      if (text === null) return { ok: false, why: "invalid-json" };
      try {
        return { ok: true, doc: JSON.parse(text) };
      } catch {
        return { ok: false, why: "invalid-json" };
      }
    } catch {
      return { ok: false, why: timedOut ? "timeout" : "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  };

  return (serviceUrl) => {
    const url = localOpenApiUrl(serviceUrl);
    if (!url) return Promise.resolve({ ok: false, why: "no-url" });
    const at = now();
    for (const [key, entry] of cache) if (at - entry.at >= CACHE_MS) cache.delete(key);
    const hit = cache.get(url);
    if (hit) return hit.result;
    const result = load(url);
    cache.set(url, { at, result });
    return result;
  };
}
