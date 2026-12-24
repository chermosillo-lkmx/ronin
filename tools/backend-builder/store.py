"""File store of the endpoints viewer.

One JSON file holds one module: data/modules/<module_id>.json.
The web server and the CLI both use this file. A lock file prevents two writes at the same time.
"""

from __future__ import annotations

import base64
import binascii
import copy
import fcntl
import json
import os
import re
import subprocess
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("EPV_DATA_DIR", APP_DIR / "data"))
MODULES_DIR = DATA_DIR / "modules"
HANDOFF_DIR = DATA_DIR / "handoff"
IMAGES_DIR = DATA_DIR / "images"
CONFIG_FILE = APP_DIR / "config.json"

METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
TABLE_EFFECTS = ("insert", "update", "delete", "read")
ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]*$")

# Endpoint states.
IN_REVIEW = "in_review"  # David must look at it.
CHANGES_REQUESTED = "changes_requested"  # David asked for a change. The analyst must act.
APPROVED = "approved"  # David approved the current revision.


class StoreError(Exception):
    """An error that the caller shows to the person."""


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check_id(value: str, what: str) -> str:
    if not isinstance(value, str) or not ID_PATTERN.match(value):
        raise StoreError(f"{what} must be lower case letters, digits, '-' or '_': {value!r}")
    return value


def module_path(module_id: str) -> Path:
    return MODULES_DIR / f"{check_id(module_id, 'module id')}.json"


@contextmanager
def _lock():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with open(DATA_DIR / ".lock", "w") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def _read(module_id: str) -> dict:
    path = module_path(module_id)
    if not path.exists():
        raise StoreError(f"module not found: {module_id}")
    return json.loads(path.read_text(encoding="utf-8"))


