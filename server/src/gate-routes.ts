import { Router, type Request, type Response } from "express";
import { API_DESIGN_STAGE, GatePanelError, SKIP_REASON_MAX, type GatePanel } from "./gate-panel.js";
import { isSafeSessionName } from "./session-name.js";

const SAFE_STAGE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONTROL_CHAR = /\p{Cc}/u;

export interface GatesRouterDeps {
  panel(): GatePanel | null;
}

function disabled(response: Response): void {
  response.status(503).json({ error: "los gates están desactivados", code: "GATES_DISABLED" });
}

function validBy(request: Request, response: Response): string | null {
  const rawBy = request.body?.by;
  const by = rawBy === undefined ? "operador (UI)" : typeof rawBy === "string" ? rawBy.trim() : "";
  if (!by || by.length > 64 || CONTROL_CHAR.test(by)) {
    response.status(400).json({ error: "operador inválido", code: "INVALID_BY" });
    return null;
  }
  return by;
}

function validatedAction(request: Request, response: Response, panel: GatePanel | null): { panel: GatePanel; session: string; stage: string; by: string } | null {
  const { session, stage } = request.params;
  if (!isSafeSessionName(session)) {
    response.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
    return null;
  }
  if (!SAFE_STAGE.test(stage)) {
    response.status(400).json({ error: "etapa inválida", code: "INVALID_STAGE" });
    return null;
  }
  if (request.body?.confirm !== true) {
    response.status(400).json({ error: "confirmación requerida", code: "CONFIRMATION_REQUIRED" });
    return null;
  }
  const by = validBy(request, response);
  if (by === null) return null;
  if (!panel) {
    disabled(response);
    return null;
  }
  return { panel, session, stage, by };
}

function sendPanelError(response: Response, error: unknown): void {
  if (error instanceof GatePanelError) {
    response.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  response.status(500).json({ error: "falló la operación del gate", code: "GATE_ACTION_FAILED" });
}

export function createGatesRouter(deps: GatesRouterDeps): Router {
  const router = Router();

  router.get("/", (_request, response) => {
    const panel = deps.panel();
    if (!panel) return disabled(response);
    response.status(200).json(panel.snapshot());
  });

  const action = (kind: "cancel" | "pass") => async (request: Request, response: Response): Promise<void> => {
    const input = validatedAction(request, response, deps.panel());
    if (!input) return;
    try {
      await input.panel[kind](input.session, input.stage, input.by);
      response.status(200).json({ ok: true });
    } catch (error) {
      sendPanelError(response, error);
    }
  };

  router.post("/:session/:stage/cancel", action("cancel"));
  router.post("/:session/:stage/pass", action("pass"));

  // Rechazar el skip de «Definir API». El motivo obligatorio es la confirmación; va tal cual al worker.
  router.post(`/:session/${API_DESIGN_STAGE}/reject-skip`, async (request, response) => {
    const { session } = request.params;
    if (!isSafeSessionName(session)) {
      response.status(400).json({ error: "nombre de sesión inválido", code: "INVALID_SESSION" });
      return;
    }
    const rawReason = request.body?.reason;
    const reason = typeof rawReason === "string" ? rawReason.trim() : "";
    if (!reason || reason.length > SKIP_REASON_MAX || CONTROL_CHAR.test(reason)) {
      response.status(400).json({ error: `motivo obligatorio, de una línea y hasta ${SKIP_REASON_MAX} caracteres`, code: "INVALID_REASON" });
      return;
    }
    const by = validBy(request, response);
    if (by === null) return;
    const panel = deps.panel();
    if (!panel) return disabled(response);
    try {
      await panel.rejectSkip(session, by, reason);
      response.status(200).json({ ok: true });
    } catch (error) {
      sendPanelError(response, error);
    }
  });
  return router;
}
