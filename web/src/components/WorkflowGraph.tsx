import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { deriveGraph, type DraftGraphNode } from "./workflow-draft";
import { CONTROLS_RESERVE, STEP, fitContentWidth, shouldAutoFit, type FitGuard, fitViewport, initialViewport, isPanTarget, legendWidth, panBy, wheelMode, zoomAt, type Viewport } from "./graph-viewport";
import type { WfStage } from "../types";
import { GAP_X, NODE_H, NODE_W, ROW_Y, VERIFY_ROW_Y } from "./workflow-layout";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const LEGEND_H = 28;
const LEGEND_TEXT = "◆ gate: bloquea el avance si falla";

/** `maxRetries` cuenta intentos totales (el driver bloquea cuando `attempts >= maxRetries`), no reintentos. */
function gateAttempts(stage: WfStage | undefined): number {
  return stage?.maxRetries ?? 2;
}

/** Room for the sub-label: starts at x=34 and keeps 10 px off the node's right edge. */
const SUB_W = NODE_W - 34 - 10;

/** Long sub-labels ("Ronin · gate · 2 intentos") are squeezed into the node with SVG `textLength`. */
function squeeze(text: string): { textLength?: number; lengthAdjust?: "spacingAndGlyphs" } {
  return [...text].length * 10.5 * 0.62 > SUB_W ? { textLength: SUB_W, lengthAdjust: "spacingAndGlyphs" } : {};
}

function nodeLabel(n: DraftGraphNode): string {
  return `${n.icon} ${n.label}`;
}

function executorText(n: DraftGraphNode): string {
  return n.executor ? `${n.executor}${n.model ? ` · ${n.model}` : ""}` : "hereda del flujo";
}

function executorBadge(n: DraftGraphNode): { initial: string; tone: string } {
  switch (n.executor) {
    case "claude": return { initial: "C", tone: "claude" };
    case "codex": return { initial: "X", tone: "codex" };
    case "agy": return { initial: "A", tone: "agy" };
    default: return { initial: "·", tone: "inherit" };
  }
}

/**
 * T14: SVG rendering of the same three edge classes as the server's toGraph — the topological
 * order IS `stages`' array order, so layout is a single deterministic left-to-right row (the
 * synthetic "verify" node drops to a second row under its branch point). Callers opt into the
 * small edit affordances through callbacks, while the default stays read-only.
 * Zoom/pan: everything drawn lives in the single `wf-graph-content` group, positioned with an SVG
 * `transform` (CSP forbids inline styles). Ctrl/⌘+wheel (and trackpad pinch) zooms, plain wheel
 * pans only inside the workflow canvas (elsewhere the page scrolls), background drags pan, and the controls/keys (+ − 0) step, fit and reset the scale.
 */
