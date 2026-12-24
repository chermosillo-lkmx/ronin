import { useCallback, useSyncExternalStore } from "react";
import type { BuilderRequestKind } from "../../api";
import type { BuilderEndpointSpec, BuilderTableSpec } from "../../types";
import type { EndpointForm, TableForm } from "./endpoint-form";

/**
 * Borradores de la sección «Contrato API», por `session:module:item`.
 *
 * Viven FUERA de los datos del poll (y fuera del árbol de React): el poll de 3 s trae un módulo
 * nuevo y la sección se vuelve a pintar, pero lo que César escribe sigue aquí. Como la tienda es
 * de módulo, también sobrevive a cambiar de sesión y volver (el inspector se desmonta).
 * También las ediciones abiertas de endpoints y tablas, y los formularios de pedir / dar de alta.
 */
export interface ContractDraft {
  /** Comentario a medio escribir. */
  comment?: string;
  /** Imágenes pegadas en el comentario; se suben al enviarlo. */
  images?: PastedImage[];
  /** Edición abierta del endpoint (existe = editor abierto). */
  edit?: EditDraft<EndpointForm, BuilderEndpointSpec>;
  /** Edición abierta de la tabla. */
  tableEdit?: EditDraft<TableForm, BuilderTableSpec>;
  /** «Pedir cambios» a medio escribir. */
  changes?: string;
  /** Módulo: pedir algo nuevo. */
  request?: { kind: BuilderRequestKind; text: string };
  /** Módulo: alta de endpoint. */
  newEndpoint?: { method: string; path: string; summary: string };
  /** Módulo: alta de tabla. */
  newTable?: string;
}

/** Imagen pegada; `name` = ya subida al builder (un reintento no la vuelve a subir). */
export interface PastedImage { dataUrl: string; type: string; size: number; name?: string }

/**
 * Lo que César edita, sobre la revisión que vio (`baseRevision`/`baseSpec`). Un poll con otra
 * revisión no lo toca; `conflict` es lo que el builder dijo al rechazar por revisión vieja.
 */
export interface EditDraft<Form, Spec> {
  form: Form;
  baseRevision: number;
  baseSpec: Spec;
  note: string;
  conflict?: { revision: number; spec: Spec };
}

export interface DraftStore {
  get(key: string): ContractDraft;
  update(key: string, patch: Partial<ContractDraft>): void;
  clear(key: string): void;
  subscribe(listener: () => void): () => void;
}

const EMPTY: ContractDraft = Object.freeze({});

export function createDraftStore(): DraftStore {
  const drafts = new Map<string, ContractDraft>();
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of [...listeners]) listener(); };
  return {
    get: (key) => drafts.get(key) ?? EMPTY,
    update(key, patch) {
      drafts.set(key, { ...(drafts.get(key) ?? {}), ...patch });
      emit();
    },
    clear(key) {
      if (drafts.delete(key)) emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function draftKey(session: string, module: string, item: string): string {
  return `${session}:${module}:${item}`;
}

/** Tienda de la app: una sola, por encima de cualquier inspector. */
export const contractDrafts = createDraftStore();

/** El borrador de una llave y cómo cambiarlo; se re-pinta sólo cuando cambia la tienda. */
export function useContractDraft(key: string, store: DraftStore = contractDrafts): [ContractDraft, (patch: Partial<ContractDraft>) => void] {
  const draft = useSyncExternalStore(store.subscribe, () => store.get(key), () => store.get(key));
  const update = useCallback((patch: Partial<ContractDraft>) => store.update(key, patch), [store, key]);
  return [draft, update];
}
