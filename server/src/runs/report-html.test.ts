import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRun, type Delivery, type RunDetail, type RunEvent, type StageMeta } from "./model.js";
import { PW_STAGES, SEC_G01_G02, SYN_MERGE_RETRY, SYN_OVERRIDE, VIEW_HEADER, WIZARD_ACTIONS, synMergeWith } from "./fixtures.js";
import { businessText, gateSummary, renderRunReport } from "./report-html.js";

const OPTS = { generatedAt: Date.UTC(2026, 11, 20, 18, 0), timeZone: "America/Mexico_City" };

function run(events: RunEvent[], session: string, current?: StageMeta[] | null, extra?: Delivery | null): RunDetail {
  const r = buildRun(events, session, current, extra);
  assert.ok(r, `corrida ${session} no encontrada`);
  return r;
}
const html = (r: RunDetail) => renderRunReport(r, OPTS);
/** Bloque `<section … id="gate-<key>">…</section>` de la tarjeta de un gate. */
function card(doc: string, key: string): string {
  const m = doc.match(new RegExp(`<section class="gate-card[^"]*" id="gate-${key}">[\\s\\S]*?</section>`));
  assert.ok(m, `tarjeta ${key} ausente`);
  return m[0];
}

const SEC = () => html(run(SEC_G01_G02, "cowork-pw-sec-g01-g02", PW_STAGES));
const WIZ = () => html(run(WIZARD_ACTIONS, "cowork-pw-wizard-actions", PW_STAGES));

test("sec-g01-g02: veredicto de bloqueo, texto del gate de seguridad, svg y nada externo", () => {
  const doc = SEC();
  assert.ok(doc.startsWith("<!DOCTYPE html>"));
  assert.match(doc, /Bloqueado en Gate de seguridad/);
  assert.match(doc, /el código no salió/);
  assert.ok(doc.includes("Seguridad: el código nuevo no introduce patrones inseguros conocidos (inyección, salida sin escapar, secretos)."));
  assert.match(doc, /<svg/);
  for (const bad of ["http://", "https://fonts", "<script", "<link"]) assert.ok(!doc.includes(bad), `no debe contener ${bad}`);
});

test("sec-g01-g02: etapas inciertas dicen 'no registrado', nunca 'no se alcanzó' (R19)", () => {
  const doc = SEC();
  const uncertain = "no registrado (puede que la etapa no existiera en esta corrida)";
  assert.ok(doc.includes(uncertain));
  assert.ok(!doc.includes("no se alcanzó"), "las etapas posteriores sin registro no se marcan como no alcanzadas");
  const row = doc.match(/<tr[^>]*data-stage="claude-security"[^>]*>[\s\S]*?<\/tr>/);
  assert.ok(row, "fila de claude-security en la línea de tiempo");
  assert.ok(row[0].includes(uncertain));
  assert.ok(card(doc, "claude-security").includes(uncertain));
  // Sigue quedando claro que el código no llegó al PR.
  assert.match(doc, /Bloqueado en Gate de seguridad[\s\S]*el código no salió/);
});

test("etapa no alcanzada y no incierta sí dice 'no se alcanzó'", () => {
  const r = run(SEC_G01_G02, "cowork-pw-sec-g01-g02", PW_STAGES);
  const certain: RunDetail = { ...r, stages: r.stages.map(({ uncertain: _u, ...s }) => s) };
  const doc = html(certain);
  assert.match(doc, /no se alcanzó/);
  assert.ok(!doc.includes("puede que la etapa no existiera"));
});

test("wizard-actions: la tarjeta WCAG muestra el fallo y el reintento; entrega no registrada", () => {
  const doc = WIZ();
  const wcag = card(doc, "wcag");
  assert.match(wcag, /Intento 1[^<]*✗/);
  assert.match(wcag, /Intento 2[^<]*✓/);
  assert.match(doc, /<section class="delivery"[\s\S]*?no registrado[\s\S]*?<\/section>/);
});

test("escape: todo texto interpolado se escapa", () => {
  const r = run(SYN_OVERRIDE, "syn-override");
  const evil: RunDetail = {
    ...r,
    ticket: "<img src=x onerror=alert(1)>",
    delivery: { prs: ["javascript:alert(1)", "https://github.com/o/r/pull/9\"><b>"], summary: "a & b </script>", at: r.delivery!.at },
    stages: r.stages.map((s) => (s.key === "planning" ? { ...s, label: "<b>x</b>\"'" } : s)),
  };
  const doc = html(evil);
  assert.ok(doc.includes("&lt;img"));
  assert.ok(doc.includes("a &amp; b &lt;/script&gt;"));
  assert.ok(!doc.includes("<img"));
  assert.ok(!doc.includes("</script>"));
  assert.ok(!doc.includes("<b>"));
  assert.ok(!/href="javascript:/.test(doc));
  assert.ok(!/href="[^"]*&quot;/.test(doc), "un PR que no cumple la regex no lleva href");
});

