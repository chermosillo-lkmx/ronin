/**
 * Formulario de edición de un endpoint (y de una tabla): spec del builder ⇄ campos de texto.
 * Puro: sin React ni red.
 *
 * - `toEditableSpec(spec)` → formulario; `fromEditableSpec(form)` → `{ spec }` o `{ errors }`.
 * - Ida y vuelta sin cambios devuelve el MISMO spec: llaves desconocidas, vacíos que ya venían
 *   (`description: ""`, `path_params: []`, `body: null`) y extras de cada fila se conservan. Si no,
 *   el builder vería cambios donde César no tocó nada.
 * - Las reglas de nombres son un pre-chequeo con el mismo texto que el builder; el builder manda.
 */
import type { BuilderColumn, BuilderEndpointSpec, BuilderTableSpec } from "../../types";

type Plain = Record<string, unknown>;

/** Mismos valores que `METHODS` y `TABLE_EFFECTS` de store.py. */
export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const TABLE_EFFECTS = ["insert", "update", "delete", "read"] as const;
/** Espejo de `banned_path_words` en tools/backend-builder/config.json (la ruta del proxy no lo expone). */
export const BANNED_PATH_WORDS: Readonly<Record<string, string>> = {
  perf: "performance",
  cfg: "config",
  conf: "config",
  mgmt: "management",
  msg: "message",
  msgs: "messages",
  txn: "transaction",
  txns: "transactions",
  je: "journal_entry",
  jes: "journal_entries",
};

export interface FieldRow { name: string; type: string; required: boolean; description: string; raw: Plain }
export interface ErrorRow { status: string; type: string; when: string; raw: Plain }
export interface TableRow { name: string; effect: string; note: string; raw: Plain }

export interface EndpointForm {
  /** No se edita: va tal cual. */
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  group: string;
  permission: string;
  change: string;
  owner_module: string;
  reason: string;
  path_params: FieldRow[];
  query_params: FieldRow[];
  hasBody: boolean;
  body_example: string;
  body_fields: FieldRow[];
  response_status: string;
  response_example: string;
  response_fields: FieldRow[];
  errors: ErrorRow[];
  tables: TableRow[];
  /** Una por línea. */
  rules: string;
  liebre_api_calls: string;
  open_questions: string;
  /** El spec de partida: llaves desconocidas y vacíos que había. */
  base: Plain;
}

export type FormErrors = Record<string, string>;
export type FromForm<T> = { spec: T } | { errors: FormErrors };

const KNOWN = new Set([
  "id", "method", "path", "summary", "description", "group", "permission", "change", "owner_module", "reason",
  "path_params", "query_params", "body", "response", "errors", "tables", "rules", "liebre_api_calls", "open_questions",
]);
const TEXT_KEYS = ["description", "group", "permission", "owner_module", "reason"] as const;
const LIST_KEYS = ["rules", "liebre_api_calls", "open_questions"] as const;

const isPlain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (obj: unknown, key: string) => isPlain(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const str = (value: unknown) => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
const exampleText = (value: unknown) => (value === undefined ? "" : JSON.stringify(value, null, 2));

/** Vacío como lo cuenta el builder: ausente, null, "", [] o false. */
const isBlank = (value: unknown) => value === undefined || value === null || value === false
  || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && value.length === 0);

/**
 * Pone `key` si trae algo. Vacío: si ya venía vacío se deja como venía (ida y vuelta idéntica);
 * si traía algo, César lo vació y la llave se quita (el builder reemplaza el spec completo).
 */
function optional(out: Plain, key: string, value: unknown, raw: unknown, empty: boolean): void {
  if (!empty) out[key] = value;
  else if (has(raw, key) && isBlank((raw as Plain)[key])) out[key] = (raw as Plain)[key];
}

/** Status HTTP: tres dígitos, de 100 a 599. */
const STATUS_ERROR = "El status debe ser un número de 100 a 599.";
function statusOf(text: string): number | null {
  const trimmed = text.trim();
  const n = Number(trimmed);
  return /^\d{3}$/.test(trimmed) && n >= 100 && n <= 599 ? n : null;
}

