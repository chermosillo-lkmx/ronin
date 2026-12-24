import type { PerfEvent } from "../perf/journal.js";
import { OVERRIDE_REASON } from "../verify-driver.js";
import type { RunEvent, RunGateEvent, StageMeta } from "./model.js";

/**
 * Eventos reales del diario de noviembre (`cycle-metrics-2026-11.jsonl`), copiados tal cual
 * (sin los `sample`), y las etapas actuales del workflow PW (`wf-4d921eb70014423a87`) sin sus
 * comandos. Base de los tests del modelo de corrida y del reporte.
 */
export const PW_WORKFLOW_ID = "wf-4d921eb70014423a87";

/** Etapas actuales del workflow PW: key/label/executor de `workflows.json`; `gate` = la etapa tiene comando de verificación. */
export const PW_STAGES: StageMeta[] = [
  {"key": "planning", "label": "Plan", "executor": "claude", "gate": false},
  {"key": "implementing", "label": "Impl", "executor": "codex", "gate": false},
  {"key": "tests", "label": "Pruebas", "gate": false},
  {"key": "wcag", "label": "WCAG 2.2 AA", "gate": true, "maxRetries": 2},
  {"key": "security", "label": "Gate de seguridad", "gate": true, "maxRetries": 2},
  {"key": "race", "label": "Gate de concurrencia", "gate": true, "maxRetries": 2},
  {"key": "deps", "label": "Auditoría de dependencias", "gate": true, "maxRetries": 2},
  {"key": "claude-security", "label": "Claude Security (plugin)", "gate": true, "maxRetries": 2},
  {"key": "pre-merge", "label": "Gate pre-merge", "gate": true, "maxRetries": 3},
  {"key": "pr", "label": "PR y merge", "executor": "claude", "gate": false},
  {"key": "browser", "label": "Pruebas en navegador (replay)", "executor": "claude", "gate": false},
  {"key": "done", "label": "Evidencia", "executor": "claude", "gate": false},
];

/** `cowork-pw-wizard-actions`: cerrado tras `done`, sin entrega registrada. */
export const WIZARD_ACTIONS: PerfEvent[] = [
  {"type":"launch","session":"cowork-pw-wizard-actions","repo":"procedureworks","workflowId":"wf-4d921eb70014423a87","workflowName":"pw-claude-plan-codex-impl","createdAt":1795721214476,"t":1795721253975},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"planning","at":1795721220936,"t":1795721253976},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"implementing","at":1795721628354,"t":1795721673970},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"tests","at":1795724679927,"t":1795724734126},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"wcag","at":1795725259823,"t":1795725274140},
  {"type":"gate","session":"cowork-pw-wizard-actions","stage":"wcag","status":"pending","attempts":1,"ran":true,"startedAt":1795725278739,"endedAt":1795725385677,"armedAt":1795725259823,"t":1795725385689},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"wcag","at":1795729558423,"t":1795729594302},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"pre-merge","at":1795729913902,"t":1795729954356},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"pr","at":1795730004964,"t":1795730014361},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"browser","at":1795730068660,"t":1795730074364},
  {"type":"stage","session":"cowork-pw-wizard-actions","stage":"done","at":1795730896021,"t":1795730914414},
  {"type":"gate","session":"cowork-pw-wizard-actions","stage":"wcag","status":"passed","attempts":1,"ran":true,"startedAt":1795731459226,"endedAt":1795731460665,"armedAt":1795729558423,"t":1795731460666},
  {"type":"gate","session":"cowork-pw-wizard-actions","stage":"pre-merge","status":"passed","attempts":0,"ran":true,"startedAt":1795731480610,"endedAt":1795731483556,"armedAt":1795729913902,"t":1795731483607},
  {"type":"close","session":"cowork-pw-wizard-actions","at":1795734154494,"t":1795734154535},
];

