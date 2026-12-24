import React, { lazy, useEffect, useState } from "react";
import { attachSessionTerminal, focusSessionPane, getSessionTerminalUrl } from "../../api";
import { AdoptDialog } from "../AdoptDialog";
import { CloseSessionDialog, SessionCleanupModal } from "../CloseSessionDialog";
import type { SessionCleanupReport } from "../../types";
import { DistillPanel } from "./DistillPanel";
import { SkillPanel } from "./SkillPanel";
import { FlowProgress } from "./FlowProgress";
import { ApiContractSection } from "../api-contract/ApiContractSection";
import { useContractPending } from "../api-contract/contract-pending";
import type { TmuxDiagnostic, TmuxPaneInfo, TmuxSessionInfo } from "../../types";

const PaneViewer = typeof window === "undefined"
  ? ({ className = "" }: { session: string; paneId: string; kind: "managed" | "foreign"; className?: string }) => <div className={className} data-testid="pane-view-fallback" />
  : lazy(async () => ({ default: (await import("../PaneViewer")).PaneViewer }));

/**
 * Pane que debe quedar seleccionado tras una actualización del inventario: el vigente si sigue
 * existiendo, y si no el primero. Los ids de pane de tmux (%N) son únicos por servidor, así que
 * un id que no aparece en la lista nueva es un pane que se fue (o una sesión distinta).
 */
/** tmux marca un pane activo POR VENTANA; el que tiene el foco de la sesión es el de la ventana actual. */
export function isFocusedPane(pane: { active?: boolean; windowActive?: boolean }): boolean {
  return Boolean(pane.active) && pane.windowActive !== false;
}

export function nextSelectedPane(current: string | null, panes: readonly { id: string; active?: boolean; windowActive?: boolean }[]): string | null {
  if (current && panes.some((pane) => pane.id === current)) return current;
  // Al entrar a una sesión se abre lo que tmux tiene en foco (pane y, con él, su ventana); el
  // primero de la lista es sólo la reserva cuando el inventario no trae la bandera.
  return panes.find(isFocusedPane)?.id ?? panes.find((pane) => pane.active)?.id ?? panes[0]?.id ?? null;
}

