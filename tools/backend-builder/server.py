#!/usr/bin/env python3
"""Web server of the Backend builder (the review app of the tables and endpoints). It uses only the Python standard library.

Start: ./server.py   then open http://127.0.0.1:8071
It listens only on the local machine and has no login.
"""

import json
import os
import py_compile
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import store  # noqa: E402

INDEX = store.APP_DIR / "static" / "index.html"
MAX_BODY = 64 * 1024
MAX_IMAGE_BODY = 12 * 1024 * 1024  # A pasted image comes as base64 in JSON.
IMAGE_CONTENT = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}


class Handler(BaseHTTPRequestHandler):
    server_version = "EndpointsViewer/1"

    def log_message(self, *args) -> None:  # Keep the terminal quiet.
        pass

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, value, status: int = 200) -> None:
        self._send(status, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self) -> None:
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        try:
            if not parts:
                self._send(200, INDEX.read_bytes(), "text/html; charset=utf-8")
            elif parts == ["api", "modules"]:
                self._json(store.list_modules())
            elif len(parts) == 3 and parts[:2] == ["api", "modules"]:
                self._json(store.get_module(parts[2]))
            elif len(parts) == 2 and parts[0] == "images":
                path = store.image_path(parts[1])
                self._send(200, path.read_bytes(), IMAGE_CONTENT[path.suffix[1:]])
            elif len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "suggestions":
                self._json(store.suggestions(parts[2]))
            elif parts == ["api", "table-names"]:
                # The tables of ops_local, for the foreign key picker of the app.
                self._json(sorted((store.database_tables() or {}).keys()))
            elif parts == ["api", "table-snapshot"]:
                name = parse_qs(url.query).get("name", [""])[0]
                snapshot = store.table_snapshot(name) if name.replace("_", "").isalnum() else None
                if snapshot is None:
                    self._json({"error": "No existe."}, 404)
                else:
                    self._json(snapshot)
            elif len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "build-state":
                self._json(store.build_state(parts[2]))
            elif parts == ["api", "tables"]:
                names = [n for n in parse_qs(url.query).get("names", [""])[0].split(",") if n]
                self._json(store.get_tables(names))
            else:
                self._json({"error": "No existe."}, 404)
        except store.StoreError as error:
            self._json({"error": str(error)}, 404)

    def do_POST(self) -> None:
        # Only this page can send changes: a page of another site cannot send JSON without a preflight.
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            self._json({"error": "Se espera JSON."}, 415)
            return
        length = int(self.headers.get("Content-Length") or 0)
        is_image = urlparse(self.path).path.rstrip("/") == "/api/images"
        if length > (MAX_IMAGE_BODY if is_image else MAX_BODY):
            self._json({"error": "El mensaje es demasiado grande."}, 413)
            return
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._json({"error": "JSON no válido."}, 400)
            return
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        try:
            # /api/images: David pastes an image in a comment.
            if is_image:
                self._json({"name": store.save_image(body.get("data"))})
                return
            # /api/modules/<module>/comment
            if len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "request":
                store.david_request(parts[2], body.get("kind"), body.get("text"))
                self._json(store.get_module(parts[2]))
                return
            # /api/modules/<module>/add-table and add-endpoint: David adds an item by hand.
            if len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "add-table":
                store.david_add_table(parts[2], body.get("name"))
                self._json(store.get_module(parts[2]))
                return
            if len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "add-endpoint":
                new_id = store.david_add_endpoint(parts[2], body.get("method"), body.get("path"), body.get("summary"), body.get("tables"))
                self._json({**store.get_module(parts[2]), "added": new_id})
                return
            if len(parts) == 4 and parts[:2] == ["api", "modules"] and parts[3] == "comment":
                store.david_comment(parts[2], "-", body.get("text"))
            # /api/modules/<module>/endpoints/<endpoint>/<action>
            # A table to review uses the same actions as an endpoint. Its id is "t:<name>".
            elif len(parts) == 6 and parts[:2] == ["api", "modules"] and parts[3] in ("endpoints", "tables"):
                module_id, endpoint_id, action = parts[2], parts[4], parts[5]
                if action == "comment":
                    store.david_comment(module_id, endpoint_id, body.get("text"))
                elif action == "approve":
                    store.david_approve(module_id, endpoint_id, body.get("revision"), body.get("text"))
                elif action == "request-changes":
                    store.david_request_changes(module_id, endpoint_id, body.get("text"))
                elif action == "edit" and parts[3] == "tables":
                    store.david_edit_table(module_id, endpoint_id, body.get("spec"), body.get("text"))
                elif action == "edit":
                    # César edits a whole endpoint: {spec, revision, note, approve}.
                    store.david_edit_endpoint(module_id, endpoint_id, body.get("spec"), body.get("revision"),
                                              body.get("note"), bool(body.get("approve")))
                else:
                    self._json({"error": "No existe."}, 404)
                    return
            else:
                self._json({"error": "No existe."}, 404)
                return
            self._json(store.get_module(parts[2]))
        except store.StoreError as error:
            self._json({"error": str(error)}, 400)


# Hot reload of the server: when server.py or store.py changes on disk, the server starts again with the new code.
# The page (static/index.html) has its own hot reload. A file with a syntax error does not stop the server:
# the old code keeps running, and the server tries again at the next change.
CODE_FILES = [Path(__file__).resolve(), Path(store.__file__).resolve()]


def _mtimes() -> list[float]:
    return [f.stat().st_mtime if f.exists() else 0.0 for f in CODE_FILES]


def _watch(server: ThreadingHTTPServer, reload: threading.Event) -> None:
    seen = _mtimes()
    while True:
        time.sleep(1)
        now = _mtimes()
        if now == seen:
            continue
        seen = now
        try:
            for f in CODE_FILES:
                py_compile.compile(str(f), doraise=True)
        except py_compile.PyCompileError as error:
            print(f"Hot reload: not loaded, the code has an error:\n{error.msg}", flush=True)
            continue
        print("Hot reload: the code changed. The server starts again.", flush=True)
        reload.set()
        server.shutdown()
        return


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address) -> None:
        # A page that closes the connection (a reload, a restart) is not an error.
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            return
        super().handle_error(request, client_address)


def main() -> None:
    config = json.loads(store.CONFIG_FILE.read_text(encoding="utf-8"))
    host, port = config.get("host", "127.0.0.1"), int(config.get("port", 8071))
    server = Server((host, port), Handler)
    print(f"Backend builder: http://{host}:{port}", flush=True)
    reload = threading.Event()
    threading.Thread(target=_watch, args=(server, reload), daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    server.server_close()
    if reload.is_set():
        os.execv(sys.executable, [sys.executable, str(CODE_FILES[0]), *sys.argv[1:]])


if __name__ == "__main__":
    main()
