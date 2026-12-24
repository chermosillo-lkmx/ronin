import { useRef, useState } from "react";
import type { BuilderActions } from "../../api";
import type { BuilderEndpoint } from "../../types";
import { draftKey, useContractDraft, type DraftStore } from "./contract-drafts";
import { pendingConflict, reapplyEdit, saveEndpointEdit } from "./contract-editing";
import { domId } from "./contract-model";
import { ConflictPanel } from "./contract-parts";
import { exampleError, METHODS, newErrorRow, newFieldRow, newTableRow, TABLE_EFFECTS, type EndpointForm, type ErrorRow, type FieldRow, type FormErrors, type TableRow } from "./endpoint-form";
import { BusyButton, CheckControl, RowsEditor, SelectControl, TextControl, useFocusAfterRender, type RowColumn } from "./form-controls";

const FIELD_COLUMNS: RowColumn<FieldRow>[] = [
  { key: "name", label: "Nombre", kind: "text", mono: true },
  { key: "type", label: "Tipo", kind: "text", mono: true },
  { key: "required", label: "Requerido", kind: "check" },
  { key: "description", label: "Descripción", kind: "text" },
];
const ERROR_COLUMNS: RowColumn<ErrorRow>[] = [
  { key: "status", label: "Status", kind: "text", inputMode: "numeric", mono: true },
  { key: "type", label: "Tipo", kind: "text", mono: true },
  { key: "when", label: "Cuándo", kind: "text" },
];
const EFFECT_LABEL: Record<string, string> = { insert: "insert · inserta", update: "update · actualiza", delete: "delete · borra", read: "read · lee" };
const TABLE_COLUMNS: RowColumn<TableRow>[] = [
  { key: "name", label: "Tabla", kind: "text", mono: true },
  { key: "effect", label: "Efecto", kind: "select", options: TABLE_EFFECTS.map((e) => [e, EFFECT_LABEL[e] ?? e] as const) },
  { key: "note", label: "Nota", kind: "text" },
];
const METHOD_OPTIONS = METHODS.map((m) => [m, m] as const);
const CHANGE_OPTIONS = [["new", "Nuevo"], ["change", "Cambio de uno que existe"]] as const;

/**
 * Editor completo de un endpoint (todo menos el `id`). El formulario vive en la tienda de
 * borradores: el poll y cambiar de sesión no lo tocan. Si el agente publica otra revisión, se
 * avisa con «Lo que cambió el agente» y se resuelve al reaplicar y guardar, nunca solo.
 */
