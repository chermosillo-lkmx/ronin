import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

export type BuilderState = "running-own" | "running-external" | "starting" | "failed" | "stopped";
export interface BuilderStatus { state: BuilderState; dir: string; error?: string; hint: string }

export interface BuilderSupervisorDeps {
  /** Carpeta del builder (con `server.py`). */
  dir: string;
  /** ¿Responde ya el puerto del builder? */
  probe: () => Promise<boolean>;
  spawn?: typeof nodeSpawn;
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  existsDir?: (dir: string) => boolean;
  /** Entorno del hijo; el desktop ya pasa el PATH de login en `process.env`. */
  env?: NodeJS.ProcessEnv;
}

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const STABLE_MS = 60_000;
const HEALTH_INTERVAL_MS = 15_000;
const RETRY_MIN_MS = 60_000;
const KILL_GRACE_MS = 3_000;
const READY_ATTEMPTS = 40;
const READY_INTERVAL_MS = 250;

/** Puerto del builder según su `config.json` (127.0.0.1:8071 por defecto). */
export function readBuilderPort(dir: string): number {
  try {
    const port = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))?.port;
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch { /* sin config legible: puerto por defecto */ }
  return 8071;
}

/** `GET /api/modules` con plazo corto; cualquier respuesta HTTP 2xx cuenta como «está vivo». */
export function createBuilderProbe(dir: string, timeoutMs = 800): () => Promise<boolean> {
  return () => new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port: readBuilderPort(dir), path: "/api/modules", method: "GET", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 300);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

/**
 * Mantiene vivo el backend builder: si ya responde (arrancado a mano) no lo toca; si no, lo lanza
 * y lo reinicia con backoff. Nunca mata un proceso que no lanzó.
 */
export function createBuilderSupervisor(deps: BuilderSupervisorDeps) {
  const launch = deps.spawn ?? nodeSpawn;
  const now = deps.now ?? Date.now;
  const schedule = deps.setTimeout ?? setTimeout;
  const unschedule = deps.clearTimeout ?? clearTimeout;
  const dirExists = deps.existsDir ?? existsSync;
  const hint = `Arráncalo a mano: cd ${deps.dir} && python3 server.py`;

  let state: BuilderState = "stopped";
  let error: string | undefined;
  let child: ChildProcess | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let attempt = 0;
  let healthTimer: ReturnType<typeof setTimeout> | undefined;
  let lastLaunchAt = Number.NEGATIVE_INFINITY;
  let ticking = false;

  const fail = (message: string) => { state = "failed"; error = message; };

  async function waitReady(mine: ChildProcess): Promise<void> {
    for (let i = 0; i < READY_ATTEMPTS; i++) {
      if (stopped || child !== mine) return;
      if (await deps.probe()) {
        if (stopped || child !== mine) return;
        state = "running-own"; error = undefined; return;
      }
      await new Promise<void>((resolve) => { schedule(resolve, READY_INTERVAL_MS); });
    }
    if (!stopped && child === mine && state === "starting") fail("el builder no respondió tras arrancar");
  }

  async function spawnChild(): Promise<void> {
    state = "starting";
    const startedAt = now();
    lastLaunchAt = startedAt;
    let proc: ChildProcess;
    try {
      proc = launch("python3", ["server.py"], { cwd: deps.dir, env: deps.env ?? process.env, stdio: "ignore" });
    } catch (e) { fail(`no pude lanzar python3: ${(e as Error).message}`); return; }
    child = proc;
    proc.on("error", (e: NodeJS.ErrnoException) => {
      if (child !== proc) return;
      child = undefined;
      fail(e.code === "ENOENT" ? "python3 no está en el PATH" : `python3 falló: ${e.message}`);
    });
    proc.on("exit", (code, signal) => {
      if (child !== proc) return;
      child = undefined;
      if (stopped) return;
      if (now() - startedAt >= STABLE_MS) attempt = 0;
      const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** attempt);
      attempt += 1;
      state = "starting";
      error = `el builder terminó (${signal ?? `código ${code}`}); reintento en ${Math.round(delay / 1000)} s`;
      restartTimer = schedule(() => { restartTimer = undefined; if (!stopped) void spawnChild(); }, delay);
    });
    await waitReady(proc);
  }

  /** Camino común de arranque: carpeta, ¿ya responde alguien?, si no lanzar el propio. */
  async function begin(): Promise<void> {
    lastLaunchAt = now();
    if (!dirExists(deps.dir)) { fail(`no existe la carpeta del builder: ${deps.dir}`); return; }
    if (await deps.probe()) { state = "running-external"; error = undefined; return; }
    if (stopped) return;
    await spawnChild();
  }

  function armHealth(): void {
    if (healthTimer) unschedule(healthTimer);
    healthTimer = schedule(() => { healthTimer = undefined; void tick(); }, HEALTH_INTERVAL_MS);
  }

  /** Vigilancia cada 15 s: relanza si el externo murió, marca colgado al propio y se recupera. */
  async function tick(): Promise<void> {
    if (stopped || ticking) return;
    ticking = true;
    try {
      if (state === "running-external") {
        if (!(await deps.probe()) && !stopped && !child) await spawnChild();
      } else if (state === "running-own") {
        if (!(await deps.probe()) && !stopped && child) fail("no responde");
      } else if (state === "failed") {
        if (child) {
          if (await deps.probe()) { if (!stopped && child) { state = "running-own"; error = undefined; } }
        } else if (now() - lastLaunchAt >= RETRY_MIN_MS) {
          await begin();
        }
      }
    } catch (e) { fail((e as Error).message); }
    finally { ticking = false; if (!stopped) armHealth(); }
  }

  return {
    async start(): Promise<void> {
      stopped = false;
      armHealth();
      await begin();
    },
    /** Para la vigilancia y mata sólo el hijo propio; resuelve cuando salió (o tras el SIGKILL). */
    stop(): Promise<void> {
      stopped = true;
      if (healthTimer) { unschedule(healthTimer); healthTimer = undefined; }
      if (restartTimer) { unschedule(restartTimer); restartTimer = undefined; }
      const own = child;
      child = undefined;
      state = "stopped";
      error = undefined;
      if (!own) return Promise.resolve();
      return new Promise<void>((resolveStop) => {
        let exited = false;
        own.once("exit", () => { exited = true; resolveStop(); });
        own.kill("SIGTERM");
        // Sin `detached`: si Ronin muere a la fuerza no hay quien limpie, así que se escala a SIGKILL.
        schedule(() => { if (!exited) own.kill("SIGKILL"); resolveStop(); }, KILL_GRACE_MS);
      });
    },
    status(): BuilderStatus {
      return { state, dir: deps.dir, ...(error ? { error } : {}), hint };
    },
  };
}
export type BuilderSupervisor = ReturnType<typeof createBuilderSupervisor>;
