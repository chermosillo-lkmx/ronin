import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRun, listRuns, OUTCOME_LABEL, type Delivery, type RunDetail, type RunEvent, type RunStage, type StageMeta } from "./model.js";
import {
  PW_STAGES, PW_WORKFLOW_ID, REAL_EVENTS, synMergeWith, SEC_G01_G02, SYN_CLOSED, SYN_MERGE_RETRY, SYN_OPEN, SYN_OVERRIDE, SYN_PR, VIEW_HEADER, WIZARD_ACTIONS,
} from "./fixtures.js";
import { CANCELLED_REASON, CHANGED_REASON, DIRTY_REASON, PROVISION_FAILED_REASON, TIMEOUT_REASON, UNREADABLE_HEADS_REASON } from "../verify-driver.js";

function run(events: RunEvent[], session: string, current?: StageMeta[] | null, extra?: Delivery | null): RunDetail {
  const r = buildRun(events, session, current, extra);
  assert.ok(r, `corrida ${session} no encontrada`);
  return r;
}
function stage(r: RunDetail, key: string): RunStage {
  const s = r.stages.find((x) => x.key === key);
  assert.ok(s, `etapa ${key} ausente`);
  return s;
}
const results = (s: RunStage) => s.attempts.map((a) => a.result);

test("wizard-actions: sin foto usa sólo las etapas que aparecen en el diario, en el orden actual", () => {
  const r = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES);
  const keys = r.stages.map((s) => s.key);
  for (const k of ["security", "race", "deps"]) assert.ok(!keys.includes(k), `${k} no existía en esa corrida`);
  assert.deepEqual(keys, ["planning", "implementing", "tests", "wcag", "pre-merge", "pr", "browser", "done"]);
  assert.equal(r.legacyStages, true);
  assert.equal(stage(r, "wcag").label, "WCAG 2.2 AA");
});

test("wizard-actions: pending con intentos es un fallo; luego pasa", () => {
  const r = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES);
  assert.deepEqual(results(stage(r, "wcag")), ["fail", "pass"]);
  assert.equal(stage(r, "wcag").state, "passed");
  assert.equal(stage(r, "planning").state, "reached");
});

test("wizard-actions: llegó a done sin entrega registrada → done-no-pr", () => {
  const r = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES);
  assert.equal(r.outcome, "done-no-pr");
  assert.equal(r.closed, true);
  assert.equal(r.delivery, undefined);
  assert.equal(r.workflowId, PW_WORKFLOW_ID);
  assert.equal(r.repo, "procedureworks");
});

test("sec-g01-g02: gate de seguridad agotado → bloqueado aunque la sesión siga abierta", () => {
  const r = run(SEC_G01_G02, "cowork-pw-sec-g01-g02", PW_STAGES);
  assert.equal(r.outcome, "blocked");
  assert.equal(r.blockedAt, "security");
  assert.equal(r.blockedLabel, "Gate de seguridad");
  assert.equal(r.closed, false);
  const sec = stage(r, "security");
  assert.equal(sec.state, "blocked");
  assert.deepEqual(results(sec), ["fail", "fail"]);
  assert.equal(stage(r, "pr").state, "not-reached");
  assert.equal(stage(r, "wcag").state, "passed");
});

test("view-header: entrega externa con PR → delivered; stage duplicados cuentan una vez", () => {
  const extra = { prs: ["https://github.com/chermosillo-lkmx/app/pull/113"], at: 1 };
  const r = run(VIEW_HEADER, "cowork-pw-view-header", PW_STAGES, extra);
  assert.equal(r.outcome, "delivered");
  assert.deepEqual(r.delivery, extra);
  const planning = stage(r, "planning");
  assert.equal(planning.firstAt, 1795736345261);
  assert.equal(planning.lastAt, 1795736345261);
  assert.equal(new Set(r.stages.map((s) => s.key)).size, r.stages.length);
  // Dos pases del gate de merge (dos visitas reales), no los duplicados del recorder.
  assert.deepEqual(results(stage(r, "pre-merge")), ["pass", "pass"]);
  assert.equal(stage(r, "pre-merge").firstAt, 1795788902076);
});

