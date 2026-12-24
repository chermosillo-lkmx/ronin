/**
 * Diferencias entre dos specs del builder, por campo. Puro: sin React ni red.
 *
 * - Objetos: llave por llave; una llave nueva es `added`, una que falta es `removed`.
 * - Listas de elementos con nombre (`name`, o `status` para errores) se emparejan por ese nombre:
 *   un parámetro renombrado sale como quitado + agregado, y un cambio dentro de un campo sale en
 *   su propia ruta (`body.fields.amount.type`), no como "cambió la lista".
 * - `example` se compara como texto JSON: un ejemplo distinto es UNA diferencia.
 * - Ausente, `null`, `""` y `[]` cuentan igual (como en la UI del builder).
 */

export interface SpecDiff {
  path: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}

type Plain = Record<string, unknown>;

const isPlain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);
const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

/** Llave de emparejamiento de un elemento de lista, o null si la lista no es de elementos con nombre. */
function itemKey(item: unknown): string | null {
  if (!isPlain(item)) return null;
  if (typeof item.name === "string" && item.name) return item.name;
  if (typeof item.status === "number" || typeof item.status === "string") return String(item.status);
  return null;
}

/** Llaves únicas por elemento: un segundo `404` queda como `404#2`. Null si algún elemento no tiene nombre. */
function keyed(items: unknown[]): Array<[string, unknown]> | null {
  const seen = new Map<string, number>();
  const result: Array<[string, unknown]> = [];
  for (const item of items) {
    const base = itemKey(item);
    if (base === null) return null;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    result.push([n === 1 ? base : `${base}#${n}`, item]);
  }
  return result;
}

export function diffSpecs(a: unknown, b: unknown): SpecDiff[] {
  const out: SpecDiff[] = [];
  walk(a, b, "", out);
  return out;
}

function walk(a: unknown, b: unknown, path: string, out: SpecDiff[]): void {
  if (blank(a) && blank(b)) return;
  if (blank(a)) { out.push({ path, kind: "added", after: b }); return; }
  if (blank(b)) { out.push({ path, kind: "removed", before: a }); return; }
  const last = path.slice(path.lastIndexOf(".") + 1);
  if (last === "example") {
    if (!sameJson(a, b)) out.push({ path, kind: "changed", before: a, after: b });
    return;
  }
  if (isPlain(a) && isPlain(b)) {
    const keys = [...Object.keys(a), ...Object.keys(b).filter((k) => !(k in a))];
    for (const key of keys) walk(a[key], b[key], join(path, key), out);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const left = keyed(a);
    const right = keyed(b);
    if (left && right) {
      const after = new Map(right);
      const before = new Map(left);
      for (const [key, item] of left) if (!after.has(key)) out.push({ path: join(path, key), kind: "removed", before: item });
      for (const [key, item] of right) {
        if (!before.has(key)) out.push({ path: join(path, key), kind: "added", after: item });
        else walk(before.get(key), item, join(path, key), out);
      }
      return;
    }
  }
  if (!sameJson(a, b)) out.push({ path, kind: "changed", before: a, after: b });
}

// ---- Filas lado a lado (Hoy / Se va a construir, columnas de tabla) ----

export type RowKind = "same" | "added" | "removed" | "changed";
export interface AlignedRow<T> { key: string; kind: RowKind; before?: T; after?: T }

/**
 * Empareja dos listas por nombre. Orden: el de la lista nueva, con lo quitado intercalado donde
 * estaba (como `columnRows` del builder).
 */
export function alignNamed<T>(before: readonly T[], after: readonly T[], keyOf: (item: T) => string = (item) => itemKey(item) ?? JSON.stringify(item)): AlignedRow<T>[] {
  const old = new Map(before.map((item) => [keyOf(item), item]));
  const now = new Set(after.map(keyOf));
  const rows: AlignedRow<T>[] = [];
  let bi = 0;
  for (const item of after) {
    const key = keyOf(item);
    while (bi < before.length && !now.has(keyOf(before[bi]!))) {
      rows.push({ key: keyOf(before[bi]!), kind: "removed", before: before[bi]! });
      bi++;
    }
    if (bi < before.length && keyOf(before[bi]!) === key) bi++;
    const prev = old.get(key);
    rows.push(prev === undefined ? { key, kind: "added", after: item }
      : sameJson(prev, item) ? { key, kind: "same", before: prev, after: item }
      : { key, kind: "changed", before: prev, after: item });
  }
  for (; bi < before.length; bi++) {
    const item = before[bi]!;
    if (!now.has(keyOf(item))) rows.push({ key: keyOf(item), kind: "removed", before: item });
  }
  return rows;
}

