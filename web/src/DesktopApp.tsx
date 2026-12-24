import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { InspectorResizer } from "./components/InspectorResizer";
import { useInspectorWidth } from "./components/useInspectorWidth";
import "./workflow-insights.css";
import { NewSessionDialog } from "./components/NewSessionDialog";
import { DesktopStatusBar } from "./components/DesktopStatusBar";
import { SessionPresentationDialog } from "./components/SessionPresentationDialog";
import { SessionContext } from "./components/sessions/SessionContext";
import { SessionInspector, SessionWorkspace } from "./components/sessions/SessionWorkspace";
import { useTmuxInventory } from "./components/sessions/useTmuxInventory";
import { SkillsContext, SkillsInspector, SkillsWorkspace } from "./components/skills/SkillsWorkspace";
import { skillsBadgeLabel, useSkillProposalCount } from "./components/skills/useSkillProposalCount";
import { WorkflowContext, WorkflowInspector, WorkflowWorkspace, useWorkflowInsights } from "./components/workflows/WorkflowWorkspace";
import { TestsScreen } from "./screens/TestsScreen";
import { PerfScreen } from "./screens/PerfScreen";
import { GatesScreen } from "./screens/GatesScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { TelegramScreen } from "./screens/TelegramScreen";
import { useInspectorVisibility } from "./components/useInspectorVisibility";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary";
import type { SessionUsageLimit, TmuxSessionInfo } from "./types";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
type DesktopView = "sessions" | "terminals" | "workflows" | "tests" | "perf" | "gates" | "skills" | "telegram" | "settings";
export function DesktopApp() {
  const skillsBadge = skillsBadgeLabel(useSkillProposalCount());
  const [view, setView] = useState<DesktopView>("sessions"); const { sessions, diagnostic, selectedSession, setSelectedSession, refreshInventory } = useTmuxInventory(); const { inspectorVisible, toggleInspector } = useInspectorVisibility(); const inspectorWidth = useInspectorWidth(); const [filter, setFilter] = useState(""); const [newOpen, setNewOpen] = useState(false); const [presentation, setPresentation] = useState<TmuxSessionInfo | null>(null); const [acceptedWorkflowId, setAcceptedWorkflowId] = useState<string>(); const insights = useWorkflowInsights();
  const visible = useMemo(() => filter.trim() ? sessions.filter((x) => x.name.toLowerCase().includes(filter.trim().toLowerCase())) : sessions, [sessions, filter]); const current = sessions.find((x) => x.name === selectedSession) ?? null; const decisions = sessions.filter((session) => session.attention?.level === "decision").length; const usageLimit = rollupUsageLimit(sessions.map((session) => session.usageLimit));
  const hasContext = view === "sessions" || view === "terminals" || view === "workflows" || view === "skills";
  const hasInspector = hasContext && inspectorVisible;
  const inspectorRef = useRef<HTMLElement>(null);
  useIsoLayoutEffect(() => { inspectorRef.current?.style.setProperty("--ronin-inspector-width", `${inspectorWidth.width}px`); }, [hasInspector, inspectorWidth.width]);
  return <div className="ronin-desktop nocturne" data-view={view}><div className="ronin-shell-body"><nav className="ronin-rail" aria-label="Navegación principal"><RailButton active={view === "sessions"} icon="▦" label="Sesiones" onClick={() => setView("sessions")} /><RailButton active={view === "terminals"} icon="⌨" label="Terminales" onClick={() => setView("terminals")} /><RailButton active={view === "workflows"} icon="⌘" label="Workflows" onClick={() => setView("workflows")} /><RailButton active={view === "tests"} icon="⚗" label="Pruebas" onClick={() => setView("tests")} /><RailButton active={view === "perf"} icon="◔" label="Performance" onClick={() => setView("perf")} /><RailButton active={view === "gates"} icon="⛓" label="Gates" onClick={() => setView("gates")} /><RailButton active={view === "skills"} icon="▤" label="Skills" badge={skillsBadge} onClick={() => setView("skills")} /><RailButton active={view === "telegram"} icon="✈" label="Telegram" onClick={() => setView("telegram")} /><span className="ronin-rail-spacer" /><RailButton active={view === "settings"} icon="⚙" label="Configuración" onClick={() => setView("settings")} /></nav>{hasContext && <aside className="ronin-context-list"><ViewErrorBoundary key={view} label="contexto">{(view === "sessions" || view === "terminals") && <SessionContext sessions={visible} selected={selectedSession} filter={filter} diagnostic={diagnostic} onFilter={setFilter} onSelect={setSelectedSession} onEditPresentation={setPresentation} onNew={() => setNewOpen(true)} />}{view === "workflows" && <WorkflowContext />}{view === "skills" && <SkillsContext />}</ViewErrorBoundary></aside>}<main className="ronin-workspace"><ViewErrorBoundary key={view} label="workspace">{(view === "sessions" || view === "terminals") && <SessionWorkspace session={current} diagnostic={diagnostic} terminalGrid={view === "terminals"} onRefresh={refreshInventory} onNew={() => setNewOpen(true)} inspectorVisible={inspectorVisible} onToggleInspector={toggleInspector} />}{view === "workflows" && <WorkflowWorkspace insights={insights} selectId={acceptedWorkflowId} onLaunch={() => setNewOpen(true)} />}{view === "skills" && <SkillsWorkspace />}{view === "tests" && <TestsScreen />}{view === "perf" && <PerfScreen />}{view === "gates" && <GatesScreen />}{view === "telegram" && <TelegramScreen />}{view === "settings" && <SettingsScreen />}</ViewErrorBoundary></main>{hasInspector && <aside className="ronin-inspector" id="ronin-inspector" ref={inspectorRef}><InspectorResizer width={inspectorWidth.width} onChange={inspectorWidth.setWidth} onReset={inspectorWidth.reset} /><div className="ronin-inspector-scroll"><ViewErrorBoundary key={view} label="inspector">{(view === "sessions" || view === "terminals") && <SessionInspector session={current} diagnostic={diagnostic} />}{view === "workflows" && <WorkflowInspector insights={insights} onAccepted={setAcceptedWorkflowId} />}{view === "skills" && <SkillsInspector />}</ViewErrorBoundary></div></aside>}</div><DesktopStatusBar current={current} diagnostic={diagnostic} decisions={decisions} usageLimit={usageLimit} />{newOpen && <NewSessionDialog onClose={() => setNewOpen(false)} onCreated={(name) => { setSelectedSession(name); void refreshInventory(); }} />}{presentation && <SessionPresentationDialog session={presentation} onCancel={() => setPresentation(null)} onSaved={() => { setPresentation(null); void refreshInventory(); }} />}</div>;
}
function RailButton({ active, icon, label, badge, onClick }: { active?: boolean; icon: string; label: string; badge?: string; onClick: () => void }) { return <button className={`ronin-rail-button ${active ? "active" : ""}`} title={badge ? `${label} · ${badge}` : label} aria-label={badge ? `${label} (${badge})` : label} onClick={onClick}>{icon}{badge && <b className="ronin-rail-badge">{badge}</b>}</button>; }

function rollupUsageLimit(limits: Array<SessionUsageLimit | undefined>): SessionUsageLimit | null {
  let winner: SessionUsageLimit | null = null;
  for (const next of limits) if (next && (!winner || (next.state === "reached" && winner.state === "approaching"))) winner = next;
  return winner;
}
