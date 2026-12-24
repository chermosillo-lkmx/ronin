import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { builderJson, createBuilderProxy, isAllowedBuilderRequest } from "./proxy.js";

interface Seen { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }

/** Builder falso en 127.0.0.1:<puerto efímero>; nunca el :8071 real. */
async function fakeBuilder(reply: (seen: Seen, res: import("node:http").ServerResponse) => void = (_seen, res) => {
  res.writeHead(200, { "content-type": "application/json", "x-secret": "no" });
  res.end(JSON.stringify({ ok: true }));
}): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      reply(entry, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, seen };
}

async function listen(app: express.Express): Promise<{ server: Server; port: number }> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: Buffer | string): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test("lista blanca: cada ruta permitida es true", () => {
  const allowed: [string, string][] = [
    ["GET", "api/modules"],
    ["GET", "api/modules/mod-1_a"],
    ["GET", "api/modules/mod-1/build-state"],
    ["GET", "api/tables"],
    ["GET", "api/tables?names=users,orders"],
    ["GET", "api/table-names"],
    ["GET", "api/table-snapshot?name=users"],
    ["GET", "images/Foto_1.v2-x.png"],
    ["GET", "/api/modules"],
    ["POST", "api/images"],
    ["POST", "api/modules/m/comment"],
    ["POST", "api/modules/m/request"],
    ["POST", "api/modules/m/add-endpoint"],
    ["POST", "api/modules/m/add-table"],
  ];
  for (const kind of ["endpoints", "tables"]) {
    for (const action of ["comment", "approve", "request-changes", "edit"]) {
      allowed.push(["POST", `api/modules/m/${kind}/e_1-x/${action}`]);
    }
  }
  for (const [method, path] of allowed) assert.equal(isAllowedBuilderRequest(method, path), true, `${method} ${path}`);
});

test("lista blanca: acciones de una tabla con id `t:<nombre>` crudo", () => {
  for (const action of ["comment", "approve", "request-changes", "edit"]) {
    assert.equal(isAllowedBuilderRequest("POST", `api/modules/lie_321/tables/t:fill/${action}`), true, action);
    assert.equal(isAllowedBuilderRequest("POST", `/api/modules/m/tables/t:fill_line-2/${action}`), true, action);
  }
  const denied = [
    "api/modules/m/tables/t%3Afill/edit",
    "api/modules/m/tables/x:y/edit",
    "api/modules/m/tables/t:../x/edit",
    "api/modules/m/tables/t:..%2Fx/edit",
    "api/modules/m/tables/t:Fill/edit",
    "api/modules/m/tables/t:/edit",
    "api/modules/m/tables/t:fill:x/edit",
    "api/modules/m/endpoints/t:fill/edit",
    "api/modules/m/endpoints/t:fill/comment",
    "api/modules/t:m/comment",
    "api/modules/m/tables/t:fill/delete",
  ];
  for (const path of denied) assert.equal(isAllowedBuilderRequest("POST", path), false, path);
  assert.equal(isAllowedBuilderRequest("GET", "api/modules/m/tables/t:fill/edit"), false);
});

test("lista blanca: traversal, codificaciones, otras rutas y otros métodos son false", () => {
  const denied: [string, string][] = [
    ["GET", ""],
    ["GET", "/"],
    ["GET", "index.html"],
    ["GET", "static/app.js"],
    ["GET", "api/modules/../config.json"],
    ["GET", "api/modules/%2e%2e"],
    ["GET", "api/modules/a%2Fb"],
    ["GET", "images/..%2Fstore.py"],
    ["GET", "images/.."],
    ["GET", "images/a..png"],
    ["GET", "images/a%2e%2epng"],
    ["GET", "//api/modules"],
    ["GET", "api//modules"],
    ["GET", "api/modules/"],
    ["GET", "api/modules/x/suggestions"],
    ["GET", "api/modules/X"],
    ["GET", "api/images"],
    ["POST", "api/modules"],
    ["POST", "api/modules/x"],
    ["POST", "api/modules/x/suggestions"],
    ["POST", "api/modules/x/endpoints/e/delete"],
    ["POST", "api/modules/x/other/e/comment"],
    ["GET", "api/modules/x/comment"],
    ["PUT", "api/modules"],
    ["DELETE", "api/modules/x"],
    ["HEAD", "api/modules"],
    ["OPTIONS", "api/modules"],
    ["GET", "?api/modules"],
    ["GET", "api/table-names?x=/../y"],
    ["GET", "api/table-names?x=a#b"],
    ["GET", "api/modules\\x"],
    ["GET", "http://evil.com/api/modules"],
  ];
  for (const [method, path] of denied) assert.equal(isAllowedBuilderRequest(method, path), false, `${method} ${path}`);
});

function proxyApp(port: number, hint = "Arráncalo a mano: cd /bb && python3 server.py") {
  const app = express();
  app.use("/api/backend-builder/b", createBuilderProxy({ port: () => port, hint: () => hint }));
  return app;
}