/** Fila de texto de una sección de Hoy contra lo nuevo. */
export interface CompareRow { key: string; kind: RowKind; before?: string; after?: string }
export interface CompareSection { title: string; rows: CompareRow[] }

interface FieldLike { name: string; type?: string; required?: boolean }
interface ErrorLike { status: number | string; type?: string }
interface SpecLike {
  method?: string;
  path?: string;
  permission?: string;
  path_params?: FieldLike[];
  query_params?: FieldLike[];
  body?: { fields?: FieldLike[] } | null;
  response?: { status?: number | string; fields?: FieldLike[] };
  errors?: ErrorLike[];
}

const fieldText = (field: FieldLike) => [field.type || "?", field.required ? "requerido" : null].filter(Boolean).join(", ");
/** El status ya es la clave de la fila; el valor sólo dice el tipo. */
const errorText = (error: ErrorLike) => error.type || "sin tipo";

function textRows<T>(before: readonly T[], after: readonly T[], keyOf: (item: T) => string, show: (item: T) => string): CompareRow[] {
  return alignNamed(before, after, keyOf).map((row) => {
    const b = row.before === undefined ? undefined : show(row.before);
    const a = row.after === undefined ? undefined : show(row.after);
    // Dos elementos con distinto JSON pero el mismo texto visible (p. ej. otra descripción) no se marcan.
    const kind: RowKind = row.kind === "changed" && a === b ? "same" : row.kind;
    return { key: row.key, kind, ...(b !== undefined ? { before: b } : {}), ...(a !== undefined ? { after: a } : {}) };
  });
}

function scalarRow(key: string, before: string | undefined, after: string | undefined): CompareRow[] {
  const b = before || undefined;
  const a = after || undefined;
  if (b === undefined && a === undefined) return [];
  const kind: RowKind = b === undefined ? "added" : a === undefined ? "removed" : a === b ? "same" : "changed";
  return [{ key, kind, ...(b !== undefined ? { before: b } : {}), ...(a !== undefined ? { after: a } : {}) }];
}

/** Hoy (`current`) contra lo que se va a construir (`spec`), en secciones con filas marcadas. */
export function endpointRows(current: SpecLike, spec: SpecLike): CompareSection[] {
  const byName = (f: FieldLike) => f.name;
  const errorKeys = (list: readonly ErrorLike[]) => {
    const seen = new Map<string, number>();
    return list.map((e) => {
      const base = String(e.status);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return { ...e, _key: n === 1 ? base : `${base}#${n}` };
    });
  };
  const sections: CompareSection[] = [
    { title: "Ruta", rows: scalarRow("ruta", route(current), route(spec)) },
    { title: "Permiso", rows: scalarRow("permiso", current.permission, spec.permission) },
    { title: "Parámetros de ruta", rows: textRows(current.path_params ?? [], spec.path_params ?? [], byName, fieldText) },
    { title: "Parámetros de consulta", rows: textRows(current.query_params ?? [], spec.query_params ?? [], byName, fieldText) },
    { title: "Body", rows: textRows(current.body?.fields ?? [], spec.body?.fields ?? [], byName, fieldText) },
    {
      title: "Respuesta",
      rows: [
        ...scalarRow("status", stringOf(current.response?.status), stringOf(spec.response?.status)),
        ...textRows(current.response?.fields ?? [], spec.response?.fields ?? [], byName, fieldText),
      ],
    },
    { title: "Errores", rows: textRows(errorKeys(current.errors ?? []), errorKeys(spec.errors ?? []), (e) => e._key, errorText) },
  ];
  return sections.filter((section) => section.rows.length > 0);
}

const route = (spec: SpecLike) => (spec.method || spec.path ? `${spec.method ?? ""} ${spec.path ?? ""}`.trim() : undefined);
const stringOf = (value: unknown) => (value === undefined || value === null ? undefined : String(value));

/** Texto corto de un valor del diff: escalares tal cual, lo demás como JSON compacto. */
export function diffValueText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}
