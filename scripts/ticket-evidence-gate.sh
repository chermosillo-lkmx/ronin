#!/bin/bash
# ticket-evidence-gate.sh — gate de la etapa `done`: la evidencia resumida tiene que estar
# COMENTADA en el ticket de ClickUp o Linear, no sólo escrita en EVIDENCIA-*.md o en
# {ev}/summary.md.
#
# Por qué existe: los flujos pedían "deja {ev}/summary.md listo para el ticket" y nada lo
# comprobaba; varios ciclos cerraron sin un solo comentario en el ticket, y quien revisa
# el ticket no ve nada. Este gate pregunta al tracker, no al agente.
#
# Regla: por cada ticket del ciclo, debe existir un comentario creado DESPUÉS de que arrancó
# el ciclo (launch.json.createdAt) cuyo texto contenga "Evidencia" y tenga al menos
# MIN_CHARS caracteres (un "listo" no es evidencia).
#
# Tickets del ciclo: ids de ClickUp (86xxxxxxx, con o sin prefijo CU-) en inputs, request,
# nombre u origin clickup:<id>; ids de Linear sólo en inputs.ticket(s), origin linear:<ID> o
# URLs linear.app/<workspace>/issue/<ID> del request (nunca por patrón suelto en texto libre).
# Ciclo sin ticket → PASS explícito (no hay a quién comentar).
# Cualquier otra duda (sin token, sin launch.json, API caída) es FAIL: un gate nunca da
# verde por defecto.
#
# Uso: ticket-evidence-gate.sh [WORKTREE|CYCLE_DIR]  (default: cwd, que es lo que pasa Ronin)
# Env: COWORK_CLICKUP_TOKEN / COWORK_LINEAR_TOKEN
#      (si faltan, se leen de ~/code/claude-cowork/server/.env)
#      TICKET_EVIDENCE_MIN_CHARS (default 300)
set -u
ARG="${1:-$PWD}"
MIN_CHARS="${TICKET_EVIDENCE_MIN_CHARS:-300}"
ENV_FILE="${COWORK_ENV_FILE:-$HOME/code/claude-cowork/server/.env}"

TOKEN="${COWORK_CLICKUP_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$ENV_FILE" ]; then
  TOKEN="$(grep -E '^COWORK_CLICKUP_TOKEN=' "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '"'"'"' ')"
fi

LINEAR_TOKEN="${COWORK_LINEAR_TOKEN:-}"
if [ -z "$LINEAR_TOKEN" ] && [ -f "$ENV_FILE" ]; then
  LINEAR_TOKEN="$(grep -E '^COWORK_LINEAR_TOKEN=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
  LINEAR_TOKEN="${LINEAR_TOKEN//[\"\' ]/}"
fi

ARG="$ARG" TOKEN="$TOKEN" LINEAR_TOKEN="$LINEAR_TOKEN" MIN_CHARS="$MIN_CHARS" python3 - <<'PY'
import glob, json, os, re, subprocess, sys
from datetime import datetime

arg = os.path.abspath(os.environ["ARG"].rstrip("/"))
token = os.environ["TOKEN"]
linear_token = os.environ["LINEAR_TOKEN"]
min_chars = int(os.environ["MIN_CHARS"])

def fail(msg):
    print(f"❌ {msg}")
    print("TICKET-EVIDENCE-GATE: FAIL")
    sys.exit(1)

# 1) Cycle dir: el propio argumento, /tmp/cowork-cycle-<basename>, o el ciclo cuyo
#    launch.json declara este worktree.
cycle = None
if os.path.isfile(os.path.join(arg, "launch.json")):
    cycle = arg
else:
    guess = f"/tmp/cowork-cycle-{os.path.basename(arg)}"
    if os.path.isfile(os.path.join(guess, "launch.json")):
        cycle = guess
    else:
        for launch in glob.glob("/tmp/cowork-cycle-*/launch.json"):
            try:
                if os.path.abspath(json.load(open(launch)).get("worktree", "")) == arg:
                    cycle = os.path.dirname(launch)
                    break
            except Exception:
                continue
if not cycle:
    fail(f"no encuentro el cycle dir (launch.json) para {arg}")

launch_path = os.path.join(cycle, "launch.json")
try:
    with open(launch_path) as launch_file:
        launch = json.load(launch_file)
except (OSError, ValueError) as exc:
    fail(f"{launch_path} inválido: {exc}")
if not isinstance(launch, dict):
    fail(f"{launch_path} inválido: se esperaba un objeto JSON")
try:
    created_ms = int(launch.get("createdAt") or 0)
except (TypeError, ValueError):
    fail(f"{launch_path} con createdAt inválido: no puedo saber qué comentarios son de este ciclo")
if created_ms <= 0:
    fail(f"{launch_path} con createdAt inválido: se exige un timestamp positivo")

inputs = launch.get("inputs") or {}
raw = []
for key in ("ticket", "tickets"):
    value = inputs.get(key)
    if isinstance(value, list):
        raw.extend(map(str, value))
    elif value:
        raw.append(str(value))