function extras(raw: unknown, known: readonly string[]): Plain {
  if (!isPlain(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !known.includes(key)));
}

// ---- filas ----

function toFieldRows(list: unknown): FieldRow[] {
  return (Array.isArray(list) ? list : []).filter(isPlain).map((raw) => ({
    name: str(raw.name), type: str(raw.type), required: raw.required === true, description: str(raw.description), raw,
  }));
}

function fromFieldRows(rows: FieldRow[], prefix: string, errors: FormErrors): Plain[] {
  return rows.map((row, i) => {
    const out: Plain = extras(row.raw, ["name", "type", "required", "description"]);
    if (!row.name.trim()) errors[`${prefix}.${i}.name`] = "Falta el nombre.";
    out.name = row.name.trim();
    optional(out, "type", row.type.trim(), row.raw, !row.type.trim());
    // Desmarcar `required` manda `false` explícito si el campo lo traía.
    if (row.required || has(row.raw, "required")) out.required = row.required;
    optional(out, "description", row.description, row.raw, !row.description.trim());
    return out;
  });
}

function emptyRaw(): Plain { return {}; }
export const newFieldRow = (): FieldRow => ({ name: "", type: "", required: false, description: "", raw: emptyRaw() });
export const newErrorRow = (): ErrorRow => ({ status: "", type: "", when: "", raw: emptyRaw() });
export const newTableRow = (): TableRow => ({ name: "", effect: "read", note: "", raw: emptyRaw() });

/** Lista de una línea por elemento ⇄ texto. */
const linesOf = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const listText = (list: unknown) => (Array.isArray(list) ? list.map(str).join("\n") : "");

/** JSON de un ejemplo: `undefined` si está vacío; error legible si no es JSON. */
export function parseExample(text: string): { value: unknown } | { error: string } {
  if (!text.trim()) return { value: undefined };
  try {
    return { value: JSON.parse(text) };
  } catch (failure) {
    return { error: `JSON no válido: ${(failure as Error).message}` };
  }
}

/** Para validar al salir del campo: el mensaje, o null si está bien. */
export function exampleError(text: string): string | null {
  const parsed = parseExample(text);
  return "error" in parsed ? parsed.error : null;
}

// ---- reglas de nombres (espejo de store.path_naming_problems) ----

const SEGMENT = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const PARAM = /^\{[a-z][a-z0-9]*(_[a-z0-9]+)*\}$/;

export function pathNamingProblems(path: string, banned: Readonly<Record<string, string>> = BANNED_PATH_WORDS): string[] {
  const problems: string[] = [];
  for (const segment of path.split("/").filter(Boolean)) {
    if (PARAM.test(segment)) continue;
    if (segment.includes("-")) problems.push(`path segment '${segment}' uses '-': use snake_case ('${segment.replace(/-/g, "_")}')`);
    else if (!SEGMENT.test(segment)) problems.push(`path segment '${segment}' must be snake_case (lower case letters, digits and _) or a {snake_case} parameter`);
    for (const word of segment.replace(/^\{+|\}+$/g, "").split("_")) {
      if (Object.prototype.hasOwnProperty.call(banned, word)) problems.push(`path segment '${segment}' uses the abbreviation '${word}': write '${banned[word]}'`);
    }
  }
  return problems;
}

// ---- endpoint ----

