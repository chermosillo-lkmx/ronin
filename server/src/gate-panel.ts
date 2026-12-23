import { recordEvent, type HistoryEvent } from "./history.js";
import { type VerifyState } from "./stages.js";
import {
  avisarAlWorker,
  CANCELLED_REASON,
  isHeavyStage,
  OVERRIDE_REASON,
  verdictMessage,
  type DriverDeps,
  type GateRun,
  type GateSlots,
  type GateStage,
} from "./verify-driver.js";

export interface GateRunView {
  session: string;
  stage: string;
  lane: "heavy" | "light";
  cmd: string;
  startedAt: number;
  elapsedMs: number;
  attempt: number;
  maxRetries: number;
  mergeGate: boolean;
}

export interface GateQueueView {
  session: string;
  stage: string;
  lane: "heavy" | "light";
  cmd: string;
  queuedAt: number;
  mergeGate: boolean;
}

export interface GatesSnapshot {
  running: GateRunView[];
  queue: GateQueueView[];
  slots: {
    heavy: { max: number; used: number; free: number };
    light: { max: number; used: number; free: number };
  };
}

type HistoryInput = Omit<HistoryEvent, "ts">;

export interface GatePanelDeps extends DriverDeps {
  recordEvent?(event: HistoryInput): void;
  killProcessGroup?(pid: number): void;
}

export class GatePanelError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GatePanelError";
  }
}

export interface GatePanel {
  snapshot(now?: number): GatesSnapshot;
  cancel(session: string, stage: string, by: string): Promise<void>;
  pass(session: string, stage: string, by: string): Promise<void>;
}

interface GateContext {
  stage: GateStage;
  stages: GateStage[];
  cycle: string;
  repo: string;
  worktree: string;
  next: string | null;
}

const activeKey = (session: string, stage: string): string => `${session}:${stage}`;

function claimAction(slots: GateSlots, key: string): () => void {
  const actions = slots.actions ??= new Set();
  if (actions.has(key)) {
    throw new GatePanelError(409, "GATE_ACTION_IN_PROGRESS", "El gate ya está procesando otra acción");
  }
  actions.add(key);
  return () => { actions.delete(key); };
}

function sessionFromKey(key: string): string {
  const separator = key.lastIndexOf(":");
  return separator < 0 ? key : key.slice(0, separator);
}

function gateContext(deps: GatePanelDeps, session: string, stageKey: string): GateContext {
  const launch = deps.launchOf(session);
  if (!launch || launch.mode !== "workflow" || !launch.worktree) {
    throw new GatePanelError(404, "GATE_NOT_FOUND", "La sesión no tiene un gate gestionado");
  }
  const stages = deps.flowFor(session, launch.repo);
  const index = stages.findIndex((stage) => stage.key === stageKey && !!stage.verifyCmd?.trim());
  if (index < 0) throw new GatePanelError(404, "GATE_NOT_FOUND", "La etapa no tiene gate");
  return {
    stage: stages[index]!,
    stages,
    cycle: deps.cycleFor(session),
    repo: launch.repo,
    worktree: launch.worktree,
    next: stages[index + 1]?.key ?? null,
  };
}

function recordAction(
  deps: GatePanelDeps,
  type: "gate-cancel" | "gate-pass",
  session: string,
  stage: string,
  repo: string,
  by: string,
  reason: string,
): void {
  const recorder = deps.recordEvent ?? recordEvent;
  recorder({ type, key: session, title: stage, repo, source: "session", text: `${by}: ${reason}` });
}

function stopRun(deps: GatePanelDeps, run: GateRun, stop: "cancel" | "override", requirePid: boolean): void {
  if (run.stop) throw new GatePanelError(409, "GATE_ACTION_IN_PROGRESS", "El gate ya está procesando otra acción");
  if (run.pid === undefined) {
    if (requirePid) throw new GatePanelError(409, "GATE_NOT_STARTED", "La corrida todavía no tiene pid");
    run.stop = stop;
    return;
  }
  const terminate = run.terminate ?? (deps.killProcessGroup ? () => deps.killProcessGroup!(run.pid!) : undefined);
  if (!terminate) throw new GatePanelError(409, "GATE_NOT_STARTED", "La corrida no tiene una terminación registrada");
  run.stop = stop;
  terminate();
}

export function gatesSnapshot(deps: GatePanelDeps, slots: GateSlots, now = Date.now()): GatesSnapshot {
  const running = [...(slots.runs?.values() ?? [])].filter((run) => !run.stop && !slots.actions?.has(activeKey(run.session, run.stageKey))).map((run): GateRunView => ({
    session: run.session,
    stage: run.stageKey,
    lane: run.lane,
    cmd: run.cmd,
    startedAt: run.startedAt,
    elapsedMs: Math.max(0, now - run.startedAt),
    attempt: run.attempts + 1,
    maxRetries: run.maxRetries,
    mergeGate: run.mergeGate,
  }));

  const queue: GateQueueView[] = [];
  for (const [key, marked] of slots.marked ?? []) {
    if (slots.actions?.has(key)) continue;
    const state = deps.readState(marked.cycle, marked.stageKey);
    if (state?.queued !== true) continue;
    const session = sessionFromKey(key);
    const launch = deps.launchOf(session);
    if (!launch || launch.mode !== "workflow") continue;
    const stage = deps.flowFor(session, launch.repo).find((item) => item.key === marked.stageKey);
    const cmd = stage?.verifyCmd?.trim();
    if (!stage || !cmd) continue;
    queue.push({
      session,
      stage: marked.stageKey,
      lane: isHeavyStage(stage) ? "heavy" : "light",
      cmd,
      queuedAt: state.queuedAt ?? 0,
      mergeGate: stage.mergeGate === true,
    });
  }
  queue.sort((a, b) => a.queuedAt - b.queuedAt);

  const lanes = [...(slots.lane?.values() ?? [])];
  const heavyUsed = lanes.filter((lane) => lane === "heavy").length;
  const lightUsed = lanes.filter((lane) => lane === "light").length;
  const heavyMax = slots.max;
  const lightMax = slots.maxLight ?? 0;
  return {
    running,
    queue,
    slots: {
      heavy: { max: heavyMax, used: heavyUsed, free: Math.max(0, heavyMax - heavyUsed) },
      light: { max: lightMax, used: lightUsed, free: Math.max(0, lightMax - lightUsed) },
    },
  };
}

