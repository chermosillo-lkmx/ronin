import type { BuilderActions } from "../../api";
import type { BuilderEndpoint, OpenApiCheck } from "../../types";
import { ContractActions } from "./ContractActions";
import type { DraftStore } from "./contract-drafts";
import { STATUS_LABEL, domId } from "./contract-model";
import { BuilderLink, CommentList, FieldList, JsonExample, RevisionDiff } from "./contract-parts";
import { CurrentVsNew } from "./CurrentVsNew";

const EFFECT_LABEL = { insert: "inserta", update: "actualiza", delete: "borra", read: "lee" } as const;

/**
 * Detalle de un endpoint: todo lo del objetivo 3 del spec, más hoy contra nuevo. Con `edit`
 * (tienda de borradores y acciones del builder) también aprobar, editar, pedir cambios y comentar.
 */
export function EndpointView({ session, module, endpoint, initialCheck, edit }: {
  session: string;
  module: string;
  endpoint: BuilderEndpoint;
  initialCheck?: OpenApiCheck | null;
  edit?: { store: DraftStore; actions: BuilderActions; onChanged?: () => void };
}) {
  const spec = endpoint.spec;
  const isChange = spec.change === "change";
  const params = [
    ...(spec.path_params ?? []).map((p) => ({ ...p, name: `{${p.name}}`, required: true })),
    ...(spec.query_params ?? []).map((p) => ({ ...p, name: `?${p.name}` })),
  ];
  const titleId = domId("ron-contract-ep", session, endpoint.id);
  return <article className="ron-contract-detail" aria-labelledby={titleId}>
    <h4 id={titleId} className="ron-contract-detail-title">
      <span className={`ron-contract-method ${spec.method}`}>{spec.method}</span>
      <code>{spec.path}</code>
    </h4>
    <p className="ron-contract-chips">
      <span className={`ron-contract-status ${endpoint.status}`}>{STATUS_LABEL[endpoint.status]}</span>
      <span>{`Rev ${endpoint.revision}`}</span>
      <span className={`ron-contract-kind ${isChange ? "change" : "new"}`}>{isChange ? "Cambio" : "Nuevo"}</span>
      {spec.group && <span>{spec.group}</span>}
    </p>
    <p className="ron-contract-summary">{spec.summary}</p>
    {spec.permission && <p className="ron-contract-permission">{"Permiso "}<code>{spec.permission}</code></p>}
    {spec.owner_module && <p className="ron-contract-note">{`De otro módulo (${spec.owner_module}): ${spec.reason ?? ""}`}</p>}
    <BuilderLink module={module} item={endpoint.id} label={`${spec.method} ${spec.path}`} />
    {edit && <ContractActions session={session} module={module} item={endpoint} kind="endpoint" store={edit.store} actions={edit.actions} onChanged={edit.onChanged} />}

    {endpoint.previous_spec && <RevisionDiff previous={endpoint.previous_spec} spec={spec} revision={endpoint.revision} note={endpoint.change_note} history={endpoint.history} />}

    {isChange && (endpoint.current
      ? <CurrentVsNew session={session} module={module} endpoint={endpoint} current={endpoint.current} initialCheck={initialCheck} />
      : <p className="ron-contract-missing" role="note">El agente no publicó cómo es hoy</p>)}

    {params.length > 0 && <><h5>Parámetros</h5><FieldList fields={params} /></>}

    <h5>Body</h5>
    {spec.body
      ? <><JsonExample value={spec.body.example} label="Ejemplo del body" /><FieldList fields={spec.body.fields} /></>
      : <p className="ron-contract-muted">Sin body.</p>}

    <h5>{`Respuesta (${spec.response.status})`}</h5>
    {spec.response.example !== undefined ? <JsonExample value={spec.response.example} label="Ejemplo de la respuesta" /> : <p className="ron-contract-muted">Sin contenido.</p>}
    <FieldList fields={spec.response.fields} />

    {!!spec.errors?.length && <><h5>Errores</h5><ul className="ron-contract-fields">
      {spec.errors.map((error, i) => <li key={`${error.status}-${error.type ?? i}`}>
        <code>{String(error.status)}</code>
        {error.type && <span className="ron-contract-type">{error.type}</span>}
        {error.when && <small>{error.when}</small>}
      </li>)}
    </ul></>}

    {!!spec.tables?.length && <><h5>Tablas afectadas</h5><ul className="ron-contract-fields">
      {spec.tables.map((table) => <li key={`${table.name}-${table.effect}`}>
        <span className={`ron-contract-effect ${table.effect}`}>{`${table.effect} · ${EFFECT_LABEL[table.effect] ?? ""}`}</span>
        <code>{table.name}</code>
        {table.note && <small>{table.note}</small>}
      </li>)}
    </ul></>}

    {!!spec.rules?.length && <><h5>Reglas</h5><ol className="ron-contract-list">{spec.rules.map((rule, i) => <li key={i}>{rule}</li>)}</ol></>}
    {!!spec.liebre_api_calls?.length && <><h5>Llamadas a otros servicios</h5><ul className="ron-contract-list">{spec.liebre_api_calls.map((call, i) => <li key={i}>{call}</li>)}</ul></>}
    {!!spec.open_questions?.length && <><h5>Preguntas abiertas</h5><ul className="ron-contract-list">{spec.open_questions.map((q, i) => <li key={i}>{q}</li>)}</ul></>}

    <h5>Comentarios</h5>
    <CommentList comments={endpoint.comments} />
  </article>;
}