export function EndpointEditor({ session, module, endpoint, store, actions, onSaved, initialErrors }: {
  session: string;
  module: string;
  endpoint: BuilderEndpoint;
  store: DraftStore;
  actions: BuilderActions;
  /** Tras guardar: el mensaje para la región de estado de quien abrió el editor. */
  onSaved?: (message: string) => void;
  initialErrors?: FormErrors;
}) {
  const key = draftKey(session, module, endpoint.id);
  const [draft] = useContractDraft(key, store);
  const edit = draft.edit;
  const [errors, setErrors] = useState<FormErrors>(initialErrors ?? {});
  const [busy, setBusy] = useState<"save" | "approve" | null>(null);
  const [status, setStatus] = useState("");
  const [reapplyError, setReapplyError] = useState<string | undefined>();
  const formRef = useRef<HTMLFormElement>(null);
  const focusAfter = useFocusAfterRender(formRef);
  if (!edit) return null;

  const id = (name: string) => domId("ron-ce", session, endpoint.id, name);
  const form = edit.form;
  const conflict = pendingConflict(edit, endpoint);
  const conflictId = id("conflict");

  const setForm = (patch: Partial<EndpointForm>) => {
    const current = store.get(key).edit;
    if (current) store.update(key, { edit: { ...current, form: { ...current.form, ...patch } } });
    const touched = Object.keys(patch);
    if (touched.some((k) => errors[k])) setErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !touched.includes(k))));
  };
  const setNote = (note: string) => {
    const current = store.get(key).edit;
    if (current) store.update(key, { edit: { ...current, note } });
  };
  const blurExample = (name: "body_example" | "response_example") => {
    const error = exampleError(form[name]);
    setErrors((prev) => {
      const next = { ...prev };
      if (error) next[name] = error;
      else delete next[name];
      return next;
    });
  };

  const save = async (approve: boolean) => {
    if (busy) return;
    setBusy(approve ? "approve" : "save");
    setStatus(approve ? "Guardando y aprobando…" : "Guardando…");
    const outcome = await saveEndpointEdit({ store, key, actions, module, endpointId: endpoint.id, approve });
    setBusy(null);
    if (outcome.kind === "saved") {
      setErrors({});
      setStatus("");
      onSaved?.(approve ? "Guardado y aprobado. El agente recibió tu nota." : "Guardado. El agente recibió tu nota y ve la edición pendiente.");
      return;
    }
    if (outcome.kind === "invalid") {
      setErrors(outcome.errors);
      const n = Object.keys(outcome.errors).length;
      setStatus(`No se guardó: ${n === 1 ? "un campo por corregir" : `${n} campos por corregir`}.`);
      focusAfter("first-error");
      return;
    }
    if (outcome.kind === "conflict") {
      setErrors({});
      setStatus(`No se guardó: el agente publicó la revisión ${outcome.revision}. Tu borrador sigue aquí.`);
      focusAfter(`${conflictId}-title`);
      return;
    }
    setErrors({ form: outcome.message });
    setStatus(`No se guardó: ${outcome.message}`);
    focusAfter("first-error");
  };

  const reapply = () => {
    const outcome = reapplyEdit(store, key, conflict ?? undefined);
    if (outcome.kind === "invalid") {
      setErrors(outcome.errors);
      setReapplyError("Corrige los campos marcados antes de reaplicar.");
      focusAfter("first-error");
      return;
    }
    setReapplyError(undefined);
    if (outcome.kind === "rebased") {
      setStatus(`Tu edición quedó sobre la revisión ${outcome.revision}. Revisa y guarda otra vez.`);
      focusAfter(id("method"));
    }
  };

  const discard = () => {
    store.update(key, { edit: undefined });
    onSaved?.("Edición descartada.");
  };

  const titleId = id("title");
  const statusId = id("status");
  return <form ref={formRef} className="ron-ce" aria-labelledby={titleId} noValidate onSubmit={(event) => { event.preventDefault(); void save(false); }}>
    <h5 id={titleId}>{`Editar ${endpoint.spec.method} ${endpoint.spec.path}`}</h5>
    <p className="ron-contract-muted">{`Sobre la revisión ${edit.baseRevision}. El id (${endpoint.id}) no se edita.`}</p>
    <p id={statusId} className="ron-ce-status" role="status" aria-live="polite">{status}</p>
    {errors.form && <p id={id("form-err")} className="ron-ce-error ron-ce-form-error" tabIndex={-1}>{errors.form}</p>}

    {conflict && <ConflictPanel id={conflictId} baseRevision={edit.baseRevision} conflict={conflict} seenSpec={edit.baseSpec} onReapply={reapply} reapplyError={reapplyError} />}

    <div className="ron-ce-grid">
      <SelectControl id={id("method")} label="Método" value={form.method} options={METHOD_OPTIONS} error={errors.method} onChange={(method) => setForm({ method })} />
      <TextControl id={id("path")} label="Ruta" value={form.path} mono error={errors.path} hint="snake_case, palabras completas; parámetros como {line_id}." onChange={(path) => setForm({ path })} />
    </div>
    <TextControl id={id("summary")} label="Resumen" value={form.summary} multiline rows={2} error={errors.summary} onChange={(summary) => setForm({ summary })} />
    <TextControl id={id("description")} label="Descripción" value={form.description} multiline rows={2} onChange={(description) => setForm({ description })} />
    <div className="ron-ce-grid">
      <TextControl id={id("group")} label="Grupo" value={form.group} onChange={(group) => setForm({ group })} />
      <TextControl id={id("permission")} label="Permiso" value={form.permission} mono onChange={(permission) => setForm({ permission })} />
      <SelectControl id={id("change")} label="Tipo de cambio" value={form.change} options={CHANGE_OPTIONS} error={errors.change} onChange={(change) => setForm({ change })} />
    </div>
    <div className="ron-ce-grid">
      <TextControl id={id("owner_module")} label="Módulo dueño (si es de otro)" value={form.owner_module} mono onChange={(owner_module) => setForm({ owner_module })} />
      <TextControl id={id("reason")} label="Por qué está aquí" value={form.reason} error={errors.reason} onChange={(reason) => setForm({ reason })} />
    </div>

    <RowsEditor id={id("path_params")} legend="Parámetros de ruta" noun="Parámetro de ruta" rows={form.path_params} columns={FIELD_COLUMNS} errors={errors} errorPrefix="path_params" make={newFieldRow} onChange={(path_params) => setForm({ path_params })} />
    <RowsEditor id={id("query_params")} legend="Parámetros de consulta" noun="Parámetro de consulta" rows={form.query_params} columns={FIELD_COLUMNS} errors={errors} errorPrefix="query_params" make={newFieldRow} onChange={(query_params) => setForm({ query_params })} />

    <fieldset className="ron-ce-group">
      <legend>Body</legend>
      <CheckControl id={id("has_body")} label="Lleva body" checked={form.hasBody} onChange={(hasBody) => setForm({ hasBody })} />
      {form.hasBody && <>
        <TextControl id={id("body_example")} label="Ejemplo del body (JSON)" value={form.body_example} multiline rows={5} mono error={errors.body_example} onBlur={() => blurExample("body_example")} onChange={(body_example) => setForm({ body_example })} />
        <RowsEditor id={id("body_fields")} legend="Campos del body" noun="Campo del body" rows={form.body_fields} columns={FIELD_COLUMNS} errors={errors} errorPrefix="body_fields" make={newFieldRow} onChange={(body_fields) => setForm({ body_fields })} />
      </>}
    </fieldset>

    <fieldset className="ron-ce-group">
      <legend>Respuesta</legend>
      <TextControl id={id("response_status")} label="Status" value={form.response_status} inputMode="numeric" mono error={errors.response_status} onChange={(response_status) => setForm({ response_status })} />
      <TextControl id={id("response_example")} label="Ejemplo de la respuesta (JSON)" value={form.response_example} multiline rows={5} mono error={errors.response_example} onBlur={() => blurExample("response_example")} onChange={(response_example) => setForm({ response_example })} />
      <RowsEditor id={id("response_fields")} legend="Campos de la respuesta" noun="Campo de la respuesta" rows={form.response_fields} columns={FIELD_COLUMNS} errors={errors} errorPrefix="response_fields" make={newFieldRow} onChange={(response_fields) => setForm({ response_fields })} />
    </fieldset>

    <RowsEditor id={id("errors")} legend="Errores" noun="Error" rows={form.errors} columns={ERROR_COLUMNS} errors={errors} errorPrefix="errors" make={newErrorRow} onChange={(rows) => setForm({ errors: rows })} />
    <RowsEditor id={id("tables")} legend="Tablas afectadas" noun="Tabla afectada" rows={form.tables} columns={TABLE_COLUMNS} errors={errors} errorPrefix="tables" make={newTableRow} onChange={(tables) => setForm({ tables })} />

    <TextControl id={id("rules")} label="Reglas (una por línea)" value={form.rules} multiline rows={3} onChange={(rules) => setForm({ rules })} />
    <TextControl id={id("liebre_api_calls")} label="Llamadas a otros servicios (una por línea)" value={form.liebre_api_calls} multiline rows={2} onChange={(liebre_api_calls) => setForm({ liebre_api_calls })} />
    <TextControl id={id("open_questions")} label="Preguntas abiertas (una por línea)" value={form.open_questions} multiline rows={2} onChange={(open_questions) => setForm({ open_questions })} />

    <TextControl id={id("note")} label="Nota para el agente (obligatoria)" value={edit.note} multiline rows={2} required error={errors.note} hint="Qué cambiaste y por qué. Le llega como «César editó …»." onChange={setNote} />

    <div className="ron-ce-buttons">
      <BusyButton busy={busy === "save"} blocked={busy !== null} className="n-btn n-btn-primary" describedBy={statusId} onClick={() => void save(false)}>Guardar</BusyButton>
      <BusyButton busy={busy === "approve"} blocked={busy !== null} className="n-btn n-btn-secondary" describedBy={statusId} onClick={() => void save(true)}>Guardar y aprobar</BusyButton>
      <button type="button" className="n-btn n-btn-ghost" onClick={discard}>Descartar edición</button>
    </div>
  </form>;
}