export function WorkflowGraph({
  stages,
  verifyAfter,
  onInsertStage,
  onStageClick,
}: {
  stages: WfStage[];
  verifyAfter: string[];
  onInsertStage?: (index: number) => void;
  onStageClick?: (index: number) => void;
}) {
  const graph = deriveGraph(stages, verifyAfter);
  const mainKeys = stages.map((s) => s.key);
  const width = Math.max(mainKeys.length * (NODE_W + GAP_X), NODE_W);
  const hasVerify = graph.nodes.some((n) => n.key.startsWith("verify:"));
  const hasGate = stages.some((s) => s.verifyCmd);
  const rowsBottom = hasVerify ? VERIFY_ROW_Y + NODE_H + 16 : ROW_Y + NODE_H + 16;
  const legendY = rowsBottom + 14;
  const height = hasGate ? rowsBottom + LEGEND_H : rowsBottom;
  const contentW = fitContentWidth(width, hasGate ? legendWidth(LEGEND_TEXT) : 0);

  const frameRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  // Once the user zooms or pans, resizes stop re-fitting until the stage count changes or they press "fit".
  const fitGuardRef = useRef<FitGuard>({ touched: false, count: stages.length });
  const [viewport, setViewport] = useState<Viewport>({ scale: 1, tx: 0, ty: 0 });
  const [frame, setFrame] = useState<{ w: number; h: number } | null>(null);
  const [panning, setPanning] = useState(false);

  useIsoLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => setFrame((prev) => (prev && prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useIsoLayoutEffect(() => {
    if (!frame || frame.w <= 0 || frame.h <= 0 || !shouldAutoFit(fitGuardRef.current, stages.length)) return;
    setViewport(initialViewport({ w: contentW, h: height }, frame, 24, CONTROLS_RESERVE));
  }, [frame, contentW, height, stages.length]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (event: WheelEvent) => {
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? svg.clientHeight : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      const mode = wheelMode(event, svg.closest(".ronin-workflow-canvas") !== null);
      if (mode === "zoom") {
        event.preventDefault();
        const rect = svg.getBoundingClientRect();
        fitGuardRef.current.touched = true;
        setViewport((v) => zoomAt(v, Math.exp(-dy * 0.01), event.clientX - rect.left, event.clientY - rect.top));
      } else if (mode === "pan" && (dx !== 0 || dy !== 0)) {
        event.preventDefault();
        fitGuardRef.current.touched = true;
        setViewport((v) => panBy(v, -dx, -dy));
      }
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, []);

  const center = () => {
    const svg = svgRef.current;
    return svg ? { x: svg.clientWidth / 2, y: svg.clientHeight / 2 } : { x: 0, y: 0 };
  };
  const zoomBy = (factor: number) => {
    const c = center();
    fitGuardRef.current.touched = true;
    setViewport((v) => zoomAt(v, factor, c.x, c.y));
  };
  const actualSize = () => {
    const c = center();
    fitGuardRef.current.touched = true;
    setViewport((v) => zoomAt(v, 1 / v.scale, c.x, c.y));
  };
  const fit = () => {
    const svg = svgRef.current;
    if (!svg) return;
    fitGuardRef.current.touched = false;
    setViewport(fitViewport({ w: contentW, h: height }, { w: svg.clientWidth, h: svg.clientHeight }, 24, CONTROLS_RESERVE));
  };

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || !(event.target instanceof Element) || !isPanTarget(event.target)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    setPanning(true);
  };
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    dragRef.current = { id: drag.id, x: event.clientX, y: event.clientY };
    fitGuardRef.current.touched = true;
    setViewport((v) => panBy(v, dx, dy));
  };
  const endPan = (event: PointerEvent<SVGSVGElement>) => {
    if (dragRef.current?.id !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setPanning(false);
  };
  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoomBy(STEP);
    else if (event.key === "-" || event.key === "_") zoomBy(1 / STEP);
    else if (event.key === "0") actualSize();
    else return;
    event.preventDefault();
  };

  return (
    <div className="wf-graph-frame" ref={frameRef}>
      <svg
        ref={svgRef}
        className={`wf-graph${panning ? " panning" : ""}`}
        role="group"
        aria-label="grafo del workflow"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onKeyDown={onKeyDown}
      >
        <g className="wf-graph-content" transform={`translate(${viewport.tx} ${viewport.ty}) scale(${viewport.scale})`}>
          {graph.edges
            .filter((e) => e.kind === "sequence")
            .map((e, index) => {
              const x1 = index * (NODE_W + GAP_X) + NODE_W;
              const x2 = (index + 1) * (NODE_W + GAP_X);
              const y = ROW_Y + NODE_H / 2;
              return (
                <g key={`seq-${e.from}-${e.to}-${index}`}>
                  <line className="wf-graph-edge" x1={x1} y1={y} x2={x2} y2={y} markerEnd="url(#wf-arrow)" />
                  {onInsertStage && (
                    <g className="wf-graph-add" role="button" tabIndex={0} aria-label={`Insertar etapa después de ${e.from}`} transform={`translate(${(x1 + x2) / 2}, ${y})`} onClick={() => onInsertStage(index + 1)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onInsertStage(index + 1); } }}>
                      <circle r={11} />
                      <text textAnchor="middle" y={5}>＋</text>
                    </g>
                  )}
                </g>
              );
            })}
          {graph.edges
            .filter((e) => e.kind === "verify")
            .map((e) => {
              const verifyIndex = stages.findIndex((stage) => stage.key === e.from);
              const verifyX = Math.max(verifyIndex, 0) * (NODE_W + GAP_X);
              const x = verifyX + NODE_W / 2;
              return (
                <line
                  key={`verify-${e.from}-${e.to}`}
                  className="wf-graph-edge wf-graph-edge-verify"
                  x1={x}
                  y1={ROW_Y + NODE_H}
                  x2={x}
                  y2={VERIFY_ROW_Y}
                  markerEnd="url(#wf-arrow)"
                />
              );
            })}
          <defs>
            <marker id="wf-arrow" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
              <path d="M0,0 L8,4 L0,8 Z" className="wf-graph-arrowhead" />
            </marker>
          </defs>
          {graph.nodes
            .filter((n) => !n.key.startsWith("verify:"))
            .map((n, index) => {
              const stage = stages[index];
              const attempts = gateAttempts(stage);
              const attemptsText = `${attempts} ${attempts === 1 ? "intento" : "intentos"}`;
              const badge = n.gate ? { initial: "R", tone: "ronin" } : executorBadge(n);
              const sub = n.gate ? `Ronin · gate · ${attemptsText}` : executorText(n);
              return (
              <g key={`${n.key}-${index}`} data-stage-key={n.key} className={`wf-graph-node${n.gate ? " wf-graph-node-gate" : ""}${n.role === "impl" ? " wf-graph-node-impl" : ""}${onStageClick ? " wf-graph-node-interactive" : ""}`} transform={`translate(${index * (NODE_W + GAP_X)}, ${ROW_Y})`} role={onStageClick ? "button" : undefined} tabIndex={onStageClick ? 0 : undefined} onClick={onStageClick ? () => onStageClick(index) : undefined} onKeyDown={onStageClick ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onStageClick(index); } } : undefined}>
                <rect width={NODE_W} height={NODE_H} rx={8} />
                <text className="ron-exec-graph-title" x={14} y={25}>
                  {n.gate ? `◆ ${nodeLabel(n)}` : nodeLabel(n)}
                </text>
                <g transform="translate(14, 38)">
                  <rect className={`ron-exec-badge ron-exec-badge-${badge.tone}`} width={14} height={14} rx={3} />
                  <text className="ron-exec-badge-letter" x={7} y={10.5} textAnchor="middle">{badge.initial}</text>
                </g>
                <text className={`ron-exec-graph-text${n.executor || n.gate ? "" : " ron-exec-graph-text-inherit"}`} x={34} y={49} {...squeeze(sub)}>
                  {sub}
                </text>
                {n.gate && (
                  <title>{`Gate de Ronin. Bloquea el avance si falla.${stage?.summary ? ` ${stage.summary}.` : ""} Hasta ${attemptsText}; al agotarlos pide intervención humana.`}</title>
                )}
              </g>
              );
            })}
          {onInsertStage && (
            <g className="wf-graph-add wf-graph-add-final" role="button" tabIndex={0} aria-label="Agregar etapa al final" transform={`translate(${stages.length * (NODE_W + GAP_X) - GAP_X / 2}, ${ROW_Y + NODE_H / 2})`} onClick={() => onInsertStage(stages.length)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onInsertStage(stages.length); } }}>
              <circle r={11} />
              <text textAnchor="middle" y={5}>＋</text>
            </g>
          )}
          {graph.nodes
            .filter((n) => n.key.startsWith("verify:"))
            .map((n) => (
              <g key={n.key} data-stage-key={n.key} className="wf-graph-node wf-graph-node-verify" transform={`translate(${Math.max(stages.findIndex((stage) => n.key === `verify:${stage.key}`), 0) * (NODE_W + GAP_X)}, ${VERIFY_ROW_Y})`}>
                <rect width={NODE_W} height={NODE_H} rx={8} />
                <text className="ron-exec-graph-title" x={14} y={25}>
                  {nodeLabel(n)}
                </text>
                <g transform="translate(14, 38)">
                  <rect className={`ron-exec-badge ron-exec-badge-${executorBadge(n).tone}`} width={14} height={14} rx={3} />
                  <text className="ron-exec-badge-letter" x={7} y={10.5} textAnchor="middle">{executorBadge(n).initial}</text>
                </g>
                <text className="ron-exec-graph-text ron-exec-graph-text-inherit" x={34} y={49}>{executorText(n)}</text>
              </g>
            ))}
          {hasGate && (
            <text className="wf-graph-legend" x={0} y={legendY}>{LEGEND_TEXT}</text>
          )}
        </g>
      </svg>
      <div className="wf-zoom-controls" role="toolbar" aria-label="Zoom de la gráfica">
        <button type="button" aria-label="Alejar" title="Alejar (−)" onClick={() => zoomBy(1 / STEP)}>−</button>
        <span className="wf-zoom-readout">{Math.round(viewport.scale * 100) + " %"}</span>
        <button type="button" aria-label="Acercar" title="Acercar (+)" onClick={() => zoomBy(STEP)}>+</button>
        <button type="button" aria-label="Ajustar a la vista" title="Ajustar a la vista" onClick={fit}>⤢</button>
        <button type="button" aria-label="Tamaño real" title="Tamaño real (0)" onClick={actualSize}>1:1</button>
      </div>
    </div>
  );
}
