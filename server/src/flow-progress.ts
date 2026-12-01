import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readFlow, readVerifyState, type VerifyState } from "./stages.js";
import { DEFAULT_GATE_RETRIES, OVERRIDE_REASON } from "./verify-driver.js";
import type { SessionFlow, FlowStageProgress } from "./types.js";

/**
 * Avance del flujo de una sesión, leído del cycle dir: NADA aquí se le pregunta al agente ni se
 * infiere de la pantalla.
 *
 *  · las etapas y su orden       → flow.json (lo escribe el lanzamiento)
 *  · las cumplidas               → el archivo centinela que el agente toca al cerrar cada etapa
 *  · el reloj                    → el mtime de ese centinela
 *  · la verificación fallida     → verify-<etapa>.json (P2)
 *  · el veredicto sin entregar   → verify-<etapa>.json con notify "failed" (cualquier gate)
 *  · el gate de merge            → en cola / corriendo / fallido (y agotado) aunque su centinela exista
 *
 * Se llama en el mismo barrido que ya arma el inventario, así que es de sólo lectura, síncrono y
 * nunca lanza: un ciclo a medio escribir devuelve null y el inspector se queda como estaba.
 */
export function readFlowProgress(cycle: string): SessionFlow | null {
  const flow = readFlow(cycle);
  if (!flow?.stages?.length) return null;

  // Sólo archivos regulares: `evidence/` es un subdirectorio y una etapa con esa clave se daría
  // por cumplida siempre (mismo cuidado que detectStage).
  let files: Set<string>;
  try {
    files = new Set(readdirSync(cycle, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name));
  } catch {
    return null;
  }

  // La etapa EN CURSO es la primera sin centinela después de la última que sí lo tiene. Una etapa
  // saltada (sin centinela, pero con etapas cumplidas después) se queda pendiente a propósito:
  // pintarla verde afirmaría que corrió, y de eso no hay constancia.
  const cumplidas = flow.stages.map((s) => files.has(s.key));
  const ultimaCumplida = cumplidas.lastIndexOf(true);
  const enCurso = cumplidas.indexOf(false, ultimaCumplida + 1);

  let previa: number | null = null;
  const stages: FlowStageProgress[] = flow.stages.map((stage, i) => {
    const at = cumplidas[i] ? mtimeOf(cycle, stage.key) : i === enCurso ? previa : null;
    if (cumplidas[i] && at !== null) previa = at;

    // El estado de verificación se lee en todas las etapas: el gate de merge corre cuando su
    // centinela ya está tocado, así que su aviso fallido puede estar en una etapa `done`.
    const estado = readVerifyState(cycle, stage.key);
    const verify = i === enCurso ? estado : null;
    // El gate de merge corre DESPUÉS de que el worker toca su centinela: sin esto la etapa saldría
    // `done` y la UI/MCP nunca verían que está en cola, corriendo o en rojo.
    const esMerge = stage.mergeGate === true && !!stage.verifyCmd?.trim();
    const gate = esMerge && estado ? gateDeMerge(estado) : null;
    const fallo = gate === "failed" ? estado : verify?.status === "failed" ? verify : null;
    const status: FlowStageProgress["status"] = fallo
      ? "failed"
      : cumplidas[i] ? "done"
      : i !== enCurso ? "pending"
      : "current";
    const agotado = gate === "failed" && estado!.attempts >= (stage.maxRetries ?? DEFAULT_GATE_RETRIES);

    return {
      key: stage.key,
      label: stage.label,
      ...(stage.icon ? { icon: stage.icon } : {}),
      ...(stage.executor ? { executor: stage.executor } : {}),
      status,
      ...(at !== null ? { at } : {}),
      ...(fallo ? { attempts: fallo.attempts } : {}),
      ...(gate ? { gate } : {}),
      ...(gate === "failed" && estado?.reason ? { reason: estado.reason } : {}),
      ...(estado?.status === "passed" && estado.reason === OVERRIDE_REASON && estado.override
        ? { override: estado.override }
        : {}),
      // Agotado pide intervención humana pase lo que pase después. El aviso sin entregar, sólo
      // mientras el worker no haya pasado de esa etapa: un centinela posterior dice que siguió.
      ...(agotado
        ? { attention: "gate-agotado" as const }
        : estado?.notify === "failed" && cumplidas.indexOf(true, i + 1) === -1 ? { attention: "gate-sin-entregar" as const } : {}),
    };
  });

  const workflow = workflowName(cycle);
  return {
    ...(workflow ? { workflow } : {}),
    done: cumplidas.filter(Boolean).length,
    total: stages.length,
    stages,
  };
}

/** Lo que hace el gate de merge según su estado: corriendo gana a en cola, y ésta a fallido. */
function gateDeMerge(estado: VerifyState): FlowStageProgress["gate"] | null {
  if (estado.running === true) return "running";
  if (estado.queued === true) return "queued";
  return estado.status === "failed" ? "failed" : null;
}

function mtimeOf(cycle: string, key: string): number | null {
  try {
    return statSync(join(cycle, key)).mtimeMs;
  } catch {
    return null;
  }
}

/** El nombre legible del workflow vive en el registro de lanzamiento, no en flow.json. */
function workflowName(cycle: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(cycle, "launch.json"), "utf8")) as { workflowName?: unknown };
    return typeof raw?.workflowName === "string" && raw.workflowName.trim() ? raw.workflowName : null;
  } catch {
    return null;
  }
}

/**
 * Lo que el cycle dir tiene REGISTRADO sobre una sesión: su avance, y si no hay nada anotado.
 *
 * `unrecorded` distingue dos ausencias que se ven igual desde fuera pero no lo son: una terminal
 * normal (launch.json con mode=terminal) NO tiene etapas por diseño, mientras que un dir vacío es
 * un lanzamiento que se cortó entre ensureCycleDir y writeFlow. La sesión sigue contando como
 * gestionada porque el dir existe, y sin esta marca la UI le esconde «Adoptar» — que es lo único
 * que le escribiría un flujo. Un dir inexistente no se marca: esa sesión ni siquiera es gestionada.
 */
export interface CycleRecord {
  flow: SessionFlow | null;
  unrecorded: boolean;
}

export function readCycleRecord(cycle: string): CycleRecord {
  const flow = readFlowProgress(cycle);
  if (flow) return { flow, unrecorded: false };
  const anotado = existsSync(join(cycle, "flow.json")) || existsSync(join(cycle, "launch.json"));
  return { flow: null, unrecorded: existsSync(cycle) && !anotado };
}