request = launch.get("request") or ""
name = launch.get("name") or ""
origin = launch.get("origin") or ""

tickets = []
seen = set()

def add_ticket(tracker, ticket_id):
    key = (tracker, ticket_id)
    if key not in seen:
        seen.add(key)
        tickets.append(key)

clickup_text = " ".join([request, name, " ".join(raw)])
for match in re.findall(r"(?<![0-9a-z])(?:CU-)?(86[0-9a-z]{7})(?![0-9a-z])", clickup_text, re.I):
    add_ticket("clickup", match.lower())
origin_clickup = re.fullmatch(r"clickup:(?:CU-)?(86[0-9a-z]{7})", origin, re.I)
if origin_clickup:
    add_ticket("clickup", origin_clickup.group(1).lower())

linear_pattern = r"[A-Z][A-Z0-9]{1,9}-\d+"
for value in raw:
    if re.fullmatch(linear_pattern, value):
        add_ticket("linear", value)
origin_linear = re.fullmatch(rf"linear:({linear_pattern})", origin)
if origin_linear:
    add_ticket("linear", origin_linear.group(1))
for match in re.findall(
        rf"https?://(?:www\.)?linear\.app/[^/\s]+/issue/({linear_pattern})(?=/|[?#)\]}}>,.;:!\"'`]|\s|$)",
        request):
    add_ticket("linear", match)

if not tickets:
    print(f"ℹ️  el ciclo {os.path.basename(cycle)} no declara ningún ticket: nada que comentar")
    print("TICKET-EVIDENCE-GATE: PASS")
    sys.exit(0)
if any(tracker == "clickup" for tracker, _ in tickets) and not token:
    fail("sin COWORK_CLICKUP_TOKEN (ni en el entorno ni en server/.env): no puedo verificar el ticket")
if any(tracker == "linear" for tracker, _ in tickets) and not linear_token:
    fail("sin COWORK_LINEAR_TOKEN (ni en el entorno ni en server/.env): no puedo verificar el ticket")

def comments_clickup(task_id):
    out = subprocess.run(
        ["curl", "-sS", "--max-time", "30", "-H", f"Authorization: {token}",
         f"https://api.clickup.com/api/v2/task/{task_id}/comment"],
        capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip() or f"curl rc={out.returncode}")
    data = json.loads(out.stdout)
    if "comments" not in data:
        raise RuntimeError(str(data)[:200])
    return [
        (int(comment.get("date") or 0), comment.get("comment_text") or "",
         comment.get("user", {}).get("username", "?"))
        for comment in data["comments"]
    ]

def iso_to_ms(value):
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)

def comments_linear(issue_id):
    query = (
        'query { issue(id: "' + issue_id +
        '") { comments { nodes { body createdAt } } } }'
    )
    out = subprocess.run(
        ["curl", "-sS", "--max-time", "30", "-X", "POST",
         "-H", "Content-Type: application/json",
         "-H", f"Authorization: {linear_token}",
         "--data", json.dumps({"query": query}),
         "https://api.linear.app/graphql"],
        capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip() or f"curl rc={out.returncode}")
    data = json.loads(out.stdout)
    if data.get("errors"):
        messages = [error.get("message", str(error)) for error in data["errors"]]
        raise RuntimeError("; ".join(messages))
    issue = data.get("data", {}).get("issue")
    if not issue:
        raise RuntimeError("issue inexistente")
    nodes = issue.get("comments", {}).get("nodes")
    if not isinstance(nodes, list):
        raise RuntimeError(str(data)[:200])
    return [
        (iso_to_ms(comment.get("createdAt") or ""), comment.get("body") or "", "?")
        for comment in nodes
    ]

bad = 0
for tracker, task_id in tickets:
    try:
        items = comments_clickup(task_id) if tracker == "clickup" else comments_linear(task_id)
    except Exception as exc:
        tracker_name = "ClickUp" if tracker == "clickup" else "Linear"
        print(f"❌ {task_id}: no pude leer los comentarios en {tracker_name} ({exc})")
        bad = 1
        continue
    fresh = [comment for comment in items if comment[0] >= created_ms]
    good = [comment for comment in fresh
            if "evidencia" in comment[1].lower()
            and len(comment[1].strip()) >= min_chars]
    if good:
        print(f"✅ {task_id}: comentario de evidencia presente ({len(good[0][1].strip())} caracteres, "
              f"de {good[0][2]})")
    else:
        print(f"❌ {task_id}: sin comentario de evidencia desde que arrancó el ciclo "
              f"({len(fresh)} comentario(s) nuevos; se exige texto con «Evidencia» y ≥{min_chars} caracteres). "
              f"Comenta en el ticket el resumen de EVIDENCIA-*-dev.md: veredicto, causa, cambios/PR, suites y pruebas en DEV por criterio.")
        bad = 1

print("TICKET-EVIDENCE-GATE: " + ("FAIL" if bad else "PASS"))
sys.exit(bad)
PY
