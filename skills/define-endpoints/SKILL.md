---
name: define-endpoints
description: Use in the Ronin stage «Definir API» (or whenever a Liebre ticket adds or changes an endpoint, its body or its response) BEFORE planning or writing code - publishes the proposed endpoints to the local backend builder (epv) for the user to review, answers the feedback, and waits until the module is approved.
---

# Definir el API antes de construir

El contrato (rutas, body, respuesta, errores, tablas) se aprueba **antes** de planear o escribir código.
La herramienta es el backend builder de Ronin: `~/code/claude-cowork/tools/backend-builder` (en el repo de Ronin).
- `epv`: tu CLI (publicar, leer feedback, contestar, esperar, exportar).
- `http://127.0.0.1:8071`: la app donde el usuario revisa, comenta, pide cambios y aprueba. Tú no apruebas nunca.

`EPV=~/code/claude-cowork/tools/backend-builder/epv`

## 1. ¿El ciclo cambia el contrato?

Cambia si agrega, quita o renombra un endpoint, o cambia su body, sus parámetros, su respuesta, sus códigos de
error o su permiso. Un cambio sólo interno (consulta, rendimiento, bug sin cambio de forma, pruebas) no cambia.

- **No cambia:** escribe `{CYCLE}/api-design.json` con `{"skip": "<qué cambia el ciclo y por qué no toca el contrato>"}`
  y toca el sentinela. Fin.
- **Cambia:** sigue.

## 2. Lee antes de proponer

- El ticket completo y sus comentarios; Figma si se puede.
- Los endpoints vecinos que ya existen (mismo router, modelos Pydantic, KB `knowledge-base/<repo>.md`).
- Quién llama hoy lo que vas a cambiar (front `ant-liebre-app`, Luca, RAI, conector): un cambio que rompe
  contrato se marca en `rules` y en `open_questions`.

## 3. Reglas de nombres (obligatorias; `epv` rechaza lo que las rompe)

- Cada segmento de la ruta en **snake_case**: minúsculas, dígitos y `_`. **Nunca `-`.**
- Parámetros `{snake_case}`: `{business_id}`, nunca `{businessId}`.
- Palabras completas, sin abreviaturas: `performance` (no `perf`), `journal_entries` (no `je`). La lista vive en
  `config.json` → `banned_path_words`.
- Recursos en plural; acciones como sub-recurso (`…/journal_entry_fills/{fill_id}/undo`).
- Campos del body y de la respuesta también en snake_case.
- Errores 4xx con código del catálogo de `ant-ms-i18n` (regla del CLAUDE.md): en `errors[].type` va el código.

## 4. Publica el módulo

Un módulo por ciclo, id = el ticket en minúsculas con `_` (ej. `lie_321`).

```bash
cat > /tmp/mod.json <<'EOF'
{"id": "lie_321", "title": "LIE-321 …", "summary": "Qué resuelve, en 2-3 frases", "notes": "Contexto: ticket, decisiones de producto ya tomadas"}
EOF
$EPV module-put /tmp/mod.json
$EPV endpoint-put lie_321 endpoints.json      # uno o una lista
echo '{"module": "lie_321"}' > {CYCLE}/api-design.json   # en cuanto publicas, no al final
```

Escribe `{CYCLE}/api-design.json` **en cuanto publicas el módulo**: así la sesión de Ronin sabe qué módulo mostrar en
su inspector. Es seguro: el gate falla mientras el módulo no esté `validated`.

Formato de cada endpoint (campos obligatorios: `id`, `method`, `path`, `summary`, `response.status`):

