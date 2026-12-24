import { join, resolve } from "node:path";
import type { ApiRepo } from "../settings.js";
import type { WfStage, WorkflowConfig } from "../workflow.js";
import { readBuilderPort } from "./supervisor.js";

/**
 * Instrucción de «Definir API» (copia de claude-plan-codex-impl) con el cierre que escribe
 * api-design.json al publicar. El `epv` sale de la misma carpeta del builder que usa el gate; la
 * revisión se hace en el inspector de Ronin y la UI del builder queda como alternativa.
 */
export function apiDesignInstruction(builderDir: string, builderUrl: string): string {
  return "Antes de planear se define el contrato del API. Sigue el skill `define-endpoints`. " +
    "Si el ciclo NO agrega, quita ni cambia rutas, bodies, parámetros, respuestas, errores o permisos, escribe {cycle}/api-design.json con {\"skip\": \"<razón concreta>\"}. " +
    `Si los cambia, publica el módulo con \`${join(builderDir, "epv")}\` (rutas en snake_case, nunca '-', palabras completas), ` +
    `pide al usuario que lo revise en el inspector de Ronin (sección Contrato API de la sesión; también se puede abrir en el builder, ${builderUrl}), contesta cada comentario y espera (\`epv wait\`) hasta que diga validated. ` +
    "En cuanto publiques el módulo, escribe `{cycle}/api-design.json` con `{\"module\": \"<id>\"}` (o `{\"skip\": \"<razón>\"}` si el ciclo no cambia el contrato) y toca el sentinela cuando esté `validated`. " +
    "Nunca apruebes tú. El gate exporta el contrato aprobado a {cycle}/api-handoff.json. No escribas código en esta etapa.";
}

export function canonicalApiDesignStage(builderDir: string, builderUrl = `http://127.0.0.1:${readBuilderPort(builderDir)}`): WfStage {
  return {
    key: "api-design",
    label: "Definir API",
    icon: "📐",
    executor: "claude",
    verifyCmd: resolve(builderDir, "../../scripts/api-design-gate.sh"),
    maxRetries: 10,
    instruction: apiDesignInstruction(builderDir, builderUrl),
    summary: "Contrato del API (rutas, body, respuesta, errores y tablas) aprobado por César antes de planear.",
  };
}

/** Antepone «Definir API» sólo si el repo es de API, hay etapa `impl` y no existe ya `api-design`. Pura: no muta. */
export function withApiDesignStage(config: WorkflowConfig, repo: string | undefined, apiRepos: ApiRepo[], builderDir: string): WorkflowConfig {
  if (!repo || !apiRepos.some((entry) => entry.repo === repo)) return config;
  if (!config.stages.some((stage) => stage.role === "impl")) return config;
  if (config.stages.some((stage) => stage.key === "api-design")) return config;
  return { ...config, stages: [canonicalApiDesignStage(builderDir), ...config.stages] };
}
