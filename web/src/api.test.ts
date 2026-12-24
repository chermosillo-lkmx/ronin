import assert from "node:assert/strict";
import test from "node:test";
import * as api from "./api.js";

test("getMainHealth devuelve filas válidas y filtra datos corruptos o cruzados", async () => {
  const originalFetch = globalThis.fetch;
  const valid = {
    repo: "ant-liebre-api",
    sha: "a".repeat(40),
    status: "red",
    total: 87.5,
    floor: 90,
    failedCount: 3,
    measuredAt: 1_800_000_000_000,
    incident: {
      id: "ant-liebre-api@aaaaaaa",
      openedAt: 1_800_000_000_100,
      owner: { session: "cowork-main-health-api", heartbeat: 1_800_000_000_200 },
      remoteOwner: "host-a/321",
    },
  };
  try {
    globalThis.fetch = async (input) => {
      assert.equal(input, "/api/main-health");
      return new Response(JSON.stringify([
        valid,
        { ...valid, repo: "otro-repo" },
        { ...valid, sha: "ABC" },
        { ...valid, status: "yellow" },
        { ...valid, incident: { ...valid.incident, id: "otro-repo@aaaaaaa" } },
      ]));
    };

    assert.deepEqual(await (api as any).getMainHealth(), [valid]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getMainHealth distingue éxito vacío de fallos transitorios con error genérico", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify([]));
    assert.deepEqual(await api.getMainHealth(), []);
    globalThis.fetch = async () => new Response(JSON.stringify([{ repo: "cruzado" }]));
    assert.deepEqual(await api.getMainHealth(), [], "un envelope válido filtra filas corruptas");

    globalThis.fetch = async () => new Response("no", { status: 503 });
    await assert.rejects(api.getMainHealth(), /^Error: no se pudo leer salud de main$/);
    globalThis.fetch = async () => new Response("{no-json");
    await assert.rejects(api.getMainHealth(), /^Error: no se pudo leer salud de main$/);
    globalThis.fetch = async () => new Response(JSON.stringify({ rows: [] }));
    await assert.rejects(api.getMainHealth(), /^Error: no se pudo leer salud de main$/);
    globalThis.fetch = async () => { throw new Error("sin red"); };
    await assert.rejects(api.getMainHealth(), /^Error: no se pudo leer salud de main$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getHealth conserva false y trata verifyGate ausente como desconocido", async () => {
  assert.equal(typeof api.getHealth, "function");
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, verifyGate: false }));
    assert.deepEqual(await api.getHealth(), { verifyGate: false });

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }));
    assert.equal(await api.getHealth(), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getTestsRunCases returns the saved case file and null for historical runs", async () => {
  const originalFetch = globalThis.fetch;
  const file = { runId: "run-1", cases: [{ id: "::ok#0", name: "ok", status: "passed" }], truncated: false };
  try {
    globalThis.fetch = async (input) => {
      assert.equal(input, "/api/tests/runs/run-1/cases");
      return new Response(JSON.stringify(file));
    };
    assert.deepEqual(await api.getTestsRunCases("run-1"), file);

    globalThis.fetch = async () => new Response(JSON.stringify({ code: "CASES_NOT_FOUND" }), { status: 404 });
    assert.equal(await api.getTestsRunCases("run-old"), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("closeTmuxSession solicita cleanup y devuelve el reporte del servidor", async () => {
  const originalFetch = globalThis.fetch;
  const report = {
    kind: "managed" as const,
    worktree: { status: "removed" as const, path: "/worktree", branch: "ronin/cowork-clean" },
    cycleDir: { status: "removed" as const, path: "/tmp/cowork-cycle-cowork-clean" },
    containers: { removed: ["abc"], failed: [] },
  };
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "/api/sessions/cowork-clean");
      assert.equal(init?.method, "DELETE");
      assert.deepEqual(JSON.parse(String(init?.body)), { confirm: true, cleanup: true });
      return new Response(JSON.stringify({ ok: true, cleanup: report }));
    };

    assert.deepEqual(await api.closeTmuxSession("cowork-clean", { cleanup: true }), { ok: true, cleanup: report });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("memoria: cada acción llama a la ruta, el método y el cuerpo correctos", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const view = { repo: "acme-api", enabled: true, globalEnabled: true, entries: [], kbSuggestions: [], preview: { text: "", bytes: 0, maxBytes: 2048, omitted: 0 } };
  try {
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(view));
    };
    assert.deepEqual(await api.getRepoMemory("acme-api"), view);
    await api.setRepoMemoryEnabled("acme-api", false);
    await api.addRepoMemory("acme-api", { text: "Tests: usar make test-unit", kind: "comando" });
    await api.resolveRepoMemory("acme-api", "m_1", "approve");
    await api.resolveRepoMemory("acme-api", "m_2", "edit", "Texto editado");
    await api.resolveRepoMemory("acme-api", "m_3", "discard");
    await api.deleteRepoMemory("acme-api", "k_1");
    assert.deepEqual(calls, [
      { url: "/api/repos/acme-api/memory", method: "GET", body: undefined },
      { url: "/api/repos/acme-api/memory/enabled", method: "PUT", body: { enabled: false } },
      { url: "/api/repos/acme-api/memory", method: "POST", body: { text: "Tests: usar make test-unit", kind: "comando" } },
      { url: "/api/repos/acme-api/memory/m_1", method: "PATCH", body: { action: "approve" } },
      { url: "/api/repos/acme-api/memory/m_2", method: "PATCH", body: { action: "edit", text: "Texto editado" } },
      { url: "/api/repos/acme-api/memory/m_3", method: "PATCH", body: { action: "discard" } },
      { url: "/api/repos/acme-api/memory/k_1", method: "DELETE", body: undefined },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("memoria y destilación: un error del servidor llega como Error con su mensaje", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "sólo se puede aprobar una entrada pendiente", code: "MEMORY_INVALID" }), { status: 409 });
    await assert.rejects(api.resolveRepoMemory("acme-api", "m_1", "approve"), /sólo se puede aprobar una entrada pendiente/);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "ya hay una destilación en curso para esta sesión", code: "DISTILL_RUNNING" }), { status: 409 });
    await assert.rejects(api.distillSession("cowork-csv"), /ya hay una destilación en curso/);
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "/api/sessions/cowork-csv/distill");
      assert.equal(init?.method, "POST");
      return new Response(JSON.stringify({ status: "running", repo: "acme-api", at: 1 }), { status: 202 });
    };
    assert.deepEqual(await api.distillSession("cowork-csv"), { status: "running", repo: "acme-api", at: 1 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills aprendidas: cada acción llama a la ruta, el método y el cuerpo correctos", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  try {
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const url = String(input);
      if (url.startsWith("/api/skills/proposals?") || url === "/api/skills/proposals") return new Response(JSON.stringify({ proposals: [{ id: "s_1" }] }));
      return new Response(JSON.stringify({ ok: true }), { status: url.endsWith("/skill") ? 202 : 200 });
    };
    assert.deepEqual(await api.listSkillProposals(), [{ id: "s_1" }]);
    await api.listSkillProposals("acme-api");
    await api.getSkillProposal("s_1");
    await api.resolveSkillProposal("s_1", "approve", { contentHash: "sha256:abc" });
    await api.resolveSkillProposal("s_2", "edit", { content: "---\nname: x\n---\n" });
    await api.resolveSkillProposal("s_3", "discard");
    await api.getRepoSkillLearning("acme-api");
    await api.setRepoSkillLearning("acme-api", false);
    await api.proposeSessionSkill("cowork-mig");
    assert.deepEqual(calls, [
      { url: "/api/skills/proposals", method: "GET", body: undefined },
      { url: "/api/skills/proposals?repo=acme-api", method: "GET", body: undefined },
      { url: "/api/skills/proposals/s_1", method: "GET", body: undefined },
      { url: "/api/skills/proposals/s_1", method: "PATCH", body: { action: "approve", contentHash: "sha256:abc" } },
      { url: "/api/skills/proposals/s_2", method: "PATCH", body: { action: "edit", content: "---\nname: x\n---\n" } },
      { url: "/api/skills/proposals/s_3", method: "PATCH", body: { action: "discard" } },
      { url: "/api/repos/acme-api/skills/learning", method: "GET", body: undefined },
      { url: "/api/repos/acme-api/skills/learning", method: "PUT", body: { enabled: false } },
      { url: "/api/sessions/cowork-mig/skill", method: "POST", body: undefined },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills aprendidas: un error del servidor llega como Error con su mensaje y la lista falla a vacío", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "el texto que aprobaste no coincide con la propuesta guardada", code: "SKILL_STALE" }), { status: 409 });
    await assert.rejects(api.resolveSkillProposal("s_1", "approve", { contentHash: "x" }), /no coincide con la propuesta guardada/);
    await assert.rejects(api.proposeSessionSkill("cowork-mig"), /no coincide/);
    assert.deepEqual(await api.listSkillProposals(), []);
    assert.equal(await api.getRepoSkillLearning("acme-api"), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("F2: el error de resolveSkillProposal conserva el code del servidor (para poder ofrecer 'Recargar' ante SKILL_STALE)", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "el texto que aprobaste no coincide con la propuesta guardada", code: "SKILL_STALE" }), { status: 409 });
    await assert.rejects(api.resolveSkillProposal("s_1", "approve", { contentHash: "x" }), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as { code?: string }).code, "SKILL_STALE");
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("gates: getGates usa GET /api/gates", async () => {
  const originalFetch = globalThis.fetch;
  const snapshot = { running: [], queue: [], slots: { heavy: { max: 2, used: 0, free: 2 }, light: { max: 4, used: 0, free: 4 } } };
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(input, "/api/gates");
      assert.equal(init, undefined);
      return new Response(JSON.stringify(snapshot));
    };
    assert.deepEqual(await (api as any).getGates(), snapshot);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("gates: cancelGate y passGate codifican ruta y mandan confirm true", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  try {
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ ok: true }));
    };
    await (api as any).cancelGate("cowork a/b", "tests unit");
    await (api as any).passGate("cowork a/b", "pre-merge");
    assert.deepEqual(calls, [
      { url: "/api/gates/cowork%20a%2Fb/tests%20unit/cancel", method: "POST", body: { confirm: true } },
      { url: "/api/gates/cowork%20a%2Fb/pre-merge/pass", method: "POST", body: { confirm: true } },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("api.ts: el doc comment de downloadRunReport va pegado a su función, no apilado sobre la constante", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
  assert.match(source, /\*\/\nexport const REPORT_URL_REVOKE_MS = \d+;\n\n\/\*\* Descarga el reporte HTML de una ejecución[^\n]*\*\/\nexport async function downloadRunReport/);
  assert.doesNotMatch(source, /\*\/\n\/\*\*/, "sin doc comments apilados");
});

test("contrato de sesión y wrappers del builder usan /api/backend-builder", async () => {
  const originalFetch = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ kind: "none", prDone: false, isApiRepo: false, builder: { state: "stopped", dir: "/bb", hint: "h" } }));
    };
    const contract = await api.getSessionContract("mi sesión/1");
    assert.equal(contract?.kind, "none");
    assert.equal(calls[0].url, "/api/backend-builder/sessions/mi%20sesi%C3%B3n%2F1/contract");

    await api.builderGet("api/modules/m");
    assert.equal(calls[1].url, "/api/backend-builder/b/api/modules/m");
    assert.equal(calls[1].init?.method ?? "GET", "GET");

    await api.builderPost("api/modules/m/endpoints/e/edit", { spec: {}, revision: 3, note: "n", approve: true });
    assert.equal(calls[2].url, "/api/backend-builder/b/api/modules/m/endpoints/e/edit");
    assert.equal(calls[2].init?.method, "POST");
    assert.deepEqual(calls[2].init?.headers, { "Content-Type": "application/json" });
    const sent = JSON.parse(String(calls[2].init?.body));
    assert.equal(sent.approve, true);
    assert.equal(sent.revision, 3);

    assert.equal(api.builderImageUrl("foto 1.png"), "/api/backend-builder/b/images/foto%201.png");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("wrappers del builder: error HTTP lanza BuilderRequestError con status y mensaje; contrato fallido → null", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "revisión vieja" }), { status: 400 });
    await assert.rejects(api.builderPost("api/modules/m/comment", { text: "x" }), (error: unknown) => {
      assert.ok(error instanceof api.BuilderRequestError);
      assert.equal(error.status, 400);
      assert.equal(error.message, "revisión vieja");
      return true;
    });
    globalThis.fetch = async () => new Response("no", { status: 502 });
    await assert.rejects(api.builderGet("api/modules"), (error: unknown) => error instanceof api.BuilderRequestError && error.status === 502);
    assert.equal(await api.getSessionContract("s"), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("checkOpenApi: query codificada y null cuando la ruta falla", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const calls: string[] = [];
    globalThis.fetch = async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ state: "match", unchecked: ["errors"] }));
    };
    const check = await api.checkOpenApi("mi sesión", "lie_321", "create&x");
    assert.deepEqual(check, { state: "match", unchecked: ["errors"] });
    if (check?.state === "match") assert.deepEqual(check.unchecked, ["errors"]);
    assert.equal(calls[0], "/api/backend-builder/openapi-check?session=mi+sesi%C3%B3n&module=lie_321&endpoint=create%26x");
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "NO_CURRENT" }), { status: 409 });
    assert.equal(await api.checkOpenApi("s", "m", "e"), null);
    globalThis.fetch = async () => { throw new TypeError("offline"); };
    assert.equal(await api.checkOpenApi("s", "m", "e"), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