def _write(module: dict) -> None:
    MODULES_DIR.mkdir(parents=True, exist_ok=True)
    module["updated_at"] = now()
    module["version"] = module.get("version", 0) + 1
    path = module_path(module["id"])
    fd, tmp = tempfile.mkstemp(dir=MODULES_DIR, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(module, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp, path)


@contextmanager
def _edit(module_id: str):
    """Read a module, let the caller change it, and write it back."""
    with _lock():
        module = _read(module_id)
        yield module
        _write(module)


# ---------------------------------------------------------------- read


def list_modules() -> list[dict]:
    if not MODULES_DIR.exists():
        return []
    result = []
    for path in sorted(MODULES_DIR.glob("*.json")):
        module = json.loads(path.read_text(encoding="utf-8"))
        result.append(
            {
                "id": module["id"],
                "title": module.get("title", module["id"]),
                "status": module_status(module),
                "counts": counts(module),
                "updated_at": module.get("updated_at"),
                "version": module.get("version", 0),
            }
        )
    return result


def get_module(module_id: str) -> dict:
    module = _read(module_id)
    module.setdefault("tables", [])
    module["status"] = module_status(module)
    module["counts"] = counts(module)
    module["table_counts"] = counts(module, "tables")
    # The tables that the endpoints use. A table that OpsAnalyst did not publish yet shows as "not published".
    published = {t["spec"]["name"] for t in module["tables"]}
    used = []
    for endpoint in module["endpoints"]:
        for table in endpoint["spec"].get("tables", []):
            if table["name"] not in used:
                used.append(table["name"])
    module["table_refs"] = used
    module["tables_missing"] = [name for name in used if name not in published]
    return module


def counts(module: dict, kind: str = "endpoints") -> dict:
    result = {IN_REVIEW: 0, CHANGES_REQUESTED: 0, APPROVED: 0, "total": 0}
    for endpoint in module.get(kind, []):
        result[endpoint["status"]] += 1
        result["total"] += 1
    return result


def module_status(module: dict) -> str:
    """empty, in_review, validated or sent_to_build."""
    endpoints = module["endpoints"]
    items = endpoints + module.get("tables", [])
    if not endpoints:
        return "empty"
    if any(e["status"] != APPROVED for e in items) or _open(module["comments"]):
        return "in_review"
    if any(_open(e["comments"]) for e in items):
        return "in_review"
    return "sent_to_build" if module.get("sent_at") else "validated"


def _open(comments: list[dict]) -> list[dict]:
    return [c for c in comments if c["author"] == "david" and not c["handled"]]


def pending(module_id: str) -> dict:
    """The feedback of David that the analyst did not answer."""
    module = get_module(module_id)
    items = []
    for comment in _open(module["comments"]):
        item = {"endpoint": "-", "kind": comment["kind"], "text": comment["text"], "at": comment["at"]}
        if comment["kind"] == "request":
            item["request"] = comment.get("request")
        items.append(item)
    for endpoint in module["endpoints"] + module["tables"]:
        open_comments = _open(endpoint["comments"])
        if not open_comments and endpoint["status"] != CHANGES_REQUESTED:
            continue
        is_table = endpoint["id"].startswith(TABLE_PREFIX)
        items.append(
            {
                "endpoint": endpoint["id"],
                "method": "TABLE" if is_table else endpoint["spec"]["method"],
                "path": endpoint["spec"]["name"] if is_table else endpoint["spec"]["path"],
                "status": endpoint["status"],
                "revision": endpoint["revision"],
                "feedback": [
                    {"kind": c["kind"], "text": c["text"], "at": c["at"], "revision": c["revision"]}
                    for c in open_comments
                ],
            }
        )
    # An endpoint that changes one that exists must say how it is today: the review compares both.
    for endpoint in module["endpoints"]:
        if endpoint["spec"].get("change") == "change" and not endpoint.get("current"):
            items.append({"kind": "missing-current", "endpoint": endpoint["id"], "text": MISSING_CURRENT})
    return {
        "module": module_id,
        "status": module["status"],
        "counts": module["counts"],
        "pending": items,
    }


MISSING_CURRENT = "Publica `current`: el endpoint dice change y no trae cómo es hoy."


# ---------------------------------------------------------------- analyst


def put_module(data: dict) -> dict:
    """Create a module, or change its title, summary and notes."""
    module_id = check_id(data.get("id"), "module id")
    with _lock():
        path = module_path(module_id)
        if path.exists():
            module = _read(module_id)
        else:
            module = {
                "id": module_id,
                "created_at": now(),
                "endpoints": [],
                "comments": [],
                "sent_at": None,
            }
        for key in ("title", "summary", "notes"):
            if key in data:
                module[key] = data[key]
        module.setdefault("title", module_id)
        _write(module)
    return module


# Liebre naming rule (2026-12-23): every path segment is snake_case, never '-', and whole words.
_SEGMENT = re.compile(r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
_PARAM = re.compile(r"^\{[a-z][a-z0-9]*(_[a-z0-9]+)*\}$")


def _banned_words() -> dict:
    """Abbreviations a path may not use, with the whole word: config.json ``banned_path_words``."""
    try:
        value = json.loads(CONFIG_FILE.read_text(encoding="utf-8")).get("banned_path_words")
    except (OSError, ValueError):
        value = None
    return value if isinstance(value, dict) else {}


def path_naming_problems(path: str) -> list[str]:
    """Why a path breaks the naming rule (empty: it follows it)."""
    problems = []
    banned = _banned_words()
    for segment in [s for s in path.split("/") if s]:
        if _PARAM.match(segment):
            continue
        if "-" in segment:
            problems.append(f"path segment {segment!r} uses '-': use snake_case ({segment.replace('-', '_')!r})")
        elif not _SEGMENT.match(segment):
            problems.append(f"path segment {segment!r} must be snake_case (lower case letters, digits and _) or a {{snake_case}} parameter")
        for word in segment.strip("{}").split("_"):
            if word in banned:
                problems.append(f"path segment {segment!r} uses the abbreviation {word!r}: write {banned[word]!r}")
    return problems


def validate_spec(spec: dict, check_names: bool = True) -> None:
    """The rules of an endpoint. check_names=False for ``current``: the endpoint of today can break the naming rule."""
    if not isinstance(spec, dict):
        raise StoreError("an endpoint must be a JSON object")
    for key in ("id", "method", "path", "summary", "response"):
        if not spec.get(key):
            raise StoreError(f"endpoint {spec.get('id', '?')}: the field {key!r} is necessary")
    check_id(spec["id"], "endpoint id")
    if spec["method"] not in METHODS:
        raise StoreError(f"endpoint {spec['id']}: method must be one of {', '.join(METHODS)}")
    if not spec["path"].startswith("/") or (len(spec["path"]) > 1 and spec["path"].endswith("/")):
        raise StoreError(f"endpoint {spec['id']}: path must start with '/' and have no trailing slash")
    for problem in path_naming_problems(spec["path"]) if check_names else []:
        raise StoreError(f"endpoint {spec['id']}: {problem}")
    if not isinstance(spec["response"], dict) or "status" not in spec["response"]:
        raise StoreError(f"endpoint {spec['id']}: response must be an object with 'status'")
    for table in spec.get("tables", []):
        if not table.get("name") or table.get("effect") not in TABLE_EFFECTS:
            raise StoreError(
                f"endpoint {spec['id']}: each table needs 'name' and 'effect' ({', '.join(TABLE_EFFECTS)})"
            )
    if spec.get("change", "new") not in ("new", "change"):
        raise StoreError(f"endpoint {spec['id']}: change must be 'new' or 'change'")
    if spec.get("owner_module") and not spec.get("reason"):
        raise StoreError(f"endpoint {spec['id']}: an endpoint of another module needs 'reason'")


# Keys with free text. A translation can change only these keys.
TEXT_KEYS = {"summary", "description", "rules", "notes", "note", "when", "reason", "group", "open_questions", "liebre_api_calls", "example"}


def _structure(value):
    """The spec without its free text: what a translation must not change."""
    if isinstance(value, dict):
        return {k: _structure(v) for k, v in value.items() if k not in TEXT_KEYS}
    if isinstance(value, list):
        return [_structure(v) for v in value]
    return value


def _translate(current: dict, spec: dict, messages: list[str], label: str) -> None:
    """David decided (2026-12-17): a translation to English keeps the revision and the approval."""
    if _structure(current["spec"]) != _structure(spec):
        raise StoreError(f"{label}: --translation can change only text, but the structure changed")
    current["spec"] = spec
    current["history"][-1]["spec"] = spec
    current["translated_at"] = now()
    messages.append(f"translated {label} (revision {current['revision']}, status {current['status']} kept)")


def put_endpoints(module_id: str, specs: list[dict], note: str = "", translation: bool = False) -> list[str]:
    """Add endpoints, or write a new revision of the endpoints that changed.

    A new revision goes back to review, and it answers the open feedback of that endpoint.
    With translation=True, only the text changes: the revision and the status stay.
    Each spec can carry ``current``: how the endpoint is today, for an endpoint with change "change".
    It is kept apart from the spec. A spec without the key keeps the ``current`` that the endpoint has.
    """
    todays = {}
    specs = [dict(spec) if isinstance(spec, dict) else spec for spec in specs]
    for spec in specs:
        if isinstance(spec, dict) and "current" in spec:
            todays[spec.get("id")] = spec.pop("current")
        validate_spec(spec)
        today = todays.get(spec["id"])
        if today is not None:
            try:
                validate_spec(today, check_names=False)
            except StoreError as error:
                raise StoreError(f"current of {spec['id']}: {error}") from None
    messages = []
    with _edit(module_id) as module:
        by_id = {e["id"]: e for e in module["endpoints"]}
        for spec in specs:
            current = by_id.get(spec["id"])
            if current is not None and spec["id"] in todays and current.get("current") != todays[spec["id"]]:
                current["current"] = todays[spec["id"]]
                messages.append(f"saved current of {spec['id']}")
            if current is None:
                endpoint = {
                    "id": spec["id"],
                    "spec": spec,
                    "current": todays.get(spec["id"]),
                    "previous_spec": None,
                    "revision": 1,
                    "status": IN_REVIEW,
                    "change_note": note,
                    "history": [{"revision": 1, "at": now(), "note": note or "First version.", "spec": spec}],
                    "comments": [],
                }
                module["endpoints"].append(endpoint)
                messages.append(f"added {spec['id']} (revision 1)")
                continue
            if current["spec"] == spec:
                messages.append(f"no change in {spec['id']}")
                continue
            if translation:
                _translate(current, spec, messages, spec["id"])
                continue
            if not note:
                raise StoreError(f"endpoint {spec['id']} changed: give --note with the change")
            current["previous_spec"] = current["spec"]
            current["spec"] = spec
            current["revision"] += 1
            current["status"] = IN_REVIEW
            current["change_note"] = note
            # Each revision keeps its spec, so that the app can show a change: before and after.
            current["history"].append({"revision": current["revision"], "at": now(), "note": note, "spec": spec})
            for comment in current["comments"]:
                if comment["author"] == "david" and not comment["handled"]:
                    # Show the feedback that this revision answers, so that none is closed unseen.
                    messages.append(f"  answers feedback on {spec['id']}: {comment['text']!r}")
                comment["handled"] = True
            current["comments"].append(_comment("analyst", "update", note, current["revision"]))
            messages.append(f"updated {spec['id']} (revision {current['revision']}, back to review)")
        if messages and any(not m.startswith("no change") for m in messages):
            module["sent_at"] = None
    return messages


def remove_endpoint(module_id: str, endpoint_id: str, note: str) -> None:
    if not note:
        raise StoreError("give --note with the reason")
    with _edit(module_id) as module:
        before = len(module["endpoints"])
        module["endpoints"] = [e for e in module["endpoints"] if e["id"] != endpoint_id]
        if len(module["endpoints"]) == before:
            raise StoreError(f"endpoint not found: {endpoint_id}")
        module["comments"].append(_comment("analyst", "update", f"Removed {endpoint_id}: {note}", 0))
        module["sent_at"] = None


# ---------------------------------------------------------------- tables to review

# A table to review has the same flow as an endpoint: revisions, comments, approval.
# Its id is "t:<table name>". "before" is a copy of the table in the local database (ops_local)
# when it was published the first time. It does not change later, so the change stays visible
# after OpsDB builds it. With no table in the database, the table is new.
TABLE_PREFIX = "t:"


def validate_table(spec: dict) -> None:
    name = spec.get("name")
    if not name or not re.match(r"^[a-z][a-z0-9_]*$", name):
        raise StoreError("each table needs 'name' (lower case, digits and _)")
    columns = spec.get("columns")
    if not isinstance(columns, list) or not columns:
        raise StoreError(f"table {name}: 'columns' must be a list")
    for column in columns:
        if not column.get("name") or not column.get("type") or not isinstance(column.get("null"), bool):
            raise StoreError(f"table {name}: each column needs 'name', 'type' and 'null' (true or false)")
        fk = column.get("fk")
        if fk is not None and (not isinstance(fk, dict) or not fk.get("table")):
            raise StoreError(f"table {name}: 'fk' of {column['name']} must be {{\"table\": ..., \"column\": ...}}")
        if column.get("values") is not None and not isinstance(column["values"], list):
            raise StoreError(f"table {name}: 'values' of {column['name']} must be a list")
    for item in spec.get("constraints", []):
        if item.get("kind") not in CONSTRAINT_KINDS or not isinstance(item.get("columns"), list) or not item["columns"]:
            raise StoreError(f"table {name}: each constraint needs 'kind' ({', '.join(CONSTRAINT_KINDS)}) and 'columns' (a list)")
        if item["kind"] == "check" and not item.get("expression"):
            raise StoreError(f"table {name}: a check needs 'expression'")
        if item["kind"] == "fk_rule" and not (item.get("references") and item.get("on_delete")):
            raise StoreError(f"table {name}: an fk_rule needs 'references' and 'on_delete'")


def put_tables(module_id: str, specs: list[dict], note: str = "", translation: bool = False) -> list[str]:
    """Add tables to review, or write a new revision of the tables that changed."""
    for spec in specs:
        validate_table(spec)
    messages = []
    with _edit(module_id) as module:
        module.setdefault("tables", [])
        by_id = {t["id"]: t for t in module["tables"]}
        for spec in specs:
            table_id = TABLE_PREFIX + spec["name"]
            current = by_id.get(table_id)
            if current is None:
                before = spec.pop("before", None)
                before_constraints = spec.pop("before_constraints", None)
                snapshot = table_snapshot(spec["name"]) if before is None or before_constraints is None else None
                if before is None:
                    before = (snapshot or {}).get("columns")
                if before_constraints is None and snapshot:
                    before_constraints = snapshot.get("constraints", [])
                item = {
                    "id": table_id,
                    "spec": spec,
                    "previous_spec": None,
                    "before": before,
                    "before_constraints": before_constraints if before else [],
                    "change": "change" if before else "new",
                    "revision": 1,
                    "status": IN_REVIEW,
                    "change_note": note,
                    "history": [{"revision": 1, "at": now(), "note": note or "First version.", "spec": spec}],
                    "comments": [],
                }
                module["tables"].append(item)
                messages.append(f"added table {spec['name']} ({item['change']}, revision 1)")
                continue
            spec.pop("before", None)
            spec.pop("before_constraints", None)
            if "before_constraints" not in current:
                # Tables published before constraints were in the format: take them from ops_local now.
                current["before_constraints"] = ((table_snapshot(spec["name"]) or {}).get("constraints", [])
                                                 if current.get("before") else [])
            if current["spec"] == spec:
                messages.append(f"no change in table {spec['name']}")
                continue
            if translation:
                _translate(current, spec, messages, f"table {spec['name']}")
                continue
            if not note:
                raise StoreError(f"table {spec['name']} changed: give --note with the change")
            current["previous_spec"] = current["spec"]
            current["spec"] = spec
            current["revision"] += 1
            current["status"] = IN_REVIEW
            current["change_note"] = note
            current["history"].append({"revision": current["revision"], "at": now(), "note": note, "spec": spec})
            for comment in current["comments"]:
                if comment["author"] == "david" and not comment["handled"]:
                    messages.append(f"  answers feedback on table {spec['name']}: {comment['text']!r}")
                comment["handled"] = True
            current["comments"].append(_comment("analyst", "update", note, current["revision"]))
            messages.append(f"updated table {spec['name']} (revision {current['revision']}, back to review)")
        if messages and any(not m.startswith("no change") for m in messages):
            module["sent_at"] = None
    return messages


def remove_table(module_id: str, name: str, note: str) -> None:
    if not note:
        raise StoreError("give --note with the reason")
    with _edit(module_id) as module:
        before = len(module.get("tables", []))
        module["tables"] = [t for t in module.get("tables", []) if t["id"] != TABLE_PREFIX + name]
        if len(module["tables"]) == before:
            raise StoreError(f"table not found: {name}")
        module["comments"].append(_comment("analyst", "update", f"Removed table {name}: {note}", 0))
        module["sent_at"] = None


def reply(module_id: str, endpoint_id: str, text: str) -> None:
    """The analyst answers. The open feedback of that thread becomes answered."""
    with _edit(module_id) as module:
        target = module if endpoint_id == "-" else _find(module, endpoint_id)
        for comment in target["comments"]:
            comment["handled"] = True
        target["comments"].append(_comment("analyst", "comment", text, target.get("revision", 0)))
        # An answer with no new revision also ends the work on the request: David can review again.
        if target.get("status") == CHANGES_REQUESTED:
            target["status"] = IN_REVIEW


def mark_sent(module_id: str) -> None:
    with _edit(module_id) as module:
        if module_status(module) not in ("validated", "sent_to_build"):
            raise StoreError("the module is not validated: David did not approve all endpoints")
        module["sent_at"] = now()


def export(module_id: str) -> Path:
    """Write the approved definition of the module for OpsApi."""
    module = get_module(module_id)
    if module["status"] not in ("validated", "sent_to_build"):
        raise StoreError("the module is not validated: David did not approve all endpoints")
    HANDOFF_DIR.mkdir(parents=True, exist_ok=True)
    out = {
        "module": module["id"],
        "title": module.get("title"),
        "summary": module.get("summary"),
        "notes": module.get("notes"),
        "exported_at": now(),
        "endpoints": [
            {"revision": e["revision"], "approved_at": e.get("approved_at"), **e["spec"], "current": e.get("current")}
            for e in module["endpoints"]
        ],
        # For OpsDB: each approved table, new or changed, with its state before the change.
        "tables": [
            {"revision": t["revision"], "approved_at": t.get("approved_at"), "change": t["change"], "before": t["before"], "before_constraints": t.get("before_constraints", []), **t["spec"]}
            for t in module["tables"]
        ],
    }
    path = HANDOFF_DIR / f"{module_id}.json"
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


# ---------------------------------------------------------------- David (web app)


def david_comment(module_id: str, endpoint_id: str, text: str) -> None:
    text = _text(text, required=True)
    with _edit(module_id) as module:
        target = module if endpoint_id == "-" else _find(module, endpoint_id)
        target["comments"].append(_comment("david", "comment", text, target.get("revision", 0), handled=False))


REQUEST_KINDS = {"table": "Tabla", "endpoint": "Endpoint", "requirement": "Requerimiento"}


def david_request(module_id: str, kind: str, text: str) -> None:
    """David asks for something new: a table, an endpoint, or a requirement.
    OpsAnalyst gets it in "pending" and publishes what it needs for review."""
    if kind not in REQUEST_KINDS:
        raise StoreError("Elige tabla, endpoint o requerimiento.")
    text = _text(text, required=True)
    with _edit(module_id) as module:
        comment = _comment("david", "request", text, 0, handled=False)
        comment["request"] = kind
        module["comments"].append(comment)
        module["sent_at"] = None


def david_approve(module_id: str, endpoint_id: str, revision: int, text: str = "") -> None:
    with _edit(module_id) as module:
        endpoint = _find(module, endpoint_id)
        if endpoint["revision"] != revision:
            raise StoreError("El endpoint cambió. Revisa la versión nueva antes de aprobar.")
        endpoint["status"] = APPROVED
        endpoint["approved_at"] = now()
        endpoint["approved_revision"] = revision
        endpoint["comments"].append(_comment("david", "approve", _text(text), revision))


def david_edit_table(module_id: str, table_id: str, spec: dict, text: str) -> None:
    """David edits a table in the app (order, names, types, null...). The edit is a new revision of the table.
    It goes to OpsAnalyst as a request for changes, so that it checks the endpoints and rules that use the table."""
    text = _text(text, required=True)
    if not isinstance(spec, dict):
        raise StoreError("La tabla no es válida.")
    with _edit(module_id) as module:
        table = _find(module, table_id)
        if not table_id.startswith(TABLE_PREFIX) or spec.get("name") != table["spec"]["name"]:
            raise StoreError("La tabla no es válida.")
        validate_table(spec)
        if spec == table["spec"]:
            raise StoreError("No hay cambios.")
        table["previous_spec"] = table["spec"]
        table["spec"] = spec
        table["revision"] += 1
        table["status"] = CHANGES_REQUESTED
        table["change_note"] = text
        table["history"].append({"revision": table["revision"], "at": now(), "note": text, "spec": spec, "author": "david"})
        table["comments"].append(_comment("david", "changes", text, table["revision"], handled=False))
        module["sent_at"] = None


def spec_changed_fields(old: dict, new: dict) -> list[str]:
    """The top-level fields that differ: the ones of the new spec first, then the ones it removed."""
    changed = [key for key in new if old.get(key) != new[key] or key not in old]
    return changed + [key for key in old if key not in new]


EDIT_APPROVED = "Ya aprobado: ajusta el plan; si ves un problema, dilo en un comentario."


def david_edit_endpoint(module_id: str, endpoint_id: str, spec: dict, revision: int, note: str, approve: bool) -> list[str]:
    """César edits a whole endpoint (all but its id). The edit is a new revision made by David.

    With approve=False it goes to the analyst as a request for changes: it answers, or publishes on top of it.
    With approve=True it is approved, and the analyst still gets the comment to adjust its plan.
    ``current`` stays as the analyst published it. Return the names of the fields that changed.
    """
    note = _text(note, required=True)
    if not isinstance(spec, dict):
        raise StoreError("El endpoint no es válido.")
    spec = {k: v for k, v in spec.items() if k != "current"}
    with _edit(module_id) as module:
        endpoint = next((e for e in module["endpoints"] if e["id"] == endpoint_id), None)
        if endpoint is None:
            raise StoreError(f"endpoint not found: {endpoint_id}")
        if spec.get("id") != endpoint_id:
            raise StoreError("El id del endpoint no se puede cambiar.")
        if endpoint["revision"] != revision:
            raise StoreError("El endpoint cambió. Revisa la versión nueva antes de guardar.")
        validate_spec(spec)
        if spec == endpoint["spec"]:
            raise StoreError("No hay cambios.")
        fields = spec_changed_fields(endpoint["spec"], spec)
        endpoint["previous_spec"] = endpoint["spec"]
        endpoint["spec"] = spec
        endpoint["revision"] += 1
        endpoint["change_note"] = note
        endpoint["history"].append({"revision": endpoint["revision"], "at": now(), "note": note, "spec": spec, "author": "david"})
        lines = [f"César editó {endpoint_id}: {note}", f"Campos cambiados: {', '.join(fields)}"]
        if approve:
            endpoint["status"] = APPROVED
            endpoint["approved_at"] = now()
            endpoint["approved_revision"] = endpoint["revision"]
            lines.append(EDIT_APPROVED)
        else:
            endpoint["status"] = CHANGES_REQUESTED
        endpoint["comments"].append(_comment("david", "edit", "\n".join(lines), endpoint["revision"], handled=False))
        module["sent_at"] = None
    return fields


def david_add_table(module_id: str, name: str) -> None:
    """David adds a table of ops_local to the module, with no changes, so that he can start to adjust it.
    OpsAnalyst gets an open comment: write the summary and check the endpoints that use it."""
    name = check_id((name or "").strip(), "table name")
    if name not in (database_tables() or {}):
        raise StoreError(f"The local database has no table {name}.")
    spec = table_draft(name)
    with _edit(module_id) as module:
        module.setdefault("tables", [])
        if any(t["id"] == TABLE_PREFIX + name for t in module["tables"]):
            raise StoreError(f"The module already has the table {name}.")
        note = "Added by David, with no changes."
        module["tables"].append({
            "id": TABLE_PREFIX + name, "spec": spec, "previous_spec": None,
            "before": spec["columns"], "before_constraints": spec["constraints"], "change": "change",
            "revision": 1, "status": IN_REVIEW, "change_note": note, "added_by": "david",
            "history": [{"revision": 1, "at": now(), "note": note, "spec": spec, "author": "david"}],
            "comments": [_comment("david", "comment", "I added this table to the module, with no changes. Write its summary.", 1, handled=False)],
        })
        module["sent_at"] = None


def _plural(name: str) -> str:
    if name.endswith("y") and not name.endswith(("ay", "ey", "oy", "uy")):
        return name[:-1] + "ies"
    return name + ("es" if name.endswith(("s", "x", "ch", "sh")) else "s")


def david_add_endpoint(module_id: str, method: str, path: str, summary: str, tables: list | None = None) -> str:
    """David adds an endpoint by hand: method, path and a summary. OpsAnalyst completes the spec."""
    method = (method or "").upper()
    path = (path or "").strip()
    summary = _text(summary, required=True)
    if method not in METHODS:
        raise StoreError(f"The method must be one of {', '.join(METHODS)}.")
    # The id comes from the method and the path after the common prefix: GET .../lots/{lot_id} → get-lots-lot-id.
    short = re.sub(r"^.*\{business_id\}", "", path)
    short = re.sub(r"^/api/v\d+", "", short)
    endpoint_id = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", f"{method} {short}".lower())).strip("-")
    names = [n for n in (tables or []) if isinstance(n, str) and ID_PATTERN.match(n)]
    effect = {"GET": "read", "POST": "insert", "PATCH": "update", "DELETE": "delete"}[method]
    spec = {"id": endpoint_id, "method": method, "path": path, "summary": summary,
            "response": {"status": {"POST": 201, "DELETE": 204}.get(method, 200)},
            "tables": [{"name": n, "effect": effect} for n in names], "change": "new"}
    validate_spec(spec)
    with _edit(module_id) as module:
        if any(e["id"] == endpoint_id or (e["spec"]["method"], e["spec"]["path"]) == (method, path) for e in module["endpoints"]):
            raise StoreError(f"The module already has {method} {path}.")
        note = "Added by David."
        module["endpoints"].append({
            "id": endpoint_id, "spec": spec, "previous_spec": None, "revision": 1, "status": IN_REVIEW,
            "change_note": note, "added_by": "david",
            "history": [{"revision": 1, "at": now(), "note": note, "spec": spec, "author": "david"}],
            "comments": [_comment("david", "comment", "I added this endpoint. Complete the spec: body, response, rules and tables.", 1, handled=False)],
        })
        module["sent_at"] = None
    return endpoint_id


# A table that more than this number of tables point to (business, for example) is not a useful suggestion.
HUB_LINKS = 15


def suggestions(module_id: str) -> dict:
    """Tables and endpoints that match the tables of the module and are not in it yet."""
    module = get_module(module_id)
    db = database_tables() or {}
    in_module = {t["spec"]["name"] for t in module["tables"]}
    used_by: dict[str, list[str]] = {}
    for e in module["endpoints"]:
        for ref in e["spec"].get("tables", []):
            used_by.setdefault(ref["name"], []).append(f"{e['spec']['method']} {e['spec']['path']}")
    refs = {name: {c["references"] for c in t["columns"] if c.get("references")} - {name} for name, t in db.items()}
    incoming: dict[str, set] = {}
    for name, targets in refs.items():
        for target in targets:
            incoming.setdefault(target, set()).add(name)
    # A table changes when it is new, or when its columns or constraints are not the ones of ops_local.
    changed = {t["spec"]["name"] for t in module["tables"]
               if t.get("change") == "new" or not _same_columns(t["spec"].get("columns", []), t.get("before") or [])
               or not _same_constraints(t["spec"].get("constraints", []), t.get("before_constraints") or [])}
    tables: dict[str, dict] = {}
    for name in module.get("tables_missing", []):
        if name in db:
            tables[name] = {"name": name, "score": 3, "reason": f"Used by {', '.join(used_by.get(name, [])[:2])}"}
    # The neighbours of a table that changes come first: the change can affect them.
    for base in sorted(in_module, key=lambda n: (n not in changed, n)):
        bonus = 1 if base in changed else 0
        tail = ", which changes" if bonus else ""
        for child in sorted(incoming.get(base, ())):
            if child not in in_module and child not in tables:
                tables[child] = {"name": child, "score": 1 + bonus, "reason": f"Points to {base}{tail}"}
        for parent in sorted(refs.get(base, ())):
            if parent not in in_module and parent not in tables and len(incoming.get(parent, ())) <= HUB_LINKS:
                tables[parent] = {"name": parent, "score": bonus, "reason": f"{base}{tail} points to it"}
    # The paths of the module share a prefix, for example /api/v1/businesses/{business_id}.
    paths = [e["spec"]["path"] for e in module["endpoints"]]
    prefix = ""
    if paths:
        m = re.match(r"^(.*/\{business_id\})/", paths[0]) or re.match(r"^(/api/v\d+)/", paths[0])
        prefix = m.group(1) if m else ""
    endpoints = []
    existing = {(e["spec"]["method"], e["spec"]["path"]) for e in module["endpoints"]}
    for t in module["tables"]:
        name = t["spec"]["name"]
        effects = {ref["effect"] for e in module["endpoints"] for ref in e["spec"].get("tables", []) if ref["name"] == name}
        path = prefix + "/" + _plural(name)
        wanted = []
        if "read" not in effects:
            wanted.append(("GET", path, f"List the rows of {name}", f"No endpoint reads {name}"))
        if "insert" not in effects:
            wanted.append(("POST", path, f"Create a row of {name}", f"No endpoint creates {name}"))
        if t.get("change") == "new" and "update" not in effects:
            wanted.append(("PATCH", path + "/{" + name + "_id}", f"Change a row of {name}", f"No endpoint changes {name}"))
        for method, p, summary, reason in wanted:
            if (method, p) not in existing:
                endpoints.append({"method": method, "path": p, "summary": summary, "tables": [name], "reason": reason})
    ordered = sorted(tables.values(), key=lambda x: (-x["score"], x["name"]))
    return {"tables": [{"name": x["name"], "reason": x["reason"]} for x in ordered][:12], "endpoints": endpoints[:12]}


def david_request_changes(module_id: str, endpoint_id: str, text: str) -> None:
    text = _text(text, required=True)
    with _edit(module_id) as module:
        endpoint = _find(module, endpoint_id)
        endpoint["status"] = CHANGES_REQUESTED
        endpoint["comments"].append(_comment("david", "changes", text, endpoint["revision"], handled=False))
        module["sent_at"] = None


# ---------------------------------------------------------------- helpers


def _find(module: dict, endpoint_id: str) -> dict:
    for endpoint in module["endpoints"] + module.get("tables", []):
        if endpoint["id"] == endpoint_id:
            return endpoint
    raise StoreError(f"endpoint not found: {endpoint_id}")


def _text(text, required: bool = False) -> str:
    text = (text or "").strip()
    if required and not text:
        raise StoreError("Escribe un comentario.")
    if len(text) > 10000:
        raise StoreError("El comentario es demasiado largo.")
    return text


def _comment(author: str, kind: str, text: str, revision: int, handled: bool = True) -> dict:
    return {
        "id": uuid.uuid4().hex[:8],
        "at": now(),
        "author": author,
        "kind": kind,
        "text": text,
        "revision": revision,
        "handled": handled,
    }


# ---------------------------------------------------------------- database tables


def schema_file() -> Path | None:
    if not CONFIG_FILE.exists():
        return None
    value = json.loads(CONFIG_FILE.read_text(encoding="utf-8")).get("schema_sql")
    if not value:
        return None
    path = Path(value)
    return path if path.is_absolute() else (APP_DIR / path).resolve()


_TABLE = re.compile(r"^CREATE TABLE (\w+) \(\n(.*?)\n\);", re.MULTILINE | re.DOTALL)
_FOREIGN_KEY = re.compile(
    r"^ALTER TABLE (\w+) ADD CONSTRAINT \w+ FOREIGN KEY \((\w+)\) REFERENCES (\w+)", re.MULTILINE
)
_schema_cache: dict = {}


def tables() -> dict[str, dict]:
    """Parse the SQL file. The result stays in memory until the file changes."""
    path = schema_file()
    if path is None or not path.exists():
        return {}
    mtime = path.stat().st_mtime
    if _schema_cache.get("key") == (str(path), mtime):
        return _schema_cache["tables"]
    sql = path.read_text(encoding="utf-8")
    references: dict[tuple[str, str], str] = {}
    for table, column, target in _FOREIGN_KEY.findall(sql):
        references[(table, column)] = target
    result = {}
    for name, body in _TABLE.findall(sql):
        columns, constraints = [], []
        for line in body.split("\n"):
            code, _, comment = line.strip().partition("--")
            code = code.strip().rstrip(",")
            if not code:
                continue
            if code.upper().startswith("CONSTRAINT"):
                constraints.append(code)
                continue
            column, _, definition = code.partition(" ")
            columns.append(
                {
                    "name": column,
                    "definition": definition,
                    "comment": comment.strip(),
                    "references": references.get((name, column)),
                }
            )
        result[name] = {"name": name, "columns": columns, "constraints": constraints}
    _schema_cache.update(key=(str(path), mtime), tables=result)
    return result


# The tables of the local database of OpsDB. The SQL file is the first design of David and does not change,
# so the database is the source that shows the real state. The SQL file is the fallback.
_DB_QUERY = """
SELECT coalesce(json_object_agg(c.relname, json_build_object(
  'name', c.relname,
  'columns', (
    SELECT coalesce(json_agg(json_build_object(
      'name', a.attname,
      'definition', format_type(a.atttypid, a.atttypmod)
        || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
        || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), ''),
      'comment', coalesce(col_description(c.oid, a.attnum), ''),
      'references', (
        SELECT f.confrelid::regclass::text FROM pg_constraint f
        WHERE f.conrelid = c.oid AND f.contype = 'f' AND a.attnum = ANY (f.conkey)
        ORDER BY array_length(f.conkey, 1), f.conname LIMIT 1)
    ) ORDER BY a.attnum), '[]'::json)
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
  'constraints', (
    SELECT coalesce(json_agg(x.line ORDER BY x.kind, x.line), '[]'::json) FROM (
      SELECT 1 AS kind, k.conname || ': ' || pg_get_constraintdef(k.oid) AS line
      FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c', 'u')
      UNION ALL
      SELECT 2, pg_get_indexdef(i.indexrelid) FROM pg_index i
      WHERE i.indrelid = c.oid AND i.indisunique AND NOT i.indisprimary
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k2 WHERE k2.conindid = i.indexrelid)
    ) x)
)), '{}'::json)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r';
"""
_db_cache: dict = {}
DB_CACHE_SECONDS = 15


def _database_settings() -> dict | None:
    """Read the connection of the local database from the env file that config.json names."""
    if not CONFIG_FILE.exists():
        return None
    value = json.loads(CONFIG_FILE.read_text(encoding="utf-8")).get("schema_db")
    if not value or not value.get("env_file"):
        return None
    path = Path(value["env_file"])
    path = path if path.is_absolute() else (APP_DIR / path).resolve()
    if not path.exists():
        return None
    env = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        key, separator, text = line.strip().partition("=")
        if separator and not key.startswith("#"):
            env[key.strip()] = text.strip().strip("'\"")
    host = env.get("OPS_DB_HOST", "")
    # Only a local database. This app never connects to a remote one.
    if host not in ("127.0.0.1", "localhost"):
        return None
    return {
        "PGHOST": host,
        "PGPORT": env.get("OPS_DB_PORT", ""),
        "PGUSER": env.get("OPS_DB_USER", ""),
        "PGPASSWORD": env.get("OPS_DB_PASSWORD", ""),
        "PGDATABASE": value.get("name") or env.get("OPS_DB_NAME", ""),
    }


def database_tables() -> dict[str, dict] | None:
    """Read the tables of the local database with psql. Return None when it cannot be read."""
    now = datetime.now(timezone.utc).timestamp()
    if _db_cache and now - _db_cache["at"] < DB_CACHE_SECONDS:
        return _db_cache["tables"]
    settings = _database_settings()
    result = None
    if settings:
        try:
            done = subprocess.run(
                ["psql", "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", "SET default_transaction_read_only = on", "-c", _DB_QUERY],
                env={**os.environ, **settings, "PGCONNECT_TIMEOUT": "3"},
                capture_output=True, text=True, timeout=10, check=True,
            )
            result = json.loads(done.stdout.strip().splitlines()[-1])
            for table in result.values():
                table["source"] = "database"
                table["database"] = settings["PGDATABASE"]
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            result = None
    _db_cache.update(at=now, tables=result)
    return result


def get_tables(names: list[str]) -> dict:
    """Give the tables from the local database. A table that is not there comes from the SQL file."""
    from_database = database_tables()
    from_file = tables()
    result = {}
    for name in names:
        if from_database is not None and name in from_database:
            table = copy.deepcopy(from_database[name])
            # The database has no column comments. Take them from the SQL file, by column name.
            comments = {c["name"]: c["comment"] for c in (from_file.get(name) or {}).get("columns", [])}
            for column in table["columns"]:
                column["comment"] = column["comment"] or comments.get(column["name"], "")
            result[name] = table
        elif from_database is not None:
            # The database is the source and it does not have the table.
            table = copy.deepcopy(from_file.get(name))
            result[name] = {**table, "source": "sql_file_only"} if table else None
        else:
            table = copy.deepcopy(from_file.get(name))
            result[name] = {**table, "source": "sql_file"} if table else None
    return result


# The columns of one table in the review format: name, type, null, pk, fk, values.
_DB_DETAIL_QUERY = """
SELECT coalesce(json_agg(json_build_object(
  'name', a.attname,
  'type', format_type(a.atttypid, a.atttypmod),
  'null', NOT a.attnotnull,
  'default', pg_get_expr(d.adbin, d.adrelid),
  'pk', EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid = c.oid AND p.contype = 'p' AND a.attnum = ANY (p.conkey)),
  'fk', (SELECT json_build_object('table', f.confrelid::regclass::text,
           'column', (SELECT b.attname FROM pg_attribute b WHERE b.attrelid = f.confrelid
                      AND b.attnum = f.confkey[array_position(f.conkey, a.attnum)]))
         FROM pg_constraint f WHERE f.conrelid = c.oid AND f.contype = 'f' AND a.attnum = ANY (f.conkey)
         ORDER BY array_length(f.conkey, 1), f.conname LIMIT 1),
  'checks', (SELECT coalesce(json_agg(pg_get_constraintdef(k.oid)), '[]'::json) FROM pg_constraint k
             WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.conkey = ARRAY[a.attnum]::int2[])
) ORDER BY a.attnum), '[]'::json)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = :'table';
"""
# The indexes, checks and delete rules of a table: what the columns do not show.
_DB_CONSTRAINT_QUERY = """
SELECT coalesce(json_agg(x ORDER BY x->>'kind', x->>'name'), '[]'::json) FROM (
  SELECT json_build_object(
    'name', ic.relname,
    'kind', CASE WHEN i.indisunique THEN 'unique' ELSE 'index' END,
    'columns', (SELECT json_agg(coalesce(a.attname, pg_get_indexdef(i.indexrelid, k.n::int, true)) ORDER BY k.n)
                FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, n)
                LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0),
    'where', pg_get_expr(i.indpred, i.indrelid)) AS x
  FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_class ic ON ic.oid = i.indexrelid
  WHERE n.nspname = 'public' AND c.relname = :'table' AND NOT i.indisprimary
  UNION ALL
  SELECT json_build_object(
    'name', k.conname,
    'kind', CASE k.contype WHEN 'c' THEN 'check' ELSE 'fk_rule' END,
    'columns', (SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)),
    'expression', CASE WHEN k.contype = 'c' THEN pg_get_constraintdef(k.oid) END,
    'references', CASE WHEN k.contype = 'f' THEN k.confrelid::regclass::text END,
    'on_delete', CASE k.confdeltype WHEN 'c' THEN 'cascade' WHEN 'n' THEN 'set null' WHEN 'r' THEN 'restrict' WHEN 'd' THEN 'set default' END)
  FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = :'table'
    AND (k.contype = 'c' OR (k.contype = 'f' AND k.confdeltype <> 'a'))
) s;
"""
CONSTRAINT_KINDS = ("unique", "index", "check", "fk_rule")
_CHECK_VALUES = re.compile(r"ANY \(\(?ARRAY\[(.*?)\]")


def _check_values(checks: list[str]) -> list[str] | None:
    """The list of values of a CHECK such as status = ANY (ARRAY['active', 'inactive'])."""
    for check in checks:
        found = _CHECK_VALUES.search(check)
        if found:
            return re.findall(r"'((?:[^']|'')*)'", found.group(1))
    return None


def table_snapshot(name: str) -> dict | None:
    """The table as it is now in the local database, in the review format. None when it is not there."""
    settings = _database_settings()
    if not settings:
        return None
    try:
        # The query comes from stdin, so that psql puts the name of the table in :'table' with quotes.
        done = subprocess.run(
            ["psql", "-X", "-At", "-v", "ON_ERROR_STOP=1", "-v", f"table={name}"],
            input="SET default_transaction_read_only = on;\n" + _DB_DETAIL_QUERY,
            env={**os.environ, **settings, "PGCONNECT_TIMEOUT": "3"},
            capture_output=True, text=True, timeout=10, check=True,
        )
        columns = json.loads(done.stdout.strip().splitlines()[-1])
        if not columns:
            return None
        done = subprocess.run(
            ["psql", "-X", "-At", "-v", "ON_ERROR_STOP=1", "-v", f"table={name}"],
            input="SET default_transaction_read_only = on;\n" + _DB_CONSTRAINT_QUERY,
            env={**os.environ, **settings, "PGCONNECT_TIMEOUT": "3"},
            capture_output=True, text=True, timeout=10, check=True,
        )
        constraints = json.loads(done.stdout.strip().splitlines()[-1])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return None
    for column in columns:
        column["values"] = _check_values(column.pop("checks") or [])
        if column["fk"] is None:
            column.pop("fk")
        for key in ("default", "values"):
            if column.get(key) is None:
                column.pop(key, None)
    kept = []
    for item in constraints:
        # A check of one column with a list of values already shows as the "values" of that column.
        if item["kind"] == "check" and len(item["columns"] or []) == 1 and _CHECK_VALUES.search(item["expression"] or ""):
            continue
        kept.append({k: v for k, v in item.items() if v is not None})
    return {"name": name, "columns": columns, "constraints": kept}


_build_cache: dict = {}


def _same_columns(spec_columns: list[dict], db_columns: list[dict]) -> bool:
    """True when the database has the columns of the spec: names, types, null, primary and foreign keys."""
    def key(c: dict) -> tuple:
        fk = c.get("fk") or {}
        return (c["name"], c["type"], bool(c.get("null")), bool(c.get("pk")), fk.get("table"), fk.get("column"))
    return sorted(map(key, spec_columns)) == sorted(map(key, db_columns))


def _same_constraints(spec_items: list[dict], db_items: list[dict]) -> bool:
    """True when the database has the constraints of the spec: the kind and the columns of each one."""
    def key(c: dict) -> tuple:
        return (c["kind"], tuple(c["columns"]))
    return set(map(key, spec_items)) <= set(map(key, db_items))


def build_state(module_id: str) -> dict:
    """For each table to review: "built" when ops_local has its definition, else "pending".
    The app shows "Construyendo" for an approved table that is not built yet."""
    module = _read(module_id)
    stamp = datetime.now(timezone.utc).timestamp()
    if _build_cache.get("module") == module_id and stamp - _build_cache["at"] < DB_CACHE_SECONDS:
        return _build_cache["state"]
    result = {}
    for table in module.get("tables", []):
        snapshot = table_snapshot(table["spec"]["name"])
        result[table["id"]] = "built" if snapshot and _same_columns(table["spec"]["columns"], snapshot["columns"]) and _same_constraints(table["spec"].get("constraints", []), snapshot.get("constraints", [])) else "pending"
    _build_cache.update(module=module_id, at=stamp, state=result)
    return result


def table_draft(name: str) -> dict:
    """A first version of a table to review, from the local database. OpsAnalyst edits it and publishes it."""
    snapshot = table_snapshot(name)
    if snapshot:
        return {"name": name, "summary": "", "columns": snapshot["columns"],
                "constraints": snapshot.get("constraints", []), "open_questions": []}
    return {"name": name, "summary": "", "columns": [], "constraints": [], "open_questions": []}


# ---------------------------------------------------------------- images

# David can paste an image in a comment. The comment text then has the mark ![imagen](images/<name>),
# and the file is data/images/<name>, so that OpsAnalyst can open it.
IMAGE_TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
IMAGE_NAME = re.compile(r"^[0-9a-f]{16}\.(png|jpg|gif|webp)$")
MAX_IMAGE = 8 * 1024 * 1024


def save_image(data_url) -> str:
    """Save an image that comes as a data URL. Return its file name."""
    if not isinstance(data_url, str) or not data_url.startswith("data:") or ";base64," not in data_url:
        raise StoreError("Imagen no válida.")
    head, encoded = data_url[5:].split(";base64,", 1)
    ext = IMAGE_TYPES.get(head.strip().lower())
    if not ext:
        raise StoreError("Solo se aceptan imágenes PNG, JPG, GIF o WebP.")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise StoreError("Imagen no válida.") from None
    if len(raw) > MAX_IMAGE:
        raise StoreError("La imagen es demasiado grande (máximo 8 MB).")
    IMAGES_DIR.mkdir(parents=True, exist_ok=True)
    name = f"{uuid.uuid4().hex[:16]}.{ext}"
    (IMAGES_DIR / name).write_bytes(raw)
    return name


def image_path(name: str) -> Path:
    if not IMAGE_NAME.match(name or ""):
        raise StoreError("No existe.")
    path = IMAGES_DIR / name
    if not path.is_file():
        raise StoreError("No existe.")
    return path
