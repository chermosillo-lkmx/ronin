import { DEFAULT_GATE_RETRIES } from "../verify-driver.js";
import { OUTCOME_LABEL, type GateAttempt, type RunDetail, type RunStage, type StageMeta } from "./model.js";

/**
 * Reporte HTML de una corrida, para gente de negocio. Puro: recibe la corrida y devuelve un documento
 * autocontenido (CSS y SVG en línea, sin JS, sin fuentes ni recursos externos) que se imprime a PDF.
 * Todo texto interpolado pasa por `esc()` vía la plantilla `h`; lo que no se registró dice "no registrado".
 */

// --- Escape -------------------------------------------------------------------------------------

/** Fragmento HTML ya seguro (sólo lo producen `h` y `raw`). */
class Html {
  constructor(readonly value: string) {}
  toString(): string { return this.value; }
}
type Part = Html | string | number | null | undefined | false | Part[];

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
function part(p: Part): string {
  if (p === null || p === undefined || p === false) return "";
  if (p instanceof Html) return p.value;
  if (Array.isArray(p)) return p.map(part).join("");
  return esc(String(p));
}
/** Plantilla: las interpolaciones se escapan salvo que ya sean `Html`. */
function h(strings: TemplateStringsArray, ...parts: Part[]): Html {
  return new Html(strings.reduce((acc, s, i) => acc + s + (i < parts.length ? part(parts[i]!) : ""), ""));
}
const raw = (s: string): Html => new Html(s);

/** Regex de PR de la Tarea 3, anclada: sólo estos llevan `href`. */
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

// --- Textos de negocio --------------------------------------------------------------------------

const GATE_TEXT: Record<string, string> = {
  "WCAG-GATE": "Accesibilidad: las pantallas cambiadas cumplen WCAG 2.2 AA (contraste, etiquetas, navegación con teclado).",
  "SECURITY-GATE": "Seguridad: el código nuevo no introduce patrones inseguros conocidos (inyección, salida sin escapar, secretos).",
  "RACE-GATE": "Concurrencia: el código nuevo no introduce condiciones de carrera conocidas.",
  "DEPS-GATE": "Dependencias: no se agregan librerías con vulnerabilidades conocidas.",
  "UNIT-GATE": "Pruebas automáticas: toda la suite de pruebas unitarias pasa antes de integrar.",
};
/** Gates cuyo texto se conoce por clave aunque la corrida no haya guardado veredicto. */
const KEY_PREFIX: Record<string, string> = { wcag: "WCAG-GATE", security: "SECURITY-GATE", race: "RACE-GATE", deps: "DEPS-GATE", "pre-merge": "UNIT-GATE" };

