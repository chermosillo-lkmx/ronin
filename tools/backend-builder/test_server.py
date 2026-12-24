"""Tests of the HTTP route POST /api/modules/<m>/endpoints/<e>/edit.

The handler of server.py runs on port 0 in a thread, with a temporary data dir (EPV_DATA_DIR).
"""

import copy
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

# Siempre un dir temporal propio: un EPV_DATA_DIR heredado podría ser el data/ real.
os.environ["EPV_DATA_DIR"] = tempfile.mkdtemp(prefix="epv-test-")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402
import store  # noqa: E402

MODULE = "lie_901"
SPEC = {
    "id": "list_fills",
    "method": "GET",
    "path": "/api/v1/businesses/{business_id}/journal_entry_fills",
    "summary": "List the fills.",
    "change": "new",
    "response": {"status": 200},
}
EDITED = {**SPEC, "summary": "List the fills of a business."}
URL = f"/api/modules/{MODULE}/endpoints/list_fills/edit"


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # setUp borra MODULES_DIR: sólo se permite el dir temporal que crea este archivo, nunca uno heredado del entorno.
        data_dir = Path(store.DATA_DIR).resolve()
        assert data_dir != (store.APP_DIR / "data").resolve(), "the tests must not use the real data dir"
        assert data_dir.parent == Path(tempfile.gettempdir()).resolve() and data_dir.name.startswith("epv-test-"), f"the tests must use their own temp data dir, not {data_dir}"
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        shutil.rmtree(store.MODULES_DIR, ignore_errors=True)
        store.put_module({"id": MODULE, "title": "LIE-901"})
        store.put_endpoints(MODULE, [copy.deepcopy(SPEC)])

    def post(self, path: str, body: dict, content_type: str = "application/json"):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            connection.request("POST", path, json.dumps(body).encode(), {"Content-Type": content_type})
            response = connection.getresponse()
            return response.status, json.loads(response.read() or b"null")
        finally:
            connection.close()

    def test_edit_returns_the_module(self):
        status, module = self.post(URL, {"spec": EDITED, "revision": 1, "note": "resumen más claro", "approve": False})
        self.assertEqual(status, 200)
        self.assertEqual(module["id"], MODULE)
        record = module["endpoints"][0]
        self.assertEqual((record["revision"], record["status"]), (2, "changes_requested"))
        self.assertTrue(record["comments"][-1]["text"].startswith("César editó list_fills: resumen más claro"))

    def test_edit_and_approve(self):
        status, module = self.post(URL, {"spec": EDITED, "revision": 1, "note": "resumen", "approve": True})
        self.assertEqual(status, 200)
        record = module["endpoints"][0]
        self.assertEqual((record["status"], record["approved_revision"]), ("approved", 2))

    def test_stale_revision_is_400(self):
        store.put_endpoints(MODULE, [{**SPEC, "summary": "Second."}], note="segunda")
        status, body = self.post(URL, {"spec": EDITED, "revision": 1, "note": "tarde", "approve": False})
        self.assertEqual(status, 400)
        self.assertIn("error", body)

    def test_needs_json(self):
        status, body = self.post(URL, {"spec": EDITED, "revision": 1, "note": "x"}, content_type="text/plain")
        self.assertEqual(status, 415)
        self.assertEqual(store.get_module(MODULE)["endpoints"][0]["revision"], 1)


if __name__ == "__main__":
    unittest.main()
