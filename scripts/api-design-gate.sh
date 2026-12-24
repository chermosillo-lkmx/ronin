#!/usr/bin/env bash
# API-DESIGN-GATE: la etapa «Definir API» de Ronin no avanza hasta que el contrato del API esté aprobado
# en el backend builder (tools/backend-builder), o hasta que la sesión declare con una razón que el
# ciclo no cambia rutas, bodies ni respuestas.
#
# Uso: api-design-gate.sh [cycle_dir]
#   Sin argumento usa /tmp/cowork-cycle-<basename de $PWD> (Ronin corre el verifyCmd en la raíz de la sesión).
#
# Lee <cycle>/api-design.json:
#   {"module": "<id>"}            → exige `epv status <id>` = validated o sent_to_build;
#                                   exporta el handoff a <cycle>/api-handoff.json.
#   {"skip": "<razón concreta>"}  → PASS sin módulo (la razón queda en la salida del gate), salvo que
#                                   el operador lo haya rechazado desde Ronin
#                                   (<cycle>/api-design-skip-rejected.json {"reason": …}) → FAIL.
# EPV / EPV_DATA_DIR (opcionales) cambian el CLI y su carpeta de datos (pruebas).
# Imprime API-DESIGN-GATE: PASS o API-DESIGN-GATE: FAIL con el motivo.
set -uo pipefail

TOOL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../tools/backend-builder" && pwd)"
CYCLE="${1:-/tmp/cowork-cycle-$(basename "$PWD")}"
SPEC="$CYCLE/api-design.json"
REJECTED="$CYCLE/api-design-skip-rejected.json"
EPV="${EPV:-$TOOL_DIR/epv}"
HANDOFF_DIR="${EPV_DATA_DIR:-$TOOL_DIR/data}/handoff"

fail() { echo "API-DESIGN-GATE: FAIL — $*"; exit 1; }

[ -d "$CYCLE" ] || fail "no existe el cycle dir $CYCLE"
[ -f "$SPEC" ] || fail "falta $SPEC: escribe {\"module\": \"<id>\"} tras publicar los endpoints con epv, o {\"skip\": \"<razón>\"} si el ciclo no cambia el contrato del API (sigue el skill define-endpoints)"

read_json_field() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); v=d.get(sys.argv[2]) if isinstance(d,dict) else None; print(v.strip() if isinstance(v,str) else "")' "$1" "$2" 2>/dev/null; }
read_field() { read_json_field "$SPEC" "$1"; }

skip="$(read_field skip)"
module="$(read_field module)"

if [ -n "$skip" ] && [ -z "$module" ]; then
  if [ -f "$REJECTED" ]; then
    rejected="$(read_json_field "$REJECTED" reason)"
    fail "skip rechazado: ${rejected:-sin motivo}; define el contrato con epv (skill define-endpoints)"
  fi
  [ "${#skip}" -ge 20 ] || fail "la razón de skip es demasiado corta: di qué cambia el ciclo y por qué no toca rutas, bodies ni respuestas"
  echo "Sin contrato nuevo: $skip"
  echo "API-DESIGN-GATE: PASS (skip)"
  exit 0
fi

[ -n "$module" ] || fail "$SPEC no trae ni module ni skip"

status_line="$("$EPV" status "$module" 2>&1 | head -1)" || fail "epv status $module falló: $status_line"
echo "$status_line"
case "$status_line" in
  *": validated,"*|*": sent_to_build,"*) ;;
  *) echo; "$EPV" pending "$module" 2>/dev/null | head -60
     fail "el módulo $module no está aprobado: el usuario debe aprobar todos los endpoints en http://127.0.0.1:8071 y no debe quedar comentario sin respuesta" ;;
esac

out="$("$EPV" export "$module" 2>&1)" || fail "epv export $module falló: $out"
handoff="$HANDOFF_DIR/$module.json"
[ -f "$handoff" ] || fail "epv export no dejó $handoff"
cp "$handoff" "$CYCLE/api-handoff.json" || fail "no pude copiar el handoff al cycle dir"
echo "Handoff: $CYCLE/api-handoff.json"
echo "API-DESIGN-GATE: PASS"
