import { useRef, useState } from "react";
import type { BuilderActions, BuilderRequestKind } from "../../api";
import type { BuilderEndpoint, BuilderModule, BuilderTable } from "../../types";
import { draftKey, useContractDraft, type DraftStore } from "./contract-drafts";
import { actionError, approveShown, openEndpointEdit, openTableEdit } from "./contract-editing";
import { CommentBox } from "./CommentBox";
import { domId, MODULE_ITEM } from "./contract-model";
import { EndpointEditor } from "./EndpointEditor";
import { METHODS, pathNamingProblems } from "./endpoint-form";
import { BusyButton, SelectControl, TextControl, useFocusAfterRender } from "./form-controls";
import { TableEditor } from "./TableEditor";

/** Una acción contra el builder: ocupado, error junto al control y aviso cortés en una región de estado. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const run = async (work: () => Promise<unknown>, done: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setStatus("Enviando…");
    try {
      await work();
      setStatus(done);
      return true;
    } catch (failure) {
      const message = actionError(failure);
      setError(message);
      setStatus(`No se pudo: ${message}`);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const fail = (message: string) => { setError(message); setStatus(`No se pudo: ${message}`); };
  return { busy, error, status, run, fail, setStatus };
}

const REQUEST_OPTIONS: ReadonlyArray<readonly [BuilderRequestKind, string]> = [["table", "Tabla"], ["endpoint", "Endpoint"], ["requirement", "Requerimiento"]];
const METHOD_OPTIONS = METHODS.map((m) => [m, m] as const);

/**
 * Lo que César hace sobre un endpoint o una tabla: aprobar la revisión que ve, editar, pedir
 * cambios y comentar. Cada acción va al builder; `onChanged` vuelve a leer el módulo.
 */
export function ContractActions({ session, module, item, kind, store, actions, onChanged }: {
  session: string;
  module: string;
  item: BuilderEndpoint | BuilderTable;
  kind: "endpoint" | "table";
  store: DraftStore;
  actions: BuilderActions;
  onChanged?: () => void;
}) {
  const key = draftKey(session, module, item.id);
  const [draft, update] = useContractDraft(key, store);
  const approve = useAction();
  const changes = useAction();
  const [notice, setNotice] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const focusAfter = useFocusAfterRender(root);
  const id = (name: string) => domId("ron-ca", session, item.id, name);
  const editorPrefix = kind === "endpoint" ? "ron-ce" : "ron-te";
  const editing = kind === "endpoint" ? !!draft.edit : !!draft.tableEdit;
  const approved = item.status === "approved";

  const done = (message: string) => { setNotice(message); onChanged?.(); };
  const openEditor = () => {
    if (kind === "endpoint") openEndpointEdit(store, key, item as BuilderEndpoint);
    else openTableEdit(store, key, item as BuilderTable);
    setNotice("Editor abierto.");
    // El primer campo del editor: el foco no se queda en un botón que ya no hace nada nuevo.
    focusAfter(domId(editorPrefix, session, item.id, kind === "endpoint" ? "method" : "summary"));
  };
  const sendChanges = async () => {
    const text = (draft.changes ?? "").trim();
    if (!text) { changes.fail("Escribe qué hay que cambiar."); return; }
    if (await changes.run(() => actions.requestChanges(module, item.id, text), "Cambios pedidos al agente.")) {
      update({ changes: "" });
      onChanged?.();
    }
  };

  return <div className="ron-ca" ref={root}>
    <div className="ron-ce-buttons">
      {approved
        ? <span className="ron-ca-approved">{`Aprobado (revisión ${item.revision})`}</span>
        : <BusyButton busy={approve.busy} className="n-btn n-btn-primary" describedBy={approve.error ? id("approve-err") : undefined}
          onClick={() => void approve.run(() => approveShown(actions, module, item), `Revisión ${item.revision} aprobada.`).then((ok) => { if (ok) onChanged?.(); })}>
          {`Aprobar revisión ${item.revision}`}
        </BusyButton>}
      <button type="button" className="n-btn n-btn-secondary" aria-expanded={editing} onClick={openEditor}>
        {kind === "endpoint" ? "Editar endpoint" : "Editar tabla"}
      </button>
    </div>
    {approve.error && <p id={id("approve-err")} className="ron-ce-error">{approve.error}</p>}
    <p className="ron-ce-status" role="status" aria-live="polite">{[approve.status, notice].filter(Boolean).join(" ")}</p>

    {kind === "endpoint"
      ? <EndpointEditor session={session} module={module} endpoint={item as BuilderEndpoint} store={store} actions={actions} onSaved={done} />
      : <TableEditor session={session} module={module} table={item as BuilderTable} store={store} actions={actions} onSaved={done} />}

    <details className="ron-ca-more">
      <summary>Pedir cambios</summary>
      <TextControl id={id("changes")} label="Qué hay que cambiar" value={draft.changes ?? ""} multiline rows={2} error={changes.error ?? undefined} onChange={(changes) => update({ changes })} />
      <p className="ron-ce-status" role="status" aria-live="polite">{changes.status}</p>
      <BusyButton busy={changes.busy} className="n-btn n-btn-secondary" onClick={() => void sendChanges()}>Pedir cambios</BusyButton>
    </details>

    <CommentBox session={session} module={module} item={item.id} label={kind === "endpoint" ? "Comentar en el endpoint" : "Comentar en la tabla"} store={store} actions={actions} onSent={() => onChanged?.()} />
  </div>;
}