export function SessionWorkspace({ session, diagnostic, terminalGrid = false, terminalUrl: initialTerminalUrl, onRefresh, onNew, inspectorVisible, onToggleInspector }: { session: TmuxSessionInfo | null; diagnostic: TmuxDiagnostic | null; terminalGrid?: boolean; terminalUrl?: string | null; onRefresh: () => Promise<void>; onNew: () => void; inspectorVisible?: boolean; onToggleInspector?: () => void }) {
  const [pane, setPane] = useState<string | null>(null); const [adopting, setAdopting] = useState(false); const [closedReport, setClosedReport] = useState<{ session: string; report: SessionCleanupReport } | null>(null); const [terminalUrl, setTerminalUrl] = useState<string | null>(initialTerminalUrl ?? null); const [terminalError, setTerminalError] = useState<string | null>(null); const [terminalLoading, setTerminalLoading] = useState(Boolean(session) && initialTerminalUrl === undefined); const [terminalSession, setTerminalSession] = useState<string | null>(initialTerminalUrl === undefined ? null : session?.name ?? null); const [attachError, setAttachError] = useState<string | null>(null); const [closing, setClosing] = useState(false);
  // El inventario se resondea cada 5s y `session.panes` llega como un array NUEVO aunque nada
  // haya cambiado. Resetear a `panes[0]` en cada llegada le quitaba al operador el pane que
  // acababa de elegir: por eso la decisión es una función pura sobre el pane vigente, y la
  // dependencia es la LISTA de ids (string estable), no la identidad del array.
  const paneIds = session?.panes.map((item) => item.id).join(",") ?? "";
  useEffect(() => setPane((current) => nextSelectedPane(current, session?.panes ?? [])), [session?.name, paneIds]);
  useEffect(() => { if (initialTerminalUrl !== undefined) { setTerminalUrl(initialTerminalUrl); setTerminalLoading(false); setTerminalSession(session?.name ?? null); return; } let alive = true; setTerminalUrl(null); setTerminalError(null); setTerminalLoading(Boolean(session)); setTerminalSession(null); setAttachError(null); setClosing(false); if (!session) return () => { alive = false; }; void getSessionTerminalUrl(session.name).then((result) => { if (alive) { setTerminalUrl(result.url); setTerminalError(result.error); setTerminalLoading(false); setTerminalSession(session.name); } }).catch((error) => { if (alive) { setTerminalError((error as Error).message); setTerminalLoading(false); setTerminalSession(session.name); } }); return () => { alive = false; }; }, [session?.name, initialTerminalUrl]);
  if (diagnostic) return <div className="ronin-empty-workspace"><span>tmux inaccesible</span><h1>{diagnostic.code}</h1><p>{diagnostic.detail}</p><button className="n-btn n-btn-secondary" onClick={() => void onRefresh()}>Reintentar</button></div>;
  const cleanupModal = closedReport && <SessionCleanupModal session={closedReport.session} report={closedReport.report} onDone={() => setClosedReport(null)} />;
  if (!session) return <div className="ronin-empty-workspace"><span>tmux</span><h1>Sin sesión seleccionada</h1><p>Crea una sesión gestionada o selecciona una sesión activa de tmux.</p><button className="n-btn n-btn-primary" onClick={onNew}>Nueva sesión</button>{cleanupModal}</div>;
  // A state update from the previous selected session is visible for one render before this
  // effect runs. Never mount xterm's fallback from that stale terminal resolution.
  const terminalPending = initialTerminalUrl === undefined && (terminalLoading || terminalSession !== session.name);
  // Misma regla en el render que en el efecto: sin ella el primer pintado (antes del efecto) abría el primero y luego saltaba al activo.
  const selectedPaneId = nextSelectedPane(pane, session.panes); const selectedPane = session.panes.find((item) => item.id === selectedPaneId) ?? null;
  if (terminalGrid) return <div className="ronin-terminals"><header className="ronin-view-header"><div><h1>Terminales</h1><p>{session.name} · {session.panes.length} panes · {terminalUrl ? "tmux en vivo (ttyd)" : "snapshots tmux"}</p></div><div className="ronin-header-actions"><InspectorToggle visible={inspectorVisible} onToggle={onToggleInspector} /><button className="n-btn n-btn-secondary" onClick={() => void onRefresh()}>Sincronizar</button></div></header>{terminalPending ? <p className="ronin-terminal-note">conectando terminal…</p> : terminalUrl ? <iframe key={`grid-${session.name}`} className="ttyd ronin-session-ttyd" src={terminalUrl} title="terminales" /> : <div className="ronin-terminal-grid" data-testid="tmux-pane-grid">{session.panes.map((item) => <section className="ronin-terminal-cell" key={item.id}><header><code>{item.id} · win {item.windowIndex}</code><PaneSummary pane={item} /></header><PaneViewer session={session.name} paneId={item.id} kind={session.kind} className="ronin-pane-view" /></section>)}</div>}</div>;
  const fallback = selectedPane ? <PaneViewer session={session.name} paneId={selectedPane.id} kind={session.kind} className="ronin-pane-view" /> : <p>No hay un pane para abrir.</p>;
  const terminal = terminalPending ? <p>conectando terminal…</p> : terminalUrl ? <iframe key={session.name} className="ttyd ronin-session-ttyd" src={terminalUrl} title="terminal" /> : <>{terminalError && <p className="ronin-form-error">{terminalError}</p>}<header><code>{selectedPane?.id} {selectedPane?.command}</code><span>respaldo de sólo lectura</span></header>{fallback}</>;
  return <div className="ronin-session-workspace"><header className="ronin-view-header"><div><div className="ronin-heading-line"><h1>{session.presentation?.title || session.name}</h1><span className={`tag ${session.kind === "managed" ? "tag-accent" : "tag-neutral"}`}>{session.kind === "managed" ? "gestionada" : "ajena a Ronin"}</span></div><p><code>{session.name} · {session.panes.length} panes</code></p></div><div className="ronin-header-actions">{(session.kind === "foreign" || session.unrecorded) && <button className="n-btn n-btn-primary" onClick={() => setAdopting(true)}>Adoptar</button>}<button className="n-btn n-btn-secondary" data-testid="attach-session" onClick={() => void attachSessionTerminal(session.name).then(() => setAttachError(null)).catch((error) => setAttachError((error as Error).message))}>Attach</button><button className="n-btn n-btn-danger" data-testid="close-session" onClick={() => setClosing(true)}>Cerrar sesión</button><button className="n-btn n-btn-secondary" onClick={() => void onRefresh()}>↻</button><InspectorToggle visible={inspectorVisible} onToggle={onToggleInspector} /></div></header>{attachError && <p className="ronin-form-error">{attachError}</p>}<div className="ronin-session-body"><div className="ronin-pane-list">{session.panes.map((item) => <button className={selectedPane?.id === item.id ? "chosen" : ""} key={item.id} data-pane-id={item.id} data-active={isFocusedPane(item) || undefined} title={isFocusedPane(item) ? "pane activo en tmux" : undefined} onClick={() => { setPane(item.id); if (session.kind === "managed") void focusSessionPane(session.name, item.id).then((e) => setAttachError(e ? e.error : null)); }}><code>{item.id}</code><PaneSummary pane={item} /><small>win {item.windowIndex}{isFocusedPane(item) && <> · <b className="ronin-pane-active">activo</b></>}</small></button>)}</div><section className="ronin-terminal-stage">{terminal}</section></div>{adopting && <AdoptDialog session={session} onCancel={() => setAdopting(false)} onAdopted={() => { setAdopting(false); void onRefresh(); }} />}{cleanupModal}{closing && <CloseSessionDialog session={session} onCancel={() => setClosing(false)} onClosed={(report) => { setClosing(false); setClosedReport({ session: session.name, report }); void onRefresh(); }} />}</div>;
}