test("proxy reenvía método, query, Content-Type y bytes; devuelve status y content-type", async () => {
  const builder = await fakeBuilder((_seen, res) => {
    res.writeHead(201, { "content-type": "application/json; charset=utf-8", "set-cookie": "x=1" });
    res.end("{\"saved\":true}");
  });
  const { server, port } = await listen(proxyApp(builder.port));
  try {
    const body = Buffer.from(JSON.stringify({ text: "hola ñ", revision: 3, approve: true }));
    const response = await call(port, "POST", "/api/backend-builder/b/api/modules/m/endpoints/e/edit", {
      "content-type": "application/json",
      "content-length": String(body.length),
      cookie: "sid=1",
      authorization: "Bearer x",
      "x-ronin-capability": "secret",
    }, body);
    assert.equal(response.status, 201);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(response.headers["set-cookie"], undefined);
    assert.equal(response.body.toString(), "{\"saved\":true}");
    const seen = builder.seen[0];
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/api/modules/m/endpoints/e/edit");
    assert.equal(seen.headers["content-type"], "application/json");
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers["x-ronin-capability"], undefined);
    assert.deepEqual(seen.body, body);

    const get = await call(port, "GET", "/api/backend-builder/b/api/tables?names=a,b");
    assert.equal(get.status, 201);
    assert.equal(builder.seen[1].method, "GET");
    assert.equal(builder.seen[1].url, "/api/tables?names=a,b");
  } finally {
    await close(server);
    await close(builder.server);
  }
});

test("proxy: ruta fuera de la lista → 404 BUILDER_ROUTE_NOT_ALLOWED sin tocar la red", async () => {
  const builder = await fakeBuilder();
  const { server, port } = await listen(proxyApp(builder.port));
  try {
    for (const path of ["", "/", "/api/modules/x/suggestions", "/api/modules/%2e%2e", "/images/..%2Fserver.py", "//api/modules", "/index.html"]) {
      const response = await call(port, "GET", `/api/backend-builder/b${path}`);
      assert.equal(response.status, 404, path);
      assert.deepEqual(JSON.parse(response.body.toString()), { error: "BUILDER_ROUTE_NOT_ALLOWED" }, path);
    }
    const put = await call(port, "PUT", "/api/backend-builder/b/api/modules");
    assert.equal(put.status, 404);
    assert.equal(builder.seen.length, 0);
  } finally {
    await close(server);
    await close(builder.server);
  }
});

test("proxy: builder caído → 502 BUILDER_UNAVAILABLE con hint", async () => {
  const builder = await fakeBuilder();
  const deadPort = builder.port;
  await close(builder.server);
  const { server, port } = await listen(proxyApp(deadPort, "Arráncalo a mano: cd /x && python3 server.py"));
  try {
    const response = await call(port, "GET", "/api/backend-builder/b/api/modules");
    assert.equal(response.status, 502);
    assert.deepEqual(JSON.parse(response.body.toString()), { error: "BUILDER_UNAVAILABLE", hint: "Arráncalo a mano: cd /x && python3 server.py" });
  } finally {
    await close(server);
  }
});

test("builderJson: GET y POST JSON al builder del puerto dado", async () => {
  const builder = await fakeBuilder((seen, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ echo: seen.body.length ? JSON.parse(seen.body.toString()) : null, url: seen.url }));
  });
  try {
    const get = await builderJson<{ url: string }>("GET", "api/modules/m", undefined, { port: builder.port });
    assert.deepEqual(get, { status: 200, body: { echo: null, url: "/api/modules/m" } });
    const post = await builderJson("POST", "api/modules/m/comment", { text: "hola" }, { port: builder.port });
    assert.deepEqual(post, { status: 200, body: { echo: { text: "hola" }, url: "/api/modules/m/comment" } });
    assert.equal(builder.seen[1].headers["content-type"], "application/json");
  } finally {
    await close(builder.server);
  }
});

test("builderJson: ruta no permitida → 404 sin red; builder caído → 502", async () => {
  const builder = await fakeBuilder();
  try {
    assert.deepEqual(await builderJson("GET", "api/modules/x/suggestions", undefined, { port: builder.port }), { status: 404, body: { error: "BUILDER_ROUTE_NOT_ALLOWED" } });
    assert.equal(builder.seen.length, 0);
  } finally {
    await close(builder.server);
  }
  const down = await builderJson("GET", "api/modules", undefined, { port: builder.port });
  assert.equal(down.status, 502);
  assert.equal((down.body as { error: string }).error, "BUILDER_UNAVAILABLE");
});

test("proxy: el builder muere a media respuesta → la respuesta de Ronin termina (no se cuelga)", async () => {
  const builder = await fakeBuilder((_seen, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write("{\"parcial\":");
    setTimeout(() => res.socket?.destroy(), 20);
  });
  const { server, port } = await listen(proxyApp(builder.port));
  try {
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("colgado"), 2_000);
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/api/backend-builder/b/api/modules" }, (res) => {
        res.on("data", () => {});
        res.on("end", () => { clearTimeout(timer); resolve("end"); });
        res.on("aborted", () => { clearTimeout(timer); resolve("aborted"); });
        res.on("error", () => { clearTimeout(timer); resolve("error"); });
        res.on("close", () => { clearTimeout(timer); resolve("close"); });
      });
      req.on("error", () => { clearTimeout(timer); resolve("error"); });
      req.end();
    });
    assert.notEqual(outcome, "colgado");
  } finally {
    server.closeAllConnections();
    await close(server);
    builder.server.closeAllConnections();
    await close(builder.server);
  }
});
