import { useEffect, useState } from "react";
import { downloadRunReport, getRuns } from "../../api";
import type { RunOutcome, RunSummary } from "../../types";

/** Mismo texto que `OUTCOME_LABEL` del servidor (el reporte HTML y el panel deben coincidir). */
const OUTCOME_LABEL: Record<Exclude<RunOutcome, "blocked">, string> = {
  delivered: "Entregado",
  "delivered-intervention": "Entregado con intervención humana",
  "done-no-pr": "Terminado sin PR registrado",
  running: "En curso",
  "closed-unfinished": "Cerrado sin terminar",
};

export function runVerdict(run: RunSummary): string {
  return run.outcome === "blocked" ? `Bloqueado en ${run.blockedLabel ?? run.blockedAt ?? "—"}` : OUTCOME_LABEL[run.outcome];
}

export function runDuration(run: RunSummary): string {
  if (run.endedAt === undefined) return "—";
  const minutes = Math.max(0, Math.round((run.endedAt - run.startedAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function runDate(ms: number): string {
  return new Date(ms).toLocaleString("es-MX", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

const EMPTY = "Sin ejecuciones registradas de este workflow en los últimos 6 meses.";

/** Qué muestra el cuerpo del panel: un fallo de la lista se muestra solo, sin el mensaje vacío. */
export function runsBody(runs: RunSummary[] | null, listError: string | null): "loading" | "error" | "empty" | "list" {
  if (listError) return "error";
  if (runs === null) return "loading";
  return runs.length === 0 ? "empty" : "list";
}

/** Ejecuciones del workflow (debajo del canvas en vista grafo) con exportación del reporte HTML. `initialRuns` evita el fetch (tests). */
export function RunsPanel({ workflowId, initialRuns }: { workflowId: string; initialRuns?: RunSummary[] }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(initialRuns ?? null);
  const [listError, setListError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  useEffect(() => {
    if (initialRuns) return;
    let alive = true;
    setRuns(null);
    setListError(null);
    setExportError(null);
    getRuns(workflowId)
      .then((items) => { if (alive) setRuns(items); })
      .catch((e: unknown) => { if (alive) setListError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [workflowId, initialRuns]);

  async function exportReport(session: string) {
    setExporting(session);
    setExportError(null);
    try {
      await downloadRunReport(session);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(null);
    }
  }

  const body = runsBody(runs, listError);

  return (
    <section className="wf-runs" aria-label="Ejecuciones">
      <h3 className="wf-runs-title">Ejecuciones</h3>
      {exportError && <p className="ron-msg err wf-runs-error" role="alert">{exportError}</p>}
      {body === "error" ? (
        <p className="ron-msg err wf-runs-error" role="alert">{listError}</p>
      ) : body === "loading" || !runs ? (
        <p className="wf-runs-empty">Cargando ejecuciones…</p>
      ) : body === "empty" ? (
        <p className="wf-runs-empty">{EMPTY}</p>
      ) : (
        <ul className="wf-runs-list">
          {runs.map((run) => (
            <li className="wf-runs-item" key={run.session}>
              <time className="wf-runs-date" dateTime={new Date(run.startedAt).toISOString()}>{runDate(run.startedAt)}</time>
              <span className="wf-runs-name" title={run.session}>{run.ticket ?? run.session}</span>
              <span className="wf-runs-duration">{runDuration(run)}</span>
              <span className={`wf-run-pill wf-run-${run.outcome}`}>{runVerdict(run)}</span>
              <button type="button" className="n-btn n-btn-secondary wf-runs-export" disabled={exporting === run.session} onClick={() => void exportReport(run.session)}>
                {exporting === run.session ? "Exportando…" : "Exportar reporte"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
