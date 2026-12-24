import { useState } from "react";
import { builderActions, rejectSkip, type BuilderActions } from "../../api";
import { SkipRejectDialog } from "../../screens/GatesScreen";
import type { BuilderModule, OpenApiCheck, SessionContract, SessionFlow } from "../../types";
import { contractDrafts, type DraftStore } from "./contract-drafts";
import { ALREADY_REJECTED_MESSAGE, AFTER_PR_MESSAGE, apiStageStatus, commentAuthor, domId, hasApiDesignStage, pendingForCesar } from "./contract-model";
import { contractPending, pendingBadgeText } from "./contract-pending";
import { ModuleActions } from "./ContractActions";
import { BuilderOriginContext } from "./contract-parts";
import { EndpointView } from "./EndpointView";
import { ModuleOverview } from "./ModuleOverview";
import { TableView } from "./TableView";
import { useContractPolling, useDocumentVisible, type ContractSnapshot } from "./useContractPolling";

// La hoja de estilos de la sección (api-contract.css) se importa una vez desde main.tsx: node:test
// no carga CSS, y este componente se pinta en los tests del inspector.

export interface ContractSectionProps {
  session: { name: string; flow?: SessionFlow };
  /** Para tests/SSR: datos ya cargados (el poll los reemplaza). */
  initial?: ContractSnapshot;
  initialSelected?: string;
  initialCheck?: OpenApiCheck | null;
  /** Tienda de borradores; por defecto la de la app (sobrevive al poll y a cambiar de sesión). */
  drafts?: DraftStore;
  /** Acciones contra el builder (los tests inyectan unas falsas). */
  actions?: BuilderActions;
}

/**
 * Sección «Contrato API» del inspector de la sesión: lo que la sesión declaró en «Definir API»
 * (nada, skip o módulo) y, con módulo, su contenido leído del builder cada 3 s mientras se ve.
 * César arma el contrato aquí (editar, comentar, aprobar, pedir, dar de alta); lo que escribe vive
 * en `drafts`, fuera de los datos del poll, con llave `session:module:item`.
 */
export function ApiContractSection({ session, initial, initialSelected, initialCheck, drafts = contractDrafts, actions = builderActions }: ContractSectionProps) {
  const visible = useDocumentVisible();
  const { snapshot, refresh } = useContractPolling(session.name, {
    intervalMs: 3000,
    visible,
    initial,
    onSnapshot: (next) => { if (!next.error) contractPending.set(next.session, pendingForCesar(next.module)); },
  });

  const contract = snapshot?.contract ?? null;
  if (!hasApiDesignStage(session.flow) && (!contract || contract.kind === "none")) return null;

  const pending = pendingForCesar(snapshot?.module);
  const titleId = domId("ron-contract-title", session.name);
  return <section className="ron-contract" aria-labelledby={titleId}>
    <div className="ron-contract-head">
      <span className="ron-contract-kanji" aria-hidden="true">契約設計</span>
      <h3 id={titleId}>Contrato API</h3>
      <span className="ron-contract-rule" />
      {pending > 0 && <span className="ron-contract-count">{pendingBadgeText(pending)}</span>}
    </div>
    <SectionBody session={session} snapshot={snapshot} refresh={refresh} initialSelected={initialSelected} initialCheck={initialCheck} drafts={drafts} actions={actions} />
  </section>;
}

function SectionBody({ session, snapshot, refresh, initialSelected, initialCheck, drafts, actions }: {
  session: ContractSectionProps["session"];
  drafts: DraftStore;
  actions: BuilderActions;
  snapshot: ContractSnapshot | null;
  refresh: () => Promise<void>;
  initialSelected?: string;
  initialCheck?: OpenApiCheck | null;
}) {
  if (!snapshot) return <p className="ron-contract-muted">Leyendo el contrato…</p>;
  const { contract } = snapshot;
  if (!contract) return <p className="ron-contract-error">{snapshot.error ?? "No se pudo leer el contrato de la sesión"}</p>;
  const stale = snapshot.error && snapshot.module && contract.kind === "module"
    ? <StaleNotice error={snapshot.error} hint={snapshot.hint} /> : null;
  if (contract.kind === "none") {
    const stage = apiStageStatus(session.flow);
    return <div className="ron-contract-empty">
      <p>Esta sesión aún no publica contrato</p>
      {stage && <p className="ron-contract-muted">{`«Definir API»: ${stage}`}</p>}
    </div>;
  }
  if (contract.kind === "skip") return <SkipView session={session.name} contract={contract} onRejected={refresh} />;
  if (!snapshot.module) {
    // Sin módulo bueno anterior: aquí sí se dice que el builder no responde.
    const down = snapshot.error ?? (contract.builder.state === "failed" ? contract.builder.error ?? "El builder no arrancó" : null);
    return down
      ? <BuilderDown error={down} hint={snapshot.hint ?? contract.builder.hint} />
      : <p className="ron-contract-muted">Leyendo el módulo…</p>;
  }
  // Misma forma con o sin aviso (fragmento con hueco fijo): un poll fallido no remonta ModuleBody,
  // así no se pierde la elección, el toggle abierto ni el foco.
  return <>
    {stale}
    <BuilderOriginContext.Provider value={contract.builderUrl}>
      <ModuleBody session={session.name} module={snapshot.module} initialSelected={initialSelected} initialCheck={initialCheck} drafts={drafts} actions={actions} refresh={refresh} />
    </BuilderOriginContext.Provider>
  </>;
}