test("PR válido lleva href; inválido se muestra como texto", () => {
  const r = run(VIEW_HEADER, "cowork-pw-view-header", PW_STAGES, {
    prs: ["https://github.com/chermosillo-lkmx/app/pull/113", "https://evil.example/pull/1"], at: 1,
  });
  const doc = html(r);
  assert.match(doc, /<a href="https:\/\/github\.com\/chermosillo-lkmx\/app\/pull\/113">/);
  assert.ok(!doc.includes('href="https://evil.example'));
  assert.ok(doc.includes("https://evil.example/pull/1"));
});

test("businessText quita rutas y logs, conserva URLs", () => {
  const a = businessText("WCAG-GATE: FAIL (fix the new violations in app/reports/wcag/report.md; …)");
  assert.ok(!a.includes("app/reports"));
  assert.ok(a.startsWith("WCAG-GATE: FAIL"));
  assert.ok(!businessText("ver /tmp/cowork-cycle-x/verify-wcag.log").includes("/tmp"));
  assert.ok(!businessText("ver verify-wcag.log").includes("verify-wcag.log"));
  assert.ok(!businessText("en ~/.cowork/worktrees/abc/x").includes(".cowork"));
  assert.equal(businessText("PR https://github.com/o/r/pull/9"), "PR https://github.com/o/r/pull/9");
  assert.equal(businessText("a & b </script>"), "a & b </script>");
  assert.equal(businessText("y/o accesibilidad 2.2"), "y/o accesibilidad 2.2");
});

test("gateSummary: summary propio, prefijo del veredicto, clave conocida o label", () => {
  const base: StageMeta = { key: "x", label: "Mi gate", gate: true };
  assert.equal(gateSummary({ ...base, summary: "Revisa X" }, "WCAG-GATE"), "Revisa X");
  assert.equal(gateSummary(base, "WCAG-GATE"), "Accesibilidad: las pantallas cambiadas cumplen WCAG 2.2 AA (contraste, etiquetas, navegación con teclado).");
  assert.equal(gateSummary(base, "SECURITY-GATE"), "Seguridad: el código nuevo no introduce patrones inseguros conocidos (inyección, salida sin escapar, secretos).");
  assert.equal(gateSummary(base, "DEPS-GATE"), "Dependencias: no se agregan librerías con vulnerabilidades conocidas.");
  assert.equal(gateSummary(base, "UNIT-GATE"), "Pruebas automáticas: toda la suite de pruebas unitarias pasa antes de integrar.");
  assert.equal(gateSummary({ ...base, key: "race" }), "Concurrencia: el código nuevo no introduce condiciones de carrera conocidas.");
  assert.equal(gateSummary({ ...base, key: "pre-merge" }), gateSummary(base, "UNIT-GATE"));
  assert.equal(gateSummary(base), "Mi gate");
  assert.equal(gateSummary(base, "RARO-GATE"), "Mi gate");
  assert.equal(gateSummary({ ...base, key: "security" }), gateSummary(base, "SECURITY-GATE"));
});

test("el prefijo del veredicto registrado elige el texto por defecto", () => {
  const r = run(SYN_OVERRIDE, "syn-override");
  const withVerdict: RunDetail = {
    ...r,
    stages: r.stages.map((s) => (s.key === "pre-merge" ? { ...s, attempts: s.attempts.map((a) => ({ ...a, verdict: "UNIT-GATE: PASS 12 pruebas" })) } : s)),
  };
  const c = card(html(withVerdict), "pre-merge");
  assert.ok(c.includes(gateSummary({ key: "z", label: "z", gate: true }, "UNIT-GATE")));
  assert.ok(c.includes("UNIT-GATE: PASS 12 pruebas"));
});

test("override: entregado con intervención y quién aprobó", () => {
  const doc = html(run(SYN_OVERRIDE, "syn-override"));
  assert.match(doc, /Entregado con intervención humana/);
  assert.match(doc, /Aprobado manualmente por cesar/);
});

test("contenido: estilos de impresión, pie, nota de corrida anterior y etiquetas de intento", () => {
  const doc = WIZ();
  assert.match(doc, /@media print/);
  assert.match(doc, /Generado por Ronin a partir del registro de la ejecución/);
  assert.match(doc, /Corrida anterior al registro de etapas: se muestran solo las etapas registradas/);
  const r = run(SYN_OVERRIDE, "syn-override");
  const tech: RunDetail = {
    ...r,
    stages: r.stages.map((s) => (s.key === "pre-merge"
      ? { ...s, attempts: [{ result: "technical", at: s.attempts[0]!.at }, { result: "cached", at: s.attempts[0]!.at }] }
      : s.key === "security" ? { ...s, attempts: s.attempts.map((a) => (a.result === "override" ? { result: "override", at: a.at } : a)) } : s)),
  };
  const d2 = html(tech);
  assert.match(d2, /Re-ejecución por causa técnica \(no cuenta como intento\)/);
  assert.match(d2, /Ya verificado con el mismo código/);
  assert.match(d2, /Aprobado manualmente(?! por)/);
  assert.ok(!d2.includes("Corrida anterior al registro de etapas"));
});