export function toEditableSpec(spec: BuilderEndpointSpec): EndpointForm {
  const s = spec as unknown as Plain;
  const body = isPlain(s.body) ? s.body : null;
  const response = isPlain(s.response) ? s.response : {};
  return {
    id: str(s.id),
    method: str(s.method),
    path: str(s.path),
    summary: str(s.summary),
    description: str(s.description),
    group: str(s.group),
    permission: str(s.permission),
    change: str(s.change) || "new",
    owner_module: str(s.owner_module),
    reason: str(s.reason),
    path_params: toFieldRows(s.path_params),
    query_params: toFieldRows(s.query_params),
    hasBody: body !== null,
    body_example: exampleText(body?.example),
    body_fields: toFieldRows(body?.fields),
    response_status: str(response.status),
    response_example: exampleText(response.example),
    response_fields: toFieldRows(response.fields),
    errors: (Array.isArray(s.errors) ? s.errors : []).filter(isPlain).map((raw) => ({ status: str(raw.status), type: str(raw.type), when: str(raw.when), raw })),
    tables: (Array.isArray(s.tables) ? s.tables : []).filter(isPlain).map((raw) => ({ name: str(raw.name), effect: str(raw.effect), note: str(raw.note), raw })),
    rules: listText(s.rules),
    liebre_api_calls: listText(s.liebre_api_calls),
    open_questions: listText(s.open_questions),
    base: s,
  };
}

export function fromEditableSpec(form: EndpointForm): FromForm<BuilderEndpointSpec> {
  const errors: FormErrors = {};
  const base = form.base;
  const out: Plain = extras(base, [...KNOWN]);
  out.id = form.id;

  if (!(METHODS as readonly string[]).includes(form.method)) errors.method = `method must be one of ${METHODS.join(", ")}`;
  out.method = form.method;
  const path = form.path.trim();
  if (!path) errors.path = "the field 'path' is necessary";
  else if (!path.startsWith("/") || (path.length > 1 && path.endsWith("/"))) errors.path = "path must start with '/' and have no trailing slash";
  else {
    const problems = pathNamingProblems(path);
    if (problems.length) errors.path = problems.join(" · ");
  }
  out.path = path;
  if (!form.summary.trim()) errors.summary = "the field 'summary' is necessary";
  out.summary = form.summary;

  for (const key of TEXT_KEYS) optional(out, key, form[key], base, !form[key].trim());
  if (form.change !== "new" && form.change !== "change") errors.change = "change must be 'new' or 'change'";
  if (form.change !== "new" || has(base, "change")) out.change = form.change;
  if (form.owner_module.trim() && !form.reason.trim()) errors.reason = "an endpoint of another module needs 'reason'";

  const pathParams = fromFieldRows(form.path_params, "path_params", errors);
  optional(out, "path_params", pathParams, base, pathParams.length === 0);
  const queryParams = fromFieldRows(form.query_params, "query_params", errors);
  optional(out, "query_params", queryParams, base, queryParams.length === 0);

  // body
  const baseBody = isPlain(base.body) ? base.body : null;
  if (form.hasBody) {
    const body: Plain = extras(baseBody, ["example", "fields"]);
    const example = parseExample(form.body_example);
    if ("error" in example) errors.body_example = example.error;
    else optional(body, "example", example.value, baseBody, example.value === undefined);
    const fields = fromFieldRows(form.body_fields, "body_fields", errors);
    optional(body, "fields", fields, baseBody, fields.length === 0);
    out.body = body;
  } else if (has(base, "body") && !baseBody) {
    out.body = base.body;
  }

  // response
  const baseResponse = isPlain(base.response) ? base.response : null;
  const response: Plain = extras(baseResponse, ["status", "example", "fields"]);
  const status = statusOf(form.response_status);
  if (status === null) errors.response_status = STATUS_ERROR;
  response.status = status ?? Number(form.response_status.trim());
  const responseExample = parseExample(form.response_example);
  if ("error" in responseExample) errors.response_example = responseExample.error;
  else optional(response, "example", responseExample.value, baseResponse, responseExample.value === undefined);
  const responseFields = fromFieldRows(form.response_fields, "response_fields", errors);
  optional(response, "fields", responseFields, baseResponse, responseFields.length === 0);
  out.response = response;

  const errorRows = form.errors.map((row, i) => {
    const item: Plain = extras(row.raw, ["status", "type", "when"]);
    const n = statusOf(row.status);
    if (n === null) errors[`errors.${i}.status`] = STATUS_ERROR;
    item.status = n ?? Number(row.status.trim());
    optional(item, "type", row.type.trim(), row.raw, !row.type.trim());
    optional(item, "when", row.when, row.raw, !row.when.trim());
    return item;
  });
  optional(out, "errors", errorRows, base, errorRows.length === 0);

  const tableRows = form.tables.map((row, i) => {
    const item: Plain = extras(row.raw, ["name", "effect", "note"]);
    if (!row.name.trim()) errors[`tables.${i}.name`] = "each table needs 'name' and 'effect' (insert, update, delete, read)";
    if (!(TABLE_EFFECTS as readonly string[]).includes(row.effect)) errors[`tables.${i}.effect`] = "each table needs 'name' and 'effect' (insert, update, delete, read)";
    item.name = row.name.trim();
    item.effect = row.effect;
    optional(item, "note", row.note, row.raw, !row.note.trim());
    return item;
  });
  optional(out, "tables", tableRows, base, tableRows.length === 0);

  for (const key of LIST_KEYS) {
    // Sin tocar: tal cual venía (un elemento con saltos de línea o espacios no se parte).
    if (has(base, key) && form[key] === listText(base[key])) { out[key] = base[key]; continue; }
    const list = linesOf(form[key]);
    optional(out, key, list, base, list.length === 0);
  }

  return Object.keys(errors).length ? { errors } : { spec: out as unknown as BuilderEndpointSpec };
}

