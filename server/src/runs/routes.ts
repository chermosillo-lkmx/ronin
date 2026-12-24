import { Router } from "express";
import type { PerfEvent } from "../perf/journal.js";
import { isSafeSessionName } from "../session-name.js";
import { buildRun, listRuns, type Delivery, type RunLaunchContext, type StageMeta } from "./model.js";
import { renderRunReport } from "./report-html.js";

export interface RunsRouterDeps {
  readEvents(): PerfEvent[];
  currentStages(workflowId: string): StageMeta[] | null;
  /**
   * Buscador de la entrega heredada (EVIDENCIA-*.md de sesiones sin evento `delivery`), uno por
   * petición: así el listado de worktrees se lee una sola vez aunque la lista tenga muchas sesiones.
   */
  legacyLookup(): (session: string, run: RunLaunchContext) => Delivery | null;
  now(): number;
}

/** Fecha local `YYYY-MM-DD` para el nombre del archivo descargado. */
function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Ejecuciones de un workflow (`GET /`) y su reporte HTML descargable (`GET /:session/report`). Solo lectura. */
export function createRunsRouter(deps: RunsRouterDeps): Router {
  const router = Router();

  router.get("/", (req, res) => {
    const raw = (req.query as Record<string, unknown>).workflowId;
    const workflowId = typeof raw === "string" ? raw.trim() : "";
    if (!workflowId) {
      res.status(400).json({ error: "workflowId requerido", code: "WORKFLOW_ID_REQUIRED" });
      return;
    }
    const lookup = deps.legacyLookup();
    const legacy = (session: string, run: RunLaunchContext) => (isSafeSessionName(session) ? lookup(session, run) : null);
    res.json({ items: listRuns(deps.readEvents(), workflowId, deps.currentStages, legacy) });
  });

  router.get("/:session/report", (req, res) => {
    const { session } = req.params;
    if (!isSafeSessionName(session)) {
      res.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
      return;
    }
    const events = deps.readEvents();
    const mine = events.filter((e) => "session" in e && e.session === session);
    const launch = mine.filter((e): e is Extract<PerfEvent, { type: "launch" }> => e.type === "launch").at(-1);
    if (!launch) {
      res.status(404).json({ error: "ejecución no encontrada", code: "RUN_NOT_FOUND" });
      return;
    }
    const current = launch.workflowId ? deps.currentStages(launch.workflowId) : null;
    const hasDelivery = mine.some((e) => e.type === "delivery");
    const ctx: RunLaunchContext = { createdAt: launch.createdAt, ...(launch.ticket !== undefined ? { ticket: launch.ticket } : {}) };
    const run = buildRun(mine, session, current, hasDelivery ? null : deps.legacyLookup()(session, ctx));
    if (!run) {
      res.status(404).json({ error: "ejecución no encontrada", code: "RUN_NOT_FOUND" });
      return;
    }
    const now = deps.now();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="reporte-${session}-${localDate(now)}.html"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(renderRunReport(run, { generatedAt: now }));
  });

  return router;
}
