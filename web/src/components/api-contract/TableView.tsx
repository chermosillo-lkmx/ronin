import type { BuilderActions } from "../../api";
import type { BuilderColumn, BuilderTable } from "../../types";
import { ContractActions } from "./ContractActions";
import type { DraftStore } from "./contract-drafts";
import { STATUS_LABEL, domId } from "./contract-model";
import { BuilderLink, CommentList, DiffMark, RevisionDiff } from "./contract-parts";
import { alignNamed, type AlignedRow } from "./spec-diff";

function columnText(column: BuilderColumn): string {
  return [
    column.type,
    column.null ? "null" : "not null",
    column.fk ? `→ ${column.fk.table}.${column.fk.column ?? "id"}` : null,
    column.values?.length ? `[${column.values.join(", ")}]` : null,
  ].filter(Boolean).join(" · ");
}

/**
 * Detalle de una tabla. Con `change: "change"` compara contra la base local (`before`). Con `edit`
 * también aprobar, editar (la acción del builder), pedir cambios y comentar.
 */
export function TableView({ session, module, table, edit }: {
  session: string;
  module: string;
  table: BuilderTable;
  edit?: { store: DraftStore; actions: BuilderActions; onChanged?: () => void };
}) {
  const spec = table.spec;
  const isChange = table.change === "change";
  const rows: AlignedRow<BuilderColumn>[] = isChange
    ? alignNamed(table.before ?? [], spec.columns, (c) => c.name)
    : spec.columns.map((c) => ({ key: c.name, kind: "same" as const, after: c }));
  const titleId = domId("ron-contract-tb", session, table.id);
  return <article className="ron-contract-detail" aria-labelledby={titleId}>
    <h4 id={titleId} className="ron-contract-detail-title">
      <span className="ron-contract-method TABLE">Tabla</span>
      <code>{spec.name}</code>
    </h4>
    <p className="ron-contract-chips">
      <span className={`ron-contract-status ${table.status}`}>{STATUS_LABEL[table.status]}</span>
      <span>{`Rev ${table.revision}`}</span>
      <span className={`ron-contract-kind ${isChange ? "change" : "new"}`}>{isChange ? "Cambio de tabla" : "Tabla nueva"}</span>
    </p>
    {spec.summary && <p className="ron-contract-summary">{spec.summary}</p>}
    <BuilderLink module={module} item={table.id} label={`tabla ${spec.name}`} />
    {edit && <ContractActions session={session} module={module} item={table} kind="table" store={edit.store} actions={edit.actions} onChanged={edit.onChanged} />}

    {table.previous_spec && <RevisionDiff previous={table.previous_spec} spec={spec} revision={table.revision} note={table.change_note} history={table.history} />}

    <h5>{isChange ? "Columnas contra la base local" : "Columnas"}</h5>
    <ul className="ron-contract-fields ron-contract-columns">
      {rows.map((row) => {
        const column = (row.after ?? row.before)!;
        return <li key={row.key} className={row.kind}>
          <DiffMark kind={row.kind} />
          <code>{column.name}</code>
          {row.kind === "changed" && row.before
            ? <><span className="ron-contract-before"><span className="ron-sr">antes: </span>{columnText(row.before)}</span><span className="ron-contract-after"><span className="ron-sr">ahora: </span>{columnText(row.after!)}</span></>
            : <span className="ron-contract-type">{columnText(column)}</span>}
        </li>;
      })}
    </ul>

    {!!spec.constraints?.length && <><h5>Restricciones</h5><ul className="ron-contract-list">
      {spec.constraints.map((c, i) => <li key={i}><code>{`${c.kind} (${c.columns.join(", ")})`}</code>{c.expression ? ` ${c.expression}` : ""}</li>)}
    </ul></>}

    <h5>Comentarios</h5>
    <CommentList comments={table.comments} />
  </article>;
}