/** Acciones del módulo: comentar en su hilo, pedir algo nuevo y dar de alta endpoints o tablas. */
export function ModuleActions({ session, module, store, actions, onChanged, onAdded }: {
  session: string;
  module: BuilderModule;
  store: DraftStore;
  actions: BuilderActions;
  onChanged?: () => void;
  /** Tras dar de alta un endpoint: su id, para seleccionarlo. */
  onAdded?: (id: string) => void;
}) {
  const key = draftKey(session, module.id, MODULE_ITEM);
  const [draft, update] = useContractDraft(key, store);
  const request = useAction();
  const addEndpoint = useAction();
  const addTable = useAction();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const id = (name: string) => domId("ron-cm", session, module.id, name);
  const req = draft.request ?? { kind: "endpoint" as BuilderRequestKind, text: "" };
  const ep = draft.newEndpoint ?? { method: "GET", path: "", summary: "" };
  const tableName = draft.newTable ?? "";

  const sendRequest = async () => {
    if (!req.text.trim()) { request.fail("Escribe qué necesitas."); return; }
    if (await request.run(() => actions.requestItem(module.id, req.kind, req.text.trim()), "Pedido enviado al agente.")) {
      update({ request: { kind: req.kind, text: "" } });
      onChanged?.();
    }
  };
  const sendEndpoint = async () => {
    const errors: Record<string, string> = {};
    const path = ep.path.trim();
    if (!path.startsWith("/") || (path.length > 1 && path.endsWith("/"))) errors.path = "path must start with '/' and have no trailing slash";
    else if (pathNamingProblems(path).length) errors.path = pathNamingProblems(path).join(" · ");
    if (!ep.summary.trim()) errors.summary = "Escribe un resumen.";
    setFieldErrors(errors);
    if (Object.keys(errors).length) { addEndpoint.fail("Corrige los campos marcados."); return; }
    let added: string | undefined;
    const ok = await addEndpoint.run(async () => { added = (await actions.addEndpoint(module.id, { method: ep.method, path, summary: ep.summary.trim() })).added; }, "Endpoint dado de alta; el agente completa el spec.");
    if (ok) {
      update({ newEndpoint: { method: ep.method, path: "", summary: "" } });
      onChanged?.();
      if (added) onAdded?.(added);
    }
  };
  const sendTable = async () => {
    const name = tableName.trim();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) { setFieldErrors({ table: "El nombre va en minúsculas, dígitos y _." }); addTable.fail("Corrige el nombre."); return; }
    setFieldErrors({});
    if (await addTable.run(() => actions.addTable(module.id, name), `Tabla ${name} agregada sin cambios; el agente escribe su resumen.`)) {
      update({ newTable: "" });
      onChanged?.();
    }
  };

  return <div className="ron-ca ron-ca-module">
    <CommentBox session={session} module={module.id} item={null} label="Comentar en el módulo" store={store} actions={actions} onSent={() => onChanged?.()} />

    <details className="ron-ca-more">
      <summary>Pedir algo nuevo</summary>
      <SelectControl id={id("request-kind")} label="Qué" value={req.kind} options={REQUEST_OPTIONS} onChange={(kind) => update({ request: { ...req, kind: kind as BuilderRequestKind } })} />
      <TextControl id={id("request-text")} label="Descripción" value={req.text} multiline rows={2} error={request.error ?? undefined} onChange={(text) => update({ request: { ...req, text } })} />
      <p className="ron-ce-status" role="status" aria-live="polite">{request.status}</p>
      <BusyButton busy={request.busy} className="n-btn n-btn-secondary" onClick={() => void sendRequest()}>Pedir</BusyButton>
    </details>

    <details className="ron-ca-more">
      <summary>Dar de alta un endpoint</summary>
      <SelectControl id={id("ep-method")} label="Método" value={ep.method} options={METHOD_OPTIONS} onChange={(method) => update({ newEndpoint: { ...ep, method } })} />
      <TextControl id={id("ep-path")} label="Ruta" value={ep.path} mono placeholder="/api/v1/…" error={fieldErrors.path} onChange={(path) => update({ newEndpoint: { ...ep, path } })} />
      <TextControl id={id("ep-summary")} label="Resumen" value={ep.summary} error={fieldErrors.summary} onChange={(summary) => update({ newEndpoint: { ...ep, summary } })} />
      {addEndpoint.error && !fieldErrors.path && !fieldErrors.summary && <p className="ron-ce-error">{addEndpoint.error}</p>}
      <p className="ron-ce-status" role="status" aria-live="polite">{addEndpoint.status}</p>
      <BusyButton busy={addEndpoint.busy} className="n-btn n-btn-secondary" onClick={() => void sendEndpoint()}>Dar de alta</BusyButton>
    </details>

    <details className="ron-ca-more">
      <summary>Dar de alta una tabla</summary>
      <TextControl id={id("table-name")} label="Tabla de la base local" value={tableName} mono error={fieldErrors.table ?? addTable.error ?? undefined} onChange={(newTable) => update({ newTable })} />
      <p className="ron-ce-status" role="status" aria-live="polite">{addTable.status}</p>
      <BusyButton busy={addTable.busy} className="n-btn n-btn-secondary" onClick={() => void sendTable()}>Agregar tabla</BusyButton>
    </details>
  </div>;
}
