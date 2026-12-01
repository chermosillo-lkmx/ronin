import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "ticket-evidence-gate.sh");
const CREATED_AT = Date.parse("2026-12-01T10:00:00Z");
const BEFORE = "2026-12-01T09:59:59Z";
const AFTER = "2026-12-01T10:00:01Z";

function evidence(length = 320) {
  return `Evidencia ${"x".repeat(length)}`.slice(0, length);
}

function linearIssue(comments) {
  return { data: { issue: { comments: { nodes: comments } } } };
}

function clickupComments(comments) {
  return { comments };
}

function fixture(t, launch = {}, responses = {}) {
  const root = mkdtempSync(join(tmpdir(), "ticket-evidence-gate-"));
  const cycle = join(root, "cycle");
  const fakeBin = join(root, "bin");
  const curlLog = join(root, "curl.log");
  mkdirSync(cycle);
  mkdirSync(fakeBin);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(cycle, "launch.json"), JSON.stringify({
    createdAt: CREATED_AT,
    request: "",
    name: "cowork-test",
    inputs: {},
    origin: "",
    ...launch,
  }));

  const fakeCurl = join(fakeBin, "curl");
  writeFileSync(fakeCurl, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CURL_LOG, JSON.stringify(args) + "\\n");
const url = args.find((arg) => /^https?:/.test(arg)) || "";
let tracker;
let id;
if (url.includes("api.linear.app")) {
  tracker = "linear";
  const dataIndex = args.indexOf("--data");
  const payload = JSON.parse(args[dataIndex + 1]);
  id = payload.query.match(/issue\\(id:\\s*"([A-Z][A-Z0-9]{1,9}-\\d+)"\\)/)?.[1];
} else if (url.includes("api.clickup.com")) {
  tracker = "clickup";
  id = url.match(/\\/task\\/([^/]+)\\/comment/)?.[1];
}
if (process.env.FAKE_CURL_FAIL_TRACKER === tracker) {
  process.stderr.write("simulated API outage\\n");
  process.exit(7);
}
const responses = JSON.parse(process.env.FAKE_CURL_RESPONSES || "{}");
const response = responses[tracker]?.[id];
process.stdout.write(JSON.stringify(response ?? { error: "unexpected request", tracker, id }));
`);
  chmodSync(fakeCurl, 0o755);

  const run = ({ linearToken = "lin_test", clickupToken = "cu_test", env = {} } = {}) => {
    const childEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      COWORK_ENV_FILE: "/dev/null",
      FAKE_CURL_LOG: curlLog,
      FAKE_CURL_RESPONSES: JSON.stringify(responses),
      COWORK_LINEAR_TOKEN: linearToken,
      COWORK_CLICKUP_TOKEN: clickupToken,
      ...env,
    };
    if (linearToken === null) delete childEnv.COWORK_LINEAR_TOKEN;
    if (clickupToken === null) delete childEnv.COWORK_CLICKUP_TOKEN;
    const result = spawnSync("bash", [GATE, cycle], { encoding: "utf8", env: childEnv });
    return { code: result.status, out: result.stdout + result.stderr };
  };

  const calls = () => existsSync(curlLog)
    ? readFileSync(curlLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];

  return { run, calls, cycle };
}

function urls(calls) {
  return calls.map((args) => args.find((arg) => /^https?:/.test(arg)));
}

test("Linear acepta evidencia nueva y autentica sin prefijo Bearer", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": linearIssue([{ body: evidence(), createdAt: AFTER, user: null }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /ENG-42.*comentario de evidencia presente/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: PASS\s*$/);
  assert.deepEqual(urls(fx.calls()), ["https://api.linear.app/graphql"]);
  assert.ok(fx.calls()[0].includes("Authorization: lin_test"), JSON.stringify(fx.calls()[0]));
  assert.ok(!fx.calls()[0].includes("Authorization: Bearer lin_test"), JSON.stringify(fx.calls()[0]));
  const args = fx.calls()[0];
  assert.ok(args.includes("POST"), JSON.stringify(args));
  assert.ok(args.includes("Content-Type: application/json"), JSON.stringify(args));
  assert.deepEqual(args.slice(args.indexOf("--max-time"), args.indexOf("--max-time") + 2), ["--max-time", "30"]);
  assert.equal(
    JSON.parse(args[args.indexOf("--data") + 1]).query,
    'query { issue(id: "ENG-42") { comments { nodes { body createdAt } } } }',
  );
});

test("Linear rechaza un comentario anterior al arranque", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": linearIssue([{ body: evidence(), createdAt: BEFORE }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*sin comentario de evidencia/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
});

test("Linear rechaza un comentario corto", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": linearIssue([{ body: "Evidencia insuficiente", createdAt: AFTER }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*sin comentario de evidencia/);
});

test("Linear sin token falla cerrado y nombra COWORK_LINEAR_TOKEN", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } });

  const result = fx.run({ linearToken: null });

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /COWORK_LINEAR_TOKEN/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
  assert.deepEqual(fx.calls(), []);
});

test("Linear falla cerrado cuando el issue no existe", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": { data: { issue: null } } },
  });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*no pude leer los comentarios en Linear/);
});

test("Linear muestra los errores GraphQL y falla cerrado", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": { errors: [{ message: "x" }] } },
  });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*x/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
});

test("Linear detecta tickets explícitos en origin y URL", (t) => {
  const fx = fixture(t, {
    origin: "linear:ENG-7",
    request: "Revisa https://linear.app/acme/issue/ENG-8/slug",
  }, {
    linear: {
      "ENG-7": linearIssue([{ body: evidence(), createdAt: AFTER }]),
      "ENG-8": linearIssue([{ body: evidence(), createdAt: AFTER }]),
    },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.equal(fx.calls().length, 2, JSON.stringify(fx.calls()));
  const payloads = fx.calls().map((args) => JSON.parse(args[args.indexOf("--data") + 1]).query).join("\n");
  assert.match(payloads, /ENG-7/);
  assert.match(payloads, /ENG-8/);
});

test("Linear detecta una URL seguida de query, fragmento y cierre Markdown", (t) => {
  const fx = fixture(t, {
    request: "Revisa [ENG-9](https://linear.app/acme/issue/ENG-9?focus=comments#activity)",
  }, {
    linear: { "ENG-9": linearIssue([{ body: evidence(), createdAt: AFTER }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.deepEqual(urls(fx.calls()), ["https://api.linear.app/graphql"]);
  const args = fx.calls()[0];
  assert.match(JSON.parse(args[args.indexOf("--data") + 1]).query, /ENG-9/);
});

test("Linear no acepta un ID parcial dentro de una pseudo-URL", (t) => {
  const fx = fixture(t, {
    request: "El texto https://linear.app/acme/issue/ENG-9_suffix no es una URL de issue válida.",
  });

  const result = fx.run({ linearToken: null, clickupToken: null });

  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /no declara ningún ticket/);
  assert.deepEqual(fx.calls(), []);
});

test("Linear detecta URLs entre comillas o backticks", (t) => {
  const fx = fixture(t, {
    request: 'Revisa "https://linear.app/acme/issue/ENG-10" y `https://linear.app/acme/issue/ENG-10`.',
  }, {
    linear: { "ENG-10": linearIssue([{ body: evidence(), createdAt: AFTER }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.equal(fx.calls().length, 1, JSON.stringify(fx.calls()));
  const args = fx.calls()[0];
  assert.match(JSON.parse(args[args.indexOf("--data") + 1]).query, /ENG-10/);
});

test("texto libre con identificadores parecidos no declara tickets", (t) => {
  const fx = fixture(t, {
    request: "Mantén UTF-8, SHA-256, WCAG-2 y menciona ENG-42 sólo como ejemplo.",
  });

  const result = fx.run({ linearToken: null, clickupToken: null });

  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /no declara ningún ticket/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: PASS\s*$/);
  assert.deepEqual(fx.calls(), []);
});

test("un ciclo mixto verifica ClickUp y Linear", (t) => {
  const fx = fixture(t, { inputs: { tickets: ["86abc1234", "ENG-42"] } }, {
    clickup: {
      "86abc1234": clickupComments([{ date: String(CREATED_AT + 1000), comment_text: evidence(), user: { username: "Lin" } }]),
    },
    linear: { "ENG-42": linearIssue([{ body: evidence(), createdAt: AFTER }]) },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /86abc1234.*comentario de evidencia presente/);
  assert.match(result.out, /ENG-42.*comentario de evidencia presente/);
  assert.deepEqual(urls(fx.calls()).sort(), [
    "https://api.clickup.com/api/v2/task/86abc1234/comment",
    "https://api.linear.app/graphql",
  ]);
});

test("un ciclo mixto falla si Linear no tiene evidencia", (t) => {
  const fx = fixture(t, { inputs: { tickets: ["86abc1234", "ENG-42"] } }, {
    clickup: {
      "86abc1234": clickupComments([{ date: String(CREATED_AT + 1000), comment_text: evidence() }]),
    },
    linear: { "ENG-42": linearIssue([]) },
  });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*sin comentario de evidencia/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
});

test("sólo ClickUp no exige COWORK_LINEAR_TOKEN", (t) => {
  const fx = fixture(t, { inputs: { ticket: "86abc1234" } }, {
    clickup: {
      "86abc1234": clickupComments([{ date: String(CREATED_AT + 1000), comment_text: evidence() }]),
    },
  });

  const result = fx.run({ linearToken: null });

  assert.equal(result.code, 0, result.out);
  assert.doesNotMatch(result.out, /COWORK_LINEAR_TOKEN/);
});

test("sólo Linear no exige COWORK_CLICKUP_TOKEN", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } }, {
    linear: { "ENG-42": linearIssue([{ body: evidence(), createdAt: AFTER }]) },
  });

  const result = fx.run({ clickupToken: null });

  assert.equal(result.code, 0, result.out);
  assert.doesNotMatch(result.out, /COWORK_CLICKUP_TOKEN/);
  assert.deepEqual(urls(fx.calls()), ["https://api.linear.app/graphql"]);
});

