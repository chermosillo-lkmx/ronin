import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sessionContract, type SessionContractDeps } from "./routes.js";
import type { BuilderStatus } from "./supervisor.js";

const status: BuilderStatus = { state: "running-own", dir: "/bb", hint: "Arráncalo a mano: cd /bb && python3 server.py" };

function setup() {
  const root = mkdtempSync(join(tmpdir(), "contract-route-"));
  const deps: SessionContractDeps = {
    readSettings: () => ({ backendBuilderDir: "/bb", apiRepos: [{ repo: "ant-liebre-api", serviceUrl: "http://127.0.0.1:8000" }, { repo: "monorepo" }] }),
    builderStatus: () => status,
    cycleDirForSession: (session) => {
      if (session.includes("/") || session.includes("..")) throw new Error("INVALID_SESSION");
      return join(root, session);
    },
  };
  const cycle = (name: string, files: Record<string, unknown>) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    for (const [file, value] of Object.entries(files)) writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  return { root, deps, cycle };
}

test("sessionContract: nombre inválido → 400", () => {
  const { root, deps } = setup();
  try {
    for (const name of ["../etc", "a/b", "", "a b"]) {
      assert.deepEqual(sessionContract(name, deps), { status: 400, body: { error: "INVALID_SESSION" } }, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessionContract: sesión desconocida → kind none, sin repo, no es repo de API", () => {
  const { root, deps } = setup();
  try {
    assert.deepEqual(sessionContract("nadie", deps), {
      status: 200,
      body: { kind: "none", prDone: false, isApiRepo: false, builder: status },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessionContract: repo de launch.json, isApiRepo y serviceUrl desde ajustes", () => {
  const { root, deps, cycle } = setup();
  try {
    cycle("s1", { "launch.json": { repo: "ant-liebre-api" }, "api-design.json": { module: "facturas" }, pr: "" });
    assert.deepEqual(sessionContract("s1", deps), {
      status: 200,
      body: { kind: "module", module: "facturas", prDone: true, repo: "ant-liebre-api", isApiRepo: true, builder: status, serviceUrl: "http://127.0.0.1:8000" },
    });
    cycle("s2", { "adopted.json": { repo: "monorepo" }, "api-design.json": { skip: "solo UI" } });
    assert.deepEqual(sessionContract("s2", deps), {
      status: 200,
      body: { kind: "skip", reason: "solo UI", prDone: false, repo: "monorepo", isApiRepo: true, builder: status },
    });
    cycle("s3", { "launch.json": { repo: "ronin" } });
    assert.deepEqual(sessionContract("s3", deps), {
      status: 200,
      body: { kind: "none", prDone: false, repo: "ronin", isApiRepo: false, builder: status },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
