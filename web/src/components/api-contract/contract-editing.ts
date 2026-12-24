/**
 * Lo que pasa al guardar, reaplicar, aprobar o comentar desde la sección «Contrato API».
 * Sin React: lee y escribe la tienda de borradores y llama a las acciones del builder. Así se
 * prueba sin DOM y los componentes sólo pintan.
 */
import { BuilderRequestError, isStaleRevisionError, type BuilderActions } from "../../api";
import type { BuilderEndpoint, BuilderEndpointSpec, BuilderTable, BuilderTableSpec } from "../../types";
import type { DraftStore, EditDraft, PastedImage } from "./contract-drafts";
import { fromEditableSpec, fromEditableTable, rebaseSpec, toEditableSpec, toEditableTable, type EndpointForm, type FormErrors, type TableForm } from "./endpoint-form";

export const NOTE_REQUIRED = "Escribe una nota corta: qué cambiaste y por qué. Es la que recibe el agente.";
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export type SaveOutcome =
  | { kind: "saved" }
  | { kind: "invalid"; errors: FormErrors }
  | { kind: "conflict"; revision: number }
  | { kind: "error"; message: string };

const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/** Abre el editor con la revisión que se ve. Si ya hay un borrador, NO lo reemplaza. */
export function openEndpointEdit(store: DraftStore, key: string, endpoint: BuilderEndpoint): void {
  if (store.get(key).edit) return;
  store.update(key, { edit: { form: toEditableSpec(endpoint.spec), baseRevision: endpoint.revision, baseSpec: endpoint.spec, note: "" } });
}

export function openTableEdit(store: DraftStore, key: string, table: BuilderTable): void {
  if (store.get(key).tableEdit) return;
  store.update(key, { tableEdit: { form: toEditableTable(table.spec), baseRevision: table.revision, baseSpec: table.spec, note: "" } });
}

/**
 * Guarda la edición del endpoint con la revisión que César vio. Revisión vieja → se queda el
 * borrador, se lee el módulo y `conflict` lleva lo que publicó el agente. Nunca reintenta solo.
 */
export async function saveEndpointEdit({ store, key, actions, module, endpointId, approve }: {
  store: DraftStore;
  key: string;
  actions: BuilderActions;
  module: string;
  endpointId: string;
  approve: boolean;
}): Promise<SaveOutcome> {
  const draft = store.get(key).edit;
  if (!draft) return { kind: "error", message: "No hay edición abierta." };
  const parsed = fromEditableSpec(draft.form);
  const errors: FormErrors = "errors" in parsed ? { ...parsed.errors } : {};
  if (!draft.note.trim()) errors.note = NOTE_REQUIRED;
  if (Object.keys(errors).length || !("spec" in parsed)) return { kind: "invalid", errors };
  try {
    await actions.editEndpoint(module, endpointId, { spec: parsed.spec, revision: draft.baseRevision, note: draft.note.trim(), approve });
  } catch (failure) {
    if (!isStaleRevisionError(failure)) return { kind: "error", message: messageOf(failure) };
    let latest: BuilderEndpoint | undefined;
    try {
      latest = (await actions.loadModule(module)).endpoints.find((e) => e.id === endpointId);
    } catch {
      /* sin módulo: el aviso dice que cambió, sin diferencias */
    }
    const current = store.get(key).edit ?? draft;
    const conflict = latest ? { revision: latest.revision, spec: latest.spec } : current.conflict;
    store.update(key, { edit: { ...current, ...(conflict ? { conflict } : {}) } });
    return { kind: "conflict", revision: conflict?.revision ?? draft.baseRevision };
  }
  store.update(key, { edit: undefined });
  return { kind: "saved" };
}

export type ReapplyOutcome = { kind: "rebased"; revision: number } | { kind: "invalid"; errors: FormErrors } | { kind: "none" };

/**
 * «Reaplicar mi edición»: pone lo que César cambió sobre la revisión nueva (`latest`, la que se
 * muestra en el panel; si no, la del conflicto que dio el builder). No manda nada: César revisa y
 * vuelve a guardar.
 */
export function reapplyEdit(store: DraftStore, key: string, latest?: { revision: number; spec: BuilderEndpointSpec }): ReapplyOutcome {
  const draft = store.get(key).edit;
  const target = latest ?? draft?.conflict;
  if (!draft || !target) return { kind: "none" };
  const parsed = fromEditableSpec(draft.form);
  if ("errors" in parsed) return { kind: "invalid", errors: parsed.errors };
  const merged = rebaseSpec(draft.baseSpec, parsed.spec, target.spec);
  store.update(key, { edit: { form: toEditableSpec(merged), baseRevision: target.revision, baseSpec: target.spec, note: draft.note } });
  return { kind: "rebased", revision: target.revision };
}