test("ClickUp conserva el comportamiento actual", (t) => {
  const fx = fixture(t, { request: "Implementa el ticket CU-86abc1234" }, {
    clickup: {
      "86abc1234": clickupComments([{ date: String(CREATED_AT + 1000), comment_text: evidence(), user: { username: "Lin" } }]),
    },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /86abc1234.*de Lin/);
  assert.deepEqual(urls(fx.calls()), ["https://api.clickup.com/api/v2/task/86abc1234/comment"]);
});

test("ClickUp detecta un ticket explícito en origin", (t) => {
  const fx = fixture(t, { origin: "clickup:86abc1234" }, {
    clickup: {
      "86abc1234": clickupComments([{ date: String(CREATED_AT + 1000), comment_text: evidence() }]),
    },
  });

  const result = fx.run();

  assert.equal(result.code, 0, result.out);
  assert.deepEqual(urls(fx.calls()), ["https://api.clickup.com/api/v2/task/86abc1234/comment"]);
});

test("Linear falla cerrado cuando curl no alcanza la API", (t) => {
  const fx = fixture(t, { inputs: { ticket: "ENG-42" } });

  const result = fx.run({ env: { FAKE_CURL_FAIL_TRACKER: "linear" } });

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /ENG-42.*simulated API outage/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
});

test("createdAt inválido falla con la línea final del gate", (t) => {
  const fx = fixture(t, { createdAt: "no-es-un-timestamp", inputs: { ticket: "ENG-42" } });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /createdAt/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
  assert.doesNotMatch(result.out, /Traceback/);
});

test("createdAt no positivo falla antes de consultar APIs", (t) => {
  const fx = fixture(t, { createdAt: -1, inputs: { ticket: "ENG-42" } });

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /createdAt/);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
  assert.deepEqual(fx.calls(), []);
});

test("launch.json que no es objeto falla sin traceback", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.cycle, "launch.json"), "null\n");

  const result = fx.run();

  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /launch\.json.*objeto/i);
  assert.match(result.out, /TICKET-EVIDENCE-GATE: FAIL\s*$/);
  assert.doesNotMatch(result.out, /Traceback/);
});
