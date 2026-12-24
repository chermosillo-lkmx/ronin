import { Router } from "express";
import type { BackendBuilderSettings } from "../settings.js";
import { isSafeSessionName } from "../session-name.js";
import { cycleDirForSession as defaultCycleDir, readCycleRepo as defaultReadCycleRepo } from "../stages.js";
import { readContractState, type ContractState } from "./contract-state.js";
import {
  builderShape,
  compareShapes,
  createOpenApiFetcher,
  localOpenApiUrl,
  operationContract,
  uncheckedAspects,
  undeclaredPathParams,
  type OpenApiCheck,
  type OpenApiFetchResult,
} from "./openapi.js";
import { builderJson } from "./proxy.js";
import { readBuilderPort, type BuilderStatus } from "./supervisor.js";

/** Estado del contrato de una sesión tal como lo ve la UI. */
export type SessionContract = ContractState & {
  repo?: string;
  isApiRepo: boolean;
  builder: BuilderStatus;
  /** Origen de la UI del builder (`http://127.0.0.1:<puerto de su config.json>`) para «Abrir en el builder». */
  builderUrl: string;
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
  const settings = deps.readSettings();
  const entry = repo ? settings.apiRepos.find((item) => item.repo === repo) : undefined;
  return {
    status: 200,
    body: {
      ...state,
      ...(repo ? { repo } : {}),
      isApiRepo: entry !== undefined,
      builder: deps.builderStatus(),
      builderUrl: `http://127.0.0.1:${readBuilderPort(settings.backendBuilderDir)}`,
      ...(entry?.serviceUrl ? { serviceUrl: entry.serviceUrl } : {}),
    },
  };
}

export interface OpenApiCheckDeps {
  readSettings: () => BackendBuilderSettings;
  cycleDirForSession?: (session: string) => string;
  readCycleRepo?: (cycle: string) => string | null;
  /** GET al builder por la lista blanca (por defecto `builderJson`). */
  builder?: (path: string) => Promise<{ status: number; body: unknown }>;
  /** Lector del OpenAPI con caché (por defecto uno propio del router). */
  fetchOpenApi?: (serviceUrl: unknown) => Promise<OpenApiFetchResult>;
}

type OpenApiCheckResult =
  | { status: 200; body: OpenApiCheck }
  | { status: 400 | 404 | 409 | 502; body: { error: string } };

const BUILDER_ID = /^[a-z0-9_-]{1,120}$/;
const unverified = (why: Extract<OpenApiCheck, { state: "unverified" }>["why"]): OpenApiCheckResult => ({ status: 200, body: { state: "unverified", why } });

/**
 * `GET /openapi-check?session&module&endpoint`: el `current` del endpoint contra el OpenAPI del
 * servicio local del repo de la sesión. Sin URL de loopback → `unverified` sin tocar builder ni red.
 */
export async function openApiCheck(query: Record<string, unknown>, deps: OpenApiCheckDeps): Promise<OpenApiCheckResult> {
  const { session, module, endpoint } = query;
  if (typeof session !== "string" || !isSafeSessionName(session)) return { status: 400, body: { error: "INVALID_SESSION" } };
  if (typeof module !== "string" || !BUILDER_ID.test(module)) return { status: 400, body: { error: "INVALID_MODULE" } };
  if (typeof endpoint !== "string" || !BUILDER_ID.test(endpoint)) return { status: 400, body: { error: "INVALID_ENDPOINT" } };
  let cycle: string;
  try {
    cycle = (deps.cycleDirForSession ?? defaultCycleDir)(session);
  } catch {
    return { status: 400, body: { error: "INVALID_SESSION" } };
  }
  const repo = (deps.readCycleRepo ?? defaultReadCycleRepo)(cycle);
  const serviceUrl = repo ? deps.readSettings().apiRepos.find((item) => item.repo === repo)?.serviceUrl : undefined;
  if (!localOpenApiUrl(serviceUrl)) return unverified("no-url");

  const builder = deps.builder ?? ((path: string) => builderJson<unknown>("GET", path));
  const reply = await builder(`api/modules/${module}`);
  if (reply.status === 404) return { status: 404, body: { error: "MODULE_NOT_FOUND" } };
  if (reply.status !== 200) return { status: 502, body: { error: "BUILDER_UNAVAILABLE" } };
  const endpoints = (reply.body as { endpoints?: unknown } | null)?.endpoints;
  const record = Array.isArray(endpoints)
    ? endpoints.find((item): item is { current?: unknown } => typeof item === "object" && item !== null && (item as { id?: unknown }).id === endpoint)
    : undefined;
  if (!record) return { status: 404, body: { error: "ENDPOINT_NOT_FOUND" } };
  const current = builderShape(record.current);
  if (!current) return { status: 409, body: { error: "NO_CURRENT" } };
  if (undeclaredPathParams(record.current).length) return unverified("unresolvable");

  const fetched = await (deps.fetchOpenApi ?? createOpenApiFetcher())(serviceUrl);
  if (!fetched.ok) return unverified(fetched.why);
  const service = operationContract(fetched.doc, current.method, current.path, current.response.status);
  if ("error" in service) return unverified(service.error);
  const diffs = compareShapes(current, service);
  const unchecked = uncheckedAspects(current, service);
  return { status: 200, body: diffs.length ? { state: "differs", diffs, service, unchecked } : { state: "match", unchecked } };
}

/** Rutas JSON del builder que no son proxy; se montan en `/api/backend-builder` tras `express.json()`. */
export function createContractRouter(deps: SessionContractDeps & Pick<OpenApiCheckDeps, "builder" | "fetchOpenApi">): Router {
  const router = Router();
  // Un solo lector por router: la caché de 10 s se comparte entre peticiones.
  const openApiDeps: OpenApiCheckDeps = { ...deps, fetchOpenApi: deps.fetchOpenApi ?? createOpenApiFetcher() };
  router.get("/sessions/:name/contract", (req, res) => {
    const result = sessionContract(req.params.name, deps);
    res.status(result.status).json(result.body);
  });
  router.get("/openapi-check", (req, res) => {
    openApiCheck(req.query as Record<string, unknown>, openApiDeps).then(
      (result) => res.status(result.status).json(result.body),
      () => res.status(500).json({ error: "OPENAPI_CHECK_FAILED" }),
    );
  });
  return router;
}