test("view-header: sin entrega registrada → done-no-pr; una entrega del diario gana a la externa", () => {
  assert.equal(run(VIEW_HEADER, "cowork-pw-view-header", PW_STAGES).outcome, "done-no-pr");
  const conDelivery: RunEvent[] = [
    ...VIEW_HEADER,
    { t: 2, type: "delivery", session: "cowork-pw-view-header", prs: ["a"], at: 10 },
    { t: 3, type: "delivery", session: "cowork-pw-view-header", prs: ["b"], summary: "final", at: 20 },
  ];
  const r = run(conDelivery, "cowork-pw-view-header", PW_STAGES, { prs: ["externa"], at: 1 });
  assert.deepEqual(r.delivery, { prs: ["b"], summary: "final", at: 20 });
  const sinPr: RunEvent[] = [...VIEW_HEADER, { t: 2, type: "delivery", session: "cowork-pw-view-header", prs: [], at: 10 }];
  assert.equal(run(sinPr, "cowork-pw-view-header", PW_STAGES).outcome, "done-no-pr");
});

test("override: bloqueo aprobado a mano y entregado → delivered-intervention", () => {
  const r = run(SYN_OVERRIDE, "syn-override");
  assert.equal(r.outcome, "delivered-intervention");
  assert.equal(r.legacyStages, false);
  assert.equal(r.ticket, "PW-1");
  const sec = stage(r, "security");
  assert.deepEqual(results(sec), ["fail", "fail", "override"]);
  const last = sec.attempts.at(-1)!;
  assert.equal(last.result, "override");
  assert.equal(last.by, "cesar");
  assert.equal(sec.state, "passed");
  assert.deepEqual(r.delivery?.prs, [SYN_PR]);
});

test("override sin bloqueo previo también es intervención; un bloqueo que luego pasó también", () => {
  const soloOverride = SYN_OVERRIDE.filter((e) => !(e.type === "gate" && e.stage === "security" && e.status !== "passed"));
  assert.equal(run(soloOverride, "syn-override").outcome, "delivered-intervention");
  const pasoTrasBloqueo = SYN_OVERRIDE.map((e) =>
    e.type === "gate" && e.status === "passed" && e.stage === "security" ? { ...e, ran: true, reason: undefined, override: undefined } : e,
  );
  const r = run(pasoTrasBloqueo, "syn-override");
  assert.deepEqual(results(stage(r, "security")), ["fail", "fail", "pass"]);
  assert.equal(r.outcome, "delivered-intervention");
});

test("gate de merge con reintentos sobrantes: falla 1 de 3 y pasa → delivered", () => {
  const r = run(SYN_MERGE_RETRY, "syn-merge");
  assert.equal(r.outcome, "delivered");
  assert.deepEqual(results(stage(r, "pre-merge")), ["fail", "pass"]);
  assert.equal(stage(r, "pre-merge").maxRetries, 3);
  assert.equal(stage(r, "security").state, "not-reached");
});

