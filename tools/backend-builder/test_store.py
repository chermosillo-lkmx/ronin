"""Tests of store.py: `current`, the full edit of an endpoint by César, and the missing `current` notice.

Run: python3 -m unittest discover -s tools/backend-builder -p 'test_*.py'
They use a temporary data dir (EPV_DATA_DIR), never data/.
"""

import copy
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

# Siempre un dir temporal propio: un EPV_DATA_DIR heredado podría ser el data/ real.
os.environ["EPV_DATA_DIR"] = tempfile.mkdtemp(prefix="epv-test-")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import store  # noqa: E402

MODULE = "lie_900"


def endpoint(**changes) -> dict:
    spec = {
        "id": "list_fills",
        "method": "GET",
        "path": "/api/v1/businesses/{business_id}/journal_entry_fills",
        "summary": "List the fills.",
        "change": "new",
        "body": {"fields": [{"name": "page", "type": "integer", "required": False}]},
        "response": {"status": 200, "example": {"items": []}},
    }
    spec.update(changes)
    return spec


def today() -> dict:
    return endpoint(path="/api/v1/businesses/{business_id}/journal-entry-fills", summary="How it is today.")


class StoreTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # setUp borra MODULES_DIR: sólo se permite el dir temporal que crea este archivo, nunca uno heredado del entorno.
        data_dir = Path(store.DATA_DIR).resolve()
        assert data_dir != (store.APP_DIR / "data").resolve(), "the tests must not use the real data dir"
        assert data_dir.parent == Path(tempfile.gettempdir()).resolve() and data_dir.name.startswith("epv-test-"), f"the tests must use their own temp data dir, not {data_dir}"

    def setUp(self):
        shutil.rmtree(store.MODULES_DIR, ignore_errors=True)
        store.put_module({"id": MODULE, "title": "LIE-900"})

    def record(self, endpoint_id: str = "list_fills") -> dict:
        return next(e for e in store.get_module(MODULE)["endpoints"] if e["id"] == endpoint_id)

    def publish(self, spec: dict, note: str = "") -> None:
        store.put_endpoints(MODULE, [copy.deepcopy(spec)], note)

    # ------------------------------------------------------------ current

    def test_put_endpoint_keeps_current(self):
        self.publish({**endpoint(change="change"), "current": today()})
        record = self.record()
        self.assertEqual(record["current"], today())
        self.assertNotIn("current", record["spec"])

    def test_current_skips_naming_rules(self):
        self.publish({**endpoint(change="change"), "current": today()})  # current.path has '-': accepted.
        with self.assertRaises(store.StoreError):
            self.publish(endpoint(id="other", path="/api/v1/journal-entry-fills"))

    def test_current_needs_the_shape_of_a_spec(self):
        with self.assertRaises(store.StoreError):
            self.publish({**endpoint(change="change"), "current": {"id": "list_fills", "method": "GET"}})

    def test_missing_current_is_pending(self):
        self.publish(endpoint(change="change"))
        items = store.pending(MODULE)["pending"]
        found = [i for i in items if i.get("kind") == "missing-current"]
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["endpoint"], "list_fills")
        self.assertEqual(found[0]["text"], "Publica `current`: el endpoint dice change y no trae cómo es hoy.")

    def test_current_is_not_pending_when_published(self):
        self.publish({**endpoint(change="change"), "current": today()})
        kinds = [i.get("kind") for i in store.pending(MODULE)["pending"]]
        self.assertNotIn("missing-current", kinds)

    def test_new_revision_without_current_keeps_it(self):
        self.publish({**endpoint(change="change"), "current": today()})
        self.publish(endpoint(change="change", summary="Other text."), note="cambio de texto")
        self.assertEqual(self.record()["current"], today())

    def test_export_includes_current(self):
        self.publish({**endpoint(change="change"), "current": today()})
        store.david_approve(MODULE, "list_fills", 1)
        out = json.loads(store.export(MODULE).read_text(encoding="utf-8"))
        self.assertEqual(out["endpoints"][0]["current"], today())

    # ------------------------------------------------------------ César edits an endpoint

    def edited(self) -> dict:
        return endpoint(body={"fields": [{"name": "page_number", "type": "integer", "required": False}]})

    def test_spec_changed_fields(self):
        old = endpoint()
        new = {**endpoint(summary="Other."), "group": "Fills"}
        del new["body"]
        self.assertEqual(store.spec_changed_fields(old, new), ["summary", "group", "body"])

    def test_edit_saves_revision_for_agent(self):
        self.publish(endpoint())
        old = self.record()["spec"]
        changed = store.david_edit_endpoint(MODULE, "list_fills", self.edited(), revision=1, note="renombro campo", approve=False)
        self.assertEqual(changed, ["body"])
        record = self.record()
        self.assertEqual(record["revision"], 2)
        self.assertEqual(record["status"], store.CHANGES_REQUESTED)
        self.assertEqual(record["previous_spec"], old)
        self.assertEqual(record["spec"], self.edited())
        self.assertEqual(record["history"][-1]["author"], "david")
        comment = record["comments"][-1]
        self.assertEqual((comment["author"], comment["kind"], comment["handled"]), ("david", "edit", False))
        self.assertTrue(comment["text"].startswith("César editó list_fills: renombro campo"))
        self.assertIn("Campos cambiados: body", comment["text"])
        self.assertNotIn("Ya aprobado", comment["text"])
        items = [i for i in store.pending(MODULE)["pending"] if i.get("endpoint") == "list_fills"]
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]["feedback"][0]["text"].startswith("César editó list_fills"))

    def test_edit_and_approve(self):
        self.publish(endpoint())
        store.david_edit_endpoint(MODULE, "list_fills", self.edited(), revision=1, note="renombro campo", approve=True)
        record = self.record()
        self.assertEqual(record["status"], store.APPROVED)
        self.assertEqual(record["approved_revision"], 2)
        self.assertTrue(record["approved_at"])
        comment = record["comments"][-1]
        self.assertFalse(comment["handled"])
        self.assertIn("Ya aprobado: ajusta el plan; si ves un problema, dilo en un comentario.", comment["text"])
        self.assertTrue(any(i.get("endpoint") == "list_fills" for i in store.pending(MODULE)["pending"]))

    def test_edit_rejects_stale_revision(self):
        self.publish(endpoint())
        self.publish(endpoint(summary="Second."), note="segunda")
        before = self.record()
        with self.assertRaises(store.StoreError):
            store.david_edit_endpoint(MODULE, "list_fills", self.edited(), revision=1, note="tarde", approve=False)
        self.assertEqual(self.record(), before)

    def test_edit_rejects_id_change_and_bad_names(self):
        self.publish(endpoint())
        with self.assertRaises(store.StoreError):
            store.david_edit_endpoint(MODULE, "list_fills", endpoint(id="other"), revision=1, note="x", approve=False)
        with self.assertRaises(store.StoreError):
            store.david_edit_endpoint(MODULE, "list_fills", endpoint(path="/api/v1/journal-entry-fills"), revision=1, note="x", approve=False)
        self.assertEqual(self.record()["revision"], 1)

    def test_edit_needs_a_note(self):
        self.publish(endpoint())
        with self.assertRaises(store.StoreError):
            store.david_edit_endpoint(MODULE, "list_fills", self.edited(), revision=1, note="  ", approve=False)

    def test_edit_no_changes(self):
        self.publish(endpoint())
        with self.assertRaises(store.StoreError) as raised:
            store.david_edit_endpoint(MODULE, "list_fills", endpoint(), revision=1, note="nada", approve=False)
        self.assertEqual(str(raised.exception), "No hay cambios.")

    def test_edit_keeps_current(self):
        self.publish({**endpoint(change="change"), "current": today()})
        store.david_edit_endpoint(MODULE, "list_fills", {**self.edited(), "change": "change"}, revision=1, note="campo", approve=False)
        record = self.record()
        self.assertEqual(record["current"], today())
        self.assertNotIn("current", record["spec"])

    def test_edit_rejects_a_table(self):
        self.publish(endpoint())
        with self.assertRaises(store.StoreError):
            store.david_edit_endpoint(MODULE, "t:journal_entry_fill", self.edited(), revision=1, note="x", approve=False)

    def test_agent_publishes_on_top_of_the_edit(self):
        self.publish(endpoint())
        store.david_edit_endpoint(MODULE, "list_fills", self.edited(), revision=1, note="renombro campo", approve=False)
        self.publish({**self.edited(), "summary": "Taken."}, note="la tomo")
        record = self.record()
        self.assertEqual((record["revision"], record["status"]), (3, store.IN_REVIEW))
        self.assertEqual(store.pending(MODULE)["pending"], [])

    # ------------------------------------------------------------ compatibility

    def test_old_module_reads(self):
        old = {
            "id": "old_module", "title": "Old", "created_at": "2026-12-01T00:00:00Z", "sent_at": None,
            "comments": [], "version": 3,
            "endpoints": [{
                "id": "list_fills", "spec": endpoint(change="change"), "previous_spec": None, "revision": 1,
                "status": "in_review", "change_note": "", "comments": [],
                "history": [{"revision": 1, "at": "2026-12-01T00:00:00Z", "note": "First version.", "spec": endpoint(change="change")}],
            }],
        }
        store.MODULES_DIR.mkdir(parents=True, exist_ok=True)
        (store.MODULES_DIR / "old_module.json").write_text(json.dumps(old), encoding="utf-8")
        module = store.get_module("old_module")
        self.assertIsNone(module["endpoints"][0].get("current"))
        kinds = [i.get("kind") for i in store.pending("old_module")["pending"]]
        self.assertEqual(kinds, ["missing-current"])


if __name__ == "__main__":
    unittest.main()