// ---- tabla ----

export interface ColumnRow { name: string; type: string; null: boolean; description: string; raw: Plain }
export interface TableForm { name: string; summary: string; columns: ColumnRow[]; base: Plain }

export const newColumnRow = (): ColumnRow => ({ name: "", type: "", null: true, description: "", raw: emptyRaw() });

export function toEditableTable(spec: BuilderTableSpec): TableForm {
  const s = spec as unknown as Plain;
  return {
    name: str(s.name),
    summary: str(s.summary),
    columns: (Array.isArray(s.columns) ? s.columns : []).filter(isPlain).map((raw) => ({
      name: str(raw.name), type: str(raw.type), null: raw.null === true, description: str(raw.description), raw,
    })),
    base: s,
  };
}

export function fromEditableTable(form: TableForm): FromForm<BuilderTableSpec> {
  const errors: FormErrors = {};
  const out: Plain = extras(form.base, ["name", "summary", "columns"]);
  out.name = form.name;
  optional(out, "summary", form.summary, form.base, !form.summary.trim());
  if (form.columns.length === 0) errors.columns = `table ${form.name}: 'columns' must be a list`;
  out.columns = form.columns.map((row, i) => {
    const column: Plain = extras(row.raw, ["name", "type", "null", "description"]);
    if (!row.name.trim()) errors[`columns.${i}.name`] = "Falta el nombre.";
    if (!row.type.trim()) errors[`columns.${i}.type`] = "Falta el tipo.";
    column.name = row.name.trim();
    column.type = row.type.trim();
    column.null = row.null;
    optional(column, "description", row.description, row.raw, !row.description.trim());
    return column as unknown as BuilderColumn;
  });
  return Object.keys(errors).length ? { errors } : { spec: out as unknown as BuilderTableSpec };
}

// ---- reaplicar ----

/** JSON con llaves ordenadas: dos objetos iguales con otro orden de llaves dan el mismo texto. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlain(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

/**
 * Reaplica la edición de César sobre la revisión nueva, campo de primer nivel por campo: lo que
 * César cambió respecto a lo que vio gana (incluido quitar un campo); lo demás toma lo nuevo.
 */
export function rebaseSpec<T extends object>(seen: T, mine: T, next: T): T {
  const a = seen as Plain;
  const b = mine as Plain;
  const out: Plain = { ...(next as Plain) };
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (stableJson(a[key]) === stableJson(b[key])) continue;
    if (has(b, key)) out[key] = b[key];
    else delete out[key];
  }
  return out as T;
}