```json
{
  "id": "fills_related_search",
  "method": "POST",
  "path": "/api/v1/businesses/{business_id}/journal_entry_fills/related_searches",
  "summary": "Una frase: qué hace.",
  "group": "Journal entry fills",
  "permission": "business:journal_entries:update_journal_entry",
  "change": "new",
  "path_params": [{"name": "business_id", "type": "string", "description": "…"}],
  "query_params": [{"name": "page", "type": "integer", "required": false, "description": "…"}],
  "body": {
    "example": {"entry_line_id": "…"},
    "fields": [{"name": "entry_line_id", "type": "uuid", "required": true, "description": "…"}]
  },
  "response": {
    "status": 202,
    "example": {"search_id": "…", "status": "running"},
    "fields": [{"name": "search_id", "type": "uuid", "description": "…"}]
  },
  "errors": [{"status": 404, "type": "JOURNAL_ENTRY_NOT_FOUND", "when": "…"}],
  "tables": [{"name": "journal_entry_fill", "effect": "insert"}],
  "rules": ["Regla de negocio verificable, una por línea."],
  "liebre_api_calls": ["ant-ms-i18n: resolver el código de error"],
  "open_questions": ["Lo que el usuario debe decidir, con tu recomendación."]
}
```

- `change`: `new` o `change` (un endpoint que ya existe; en `rules` di qué cambia y si rompe al front).
- **`current`** (obligatorio en la práctica con `change: "change"`): cómo es el endpoint **hoy**, con el mismo formato
  que el endpoint (`id`, `method`, `path`, `summary`, `response.status`, y lo demás que aplique). Léelo del código
  (router, modelos Pydantic), no lo inventes. Va dentro del mismo objeto que publicas:
  `{"id": "…", "change": "change", …, "current": {"id": "…", "method": "GET", "path": "…", …}}`.
  Las reglas de nombres no aplican a `current` (lo de hoy puede romperlas); las de forma sí. César ve lado a lado
  «Hoy» y «Se va a construir». Si falta, `epv endpoint-put` avisa y `pending` trae un item `missing-current`:
  publícalo con otro `endpoint-put` (si sólo agregas `current`, no hace falta `--note`).
- `tables[].effect`: `insert`, `update`, `delete` o `read`.
- Ejemplos con valores realistas, nunca datos reales de clientes.
- `$EPV tables <nombre>` muestra columnas si hay esquema configurado.

## 5. Ciclo de revisión

```bash
$EPV status lie_321          # estado de cada endpoint
$EPV wait lie_321 --timeout 1800   # bloquea hasta que el usuario comente o apruebe
$EPV pending lie_321         # feedback sin respuesta
```

- Pide al usuario (por el chat de la sesión) que revise el módulo en el inspector de la sesión de Ronin
  (o en `http://127.0.0.1:8071`); nombra el módulo.
- Por cada comentario: o publicas una revisión (`endpoint-put … --note "qué cambió"`, vuelve a revisión) o contestas
  (`$EPV reply lie_321 <endpoint|-> "texto"`). Nunca dejes un comentario sin respuesta.
- Repite hasta que `status` diga `validated`.
- Nunca edites `data/modules/*.json` a mano ni marques aprobaciones tú.

### Edición de César

César puede editar un endpoint completo. Te llega como comentario pendiente (`epv wait` despierta, `epv pending` lo
muestra): `César editó <endpoint_id>: <nota>` y `Campos cambiados: <lista>`. La versión de César es una revisión nueva.

- **En `changes_requested`** (César eligió «Guardar»): contesta (`$EPV reply lie_321 <endpoint> "la tomo"`, o
  «ojo, esto rompe X, propongo Y») o publica una versión nueva **sobre la de César**: parte del `spec` actual
  (`$EPV status`/`pending` o el módulo), nunca de tu archivo viejo, o desharías su edición.
- **En `approved`** (el comentario trae `Ya aprobado: ajusta el plan; si ves un problema, dilo en un comentario.`):
  toma esa versión como contrato. No la republiques; sólo comenta (`$EPV reply`) si encuentras un problema; si no,
  contesta brevemente que la tomas para cerrar el comentario.
- César no edita `current`: sigue siendo el que publicaste.

## 6. Cierra la etapa

`{CYCLE}/api-design.json` ya existe desde que publicaste (§4); si no, escríbelo ahora:

```bash
echo '{"module": "lie_321"}' > {CYCLE}/api-design.json
```

Cuando `status` diga `validated`, toca el sentinela. El gate (`scripts/api-design-gate.sh`) comprueba `validated`, exporta el handoff y lo copia a
`{CYCLE}/api-handoff.json`. **El plan y la implementación siguen ese archivo**: una ruta, campo o error que no
esté ahí no se construye sin volver a esta etapa (nueva revisión y nueva aprobación).