function PaneSummary({ pane }: { pane: TmuxPaneInfo }) {
  if (!pane.engine && !pane.role) return <span className="ron-pane-command">{pane.command || "shell"}</span>;
  return <span className="ron-pane-summary">{pane.engine && <span className="ron-pane-engine"><b>{pane.engine.tool}</b>{pane.engine.model && <small>{pane.engine.model}</small>}</span>}{pane.role && <em className="ron-pane-role">{pane.role}</em>}</span>;
}

function InspectorToggle({ visible = true, onToggle }: { visible?: boolean; onToggle?: () => void }) { return <button className="n-btn n-btn-secondary" data-testid="inspector-toggle" aria-controls="ronin-inspector" aria-expanded={visible} title={visible ? "Ocultar inspector" : "Mostrar inspector"} onClick={onToggle}>Inspector</button>; }
export function SessionInspector({ session, diagnostic }: { session: TmuxSessionInfo | null; diagnostic: TmuxDiagnostic | null }) { const apiPending = useContractPending(session?.name ?? ""); const request = session?.request && (session.request.length > 300 ? `${session.request.slice(0, 300)}…` : session.request); const attention = session?.attention; const waiting = attention?.since === undefined ? null : Math.max(0, Math.floor((Date.now() - attention.since) / 60_000)); return <div className="ronin-inspector-inner"><span className="ronin-eyebrow">inspector</span><h2>{diagnostic ? "Estado de tmux" : session?.presentation?.title || session?.name || "Sin selección"}</h2>{diagnostic ? <><span className="ronin-inspector-status fail">● {diagnostic.code}</span><p>{diagnostic.detail}</p></> : session ? <><span className={`ronin-inspector-status ${session.kind}`}>◆ {session.kind === "managed" ? "Gestionada" : "Ajena"}</span>{session.flow && <FlowProgress flow={session.flow} apiPending={apiPending} />}{session.kind === "managed" && <ApiContractSection key={session.name} session={session} />}{!session.flow && session.unrecorded && <p className="ron-flow-missing">Sin flujo registrado. Adóptala para asignarle uno y ver sus etapas.</p>}{session.memory && <DistillPanel session={session.name} memory={session.memory} />}{session.skills && <SkillPanel session={session.name} skills={session.skills} />}<dl><dt>tmux</dt><dd>{session.name}</dd><dt>Repo</dt><dd>{session.presentation?.repo ?? session.memory?.repo ?? "—"}</dd>{request && <><dt>Petición</dt><dd>{request}</dd></>}{attention && <><dt>Estado</dt><dd>{attention.level}{attention.question ? ` · ${attention.question}` : ""}{attention.paneId ? ` · ${attention.paneId}` : ""}{waiting !== null ? ` · esperando hace ${waiting}m` : ""}</dd></>}<dt>Ventanas</dt><dd>{session.windows}</dd><dt>Panes</dt><dd>{session.panes.length}</dd></dl></> : <p>Selecciona una sesión de la lista lateral.</p>}</div>; }