test("causas técnicas, caché y sin-gate no son fallos de calidad", () => {
  const base = (extra: Partial<Extract<RunEvent, { type: "gate" }>>): RunEvent[] => [
    ...SYN_MERGE_RETRY.filter((e) => e.type !== "gate"),
    { t: 1, type: "gate", session: "syn-merge", stage: "pre-merge", status: "failed", attempts: 0, ran: true, endedAt: Date.UTC(2026, 11, 1, 15, 20), ...extra },
  ];
  const one = (extra: Partial<Extract<RunEvent, { type: "gate" }>>) => stage(run(base(extra), "syn-merge"), "pre-merge").attempts;
  for (const reason of [TIMEOUT_REASON, CANCELLED_REASON, CHANGED_REASON, DIRTY_REASON, UNREADABLE_HEADS_REASON, PROVISION_FAILED_REASON]) {
    assert.deepEqual(one({ reason }).map((a) => a.result), ["technical"], reason);
  }
  assert.deepEqual(one({ status: "pending", reason: TIMEOUT_REASON }).map((a) => a.result), ["technical"]);
  assert.deepEqual(one({ status: "passed", reason: "caché", ran: false }).map((a) => a.result), ["cached"]);
  assert.deepEqual(one({ status: "passed", ran: false }).map((a) => a.result), ["cached"]);
  assert.deepEqual(one({ status: "sin-gate", reason: "sin-gate", ran: false }).map((a) => a.result), ["no-gate"]);
  assert.deepEqual(one({ status: "pending", attempts: 0 }), [], "pending sin intentos ni razón se ignora");
  const timeout = one({ reason: TIMEOUT_REASON, startedAt: Date.UTC(2026, 11, 1, 15, 10) })[0]!;
  assert.equal(timeout.reason, TIMEOUT_REASON);
  assert.equal(timeout.durationMs, 10 * 60_000);
});

test("una causa técnica tras un fallo no agota ni cambia el estado del gate", () => {
  const evs: RunEvent[] = [
    ...SYN_OPEN,
    { t: 2, type: "gate", session: "syn-open", stage: "security", status: "failed", attempts: 1, ran: true, endedAt: Date.UTC(2026, 11, 1, 15, 30), reason: TIMEOUT_REASON },
  ];
  const r = run(evs, "syn-open", [{ key: "security", label: "Gate de seguridad", gate: true, maxRetries: 2 }]);
  const sec = stage(r, "security");
  assert.deepEqual(results(sec), ["fail", "technical"]);
  assert.equal(sec.state, "failed");
  assert.equal(r.outcome, "running");
});

test("abierta: sin close ni done ni bloqueo → running; con close → closed-unfinished", () => {
  const open = run(SYN_OPEN, "syn-open");
  assert.equal(open.outcome, "running");
  assert.equal(open.closed, false);
  assert.equal(open.endedAt, undefined);
  assert.equal(open.legacyStages, true);
  const closed = run(SYN_CLOSED, "syn-closed");
  assert.equal(closed.outcome, "closed-unfinished");
  assert.equal(closed.closed, true);
  assert.equal(typeof closed.endedAt, "number");
});

test("sin `current`: etapas del diario en orden de aparición; claves fuera de `current` van al final", () => {
  const r = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions");
  assert.deepEqual(r.stages.map((s) => s.key), ["planning", "implementing", "tests", "wcag", "pre-merge", "pr", "browser", "done"]);
  assert.equal(stage(r, "wcag").gate, true);
  assert.equal(stage(r, "planning").label, "planning");
  const parcial = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES.filter((s) => s.key !== "browser"));
  assert.equal(parcial.stages.at(-1)!.key, "browser");
  assert.equal(parcial.stages.at(-1)!.label, "browser");
});

test("buildRun: sesión desconocida → null", () => {
  assert.equal(buildRun(REAL_EVENTS, "no-existe"), null);
});

test("listRuns: las 3 corridas reales del workflow PW, más reciente primero", () => {
  const all = [...REAL_EVENTS, ...SYN_OVERRIDE, ...SYN_OPEN];
  const runs = listRuns(all, PW_WORKFLOW_ID, (id) => (id === PW_WORKFLOW_ID ? PW_STAGES : null));
  assert.deepEqual(runs.map((r) => r.session), ["cowork-pw-sec-g01-g02", "cowork-pw-view-header", "cowork-pw-wizard-actions"]);
  assert.deepEqual(runs.map((r) => r.outcome), ["blocked", "done-no-pr", "done-no-pr"]);
  assert.equal(runs[0]!.blockedLabel, "Gate de seguridad");
  assert.ok(!("stages" in runs[0]!), "el resumen no carga las etapas");
  assert.equal(listRuns(all).length, 5);
});