/**
 * Guarda la edición de la tabla. El builder no pide revisión para tablas: Ronin no guarda si el
 * agente publicó otra desde que César abrió el editor (hay que reaplicar primero).
 */
export async function saveTableEdit({ store, key, actions, module, table }: {
  store: DraftStore;
  key: string;
  actions: BuilderActions;
  module: string;
  table: BuilderTable;
}): Promise<SaveOutcome> {
  const draft = store.get(key).tableEdit;
  if (!draft) return { kind: "error", message: "No hay edición abierta." };
  if (table.revision !== draft.baseRevision) {
    store.update(key, { tableEdit: { ...draft, conflict: { revision: table.revision, spec: table.spec } } });
    return { kind: "conflict", revision: table.revision };
  }
  const parsed = fromEditableTable(draft.form);
  const errors: FormErrors = "errors" in parsed ? { ...parsed.errors } : {};
  if (!draft.note.trim()) errors.note = NOTE_REQUIRED;
  if (Object.keys(errors).length || !("spec" in parsed)) return { kind: "invalid", errors };
  try {
    await actions.editTable(module, table.id, parsed.spec, draft.note.trim());
  } catch (failure) {
    return { kind: "error", message: messageOf(failure) };
  }
  store.update(key, { tableEdit: undefined });
  return { kind: "saved" };
}

export function reapplyTableEdit(store: DraftStore, key: string, latest: { revision: number; spec: BuilderTableSpec }): ReapplyOutcome {
  const draft = store.get(key).tableEdit;
  if (!draft) return { kind: "none" };
  const target = latest;
  const parsed = fromEditableTable(draft.form);
  if ("errors" in parsed) return { kind: "invalid", errors: parsed.errors };
  const merged = rebaseSpec(draft.baseSpec, parsed.spec, target.spec);
  store.update(key, { tableEdit: { form: toEditableTable(merged), baseRevision: target.revision, baseSpec: target.spec, note: draft.note } });
  return { kind: "rebased", revision: target.revision };
}

/** Lo que el agente publicó y César no ha reaplicado: el conflicto del builder o una revisión nueva del poll. */
export function pendingConflict<F, S>(draft: EditDraft<F, S> | undefined, shown: { revision: number; spec: S }): { revision: number; spec: S } | null {
  if (!draft) return null;
  const polled = shown.revision !== draft.baseRevision ? { revision: shown.revision, spec: shown.spec } : null;
  // La más nueva gana: el poll puede ir atrás del rechazo del builder, o el agente publicar otra después.
  if (draft.conflict && (!polled || polled.revision < draft.conflict.revision)) return draft.conflict;
  return polled;
}

/** Aprueba la revisión que se está mostrando (el builder rechaza si ya no es la actual). */
export function approveShown(actions: BuilderActions, module: string, item: { id: string; revision: number }) {
  return actions.approve(module, item.id, item.revision);
}

export const imageMark = (name: string) => `![imagen](images/${name})`;

/** Nombre que devuelve el builder al subir una imagen (`IMAGE_NAME` de store.py). */
export const IMAGE_NAME = /^[0-9a-f]{16}\.(png|jpg|gif|webp)$/;

/**
 * Sube las imágenes pegadas que aún no tienen nombre y luego manda el comentario con una marca por
 * imagen. `onUploaded` recibe la lista con los nombres ya subidos: si el comentario falla, el
 * reintento no vuelve a subirlas. Un nombre que no es de imagen del builder no se cita.
 */
export async function submitComment(actions: BuilderActions, { module, item, text, images, onUploaded }: {
  module: string;
  item: string | null;
  text: string;
  images: readonly PastedImage[];
  onUploaded?: (images: PastedImage[]) => void;
}) {
  if (!text.trim() && images.length === 0) throw new Error("Escribe el comentario o pega una imagen.");
  const done = [...images];
  for (let i = 0; i < done.length; i++) {
    if (done[i]!.name) continue;
    const name = await actions.uploadImage(done[i]!.dataUrl);
    if (typeof name !== "string" || !IMAGE_NAME.test(name)) throw new Error("El builder devolvió un nombre de imagen no válido; no se mandó el comentario.");
    done[i] = { ...done[i]!, name };
    onUploaded?.([...done]);
  }
  const body = [text.trim(), ...done.map((image) => imageMark(image.name!))].filter(Boolean).join("\n");
  return actions.comment(module, item, body);
}

/** Texto para el usuario de un error del builder (sin el prefijo técnico). */
export function actionError(failure: unknown): string {
  if (failure instanceof BuilderRequestError && failure.status === 404) return "Ronin no permite esa acción del builder.";
  return messageOf(failure);
}

export type { EndpointForm, TableForm };