test("view-header: dos pases seguidos no cuentan como dos intentos", () => {
  const doc = html(run(VIEW_HEADER, "cowork-pw-view-header", PW_STAGES));
  const c = card(doc, "pre-merge");
  assert.match(c, /Intento 1[^<]*✓/);
  assert.ok(!c.includes("Intento 2"));
  assert.match(c, /Revisado otra vez[^<]*✓/);
});

test("override: la tarjeta dice que el gate se bloqueó antes de aprobarse a mano", () => {
  const c = card(html(run(SYN_OVERRIDE, "syn-override")), "security");
  assert.match(c, /Se bloqueó al agotar sus 2 intentos; una persona lo aprobó manualmente/);
  assert.match(c, /Intento 1[^<]*✗[\s\S]*Intento 2[^<]*✗[\s\S]*Aprobado manualmente por cesar/);
});

test("businessText: credenciales dentro de URLs se quitan; un PR normal queda intacto", () => {
  const out = businessText("clonado de https://x-access-token:ghs_abcdefghijklmnopqrstuvwx@github.com/o/r.git listo");
  assert.ok(!out.includes("ghs_"));
  assert.ok(!out.includes("x-access-token"));
  assert.ok(out.includes("https://github.com/o/r.git"));
  assert.equal(businessText("https://github.com/o/r/pull/9"), "https://github.com/o/r/pull/9");
  assert.ok(!businessText("ver https://example.com/?t=ghp_abcdefghijklmnopqrstu").includes("ghp_"));
});

test("businessText: fechas y siglas con barra no son rutas", () => {
  for (const s of ["Fecha 16/12/2026 revisado", "y/o", "TCP/IP y CI/CD"]) assert.equal(businessText(s), s);
  assert.ok(!businessText("ver app/reports/wcag/report.md").includes("app/reports"));
});

test("businessText: rutas tras ':' y file:// se ocultan", () => {
  for (const s of ["path:/tmp/a/b", "ver file:///Users/cesar/x/y.log", "<-/tmp/a/b"]) {
    const out = businessText(s);
    assert.ok(!out.includes("/tmp"), out);
    assert.ok(!out.includes("/Users"), out);
  }
});

test("sin-gate: se ve como 'sin revisión', no como pasó, y no cuenta entre los gates que pasaron", () => {
  const doc = html(run(synMergeWith([{ min: 15, status: "sin-gate", reason: "sin-gate", attempts: 0, ran: false }]), "syn-merge"));
  const c = card(doc, "pre-merge");
  assert.match(c, /sin revisión \(no había qué revisar\)|Sin revisión: no había qué revisar/);
  assert.ok(!c.includes("Pasó"));
  assert.match(doc, /<g class="node n-no-gate"/);
  assert.ok(doc.includes("sin revisión (no había qué revisar)"));
  assert.match(doc, /0 de 0 gates alcanzados pasaron/);
  assert.ok(doc.includes("Se entregó con PR; ningún gate tuvo qué revisar."));
  assert.ok(!doc.includes("El código pasó los gates"));
});

test("entregado: 'pasó los gates' sólo si todos los gates alcanzados pasaron", () => {
  const ok = html(run(SYN_MERGE_RETRY, "syn-merge"));
  assert.ok(ok.includes("El código pasó los gates que se corrieron y se entregó con PR."));
  const red = run(synMergeWith([{ min: 15, status: "failed", attempts: 1 }]), "syn-merge");
  assert.equal(red.outcome, "delivered");
  const doc = html(red);
  assert.ok(!doc.includes("El código pasó los gates"));
  assert.ok(doc.includes("Se entregó con PR; 1 gate(s) no quedaron en verde — ver detalle por gate."));
});

test("businessText: URLs locales se ocultan; llaves AWS y JWT también", () => {
  for (const local of ["http://localhost:5173/app", "https://127.0.0.1:8443/x?y=1", "http://localhost"]) {
    const out = businessText(`ver ${local} ahora`);
    assert.equal(out, "ver (enlace local) ahora", local);
  }
  assert.equal(businessText("PR https://github.com/o/r/pull/9"), "PR https://github.com/o/r/pull/9");
  assert.equal(businessText("http://localhost.example.com/a"), "http://localhost.example.com/a");
  const aws = businessText("clave AKIAIOSFODNN7EXAMPLE usada");
  assert.ok(!aws.includes("AKIA"), aws);
  assert.match(aws, /\[oculto\]/);
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const out = businessText(`token ${jwt} fin`);
  assert.equal(out, "token [oculto] fin");
  assert.ok(!businessText(`https://x.example/cb?t=${jwt}`).includes("eyJ"));
});
