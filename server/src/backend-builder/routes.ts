import { Router } from "express";
import type { BackendBuilderSettings } from "../settings.js";
import { isSafeSessionName } from "../session-name.js";
import { cycleDirForSession as defaultCycleDir, readCycleRepo as defaultReadCycleRepo } from "../stages.js";
import { readContractState, type ContractState } from "./contract-state.js";
import type { BuilderStatus } from "./supervisor.js";

/** Estado del contrato de una sesión tal como lo ve la UI. */
export type SessionContract = ContractState & {
  repo?: string;
  isApiRepo: boolean;
  builder: BuilderStatus;
  serviceUrl?: string;
};

export interface SessionContractDeps {
  readSettings: () => BackendBuilderSettings;
  builderStatus: () => BuilderStatus;
  cycleDirForSession?: (session: string) => string;
  readCycleRepo?: (cycle: string) => string | null;
}

export function sessionContract(
  session: string,
  deps: SessionContractDeps,
): { status: 200; body: SessionContract } | { status: 400; body: { error: "INVALID_SESSION" } } {
  if (!isSafeSessionName(session)) return { status: 400, body: { error: "INVALID_SESSION" } };
  let cycle: string;
  try {
    cycle = (deps.cycleDirForSession ?? defaultCycleDir)(session);
  } catch {
    return { status: 400, body: { error: "INVALID_SESSION" } };
  }
  const state = readContractState(cycle);
  const repo = (deps.readCycleRepo ?? defaultReadCycleRepo)(cycle) ?? undefined;
  const entry = repo ? deps.readSettings().apiRepos.find((item) => item.repo === repo) : undefined;
  return {
    status: 200,
    body: {
      ...state,
      ...(repo ? { repo } : {}),
      isApiRepo: entry !== undefined,
      builder: deps.builderStatus(),
      ...(entry?.serviceUrl ? { serviceUrl: entry.serviceUrl } : {}),
    },
  };
}

/** Rutas JSON del builder que no son proxy; se montan en `/api/backend-builder` tras `express.json()`. */
export function createContractRouter(deps: SessionContractDeps): Router {
  const router = Router();
  router.get("/sessions/:name/contract", (req, res) => {
    const result = sessionContract(req.params.name, deps);
    res.status(result.status).json(result.body);
  });
  return router;
}
