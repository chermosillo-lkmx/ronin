import type { BuilderModule } from "../../types";
import { MODULE_STATUS_LABEL, STATUS_LABEL, notesOf } from "./contract-model";
import { BuilderLink, CommentList } from "./contract-parts";

/** Cabecera del módulo: título, resumen, notas, listas de endpoints y tablas con su estado, e hilo. */
export function ModuleOverview({ module, selected, onSelect }: { module: BuilderModule; selected: string | null; onSelect: (id: string) => void }) {
  const tables = module.tables ?? [];
  return <div className="ron-contract-module">
    <h4 className="ron-contract-module-title">{module.title}</h4>
    <p className="ron-contract-chips">
      <span className={`ron-contract-status module-${module.status}`}>{MODULE_STATUS_LABEL[module.status] ?? module.status}</span>
      <code>{module.id}</code>
    </p>
    {module.summary && <p className="ron-contract-summary">{module.summary}</p>}
    {notesOf(module.notes).map((note, i) => <p key={i} className="ron-contract-notes">{note}</p>)}
    <BuilderLink module={module.id} label={`módulo ${module.id}`} />

    <h5>{`Endpoints · ${module.endpoints.length}`}</h5>
    {module.endpoints.length === 0 ? <p className="ron-contract-muted">Todavía sin endpoints.</p> : <ul className="ron-contract-items">
      {module.endpoints.map((endpoint) => <li key={endpoint.id}>
        <button type="button" className={`ron-contract-item${selected === endpoint.id ? " selected" : ""}`} aria-current={selected === endpoint.id ? "true" : undefined} onClick={() => onSelect(endpoint.id)}>
          <span className={`ron-contract-method ${endpoint.spec.method}`}>{endpoint.spec.method}</span>
          <span className="ron-contract-item-path">{endpoint.spec.path}</span>
          <span className={`ron-contract-status ${endpoint.status}`}>{STATUS_LABEL[endpoint.status]}</span>
        </button>
      </li>)}
    </ul>}

    {tables.length > 0 && <>
      <h5>{`Tablas · ${tables.length}`}</h5>
      <ul className="ron-contract-items">
        {tables.map((table) => <li key={table.id}>
          <button type="button" className={`ron-contract-item${selected === table.id ? " selected" : ""}`} aria-current={selected === table.id ? "true" : undefined} onClick={() => onSelect(table.id)}>
            <span className="ron-contract-method TABLE">{table.change === "change" ? "Cambio" : "Nueva"}</span>
            <span className="ron-contract-item-path">{table.spec.name}</span>
            <span className={`ron-contract-status ${table.status}`}>{STATUS_LABEL[table.status]}</span>
          </button>
        </li>)}
      </ul>
    </>}
    {!!module.tables_missing?.length && <p className="ron-contract-note">{`Tablas sin publicar: ${module.tables_missing.join(", ")}`}</p>}

    <h5>Hilo del módulo</h5>
    <CommentList comments={module.comments} />
  </div>;
}