/** Qué revisa el gate, en una frase: `summary` propio, texto por prefijo del veredicto, por clave conocida, o el label. */
export function gateSummary(stage: StageMeta, verdictPrefix?: string): string {
  if (stage.summary?.trim()) return stage.summary.trim();
  const prefix = verdictPrefix && GATE_TEXT[verdictPrefix] ? verdictPrefix : KEY_PREFIX[stage.key];
  return (prefix && GATE_TEXT[prefix]) || stage.label;
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
/** Rutas a ocultar. Las URLs http(s) ya se separaron antes, así que `:` y `<` no protegen a una ruta. */
const PATH_RES: RegExp[] = [
  /file:\/\/[^\s<>"'`]*/g, // file://…: siempre es una ruta local
  /~\/[\w.@/-]+/g, // ~/…
  /(?<![\w./-])\/[\w.@-]+(?:\/[\w.@-]+)+\/?/g, // absoluta con al menos dos segmentos
  /(?<![\w./-])[\w.@-]+(?:\/[\w.@-]+){2,}\/?/g, // relativa con al menos dos barras
  /(?<![\w./-])[\w.@-]+\/[\w@-]+\.[A-Za-z][\w]{0,5}\b/g, // relativa dir/archivo.ext
  /(?<![\w./-])[\w.@-]+\.(?:log|json|jsonl|out|txt|sh)\b/g, // nombre de log o salida
];
const SECRET_RE = /(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,}|sk-[\w-]{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;
/** URL a la máquina local: al lector de negocio no le sirve y puede filtrar puertos o rutas internas. */
const LOCAL_URL = /^https?:\/\/(?:[^\s/@]*@)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i;
const LOCAL_LINK = "(enlace local)";
const HIDDEN_FILE = "(archivo interno)";

/** Una ruta relativa necesita al menos una letra: `16/12/2026` es una fecha, no una ruta. */
function hidePath(match: string): string {
  return /[A-Za-z]/.test(match) ? HIDDEN_FILE : match;
}

/** URL sin credenciales: quita `usuario:clave@` y cualquier token conocido dentro de la URL. */
function cleanUrl(url: string): string {
  return url.replace(/^(https?:\/\/)[^\s/@]*@/, "$1").replace(SECRET_RE, "[oculto]");
}

/** Quita rutas de archivo, nombres de log y tokens; conserva las URLs http(s) (sin credenciales) salvo las locales. */
export function businessText(s: string): string {
  const out: string[] = [];
  let last = 0;
  const clean = (t: string) => {
    let r = t.replace(SECRET_RE, "[oculto]");
    for (const re of PATH_RES) r = r.replace(re, hidePath);
    return r;
  };
  for (const m of s.matchAll(URL_RE)) {
    out.push(clean(s.slice(last, m.index)), LOCAL_URL.test(m[0]) ? LOCAL_LINK : cleanUrl(m[0]));
    last = m.index! + m[0].length;
  }
  out.push(clean(s.slice(last)));
  return out.join("");
}

// --- Formato ------------------------------------------------------------------------------------

function fmtDuration(ms: number): string {
  if (!(ms > 0)) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const hrs = Math.floor(min / 60);
  const rest = min % 60;
  if (hrs < 48) return rest ? `${hrs} h ${rest} min` : `${hrs} h`;
  const days = Math.floor(hrs / 24);
  return `${days} d ${hrs % 24} h`;
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

const UNCERTAIN = "no registrado (puede que la etapa no existiera en esta corrida)";
const NOT_REACHED = "no se alcanzó";
const NO_GATE = "sin revisión (no había qué revisar)";

type Visual = "passed" | "retried" | "intervened" | "blocked" | "failed" | "reached" | "no-gate" | "not-reached" | "uncertain";
const VISUAL_LEGEND: Record<Visual, string> = {
  passed: "pasó",
  retried: "pasó tras reintento",
  intervened: "aprobado manualmente",
  blocked: "bloqueó la entrega",
  failed: "falló (con reintentos disponibles)",
  reached: "se ejecutó",
  "no-gate": NO_GATE,
  "not-reached": NOT_REACHED,
  uncertain: UNCERTAIN,
};
const VISUAL_SHORT: Record<Visual, string> = {
  passed: "✓ pasó",
  retried: "↻ pasó tras reintento",
  intervened: "✓ aprobado a mano",
  blocked: "✗ bloqueó",
  failed: "✗ falló",
  reached: "se ejecutó",
  "no-gate": "– sin revisión",
  "not-reached": NOT_REACHED,
  uncertain: "no registrado",
};

function visual(s: RunStage): Visual {
  if (s.uncertain && s.state === "not-reached") return "uncertain";
  if (s.state === "not-reached") return "not-reached";
  if (s.state === "blocked") return "blocked";
  if (s.state === "failed") return "failed";
  if (s.state === "no-gate") return "no-gate";
  if (s.state === "passed") {
    if (s.attempts.some((a) => a.result === "override")) return "intervened";
    if (s.attempts.some((a) => a.result === "fail")) return "retried";
    return "passed";
  }
  return "reached";
}

function verdictPrefix(s: RunStage): string | undefined {
  for (const a of [...s.attempts].reverse()) {
    const m = a.verdict?.match(/^\s*([A-Z0-9][A-Z0-9_-]*-GATE):/);
    if (m) return m[1];
  }
  return undefined;
}

/** Intentos con su número (sólo cuentan pase y fallo; lo técnico, la caché y el override no). */
function numbered(attempts: GateAttempt[]): { a: GateAttempt; label: string; mark: string; cls: string }[] {
  let n = 0;
  let passed = false; // un pase tras otro pase (sin fallo en medio) es una revisión repetida, no un intento nuevo
  return attempts.map((a) => {
    switch (a.result) {
      case "pass": {
        const label = passed ? "Revisado otra vez" : `Intento ${++n}`;
        passed = true;
        return { a, label, mark: "✓", cls: "ok" };
      }
      case "fail": passed = false; return { a, label: `Intento ${++n}`, mark: "✗", cls: "bad" };
      case "technical": return { a, label: "Re-ejecución por causa técnica (no cuenta como intento)", mark: "↻", cls: "tech" };
      case "cached": passed = true; return { a, label: "Ya verificado con el mismo código", mark: "✓", cls: "ok" };
      case "override": passed = true; return { a, label: a.by ? `Aprobado manualmente por ${a.by}` : "Aprobado manualmente", mark: "✓", cls: "warn" };
      case "no-gate": return { a, label: "Sin gate que correr", mark: "–", cls: "tech" };
    }
  });
}

// --- Secciones ----------------------------------------------------------------------------------

interface Ctx { fmt: (t: number) => string }

function runEnd(run: RunDetail): number | undefined {
  if (run.endedAt !== undefined) return run.endedAt;
  const times = run.stages.flatMap((s) => [s.lastAt, s.firstAt]).filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

function header(run: RunDetail, ctx: Ctx): Html {
  const end = runEnd(run);
  const dur = end !== undefined ? fmtDuration(end - run.startedAt) : "—";
  const durNote = run.closed ? "" : " (hasta el último registro; la sesión no se cerró)";
  const ident = run.ticket ? h`<dt>Ticket</dt><dd>${run.ticket}</dd>` : h`<dt>Sesión</dt><dd>${run.session}</dd>`;
  return h`<header class="head">
<p class="kicker">Reporte de ejecución</p>
<h1>${run.ticket ?? run.session}</h1>
<dl class="meta">
<dt>Proyecto</dt><dd>${run.repo}</dd>
${ident}
${run.ticket ? h`<dt>Sesión</dt><dd>${run.session}</dd>` : ""}
<dt>Workflow</dt><dd>${run.workflowName ?? run.workflowId ?? "no registrado"}</dd>
<dt>Fecha</dt><dd>${ctx.fmt(run.startedAt)}</dd>
<dt>Duración</dt><dd>${dur}${durNote}</dd>
</dl>
</header>`;
}

function verdictSection(run: RunDetail): Html {
  // Un gate sin nada que revisar no es un gate que pasó: no cuenta en ningún lado de la cuenta.
  const gates = run.stages.filter((s) => s.gate && s.state !== "not-reached" && s.state !== "no-gate");
  const passedGates = gates.filter((s) => s.state === "passed").length;
  const notGreen = gates.length - passedGates;
  const retries = run.stages.reduce((n, s) => n + s.attempts.filter((a) => a.result === "fail").length, 0);
  const facts = h`<p class="facts">${passedGates} de ${gates.length} gates alcanzados pasaron · ${retries} ${retries === 1 ? "intento fallido" : "intentos fallidos"} en total</p>`;
  switch (run.outcome) {
    case "blocked": {
      const st = run.stages.find((s) => s.key === run.blockedAt);
      const max = st?.maxRetries ?? DEFAULT_GATE_RETRIES;
      const label = run.blockedLabel ?? run.blockedAt ?? "un gate";
      return h`<section class="verdict v-blocked">
<p class="big">${OUTCOME_LABEL.blocked} ${label}</p>
<p class="sub">— el código no salió. ${label} encontró problemas y agotó sus ${max} intentos; la entrega se detuvo ahí.</p>
${facts}</section>`;
    }
    case "delivered-intervention":
      return h`<section class="verdict v-warn">
<p class="big">${OUTCOME_LABEL["delivered-intervention"]}</p>
<p class="sub">Un gate bloqueó o se aprobó manualmente antes de entregar; la tarjeta del gate dice qué pasó y quién decidió.</p>
${facts}</section>`;
    case "delivered":
      return h`<section class="verdict v-ok">
<p class="big">${OUTCOME_LABEL.delivered}</p>
<p class="sub">${gates.length === 0
  ? "Se entregó con PR; ningún gate tuvo qué revisar."
  : notGreen === 0
    ? "El código pasó los gates que se corrieron y se entregó con PR."
    : `Se entregó con PR; ${notGreen} gate(s) no quedaron en verde — ver detalle por gate.`}</p>
${facts}</section>`;
    case "done-no-pr":
      return h`<section class="verdict v-neutral">
<p class="big">${OUTCOME_LABEL["done-no-pr"]}</p>
<p class="sub">La corrida llegó a la etapa final, pero no quedó registrado el PR de la entrega.</p>
${facts}</section>`;
    case "running":
      return h`<section class="verdict v-neutral">
<p class="big">${OUTCOME_LABEL.running}</p>
<p class="sub">La sesión sigue abierta; este reporte muestra lo registrado hasta ahora.</p>
${facts}</section>`;
    case "closed-unfinished":
      return h`<section class="verdict v-neutral">
<p class="big">${OUTCOME_LABEL["closed-unfinished"]}</p>
<p class="sub">La sesión se cerró antes de llegar a la entrega, sin que un gate la bloqueara.</p>
${facts}</section>`;
  }
}

// Gráfica: cajas en filas de 5.
const PER_ROW = 5;
const BOX_W = 160;
const BOX_H = 64;
const GAP_X = 34;
const GAP_Y = 46;
const PAD = 8;

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function graph(run: RunDetail): Html {
  const n = run.stages.length;
  if (n === 0) return h`<p class="muted">Sin etapas registradas.</p>`;
  const cols = Math.min(PER_ROW, n);
  const rows = Math.ceil(n / PER_ROW);
  const W = PAD * 2 + cols * BOX_W + (cols - 1) * GAP_X;
  const H = PAD * 2 + rows * BOX_H + (rows - 1) * GAP_Y;
  const pos = (i: number) => ({ x: PAD + (i % PER_ROW) * (BOX_W + GAP_X), y: PAD + Math.floor(i / PER_ROW) * (BOX_H + GAP_Y) });
  const edges: Html[] = [];
  for (let i = 0; i + 1 < n; i++) {
    const a = pos(i);
    const b = pos(i + 1);
    if (b.y === a.y) {
      edges.push(h`<line class="edge" x1="${a.x + BOX_W}" y1="${a.y + BOX_H / 2}" x2="${b.x - 3}" y2="${b.y + BOX_H / 2}" marker-end="url(#arrow)"/>`);
    } else {
      const midY = a.y + BOX_H + GAP_Y / 2;
      edges.push(h`<path class="edge" d="M${a.x + BOX_W / 2} ${a.y + BOX_H} V${midY} H${b.x + BOX_W / 2} V${b.y - 3}" marker-end="url(#arrow)"/>`);
    }
  }
  const boxes = run.stages.map((s, i) => {
    const { x, y } = pos(i);
    const v = visual(s);
    const who = s.gate ? "Ronin" : s.executor ? capitalize(s.executor) : "";
    const title = `${s.label}: ${VISUAL_LEGEND[v]}`;
    return h`<g class="node n-${v}" transform="translate(${x} ${y})"><title>${title}</title>
<rect width="${BOX_W}" height="${BOX_H}" rx="8"/>
<text class="lbl" x="10" y="21">${s.gate ? "◆ " : ""}${truncate(s.label, s.gate ? 19 : 21)}</text>
<text class="st" x="10" y="39">${VISUAL_SHORT[v]}</text>
<text class="who" x="10" y="55">${who}${s.gate ? ` · hasta ${s.maxRetries ?? DEFAULT_GATE_RETRIES} intentos` : ""}</text>
</g>`;
  });
  const present = [...new Set(run.stages.map(visual))];
  const order = Object.keys(VISUAL_LEGEND) as Visual[];
  const legend = order.filter((v) => present.includes(v)).map((v) => h`<li><span class="sw n-${v}"></span>${VISUAL_LEGEND[v]}</li>`);
  return h`<section class="graph">
<h2>Recorrido del código</h2>
<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Etapas de la corrida y su resultado">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" class="arrowhead"/></marker></defs>
${edges}
${boxes}
</svg>
<ul class="legend">${legend}<li><span class="gate-mark">◆</span>gate automático de Ronin: bloquea la entrega si falla</li></ul>
</section>`;
}

function attemptsInline(s: RunStage): Html {
  if (s.attempts.length === 0) return h``;
  const items = numbered(s.attempts).map((x) => h`<span class="att ${x.cls}">${x.label} ${x.mark}</span>`);
  return h`${items.flatMap((it, i) => (i ? [raw(" → "), it] : [it]))}`;
}

function timeline(run: RunDetail, ctx: Ctx): Html {
  const reached = run.stages.filter((s) => s.firstAt !== undefined);
  const end = runEnd(run);
  const rows = run.stages.map((s) => {
    const v = visual(s);
    if (s.firstAt === undefined) {
      const text = v === "uncertain" ? UNCERTAIN : NOT_REACHED;
      return h`<tr class="r-${v}" data-stage="${s.key}"><th scope="row">${s.gate ? "◆ " : ""}${s.label}</th><td colspan="3" class="muted">${text}</td></tr>`;
    }
    const next = reached.find((o) => o.firstAt! > s.firstAt!)?.firstAt;
    const until = next ?? (s.lastAt !== undefined && s.lastAt > s.firstAt ? s.lastAt : end);
    const dur = until !== undefined ? fmtDuration(until - s.firstAt) : "—";
    return h`<tr class="r-${v}" data-stage="${s.key}"><th scope="row">${s.gate ? "◆ " : ""}${s.label}</th><td>${ctx.fmt(s.firstAt)}</td><td>${dur}</td><td>${s.attempts.length ? attemptsInline(s) : VISUAL_LEGEND[v]}</td></tr>`;
  });
  return h`<section class="timeline">
<h2>Línea de tiempo</h2>
<table>
<thead><tr><th scope="col">Etapa</th><th scope="col">Inicio</th><th scope="col">Duración</th><th scope="col">Resultado e intentos</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</section>`;
}

function gateResult(s: RunStage, v: Visual): string {
  const fails = s.attempts.filter((a) => a.result === "fail").length;
  const max = s.maxRetries ?? DEFAULT_GATE_RETRIES;
  switch (v) {
    case "passed": return s.attempts.some((a) => a.result === "pass") ? "Pasó al primer intento." : "Pasó.";
    case "retried": if (fails >= max) return `Se bloqueó al agotar sus ${max} intentos y después pasó: hubo intervención antes de seguir.`;
      return `Pasó después de ${fails} ${fails === 1 ? "intento fallido" : "intentos fallidos"}: se corrigió y se volvió a revisar.`;
    case "intervened": return fails >= max
      ? `Se bloqueó al agotar sus ${max} intentos; una persona lo aprobó manualmente para seguir.`
      : "No pasó por sí solo: una persona lo aprobó manualmente.";
    case "blocked": return `Bloqueó la entrega: agotó sus ${max} intentos sin pasar.`;
    case "failed": return `Falló; todavía tenía intentos disponibles (máximo ${max}).`;
    case "reached": return "Se alcanzó, pero no quedó registrado un resultado.";
    case "no-gate": return "Sin revisión: no había qué revisar.";
    case "not-reached": return "No se alcanzó: la corrida no llegó a este gate.";
    case "uncertain": return `${UNCERTAIN}.`;
  }
}

function gateCards(run: RunDetail, ctx: Ctx): Html {
  const gates = run.stages.filter((s) => s.gate);
  if (gates.length === 0) return h``;
  const cards = gates.map((s) => {
    const v = visual(s);
    const verdict = [...s.attempts].reverse().find((a) => a.verdict)?.verdict;
    const attempts = numbered(s.attempts).map((x) => h`<li class="att ${x.cls}">${x.label} ${x.mark} <span class="when">${ctx.fmt(x.a.at)}${x.a.durationMs && x.a.result !== "override" ? ` · ${fmtDuration(x.a.durationMs)}` : ""}</span></li>`);
    const unreached = v === "not-reached" || v === "uncertain";
    return h`<section class="gate-card c-${v}" id="gate-${s.key}">
<h3><span class="gate-mark">◆</span> ${s.label}</h3>
<p><strong>Qué revisa:</strong> ${gateSummary(s, verdictPrefix(s))}</p>
<p><strong>Resultado:</strong> ${gateResult(s, v)}</p>
${unreached ? "" : h`<p><strong>Intentos:</strong> ${attempts.length ? "" : "no registrado"}</p>${attempts.length ? h`<ul class="attempts">${attempts}</ul>` : ""}
<p><strong>Veredicto del gate:</strong> ${verdict ? h`<span class="verdict-text">${businessText(verdict)}</span>` : "no registrado"}</p>`}
</section>`;
  });
  return h`<section class="gates">
<h2>Gates: qué revisan y qué pasó</h2>
<p class="muted">Cada gate es una revisión automática que corre Ronin. Si falla, el agente corrige y se vuelve a intentar; si agota sus intentos, la entrega se detiene.</p>
<div class="cards">${cards}</div>
</section>`;
}

function deliverySection(run: RunDetail, ctx: Ctx): Html {
  const d = run.delivery;
  let body: Html;
  if (!d) {
    body = run.outcome === "blocked"
      ? h`<p>Sin entrega: la corrida se bloqueó en ${run.blockedLabel ?? run.blockedAt ?? "un gate"} antes de llegar al PR. Entrega: no registrado.</p>`
      : h`<p>Entrega: no registrado. La corrida no guardó links de PR ni resumen de evidencia.</p>`;
  } else {
    const prs = d.prs.map((p) => (PR_URL.test(p) ? h`<li><a href="${p}">${p}</a></li>` : h`<li>${p}</li>`));
    body = h`<p><strong>Pull requests:</strong> ${d.prs.length ? "" : "no registrado"}</p>
${d.prs.length ? h`<ul class="prs">${prs}</ul>` : ""}
<p><strong>Resumen de la evidencia:</strong> ${d.summary ? "" : "no registrado"}</p>
${d.summary ? h`<blockquote class="evidence">${businessText(d.summary)}</blockquote>` : ""}
<p class="muted">Registrado: ${ctx.fmt(d.at)}</p>`;
  }
  return h`<section class="delivery">
<h2>Entrega</h2>
${body}
</section>`;
}

const CSS = `
:root{--ink:#1d2433;--muted:#5b6475;--line:#d5dae3;--ok:#1e7b3c;--ok-bg:#e7f5ec;--bad:#b42318;--bad-bg:#fdecea;--warn:#9a5b00;--warn-bg:#fff3dc;--info:#1f5fa8;--info-bg:#eaf1fb;--grey:#8a919e;--grey-bg:#f4f5f7}
*{box-sizing:border-box}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0 auto;max-width:960px;padding:28px 32px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:var(--ink);font-size:14px;line-height:1.45;background:#fff}
h1{font-size:26px;margin:2px 0 10px}
h2{font-size:17px;margin:26px 0 10px;padding-bottom:4px;border-bottom:1px solid var(--line)}
h3{font-size:15px;margin:0 0 6px}
.kicker{margin:0;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;font-size:12px}
.meta{display:grid;grid-template-columns:max-content 1fr max-content 1fr;gap:3px 14px;margin:0}
.meta dt{color:var(--muted)}.meta dd{margin:0;font-weight:600}
.verdict{margin:18px 0 6px;padding:16px 20px;border-radius:10px;border:2px solid}
.verdict .big{font-size:32px;font-weight:800;margin:0;line-height:1.15}
.verdict .sub{font-size:16px;margin:6px 0 0}
.verdict .facts{margin:8px 0 0;color:var(--muted)}
.v-blocked{border-color:var(--bad);background:var(--bad-bg)}.v-blocked .big{color:var(--bad)}
.v-ok{border-color:var(--ok);background:var(--ok-bg)}.v-ok .big{color:var(--ok)}
.v-warn{border-color:var(--warn);background:var(--warn-bg)}.v-warn .big{color:var(--warn)}
.v-neutral{border-color:var(--info);background:var(--info-bg)}.v-neutral .big{color:var(--info)}
.graph svg{display:block;max-height:340px}
.node rect{stroke-width:2}
.node text{font-family:inherit;fill:var(--ink)}
.node .lbl{font-size:13px;font-weight:700}.node .st{font-size:12px;font-weight:600}.node .who{font-size:11px;fill:var(--muted)}
.n-passed rect,.sw.n-passed{fill:var(--ok-bg);stroke:var(--ok);background:var(--ok-bg);border-color:var(--ok)}
.n-retried rect,.sw.n-retried{fill:var(--warn-bg);stroke:var(--warn);background:var(--warn-bg);border-color:var(--warn)}
.n-intervened rect,.sw.n-intervened{fill:var(--warn-bg);stroke:var(--warn);background:var(--warn-bg);border-color:var(--warn)}
.n-blocked rect,.sw.n-blocked{fill:var(--bad-bg);stroke:var(--bad);background:var(--bad-bg);border-color:var(--bad)}
.n-blocked rect{stroke-width:3}
.n-failed rect,.sw.n-failed{fill:var(--bad-bg);stroke:var(--bad);background:var(--bad-bg);border-color:var(--bad)}
.n-reached rect,.sw.n-reached{fill:var(--info-bg);stroke:var(--info);background:var(--info-bg);border-color:var(--info)}
.n-no-gate rect,.sw.n-no-gate{fill:var(--grey-bg);stroke:var(--grey);background:var(--grey-bg);border-color:var(--grey)}
.n-no-gate .st{fill:var(--muted)}
.n-not-reached rect{fill:#fff;stroke:var(--grey);stroke-dasharray:6 4}
.n-uncertain rect{fill:#fff;stroke:var(--grey);stroke-dasharray:2 4}
.n-not-reached text,.n-uncertain text{fill:var(--grey)}
.n-passed .st{fill:var(--ok)}.n-blocked .st,.n-failed .st{fill:var(--bad)}.n-retried .st,.n-intervened .st{fill:var(--warn)}
.edge{stroke:#9aa3b2;stroke-width:1.6;fill:none}.arrowhead{fill:#9aa3b2}
.legend{list-style:none;padding:0;margin:8px 0 0;display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--muted)}
.legend li{display:flex;align-items:center;gap:6px}
.sw{display:inline-block;width:16px;height:12px;border:2px solid;border-radius:3px}
.sw.n-not-reached{border:2px dashed var(--grey);background:#fff}
.sw.n-uncertain{border:2px dotted var(--grey);background:#fff}
.gate-mark{color:var(--info)}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
thead th{color:var(--muted);font-weight:600}
tbody th{font-weight:600}
.att{white-space:nowrap}.att.ok{color:var(--ok)}.att.bad{color:var(--bad)}.att.warn{color:var(--warn)}.att.tech{color:var(--muted)}
.muted{color:var(--muted)}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.gate-card{border:1px solid var(--line);border-left:5px solid var(--grey);border-radius:8px;padding:12px 14px}
.gate-card p{margin:4px 0}
.c-passed{border-left-color:var(--ok)}.c-retried,.c-intervened{border-left-color:var(--warn)}.c-blocked,.c-failed{border-left-color:var(--bad)}.c-reached{border-left-color:var(--info)}.c-no-gate{border-left-color:var(--grey)}
.c-not-reached,.c-uncertain{border-style:dashed;color:var(--muted)}
.attempts{margin:2px 0 4px;padding-left:18px}.attempts .when{color:var(--muted);font-size:12px}
.verdict-text{overflow-wrap:anywhere}
.prs{margin:2px 0 6px}
a{color:var(--info);overflow-wrap:anywhere}
.evidence{margin:4px 0;padding:8px 12px;border-left:3px solid var(--line);white-space:pre-line;overflow-wrap:anywhere;color:#333}
.note{margin-top:18px;padding:8px 12px;background:var(--grey-bg);border-radius:6px;font-size:13px}
footer{margin-top:28px;padding-top:8px;border-top:1px solid var(--line);color:var(--muted);font-size:12px}
@page{margin:16mm}
@media print{
body{max-width:none;padding:0;font-size:11.5pt}
h2{break-after:avoid}
.verdict,.graph,.gate-card,tr{break-inside:avoid}
.graph svg{max-height:110mm}
a{color:var(--ink);text-decoration:none}
}
@media (max-width:700px){.cards{grid-template-columns:1fr}.meta{grid-template-columns:max-content 1fr}}
`;

export function renderRunReport(run: RunDetail, opts: { generatedAt: number; timeZone?: string }): string {
  const df = new Intl.DateTimeFormat("es-MX", { ...(opts.timeZone ? { timeZone: opts.timeZone } : {}), dateStyle: "medium", timeStyle: "short" });
  const ctx: Ctx = { fmt: (t) => df.format(new Date(t)) };
  const title = `Reporte de ejecución · ${run.ticket ?? run.session}`;
  const doc = h`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${raw(CSS)}</style>
</head>
<body>
${header(run, ctx)}
${verdictSection(run)}
${graph(run)}
${timeline(run, ctx)}
${gateCards(run, ctx)}
${deliverySection(run, ctx)}
${run.legacyStages ? h`<p class="note">Corrida anterior al registro de etapas: se muestran solo las etapas registradas, en el orden del workflow actual.</p>` : ""}
<footer>Generado por Ronin a partir del registro de la ejecución · ${ctx.fmt(opts.generatedAt)}</footer>
</body>
</html>
`;
  return doc.value;
}