/** Aviso cortés de que el último poll falló y se ve lo último bueno. No mueve el foco. */
function StaleNotice({ error, hint }: { error: string; hint?: string }) {
  return <div className="ron-contract-stale" role="status">
    <p className="ron-contract-muted">{`No se pudo actualizar; mostrando lo último (${error})`}</p>
    {hint && <p className="ron-contract-muted">{"Para arrancar el builder a mano: "}<code>{hint}</code></p>}
  </div>;
}

function BuilderDown({ error, hint }: { error: string; hint?: string }) {
  return <div className="ron-contract-down">
    <p className="ron-contract-error">{`El builder no responde: ${error}`}</p>
    {hint && <p className="ron-contract-muted">{"Para arrancarlo a mano: "}<code>{hint}</code></p>}
  </div>;
}

function SkipView({ session, contract, onRejected }: {
  session: string;
  contract: Extract<SessionContract, { kind: "skip" }>;
  onRejected: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = contract.prDone ? AFTER_PR_MESSAGE : contract.rejected ? ALREADY_REJECTED_MESSAGE : undefined;
  const blockedId = domId("ron-contract-skip-blocked", session);

  const confirm = async () => {
    const motivo = reason.trim();
    if (!motivo) return;
    setBusy(true);
    setError(null);
    try {
      await rejectSkip(session, motivo);
      setOpen(false);
      setReason("");
      await onRejected();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return <div className="ron-contract-skip">
    <p className="ron-contract-muted">El agente declaró que esta sesión no cambia el contrato:</p>
    <blockquote>{contract.reason}</blockquote>
    {contract.rejected && <p className="ron-contract-rejected">{`Rechazado por ${commentAuthor(contract.rejected.by)}: ${contract.rejected.reason}`}</p>}
    <button
      type="button"
      className="n-btn n-btn-danger"
      disabled={!!blocked}
      aria-describedby={blocked ? blockedId : undefined}
      onClick={() => { setReason(""); setError(null); setOpen(true); }}
    >Rechazar skip</button>
    {blocked && <p id={blockedId} className="ron-contract-muted">{blocked}</p>}
    {error && !open && <p className="ron-contract-error" role="alert">{error}</p>}
    {open && <SkipRejectDialog
      skip={{ session, reason: contract.reason, rejectable: true }}
      reason={reason}
      busy={busy}
      error={error}
      onReason={setReason}
      onCancel={() => setOpen(false)}
      onConfirm={() => void confirm()}
    />}
  </div>;
}

/** Lo que se ve por defecto: el primer endpoint o tabla que espera algo; si todo está aprobado, ninguno. */
function defaultSelection(module: BuilderModule): string | null {
  const items = [...module.endpoints, ...(module.tables ?? [])];
  return items.find((item) => item.status !== "approved")?.id ?? null;
}

function ModuleBody({ session, module, initialSelected, initialCheck, drafts, actions, refresh }: {
  session: string;
  module: BuilderModule;
  initialSelected?: string;
  initialCheck?: OpenApiCheck | null;
  drafts: DraftStore;
  actions: BuilderActions;
  refresh: () => Promise<void>;
}) {
  // La elección es estado de la vista, no del poll: un módulo nuevo no la mueve mientras el elemento exista.
  const [chosen, setChosen] = useState<string | null>(initialSelected ?? null);
  const exists = (id: string | null) => !!id && (module.endpoints.some((e) => e.id === id) || (module.tables ?? []).some((t) => t.id === id));
  const selected = exists(chosen) ? chosen : defaultSelection(module);
  const endpoint = module.endpoints.find((e) => e.id === selected);
  const table = (module.tables ?? []).find((t) => t.id === selected);
  // Tras cada acción se vuelve a leer el módulo (el refresh va en cola si hay un poll en curso).
  const edit = { store: drafts, actions, onChanged: () => { void refresh(); } };
  return <>
    <ModuleOverview module={module} selected={selected} onSelect={setChosen} />
    <ModuleActions session={session} module={module} store={drafts} actions={actions} onChanged={edit.onChanged} onAdded={setChosen} />
    {endpoint && <EndpointView key={endpoint.id} session={session} module={module.id} endpoint={endpoint} initialCheck={initialCheck} edit={edit} />}
    {table && <TableView key={table.id} session={session} module={module.id} table={table} edit={edit} />}
  </>;
}