/** `cowork-pw-sec-g01-g02`: el gate de seguridad agotó sus reintentos; sesión sin cerrar. */
export const SEC_G01_G02: PerfEvent[] = [
  {"type":"launch","session":"cowork-pw-sec-g01-g02","repo":"procedureworks","workflowId":"wf-4d921eb70014423a87","workflowName":"pw-claude-plan-codex-impl","createdAt":1796072703497,"t":1796072729605},
  {"type":"stage","session":"cowork-pw-sec-g01-g02","stage":"planning","at":1796072708553,"t":1796072729606},
  {"type":"stage","session":"cowork-pw-sec-g01-g02","stage":"implementing","at":1796072830292,"t":1796072849606},
  {"type":"stage","session":"cowork-pw-sec-g01-g02","stage":"tests","at":1796073602413,"t":1796073629697},
  {"type":"stage","session":"cowork-pw-sec-g01-g02","stage":"wcag","at":1796077607335,"t":1796077649849},
  {"type":"gate","session":"cowork-pw-sec-g01-g02","stage":"wcag","status":"passed","attempts":0,"ran":true,"startedAt":1796077690895,"endedAt":1796077797395,"armedAt":1796077607335,"t":1796077797397},
  {"type":"stage","session":"cowork-pw-sec-g01-g02","stage":"security","at":1796082646981,"t":1796082690058},
  {"type":"gate","session":"cowork-pw-sec-g01-g02","stage":"security","status":"pending","attempts":1,"ran":true,"startedAt":1796082671373,"endedAt":1796082744615,"armedAt":1796082646981,"t":1796082744616},
  {"type":"gate","session":"cowork-pw-sec-g01-g02","stage":"security","status":"failed","attempts":2,"ran":true,"startedAt":1796087431685,"endedAt":1796087506755,"armedAt":1796082646981,"t":1796087506756},
];

/** `cowork-pw-view-header`: llegó a `done`; el recorder re-emitió sus `stage` (mismo `at`) dos veces. */
export const VIEW_HEADER: PerfEvent[] = [
  {"type":"launch","session":"cowork-pw-view-header","repo":"procedureworks","workflowId":"wf-4d921eb70014423a87","workflowName":"pw-claude-plan-codex-impl","createdAt":1795736337965,"t":1795736374616},
  {"type":"stage","session":"cowork-pw-view-header","stage":"planning","at":1795736345261,"t":1795736374617},
  {"type":"stage","session":"cowork-pw-view-header","stage":"implementing","at":1795736627013,"t":1795736674626},
  {"type":"stage","session":"cowork-pw-view-header","stage":"tests","at":1795741611997,"t":1795741654726},
  {"type":"stage","session":"cowork-pw-view-header","stage":"wcag","at":1795748181586,"t":1795748194937},
  {"type":"gate","session":"cowork-pw-view-header","stage":"wcag","status":"passed","attempts":0,"ran":true,"startedAt":1795748200456,"endedAt":1795748264625,"armedAt":1795748181586,"t":1795748264627},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pre-merge","at":1795788902076,"t":1795788935974},
  {"type":"gate","session":"cowork-pw-view-header","stage":"pre-merge","status":"passed","attempts":0,"ran":true,"startedAt":1795788926114,"endedAt":1795788975664,"armedAt":1795788902076,"t":1795788975774},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pr","at":1795788981649,"t":1795788995977},
  {"type":"stage","session":"cowork-pw-view-header","stage":"browser","at":1795789033188,"t":1795789055999},
  {"type":"gate","session":"cowork-pw-view-header","stage":"pre-merge","status":"passed","attempts":0,"ran":true,"startedAt":1795789625267,"endedAt":1795789647646,"armedAt":1795789596720,"t":1795789647711},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pre-merge","at":1795789596720,"t":1795789655998},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pr","at":1795789650545,"t":1795789655998},
  {"type":"stage","session":"cowork-pw-view-header","stage":"browser","at":1795789680210,"t":1795789716000},
  {"type":"stage","session":"cowork-pw-view-header","stage":"done","at":1795789680210,"t":1795789716002},
  {"type":"close","session":"cowork-pw-view-header","at":1795794576109,"t":1795794576132},
  {"type":"stage","session":"cowork-pw-view-header","stage":"planning","at":1795736345261,"t":1796052093968},
  {"type":"stage","session":"cowork-pw-view-header","stage":"implementing","at":1795736627013,"t":1796052093968},
  {"type":"stage","session":"cowork-pw-view-header","stage":"tests","at":1795741611997,"t":1796052093969},
  {"type":"stage","session":"cowork-pw-view-header","stage":"wcag","at":1795748181586,"t":1796052093969},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pre-merge","at":1795789596720,"t":1796052093969},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pr","at":1795789650545,"t":1796052093969},
  {"type":"stage","session":"cowork-pw-view-header","stage":"browser","at":1795789680210,"t":1796052093969},
  {"type":"stage","session":"cowork-pw-view-header","stage":"done","at":1795789680210,"t":1796052093970},
  {"type":"stage","session":"cowork-pw-view-header","stage":"planning","at":1795736345261,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"implementing","at":1795736627013,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"tests","at":1795741611997,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"wcag","at":1795748181586,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pre-merge","at":1795789596720,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"pr","at":1795789650545,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"browser","at":1795789680210,"t":1796063249531},
  {"type":"stage","session":"cowork-pw-view-header","stage":"done","at":1795789680210,"t":1796063249531},
];

export const REAL_EVENTS: PerfEvent[] = [...WIZARD_ACTIONS, ...SEC_G01_G02, ...VIEW_HEADER];

