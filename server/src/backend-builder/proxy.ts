import { request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { pipeline } from "node:stream";
import type { Request, Response } from "express";
import { readBackendBuilderSettings } from "../settings.js";
import { readBuilderPort } from "./supervisor.js";

/** El builder sólo se alcanza en loopback; el puerto sale de su `config.json`, el host nunca. */
const BUILDER_HOST = "127.0.0.1";
const REQUEST_TIMEOUT_MS = 15_000;

const ID = "[a-z0-9_-]+";
const IMAGE = "[A-Za-z0-9._-]+";
const GET_ROUTES = [
  "api/modules",
  `api/modules/${ID}`,
  `api/modules/${ID}/build-state`,
  "api/tables",
  "api/table-names",
  "api/table-snapshot",
  `images/${IMAGE}`,
].map((route) => new RegExp(`^${route}$`));
const POST_ROUTES = [
  "api/images",
  `api/modules/${ID}/(?:comment|request|add-endpoint|add-table)`,
  `api/modules/${ID}/(?:endpoints|tables)/${ID}/(?:comment|approve|request-changes|edit)`,
  // Las tablas del builder tienen id `t:<nombre>` (TABLE_PREFIX de store.py) y el builder no
  // decodifica la ruta: el `t:` va crudo y sólo en el segmento de la tabla.
  `api/modules/${ID}/tables/t:${ID}/(?:comment|approve|request-changes|edit)`,
].map((route) => new RegExp(`^${route}$`));
/** Query permitida: nombres de tabla y separadores; nada de `/`, `\`, `#` ni `..`. */
const QUERY = /^[A-Za-z0-9._,=&+%-]*$/;

/**
 * ¿Puede Ronin reenviar esta petición al builder? `path` es relativo a la raíz del builder (una `/`
 * inicial opcional) y puede traer `?query`. Se mira el texto crudo, sin decodificar: un `%2e%2e` o
 * `%2F` no encaja con los ids y queda fuera.
 */
export function isAllowedBuilderRequest(method: string, path: string): boolean {
  const routes = method === "GET" ? GET_ROUTES : method === "POST" ? POST_ROUTES : null;
  if (!routes) return false;
  const relative = path.startsWith("/") ? path.slice(1) : path;
  const mark = relative.indexOf("?");
  const pathname = mark === -1 ? relative : relative.slice(0, mark);
  const query = mark === -1 ? "" : relative.slice(mark + 1);
  if (!pathname || pathname.includes("..") || !QUERY.test(query) || query.includes("..")) return false;
  return routes.some((route) => route.test(pathname));
}

/** Cabeceras que viajan al builder: sólo las que describen el cuerpo. Nada de cookies ni capability. */
const FORWARD_REQUEST_HEADERS = ["content-type", "content-length", "accept"] as const;
/** Cabeceras que vuelven al cliente. */
const FORWARD_RESPONSE_HEADERS = ["content-type", "content-length", "cache-control"] as const;

export interface BuilderProxyDeps {
  /** Puerto actual del builder (se relee en cada petición: los ajustes pueden cambiar). */
  port: () => number;
  /** Texto de «cómo arrancarlo» para el 502. */
  hint: () => string;
  timeoutMs?: number;
}

/**
 * Proxy crudo `/<ruta del builder>` → `http://127.0.0.1:<port>/<ruta>`. Montar ANTES de
 * `express.json()`: el cuerpo (imágenes de hasta 12 MB) pasa como stream sin parsear.
 */
export function createBuilderProxy(deps: BuilderProxyDeps) {
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return (req: Request, res: Response): void => {
    // `originalUrl` crudo menos el punto de montaje: `req.url` de Express colapsa `//` y escondería
    // la petición real.
    const path = req.originalUrl.slice(req.baseUrl.length);
    if (!isAllowedBuilderRequest(req.method, path)) {
      res.status(404).json({ error: "BUILDER_ROUTE_NOT_ALLOWED" });
      return;
    }
    const headers: OutgoingHttpHeaders = {};
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    const unavailable = () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(502).json({ error: "BUILDER_UNAVAILABLE", hint: deps.hint() });
    };
    const upstream = request({ host: BUILDER_HOST, port: deps.port(), method: req.method, path, headers, timeout: timeoutMs }, (reply: IncomingMessage) => {
      const out: OutgoingHttpHeaders = {};
      for (const name of FORWARD_RESPONSE_HEADERS) {
        const value = reply.headers[name];
        if (value !== undefined) out[name] = value;
      }
      res.writeHead(reply.statusCode ?? 502, out);
      // Si el builder muere a media respuesta, `pipe` dejaría `res` abierta para siempre (el timeout
      // de inactividad ya no aplica): se corta la respuesta de Ronin para que el cliente se entere.
      reply.on("aborted", () => res.destroy());
      reply.on("error", () => res.destroy());
      pipeline(reply, res, (error) => {
        if (error) res.destroy(error);
      });
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", unavailable);
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  };
}

/** Puerto del builder según los ajustes actuales. */
export function currentBuilderPort(): number {
  return readBuilderPort(readBackendBuilderSettings().backendBuilderDir);
}

/**
 * Cliente JSON del lado del server (Task 5): misma lista blanca y mismo host que el proxy. No lanza:
 * ruta prohibida → 404, builder caído o respuesta no JSON → 502.
 */
export function builderJson<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  options: { port?: number; timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  if (!isAllowedBuilderRequest(method, path)) {
    return Promise.resolve({ status: 404, body: { error: "BUILDER_ROUTE_NOT_ALLOWED" } as T });
  }
  const payload = method === "POST" ? Buffer.from(JSON.stringify(body ?? {})) : undefined;
  const headers: OutgoingHttpHeaders = { accept: "application/json" };
  if (payload) {
    headers["content-type"] = "application/json";
    headers["content-length"] = payload.length;
  }
  const port = options.port ?? currentBuilderPort();
  const relative = path.startsWith("/") ? path : `/${path}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number; body: T }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (reason: string) => finish({ status: 502, body: { error: "BUILDER_UNAVAILABLE", reason } as T });
    const upstream = request({ host: BUILDER_HOST, port, method, path: relative, headers, timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS }, (reply) => {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("error", (error) => fail(error.message));
      reply.on("end", () => {
        try {
          finish({ status: reply.statusCode ?? 502, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as T });
        } catch {
          fail("respuesta no JSON");
        }
      });
    });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", (error) => fail(error.message));
    upstream.end(payload);
  });
}
