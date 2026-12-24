import { useEffect, useId, useState } from "react";
import { checkOpenApi } from "../../api";
import type { BuilderEndpoint, BuilderEndpointSpec, EndpointField, EndpointShape, OpenApiCheck } from "../../types";
import { openApiLine } from "./contract-model";
import { DiffMark } from "./contract-parts";
import { endpointRows, type CompareSection } from "./spec-diff";

type CheckState = OpenApiCheck | null | "loading";

/**
 * «Hoy» (lo que publicó el agente en `current`) contra «Se va a construir» (`spec`), y la línea del
 * contraste con el OpenAPI del servicio corriendo. Las dos columnas se apilan en anchos angostos
 * (container query en api-contract.css).
 */
export function CurrentVsNew({ session, module, endpoint, current, initialCheck }: {
  session: string;
  module: string;
  endpoint: BuilderEndpoint;
  current: BuilderEndpointSpec;
  initialCheck?: OpenApiCheck | null;
}) {
  const [check, setCheck] = useState<CheckState>(initialCheck !== undefined ? initialCheck : "loading");
  useEffect(() => {
    if (initialCheck !== undefined) return;
    let cancelled = false;
    setCheck("loading");
    checkOpenApi(session, module, endpoint.id)
      .then((result) => { if (!cancelled) setCheck(result); })
      .catch(() => { if (!cancelled) setCheck(null); });
    return () => { cancelled = true; };
    // Se vuelve a comparar cuando cambia la revisión, no en cada poll.
  }, [session, module, endpoint.id, endpoint.revision, initialCheck]);

  const sections = endpointRows(current, endpoint.spec);
  return <section className="ron-contract-cvn">
    <h5>Hoy contra lo nuevo</h5>
    <OpenApiStatus check={check} />
    <div className="ron-contract-cvn-cols">
      <Column title="Hoy" side="before" sections={sections} />
      <Column title="Se va a construir" side="after" sections={sections} />
    </div>
  </section>;
}

function Column({ title, side, sections }: { title: string; side: "before" | "after"; sections: CompareSection[] }) {
  return <div className={`ron-contract-cvn-col ${side}`}>
    <h6>{title}</h6>
    {sections.map((section) => {
      const rows = section.rows.filter((row) => row[side] !== undefined);
      return <div key={section.title} className="ron-contract-cvn-group">
        <p className="ron-contract-cvn-label">{section.title}</p>
        {rows.length === 0 ? <p className="ron-contract-muted">Nada</p> : <ul>
          {rows.map((row) => {
            const marked = row.kind === "changed" || (side === "before" ? row.kind === "removed" : row.kind === "added");
            return <li key={row.key} className={marked ? row.kind : "same"}>
              {marked && <DiffMark kind={row.kind} />}
              <code>{row.key}</code>
              <span>{row[side]}</span>
            </li>;
          })}
        </ul>}
      </div>;
    })}
  </div>;
}

export function OpenApiStatus({ check }: { check: CheckState }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  if (check === "loading") return <p className="ron-contract-openapi muted">Comparando con el servicio…</p>;
  const line = openApiLine(check);
  return <div className="ron-contract-openapi-box">
    <p className={`ron-contract-openapi ${line.tone}`}>{line.text}</p>
    {check?.state === "differs" && <>
      {check.diffs.length > 0 && <ul className="ron-contract-diff">
        {check.diffs.map((diff) => <li key={`${diff.kind}:${diff.where}`} className={diff.kind}>
          <DiffMark kind={diff.kind} />
          <code>{diff.where}</code>
          {diff.current !== undefined && <span className="ron-contract-before"><span className="ron-sr">hoy: </span>{diff.current}</span>}
          {diff.service !== undefined && <span className="ron-contract-after"><span className="ron-sr">servicio: </span>{diff.service}</span>}
        </li>)}
      </ul>}
      <button type="button" className="n-btn n-btn-secondary ron-contract-toggle" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        {open ? "Ocultar lo que dice el servicio" : "Ver lo que dice el servicio"}
      </button>
      <div id={panel} hidden={!open}>{open && <ServiceShape shape={check.service} />}</div>
    </>}
  </div>;
}

function shapeFields(fields: EndpointField[]) {
  if (!fields.length) return <p className="ron-contract-muted">Nada</p>;
  return <ul className="ron-contract-fields">
    {fields.map((field) => <li key={field.name}><code>{field.name}</code><span className="ron-contract-type">{field.type}</span>{field.required && <em>requerido</em>}</li>)}
  </ul>;
}

/** Lo que dice el OpenAPI del servicio, en la misma forma comparable. */
function ServiceShape({ shape }: { shape: EndpointShape }) {
  return <div className="ron-contract-service">
    <p><code>{`${shape.method} ${shape.path}`}</code></p>
    {shape.permission && <p>{`Permiso: ${shape.permission}`}</p>}
    <p className="ron-contract-cvn-label">Parámetros de ruta</p>{shapeFields(shape.pathParams)}
    <p className="ron-contract-cvn-label">Parámetros de consulta</p>{shapeFields(shape.queryParams)}
    <p className="ron-contract-cvn-label">{shape.bodyIsArray ? "Body (lista)" : "Body"}</p>{shapeFields(shape.body)}
    <p className="ron-contract-cvn-label">{`Respuesta (${shape.response.status})${shape.response.isArray ? " · lista" : ""}`}</p>{shapeFields(shape.response.fields)}
    <p className="ron-contract-cvn-label">Errores</p>
    {shape.errors.length ? <p>{shape.errors.join(", ")}</p> : <p className="ron-contract-muted">Nada</p>}
  </div>;
}