// --- Corridas sintéticas: casos que el diario de noviembre no tiene. ---

const SYN_T0 = Date.UTC(2026, 11, 1, 15, 0);
const MIN = 60_000;
const SYN_STAGES: StageMeta[] = [
  { key: "planning", label: "Plan", executor: "claude", gate: false },
  { key: "security", label: "Gate de seguridad", gate: true, maxRetries: 2 },
  { key: "pre-merge", label: "Gate pre-merge", gate: true, maxRetries: 3 },
  { key: "pr", label: "PR y merge", executor: "claude", gate: false },
  { key: "done", label: "Evidencia", executor: "claude", gate: false },
];
export const SYN_PR = "https://github.com/chermosillo-lkmx/app/pull/200";

function synLaunch(session: string, withStages = true): RunEvent {
  return {
    t: SYN_T0, type: "launch", session, repo: "procedureworks", workflowId: "wf-sintetico", workflowName: "sintético",
    createdAt: SYN_T0, ticket: "PW-1", ...(withStages ? { stages: SYN_STAGES } : {}),
  };
}
const stage = (session: string, key: string, min: number): RunEvent => ({ t: SYN_T0 + min * MIN, type: "stage", session, stage: key, at: SYN_T0 + min * MIN });
const gate = (session: string, key: string, min: number, extra: Partial<RunGateEvent> & Pick<RunGateEvent, "status" | "attempts">): RunEvent => ({
  t: SYN_T0 + min * MIN, type: "gate", session, stage: key, ran: true, startedAt: SYN_T0 + (min - 2) * MIN, endedAt: SYN_T0 + min * MIN, armedAt: SYN_T0 + (min - 3) * MIN, ...extra,
});
const delivery = (session: string, min: number): RunEvent => ({ t: SYN_T0 + min * MIN, type: "delivery", session, prs: [SYN_PR], summary: "Listo", at: SYN_T0 + min * MIN });

/** Gate de seguridad agotado (2 de 2), aprobado después con override manual, y entregado con PR. */
export const SYN_OVERRIDE: RunEvent[] = [
  synLaunch("syn-override"),
  stage("syn-override", "planning", 1),
  stage("syn-override", "security", 10),
  gate("syn-override", "security", 15, { status: "pending", attempts: 1 }),
  gate("syn-override", "security", 25, { status: "failed", attempts: 2 }),
  gate("syn-override", "security", 40, { status: "passed", attempts: 2, ran: false, reason: OVERRIDE_REASON, override: { by: "cesar", at: SYN_T0 + 40 * MIN } }),
  stage("syn-override", "pre-merge", 45),
  gate("syn-override", "pre-merge", 50, { status: "passed", attempts: 0 }),
  stage("syn-override", "pr", 55),
  stage("syn-override", "done", 60),
  delivery("syn-override", 61),
];

/** Gate de merge que falla una vez (1 de 3) y luego pasa: es un reintento, no una intervención. */
export const SYN_MERGE_RETRY: RunEvent[] = [
  synLaunch("syn-merge"),
  stage("syn-merge", "planning", 1),
  stage("syn-merge", "pre-merge", 10),
  gate("syn-merge", "pre-merge", 15, { status: "failed", attempts: 1 }),
  stage("syn-merge", "pre-merge", 20),
  gate("syn-merge", "pre-merge", 25, { status: "passed", attempts: 1 }),
  stage("syn-merge", "pr", 30),
  stage("syn-merge", "done", 35),
  delivery("syn-merge", 36),
];

/** Sesión abierta a medio camino: sin `close`, sin `done`, sin bloqueo. */
export const SYN_OPEN: RunEvent[] = [
  synLaunch("syn-open", false),
  stage("syn-open", "planning", 1),
  stage("syn-open", "security", 10),
  gate("syn-open", "security", 15, { status: "pending", attempts: 1 }),
];

/** La misma sesión, cerrada antes de terminar. */
export const SYN_CLOSED: RunEvent[] = [
  ...SYN_OPEN.map((e) => ({ ...e, session: "syn-closed" }) as RunEvent),
  { t: SYN_T0 + 20 * MIN, type: "close", session: "syn-closed", at: SYN_T0 + 20 * MIN },
];

/** SYN_MERGE_RETRY con otro desenlace del gate pre-merge (mismos lanzamiento, etapas y entrega). */
export function synMergeWith(gates: Array<Partial<RunGateEvent> & Pick<RunGateEvent, "status" | "attempts"> & { min: number }>): RunEvent[] {
  return [
    ...SYN_MERGE_RETRY.filter((e) => e.type !== "gate"),
    ...gates.map(({ min, ...extra }) => gate("syn-merge", "pre-merge", min, extra)),
  ];
}