test("OUTCOME_LABEL: una etiqueta por desenlace", () => {
  assert.deepEqual(Object.keys(OUTCOME_LABEL).sort(), ["blocked", "closed-unfinished", "delivered", "delivered-intervention", "done-no-pr", "running"]);
  assert.equal(OUTCOME_LABEL.blocked, "Bloqueado en");
});

test("un agotamiento previo no se olvida: fail 2/2 → fail 1 → pass con PR es intervención", () => {
  const evs: RunEvent[] = SYN_MERGE_RETRY.filter((e) => e.type !== "gate").map((e) => ({ ...e, session: "syn-sticky" }) as RunEvent);
  const g = (min: number, status: string, attempts: number): RunEvent => ({
    t: 1, type: "gate", session: "syn-sticky", stage: "security", status, attempts, ran: true, endedAt: Date.UTC(2026, 11, 1, 15, min),
  });
  evs.push(g(11, "failed", 2), g(12, "pending", 1), g(13, "passed", 1));
  const r = run(evs, "syn-sticky");
  assert.deepEqual(results(stage(r, "security")), ["fail", "fail", "pass"]);
  assert.equal(stage(r, "security").state, "passed");
  assert.equal(r.outcome, "delivered-intervention");
});

test("uncertain: sólo en corridas sin foto, para etapas posteriores que el diario no menciona", () => {
  const sec = run(SEC_G01_G02, "cowork-pw-sec-g01-g02", PW_STAGES);
  for (const k of ["race", "deps", "claude-security", "pre-merge", "pr", "browser", "done"]) {
    assert.equal(stage(sec, k).uncertain, true, k);
    assert.equal(stage(sec, k).state, "not-reached", k);
  }
  for (const k of ["planning", "implementing", "tests", "wcag", "security"]) assert.equal(stage(sec, k).uncertain, undefined, k);
  const wizard = run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES);
  assert.ok(wizard.stages.every((s) => s.uncertain === undefined));
  const snapshot = run(SYN_MERGE_RETRY, "syn-merge");
  assert.equal(stage(snapshot, "security").state, "not-reached");
  assert.ok(snapshot.stages.every((s) => s.uncertain === undefined));
});

test("buildRun: launch.stages vacío se trata como ausente (camino legado)", () => {
  const vacio = WIZARD_ACTIONS.map((e) => (e.type === "launch" ? { ...e, stages: [] } : e)) as RunEvent[];
  const r = run(vacio, "cowork-pw-wizard-actions", PW_STAGES);
  assert.equal(r.legacyStages, true);
  assert.ok(r.stages.length > 0);
});

test("listRuns recorre el diario un número constante de veces, no una por sesión", () => {
  const events: RunEvent[] = [];
  for (let i = 0; i < 200; i++) {
    const session = `s-${i}`;
    events.push(
      { t: i, type: "launch", session, repo: "r", workflowId: "wf", createdAt: i },
      { t: i, type: "stage", session, stage: "planning", at: i + 1 },
      { t: i, type: "stage", session, stage: "done", at: i + 2 },
    );
  }
  let reads = 0;
  const counted = new Proxy(events, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  const runs = listRuns(counted, "wf");
  assert.equal(runs.length, 200);
  assert.ok(reads <= events.length * 4, `lecturas del diario: ${reads} para ${events.length} eventos`);
});

test("sin-gate: estado propio (no 'passed'); sigue despejando un bloqueo (R17)", () => {
  const r = run(synMergeWith([{ min: 15, status: "sin-gate", reason: "sin-gate", attempts: 0, ran: false }]), "syn-merge");
  assert.equal(stage(r, "pre-merge").state, "no-gate");
  assert.equal(r.outcome, "delivered");
  const cleared = run(synMergeWith([
    { min: 15, status: "failed", attempts: 3 },
    { min: 25, status: "sin-gate", reason: "sin-gate", attempts: 0, ran: false },
  ]), "syn-merge");
  assert.notEqual(cleared.outcome, "blocked");
  assert.equal(stage(cleared, "pre-merge").state, "no-gate");
});
