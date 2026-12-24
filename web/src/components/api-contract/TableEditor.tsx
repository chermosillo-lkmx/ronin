import { useRef, useState } from "react";
import type { BuilderActions } from "../../api";
import type { BuilderTable } from "../../types";
import { draftKey, useContractDraft, type DraftStore } from "./contract-drafts";
import { pendingConflict, reapplyTableEdit, saveTableEdit } from "./contract-editing";
import { domId } from "./contract-model";
import { ConflictPanel } from "./contract-parts";
import { newColumnRow, type ColumnRow, type FormErrors, type TableForm } from "./endpoint-form";
import { BusyButton, RowsEditor, TextControl, useFocusAfterRender, type RowColumn } from "./form-controls";

const COLUMN_COLUMNS: RowColumn<ColumnRow>[] = [
  { key: "name", label: "Nombre", kind: "text", mono: true },
  { key: "type", label: "Tipo", kind: "text", mono: true },
  { key: "null", label: "Acepta null", kind: "check" },
  { key: "description", label: "Descripción", kind: "text" },
];

/**
 * Editor de una tabla: la acción que ya tiene el builder (resumen y columnas; el nombre no cambia).
 * FK, valores y restricciones se conservan como vienen; esos se ajustan en el builder.
 */
export function TableEditor({ session, module, table, store, actions, onSaved }: {
  session: string;
  module: string;
  table: BuilderTable;
  store: DraftStore;
  actions: BuilderActions;
  onSaved?: (message: string) => void;
}) {
  const key = draftKey(session, module, table.id);
  const [draft] = useContractDraft(key, store);
  const edit = draft.tableEdit;
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [reapplyError, setReapplyError] = useState<string | undefined>();
  const formRef = useRef<HTMLFormElement>(null);
  const focusAfter = useFocusAfterRender(formRef);
  if (!edit) return null;

  const id = (name: string) => domId("ron-te", session, table.id, name);
  const form = edit.form;
  const conflict = pendingConflict(edit, table);
  const conflictId = id("conflict");

  const setForm = (patch: Partial<TableForm>) => {
    const current = store.get(key).tableEdit;
    if (current) store.update(key, { tableEdit: { ...current, form: { ...current.form, ...patch } } });
  };
  const setNote = (note: string) => {
    const current = store.get(key).tableEdit;
    if (current) store.update(key, { tableEdit: { ...current, note } });
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("Guardando…");
    const outcome = await saveTableEdit({ store, key, actions, module, table });
    setBusy(false);
    if (outcome.kind === "saved") {
      setErrors({});
      setStatus("");
      onSaved?.("Tabla guardada. El agente recibió tu nota.");
      return;
    }
    if (outcome.kind === "conflict") {
      setStatus(`No se guardó: el agente publicó la revisión ${outcome.revision}. Tu borrador sigue aquí.`);
      focusAfter(`${conflictId}-title`);
      return;
    }
    const next = outcome.kind === "invalid" ? outcome.errors : { form: outcome.message };
    setErrors(next);
    setStatus(outcome.kind === "invalid" ? "No se guardó: hay campos por corregir." : `No se guardó: ${outcome.message}`);
    focusAfter("first-error");
  };

  const reapply = () => {
    if (!conflict) return;
    const outcome = reapplyTableEdit(store, key, conflict);
    if (outcome.kind === "invalid") {
      setErrors(outcome.errors);
      setReapplyError("Corrige los campos marcados antes de reaplicar.");
      focusAfter("first-error");
      return;
    }
    setReapplyError(undefined);
    if (outcome.kind === "rebased") {
      setStatus(`Tu edición quedó sobre la revisión ${outcome.revision}. Revisa y guarda otra vez.`);
      focusAfter(id("summary"));
    }
  };

  const titleId = id("title");
  const statusId = id("status");
  return <form ref={formRef} className="ron-ce" aria-labelledby={titleId} noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <h5 id={titleId}>{`Editar tabla ${table.spec.name}`}</h5>
    <p className="ron-contract-muted">{`Sobre la revisión ${edit.baseRevision}. FK, valores y restricciones se ajustan en el builder.`}</p>
    <p id={statusId} className="ron-ce-status" role="status" aria-live="polite">{status}</p>
    {errors.form && <p className="ron-ce-error ron-ce-form-error" tabIndex={-1}>{errors.form}</p>}
    {errors.columns && <p className="ron-ce-error ron-ce-form-error" tabIndex={-1}>{errors.columns}</p>}

    {conflict && <ConflictPanel id={conflictId} baseRevision={edit.baseRevision} conflict={conflict} seenSpec={edit.baseSpec} onReapply={reapply} reapplyError={reapplyError} />}

    <TextControl id={id("summary")} label="Resumen" value={form.summary} multiline rows={2} onChange={(summary) => setForm({ summary })} />
    <RowsEditor id={id("columns")} legend="Columnas" noun="Columna" rows={form.columns} columns={COLUMN_COLUMNS} errors={errors} errorPrefix="columns" make={newColumnRow} onChange={(columns) => setForm({ columns })} />
    <TextControl id={id("note")} label="Nota para el agente (obligatoria)" value={edit.note} multiline rows={2} required error={errors.note} hint="Qué cambiaste y por qué: el agente revisa los endpoints y reglas que usan la tabla." onChange={setNote} />

    <div className="ron-ce-buttons">
      <BusyButton busy={busy} className="n-btn n-btn-primary" describedBy={statusId} onClick={() => void save()}>Guardar</BusyButton>
      <button type="button" className="n-btn n-btn-ghost" onClick={() => { store.update(key, { tableEdit: undefined }); onSaved?.("Edición descartada."); }}>Descartar edición</button>
    </div>
  </form>;
}
