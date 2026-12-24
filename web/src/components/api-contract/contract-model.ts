import type { BuilderHistoryEntry, BuilderItemStatus, BuilderModule, OpenApiCheck, SessionFlow, UncheckedAspect } from "../../types";

export const API_DESIGN_STAGE = "api-design";
/** Espejo de `AFTER_PR_MESSAGE` / `ALREADY_REJECTED_MESSAGE` de server/src/gate-panel.ts. */
export const AFTER_PR_MESSAGE = "Ya pasó la etapa PR: rechazar el skip ya no detiene la entrega.";
export const ALREADY_REJECTED_MESSAGE = "El skip ya fue rechazado; falta que el worker publique el contrato.";
/** Llave del elemento "módulo" (hilo general) en la selección y en los borradores. */
export const MODULE_ITEM = "__module__";

/** Endpoints y tablas que esperan a César (`in_review`). */
export function pendingForCesar(module: Pick<BuilderModule, "endpoints" | "tables"> | null | undefined): number {
  if (!module) return 0;
  const items = [...module.endpoints, ...(module.tables ?? [])];
  return items.filter((item) => item.status === "in_review").length;
}

/** Quién hizo la última revisión: César si el último historial es de `david`. */
export function changeAuthor(history: readonly BuilderHistoryEntry[]): "César" | "el agente" {
  return history[history.length - 1]?.author === "david" ? "César" : "el agente";
}

export function commentAuthor(author: string): string {
  return author === "david" ? "César" : author === "analyst" ? "el agente" : author;
}

/**
 * Enlace a la UI del builder: `origin` lo manda el server (`SessionContract.builderUrl`, con el puerto
 * de su `config.json`); el ancla es `#<módulo>/<endpoint o t:tabla>` (static/index.html). Sólo
 * loopback: otro origen, o ninguno, → `null` (sin enlace).
 */
export function builderUrl(origin: string | undefined, module: string, item?: string): string | null {
  if (!origin || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) return null;
  return `${origin}/#${module}${item ? `/${item}` : ""}`;
}

export const STATUS_LABEL: Record<BuilderItemStatus, string> = {
  in_review: "En revisión",
  changes_requested: "Cambios pedidos",
  approved: "Aprobado",
};

export const MODULE_STATUS_LABEL: Record<BuilderModule["status"], string> = {
  empty: "Vacío",
  in_review: "En revisión",
  validated: "Validado",
  sent_to_build: "Enviado a construir",
};

const ASPECT_WORD: Record<UncheckedAspect, string> = { errors: "errores", permission: "permiso" };

function uncheckedSuffix(unchecked: readonly UncheckedAspect[]): string {
  if (unchecked.length === 0) return "";
  return ` (sin comparar ${unchecked.map((aspect) => ASPECT_WORD[aspect]).join(" ni ")}: el servicio no los expone)`;
}

export interface OpenApiLine { tone: "ok" | "warn" | "muted"; text: string }

/** La línea del contraste con OpenAPI. Nunca dice «Coincide» a secas si algo quedó sin comparar. */
export function openApiLine(check: OpenApiCheck | null): OpenApiLine {
  if (!check) return { tone: "muted", text: "No se pudo comparar con el servicio" };
  if (check.state === "match") return { tone: "ok", text: `Coincide con el servicio corriendo${uncheckedSuffix(check.unchecked)}` };
  if (check.state === "differs") return { tone: "warn", text: `El servicio dice otra cosa${uncheckedSuffix(check.unchecked)}` };
  if (check.why === "operation-not-found" || check.why === "unresolvable") return { tone: "muted", text: "No se pudo comparar con el servicio" };
  return { tone: "muted", text: "Sin verificar contra el servicio (no está corriendo)" };
}

export function hasApiDesignStage(flow: SessionFlow | undefined): boolean {
  return !!flow?.stages.some((stage) => stage.key === API_DESIGN_STAGE);
}

const STAGE_STATUS: Record<SessionFlow["stages"][number]["status"], string> = {
  done: "cumplida",
  current: "en curso",
  pending: "pendiente",
  failed: "falló la verificación",
};

/** «Definir API»: <estado>, o null si el flujo no la trae. */
export function apiStageStatus(flow: SessionFlow | undefined): string | null {
  const stage = flow?.stages.find((s) => s.key === API_DESIGN_STAGE);
  return stage ? STAGE_STATUS[stage.status] : null;
}

/** Notas del módulo como lista de párrafos (texto o lista). */
export function notesOf(notes: BuilderModule["notes"]): string[] {
  if (Array.isArray(notes)) return notes.filter((n) => typeof n === "string" && n.trim());
  return typeof notes === "string" && notes.trim() ? [notes] : [];
}

/** Id de DOM estable a partir de nombres libres (sesión, endpoint): sin espacios ni signos raros. */
export function domId(...parts: string[]): string {
  return parts.map((part) => part.replace(/[^A-Za-z0-9_-]+/g, "-")).join("-");
}