export async function cancelGate(
  deps: GatePanelDeps,
  slots: GateSlots,
  session: string,
  stageKey: string,
  by: string,
  now = deps.now?.() ?? Date.now(),
): Promise<void> {
  const context = gateContext(deps, session, stageKey);
  const key = activeKey(session, stageKey);
  const release = claimAction(slots, key);
  try {
    const run = slots.runs?.get(key);
    if (run) {
      stopRun(deps, run, "cancel", true);
      recordAction(deps, "gate-cancel", session, stageKey, context.repo, by, CANCELLED_REASON);
      return;
    }

    const state = deps.readState(context.cycle, stageKey);
    if (!slots.marked?.has(key) || state?.queued !== true) {
      throw new GatePanelError(409, "GATE_NOT_ACTIVE", "El gate no está corriendo ni en cola");
    }
    slots.marked.delete(key);
    const cancelled: VerifyState = context.stage.mergeGate === true
      ? { attempts: state.attempts, status: "failed", reason: CANCELLED_REASON, at: now }
      : { attempts: state.attempts, status: "pending", reason: CANCELLED_REASON };
    deps.writeState(context.cycle, stageKey, cancelled);
    if (context.stage.mergeGate === true) {
      avisarAlWorker(
        deps,
        slots,
        session,
        context.cycle,
        stageKey,
        cancelled,
        verdictMessage(stageKey, cancelled, context.cycle, context.next, context.worktree, context.stage.maxRetries),
      );
    }
    recordAction(deps, "gate-cancel", session, stageKey, context.repo, by, CANCELLED_REASON);
  } finally {
    release();
  }
}

export async function passGate(
  deps: GatePanelDeps,
  slots: GateSlots,
  session: string,
  stageKey: string,
  by: string,
  now = deps.now?.() ?? Date.now(),
): Promise<void> {
  const context = gateContext(deps, session, stageKey);
  const reached = deps.detect(context.cycle, context.stages.map((stage) => stage.key));
  const reachedIndex = context.stages.findIndex((stage) => stage.key === reached);
  const stageIndex = context.stages.findIndex((stage) => stage.key === stageKey);
  if (reachedIndex < stageIndex) throw new GatePanelError(404, "GATE_NOT_FOUND", "La etapa todavía no fue alcanzada");

  const previous = deps.readState(context.cycle, stageKey);
  if (previous?.status === "passed") {
    throw new GatePanelError(409, "GATE_ALREADY_PASSED", "El gate ya está aprobado");
  }
  const key = activeKey(session, stageKey);
  const release = claimAction(slots, key);
  try {
    let shas: Record<string, string> | undefined;
    if (context.stage.mergeGate === true) {
      const heads = await deps.heads(context.worktree);
      if (!heads || heads.length === 0) {
        throw new GatePanelError(409, "GATE_HEADS_UNREADABLE", "No se pudieron leer los HEADs del worktree");
      }
      if (heads.some((head) => head.dirty)) {
        throw new GatePanelError(409, "GATE_DIRTY_TREE", "El worktree tiene cambios sin commitear");
      }
      shas = Object.fromEntries(heads.map((head) => [head.repo, head.sha]));
    }

    const run = slots.runs?.get(key);
    if (run) stopRun(deps, run, "override", false);
    slots.marked?.delete(key);

    const passed: VerifyState = {
      attempts: previous?.attempts ?? run?.attempts ?? 0,
      status: "passed",
      reason: OVERRIDE_REASON,
      at: now,
      override: { by, at: now },
      ...(shas ? { shas } : {}),
    };
    deps.writeState(context.cycle, stageKey, passed);
    try {
      // `endedAt` = `override.at` (mismo `now`): el reporte ordena los intentos por `endedAt`.
      deps.onGateOutcome?.({ session, stage: stageKey, status: "passed", attempts: passed.attempts, ran: false, endedAt: now, reason: OVERRIDE_REASON, override: { by, at: now } });
    } catch {
      /* best-effort: las métricas nunca cambian un override */
    }
    if (context.stage.mergeGate === true) {
      avisarAlWorker(
        deps,
        slots,
        session,
        context.cycle,
        stageKey,
        passed,
        verdictMessage(stageKey, passed, context.cycle, context.next, context.worktree, context.stage.maxRetries),
      );
    }
    recordAction(deps, "gate-pass", session, stageKey, context.repo, by, OVERRIDE_REASON);
  } finally {
    release();
  }
}

export function createGatePanel(deps: GatePanelDeps, slots: GateSlots): GatePanel {
  return {
    snapshot: (now) => gatesSnapshot(deps, slots, now),
    cancel: (session, stage, by) => cancelGate(deps, slots, session, stage, by),
    pass: (session, stage, by) => passGate(deps, slots, session, stage, by),
  };
}
