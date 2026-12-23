import { readdirSync } from "node:fs";
import type { StageMeta } from "../runs/model.js";
import { readLaunchRecord, readTmuxInventory } from "../sessions.js";
import { cycleDirForSession, readFlow, readVerifyState, sentinelMtime } from "../stages.js";
import { DEFAULT_GATE_RETRIES } from "../verify-driver.js";
import type { WfStage } from "../workflow.js";
import { buildReport, reportFrom, type Bucket, type PerfReport } from "./aggregate.js";
import { extractDelivery, readDeliveryFiles } from "../runs/delivery.js";
import { createJournal, type PerfJournal } from "./journal.js";
import { createPerfRecorder, type PerfRecorder } from "./recorder.js";
import { sampleMachine } from "./sampler.js";

const CYCLE_PREFIX = "cowork-cycle-";

/** Sesiones con carpeta de ciclo en /tmp (nombres que `cycleDirForSession` acepta). */
export function listCycleSessions(dir = "/tmp"): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(CYCLE_PREFIX)).map((n) => n.slice(CYCLE_PREFIX.length));
  } catch {
    return [];
  }
  return names.filter((n) => {
    try {
      cycleDirForSession(n);
      return true;
    } catch {
      return false;
    }
  });
}

/** Foto de las etapas de un flow para el diario: gate = tiene `verifyCmd`; reintentos por defecto si hay gate. */
export function stageSnapshotOf(stages: WfStage[]): StageMeta[] {
  return stages.map((st) => {
    const gate = !!st.verifyCmd;
    // `summary` lo agrega la Tarea 5 a WfStage; se lee defensivamente.
    const summary = (st as { summary?: unknown }).summary;
    const maxRetries = st.maxRetries ?? (gate ? DEFAULT_GATE_RETRIES : undefined);
    return {
      key: st.key,
      label: st.label,
      gate,
      ...(typeof summary === "string" && summary ? { summary } : {}),
      ...(st.executor ? { executor: st.executor } : {}),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
    };
  });
}

let journal: PerfJournal | null = null;
let recorder: PerfRecorder | null = null;
export const getJournal = (): PerfJournal => (journal ??= createJournal());

/** El registrador real (singleton): lo comparten el bucle de muestreo y los ganchos del driver. */
export function getPerfRecorder(): PerfRecorder {
  return (recorder ??= createPerfRecorder({
    journal: getJournal(),
    listCycleSessions: () => listCycleSessions(),
    readLaunch: (s) => readLaunchRecord(s) as ReturnType<Parameters<typeof createPerfRecorder>[0]["readLaunch"]>,
    stageKeys: (s) => readFlow(cycleDirForSession(s))?.stages.map((st) => st.key) ?? [],
    stageSnapshot: (s) => stageSnapshotOf(readFlow(cycleDirForSession(s))?.stages ?? []),
    sentinelAt: (s, k) => sentinelMtime(cycleDirForSession(s), k),
    verifyState: (s, k) => readVerifyState(cycleDirForSession(s), k),
    liveSessions: async () => {
      const inv = await readTmuxInventory();
      if (inv.diagnostic) return null;
      return new Set(inv.sessions.filter((x) => x.kind === "managed").map((x) => x.name));
    },
    deliveryFor: (s) => {
      const worktree = (readLaunchRecord(s) as { worktree?: unknown } | null)?.worktree;
      const texts = readDeliveryFiles(typeof worktree === "string" ? worktree : null, cycleDirForSession(s));
      return extractDelivery(texts, Date.now());
    },
    sample: sampleMachine,
  }));
}

/** Arranca el muestreo (un tick a la vez; el primero enseguida para volcar los ciclos que ya hay). */
export function startPerfRecorder(intervalMs = 60_000): () => void {
  const rec = getPerfRecorder();
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    rec.tick().catch((e) => console.error("[claude-cowork] perf", e)).finally(() => (running = false));
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function perfReport(bucket: Bucket, now = Date.now()): PerfReport {
  return buildReport(getJournal().read(reportFrom(now, bucket)), bucket, now);
}
