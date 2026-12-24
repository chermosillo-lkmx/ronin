# Backend builder

The backend builder is where the contract of an API is agreed **before** a Ronin session plans or writes code.
The contract covers routes, body, response, errors and the tables that each endpoint touches.
The agent of the session proposes it. César (the operator) reviews it, comments, edits it and approves it.
Only stdlib Python is used, with the `python3` of the system.

Inside the store, the human is `david` and the agent is `analyst`. The names are historic and stay.

## Who uses what

| Who | Tool | What for |
|---|---|---|
| The agent of a Ronin session | `epv` (CLI) | Publish a module and its endpoints, read the feedback (`pending`, `wait`), answer (`reply`), export the handoff. It never approves. |
| César | Ronin, session inspector (section «Contrato API») | Review, comment, edit a whole endpoint, approve. Ronin goes through a proxy to `127.0.0.1:8071`. |
| César | `http://127.0.0.1:8071` | The original web app. It still works, with the same data. |
| The gate | `scripts/api-design-gate.sh` | Stage «Definir API»: passes only when the module is `validated` (or with a justified `skip`), then copies the handoff to the cycle. |

The procedure for the agent is the skill `define-endpoints` (`skills/define-endpoints/SKILL.md`).

## In Ronin

- Stage «Definir API» (`key: "api-design"`) comes before the plan in API repos.
- The agent writes `{cycle}/api-design.json` with `{"module": "<id>"}` as soon as it publishes the module.
  With that file the inspector knows which module to show. The gate fails while the module is not `validated`.
- **"Hoy" vs "Se va a construir":** for an endpoint with `"change": "change"`, the agent also publishes `current`.
  `current` is how the endpoint is today, in the same format as the spec. The naming rules do not apply to it,
  because today's endpoint can break them. If `current` is missing, `pending` has an item of kind `missing-current`,
  and `epv endpoint-put` prints a warning.
- **César edits an endpoint** (`POST /api/modules/<m>/endpoints/<e>/edit`, body `{spec, revision, note, approve}`).
  The edit is a new revision made by `david`. It needs the revision that César saw; an older one is rejected.
  - "Guardar": the status is `changes_requested`. The agent answers or publishes on top of César's revision.
  - "Guardar y aprobar": the status is `approved`. The agent takes it as the contract and comments only on a problem.
  - Either way, the agent gets an open comment: `César editó <endpoint_id>: <nota>` and `Campos cambiados: <lista>`.
    When it was approved, it also has `Ya aprobado: ajusta el plan; si ves un problema, dilo en un comentario.`

## Start

```
./server.py
```

Open http://127.0.0.1:8071. The app listens only on the local machine and has no login.
Ronin starts it when port 8071 does not answer.

## Parts

| File | Use |
|---|---|
| `server.py` | Web server and JSON API. |
| `static/index.html` | The original page. It gets new data each 3 seconds. |
| `epv` | CLI for the agent. Run `./epv --help`. |
| `store.py` | File store that the server and the CLI share. |
| `config.json` | Port and `banned_path_words`. Optionally, `schema_db` names the env file of a local database, read only with `psql` and only on 127.0.0.1. `schema_sql` is a SQL file for the column comments and the fallback. |
| `data/modules/<module>.json` | One file for each module: endpoints, revisions, comments, approvals. Not in git. |
| `data/handoff/<module>.json` | The approved definition. `./epv export <module>` writes it; it includes `current`. |
| `test_store.py`, `test_server.py` | Tests: `python3 -m unittest discover -s tools/backend-builder -p 'test_*.py'` from the repo root. |

`EPV_DATA_DIR` changes the data dir (the tests use a temporary one).

## States

- Endpoint: `in_review`, `changes_requested`, `approved`. A new revision of the agent goes back to `in_review`.
- Module: `empty`, `in_review`, `validated` (all endpoints approved, no comment without answer), `sent_to_build`.
- Old modules (without `current` or the new fields) are read as before.

## Hot reload

- The page loads `static/index.html` again when the file changes.
- The server starts again with the new code when `server.py` or `store.py` changes. If the new code has a syntax error, the old code keeps running, and the terminal shows the error.
