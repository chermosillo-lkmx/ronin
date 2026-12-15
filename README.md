<p align="center">
  <img src="web/public/lkmx/lkmx-mark.svg" width="56" alt="LKMX" />
</p>

<h1 align="center">Ronin</h1>

<p align="center">Orquestador local de sesiones <b>tmux</b> con workflows para trabajo asistido por Claude.<br/><i>Por LKMX.</i></p>

---

## Qué es

**Ronin** es una aplicación local para crear, observar y operar sesiones tmux de agentes. Cada sesión congela un workflow y trabaja sobre el repositorio configurado; no depende de un tablero ni de tickets externos.

## Características

- Inventario de sesiones tmux gestionadas y externas, con adopción y liberación seguras.
- Workflows versionados con **ejecutor y modelo por etapa**, overrides por repositorio, Skills y
  propuestas asistidas por Claude.
- Terminales ttyd y xterm, captura por pane, foco y Attach a Terminal.app.
- **Servidor MCP propio**: el agente reporta sus pruebas a Ronin en vez de que Ronin las ejecute, y
  clientes externos pueden crear sesiones, seguirlas y responderles (`crear_sesion`, `estado_sesiones`, `responder_sesion`).
- **Memoria por repo**: al terminar un flujo, Ronin propone aprendizajes y, cuando los apruebas, cada
  sesión nueva del repo los recibe al arrancar.
- **Skills aprendidas**: cuando un flujo termina con sus gates deterministas en verde, Ronin puede
  proponer un `SKILL.md` reutilizable; lo lees completo, lo apruebas con su hash y cada sesión nueva del
  repo recibe un índice de sus skills asociadas.
- **Performance por workflow**: cuánto tarda cada tipo de ciclo, por etapa y en gates, y si va más
  lento que el periodo anterior.
- **Telegram**: lanzar sesiones y responder a los agentes desde un grupo con un tema por repo.
- Aplicación de escritorio (Electron) empaquetable para macOS, Windows y Linux.
- **Tema EVA** (opcional, en Configuración → Apariencia): toda la app como una consola MAGI de NERV,
  inspirada en [EVA-UI](https://www.ff.bio/ui/evangelion) (MIT). Apagado por defecto; se recuerda por equipo.

### Nueva sesión con petición

Elige un workflow y un repositorio, escribe una petición y Claude arranca el flujo por sí solo dentro de una nueva sesión tmux. Las sesiones ajenas se pueden adoptar sólo desde raíces de confianza configuradas.

### Sesiones, Driver y tmux

Las sesiones tmux son la fuente de verdad. La vista **⌘** lista sesiones gestionadas y externas, permite seleccionar panes, usar ttyd cuando está disponible y muestra un respaldo de sólo lectura por `capture-pane` mientras se resuelve la terminal.

Al usar **Cerrar sesión**, Ronin termina tmux y limpia los recursos que creó; para que también recoja contenedores del worker, lánzalos con `--label cowork.session=<sesión>` o nómbralos `<sesión>-…`.

Un workflow puede abrir una ventana Driver de cuatro panes (`driver | worker` arriba y `review | verify` abajo). El driver recibe el prompt inicial y coordina los demás panes mediante el skill; Ronin conserva la geometría, los IDs `%N` y los roles de tmux. El zoom de tmux es compartido por ventana.

### Reportes (📊)

Los reportes diario/semanal se construyen a partir de sesiones, evidencia y commits locales.

### Performance (◔)

![Vista Performance con tres workflows, la carga de la máquina y un ciclo en curso](assets/readme/performance.png)

Ronin registra cada ciclo en un diario append-only por mes (`<dataDir>/cycle-metrics-YYYY-MM.jsonl`):
lanzamiento, cada etapa, cada gate y una muestra periódica de la máquina. La vista lo agrupa por
workflow y por **día, semana o mes**:

- Duración promedio del ciclo, desglosada por etapa, y la duración de los gates como línea punteada.
- Tiempo en cola de gate, corridas y fallos por ciclo, CPU y RSS pico de la sesión.
- Cambio contra el periodo anterior con datos; a partir de **±20 %** se marca como degradado (▲ rojo)
  o mejorado (▼ verde).
- Carga y swap de la máquina en las últimas 24 h, y los ciclos que siguen **en curso**.

El diario sobrevive al cierre de la sesión y al borrado de `/tmp/cowork-cycle-*`. `COWORK_PERF=0`
apaga el registro; la vista sigue leyendo lo ya registrado.

### Pruebas (⚗ test harness)
- **Calendario de actividad por repositorio**, al estilo del grafo de contribuciones: una fila por
  repo y una celda por día de los últimos 90. El tono de la celda es el peor resultado del día
  (pasó / falló / error) y la intensidad, el número de corridas. Un día se decide por la fecha
  **local**, no UTC. Los estados `blocked`, `cancelled`, `queued` y `running` no son veredicto: no
  pintan la celda ni cuentan.
- **Procedencia**: cada corrida guarda si la midió Ronin (`harness`) o la reportó el agente
  (`agent`), y la UI lo distingue. Una corrida auto-declarada no se mezcla en silencio con una
  medida — la matriz la marca con `· agente` y el detalle lo dice con todas sus letras.
- **Origen de la corrida**: el detalle registra sesión, ticket y commit/rama cuando están
  disponibles. Ronin los deriva del worktree y su `launch.json`, acepta valores explícitos del
  agente y deja visible si el origen es derivado, explícito o mixto.
- Matriz **repo × suite** (`Unit · E2E · API/OpenAPI · Browser`) con una fila por repo de `repos.json`.
  Una celda sin configurar dice *sin configurar*; nunca cuenta como verde. La cobertura sólo se
  muestra si se leyó un **Cobertura XML** o **LCOV** real; si no, *no reportada* (jamás un 0%).
- Cada corrida persiste conteos JUnit, cobertura, fallos, salida acotada y **copias** de los
  artefactos en `server/data/test-artifacts/<runId>/`, así el historial no cambia si el repo se
  vuelve a correr. Estados: `queued · running · passed · failed · error · timeout · cancelled · blocked`.
- El detalle muestra un **mapa de casos individuales** tomado del JUnit: fallos y errores primero,
  cuadros verdes/rojos/ámbar por estado, filtro de fallidas y un inspector con duración, mensaje,
  stack y `stdout`. Los reportes se limitan a 5000 casos; una corrida histórica sin `cases.json`
  sigue abriendo y se identifica como tal.
- Los comandos son `program + args` — **sin shell** — en la carpeta del repo (o `cwd` relativa
  para monorepos), con un entorno mínimo (`PATH`, `HOME`, locale) más las **variables del
  perfil**. Los valores del perfil nunca vuelven a la UI ni al journal (se redactan antes de
  persistir). Este corte ejecuta `unit`/`e2e`/`browser`; `api` (OpenAPI/curl) queda para después.
- Desde terminal o CI, sin agente ni server HTTP (construye el server si hace falta):

  ```bash
  npm run tests:all -- --profile dev
  npm run tests:repo -- ant-liebre-api --profile dev
  npm run tests:suite -- ant-liebre-api unit --profile dev
  npm run tests:failed -- --profile dev          # reintenta sólo lo que falló con ese perfil
  npm run tests:all -- --profile dev --json      # resumen JSON (sin stdout/stderr)
  npm run tests:suite -- ant-liebre-api unit --profile dev --root "$PWD"   # otra raíz
  ```

  `--root <ruta>` corre la suite contra otra copia del repo (por ejemplo el worktree de una
  sesión) en vez de la que mapea `repos.json`. La ruta se valida contra las raíces de confianza;
  fuera de ellas la corrida queda `blocked` con su motivo en vez de ejecutarse. **Sólo existe en
  el CLI**: la API HTTP nunca acepta rutas, porque el renderer manda identificadores.

  Espera a que todas las corridas terminen y sale con `0` (todo ok), `1` (failed/error/timeout/
  cancelled), `2` (bloqueada: perfil o suite sin configurar) o `64` (argumentos inválidos).
  `RONIN_SKIP_BUILD=1` reutiliza `server/dist` sin recompilar.
- Configuración en `server/data/test-harness.json` (local, **gitignored**, se edita desde la
  pantalla ⚗ o a mano), indexada por la clave del repo en `repos.json`:

  ```json
  {
    "ant-liebre-api": {
      "profiles": [{ "name": "dev", "variables": { "PATH": "/usr/local/bin:/usr/bin:/bin", "DATABASE_URL": "…" } }],
      "suites": {
        "unit": {
          "command": { "program": ".venv/bin/pytest", "args": ["-q", "--junitxml=reports/junit.xml", "--cov=src", "--cov-report=xml:reports/coverage.xml"] },
          "cwd": "ant-liebre-api",
          "timeoutMs": 900000,
          "junitPath": "reports/junit.xml",
          "coberturaPath": "reports/coverage.xml"
        }
      }
    }
  }
  ```

  `program` relativo se resuelve contra `cwd`; `junitPath`/`coberturaPath`/`lcovPath` deben quedar
  dentro del repo (se rechazan `..`, absolutas y symlinks que escapen). Para vitest:
  `npx vitest run --reporter=junit --outputFile=reports/junit.xml` (+ `--coverage.reporter=lcov`
  con `@vitest/coverage-v8` instalado). Al reenviar la config desde la UI, una variable con valor
  `null` conserva el valor ya guardado.

### Workflows: crear y proponer con Claude (✦)
- **＋ Nuevo** — crea un workflow desde una plantilla mínima de 3 etapas (**Plan → Impl → Tests**) y
  lo abre directo en el editor (Grafo / Stepper / JSON), listo para nombrarlo y ajustarlo.
- **✦ Analizar flujo reciente** — corre un análisis en segundo plano sobre un rango de fechas
  (default **últimos 14 días**) y propone workflows nuevos a partir de patrones reales de trabajo:
  - **Señales**: eventos de `history.jsonl` (lanzamientos/paradas/completados por tarea), `git log`
    de cada repo configurado, y archivos de evidencia (`EVIDENCIA-*.md` / `research.md`) tocados en
    el rango — acotado a **80 tareas / 60 commits por repo / 15 archivos de evidencia × 3 KB** cada
    uno para que el prompt no crezca sin límite.
  - Las señales arman un prompt que se manda a **`claude -p` headless** (timeout de **5 minutos**);
    la salida se parsea como JSON y cada propuesta se valida una por una.
  - Las propuestas se guardan como **borradores** en `server/data/workflow-proposals.json`
    (**gitignored**, nunca se commitean) y **no entran al catálogo** de workflows hasta que el
    operador las revisa y pulsa **Aceptar** en el panel de Propuestas; **Descartar** las cierra sin
    tocar nada más.
  - Una propuesta generada por el analizador que trae `verifyCmd` (shell arbitrario no confiable) o que
    choca de nombre con un workflow ya existente se **descarta automáticamente con un motivo legible**
    en vez de tumbar el análisis completo; el resto del lote se sigue procesando igual.
  - El prompt sólo lleva texto de historia/commits/evidencia del propio repo — **nunca tokens ni
    variables de entorno** — y toda la salida del modelo se trata como **no confiable** hasta pasar
    la validación de `validateStages`.

### Pruebas reportadas por el agente (MCP)

Ronin expone un **servidor MCP** propio en `POST /mcp` (JSON-RPC 2.0 sobre HTTP) con dos
herramientas para el worker:

- `reportar_pruebas(repo, suite, junitPath, coberturaPath?, profile?, ticket?, commit?, session?)`
- `estado_pruebas(repo?)`

La idea es invertir la dirección: el agente ya corre la suite en un checkout que tiene su entorno
montado, así que **Ronin deja de ejecutar pruebas y pasa a ser libro de registro**. Dos reglas lo
sostienen:

- **Los números salen del artefacto, no del resumen.** La herramienta recibe la *ruta* del
  `junit.xml` y es Ronin quien lo parsea. Si el artefacto no se puede leer, la corrida **no se
  registra**: antes un hueco en el calendario que un número inventado.
- **Las rutas se validan** contra las raíces de confianza, deben ser absolutas y apuntar a un
  archivo regular por debajo de un tope de tamaño.

El worker lo recibe cableado sin tocar su repo: Ronin escribe `agent-mcp.json` en su data dir
(permisos `0600`, lleva el token de capability) y lanza cada sesión con `--mcp-config <ruta>`. Eso
acota el servidor **a las sesiones que Ronin crea** — no toca la configuración global de Claude
Code ni deja un `.mcp.json` en el worktree que el agente pudiera commitear. La bandera es aditiva:
los demás servidores MCP del operador siguen disponibles.

El endpoint pasa por la misma puerta de capability y de origen local que el resto de la API; el
token viaja en la cabecera que Ronin escribe en esa configuración.

La URL de esa configuración es `/mcp?scope=agent`: con ese scope el endpoint sólo lista y acepta
las herramientas de pruebas, así que un worker no puede crear sesiones ni escribir en otras.
Riesgo residual: un agente que corre con el mismo usuario del sistema aún podría leer el archivo
del token de capability y llamar al endpoint sin scope; el scope es una barandilla, no un
aislamiento. `scope=agent` oculta las herramientas de memoria, pero un agente que corre con el
mismo usuario del sistema puede leer el token de capability y llegar a la memoria directamente
(incluido `POST /api/repos/:repo/memory`, que crea entradas activas).

### Sesiones por MCP

El mismo endpoint (sin `scope`) expone herramientas para clientes externos. Se autentican igual:
cabecera `X-Ronin-Capability` con el contenido de `<data dir>/capability-token` (se genera al
arrancar, `0600`; el data dir es `COWORK_DATA_DIR` o `server/data`).

- `listar_repos_y_workflows()` → `{ repos, workflows: [{ id, name, stages }] }`
- `crear_sesion(repo, workflowId, request, name?, origen?, orquestador?)` →
  `{ name, branch, worktree }`. Solo repos configurados y workflows del catálogo; `origen` (p. ej.
  `clickup:<taskId>` o `linear:<ID>`) queda en `launch.json`. `orquestador` identifica al coordinador
  externo y excluye esa sesión del seguimiento de Telegram.
- `estado_sesiones(names?)` → etapa actual, avance, atención, `needsInput`, pregunta, `options`
  (sólo en menús numerados) y gate fallido.
- `responder_sesion(name, text)` → escribe en el pane que pidió atención (tope de 16 KB, igual que
  el envío a un pane); antes vuelve a leer el pane y falla con `SESSION_NOT_WAITING` si la sesión
  no espera al usuario o el agente ya no está vivo. En un menú numerado sólo acepta el número de
  una opción (envía esa tecla, sin Enter); otro texto falla con `SESSION_EXPECTS_OPTION`.
- `memoria_pendiente(repo?)` → aprendizajes pendientes con `id`, `repo`, `text`, `kind` y `source`.
- `resolver_memoria(id, accion, texto?)` → `accion` es `aprobar`, `descartar` o `editar` (con
  `texto`, que también aprueba). Errores: `MEMORY_NOT_FOUND` y `MEMORY_INVALID`. Ninguna de las dos
  existe con `scope=agent`: un worker no ve ni puede llamar las herramientas de memoria (el token
  compartido sigue siendo un riesgo residual; ver arriba).

También se puede lanzar una sesión coordinada externamente por HTTP:

```bash
TOKEN="$(<"${COWORK_DATA_DIR:-server/data}/capability-token")"
curl -X POST http://localhost:8787/api/sessions \
  -H "X-Ronin-Capability: $TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{
    "repo": "mi-repo",
    "workflowId": "mi-workflow",
    "name": "cowork-tarea",
    "request": "Implementa la tarea",
    "orchestrator": "cli-orquestadora"
  }'
```

Por MCP, el campo equivalente es `orquestador` en `crear_sesion`. La etiqueta sólo admite
`[A-Za-z0-9._:-]` y un máximo de 100 caracteres.

### Memoria por repo

Cada repo tiene una memoria propia en `<dataDir>/memory/<repo>.json`, fuera del repo: no ensucia los
PRs ni se comparte por git.

- **Destilación.** Cuando todas las etapas de una sesión quedan cumplidas, Ronin corre `claude -p`
  con el motor de ajustes y la plantilla editable `memory` (⚙ Configuración → Prompts). Recibe la
  petición, el workflow, la evidencia (`summary`, `research`, `verdict`, `plan.md`, `tests.md`,
  recortada a 24 KB conservando el final de cada archivo), las respuestas que le diste a la sesión
  y la memoria actual. Propone de 0 a 5 aprendizajes (`comando`, `trampa`, `preferencia`,
  `decision` o `arquitectura`). Una salida que no cumple el esquema se descarta completa. También se
  puede destilar o reintentar desde el inspector de la sesión. Una sesión se destila una sola vez,
  aunque Ronin se reinicie; tras actualizar, sólo se destilan solos los flujos que terminen después.
- **Aprobación.** Nada entra sin tu aprobación: en Configuración → Repositorios → 🧠 Memoria revisas
  las pestañas *Activas*, *Pendientes* y *Para la KB*, y puedes agregar aprendizajes a mano. La lista
  de sesiones marca con 🧠 N los repos con pendientes.
- **Inyección.** Cada sesión nueva de workflow recibe, antes de su petición, un bloque de 2 KB como
  máximo con los aprendizajes activos (primero los más usados). El bloque exacto queda en el campo
  `memory` de `launch.json`. Se apaga por repo con el interruptor o para todo el equipo con
  `COWORK_MEMORY=0`.
- **Puente con la KB.** Los aprendizajes de `arquitectura` nunca se inyectan: al aprobarlos pasan a
  *Para la KB* y la siguiente generación de la knowledge base los recibe en `{kbSuggestions}` para
  verificarlos contra el código. Si la generación termina bien, se borran.
- **Respuestas registradas.** Lo que le respondes a una sesión (con `responder_sesion` o escribiendo
  en un pane y enviando con Enter) queda en `history.jsonl` como evento `reply`, recortado a 2000
  caracteres, para alimentar la destilación. Se asume que no es secreto porque es texto dirigido al
  agente: no pegues credenciales en una sesión.

### Skills aprendidas

- **Cuándo se propone.** Sólo si el flujo terminó, al menos un `verifyCmd` quedó `passed`, ningún
  gate quedó `failed` y la destilación de memoria (que ahora trae el campo `skill`) juzgó el
  procedimiento reutilizable. Entonces una segunda llamada con la plantilla editable `skill` redacta
  el `SKILL.md`. Cada sesión propone una sola vez; desde el inspector puedes proponer o reintentar a
  mano (salta el triaje y el `verifyCmd`, pero exige el flujo completo).
- **Reglas.** Ronin arma el frontmatter (sólo `name` y `description`), limita a 8 KB y 200 líneas,
  quita caracteres invisibles y rechaza rutas absolutas, secretos, valores de `vars` del repo y el
  token de capability. Los avisos (`menciona-repo`, `url-externa`, `comentario-html`,
  `comando-destructivo`, `ruta-sensible`, `exfiltracion`, `salta-controles`, `nombre-ajustado`) no
  bloquean, pero se resaltan.
- **Aprobación.** En Skills → Propuestas lees el texto crudo (y el diff, si es una actualización);
  Aprobar (y Editar y aprobar) se habilita al llegar al final y envía el hash de lo que viste. Las skills aprobadas viven en
  `<dataDir>/skills/learned/` con versión, usos e historial de 5 versiones; si alguien las modifica
  fuera de Ronin aparecen con ⚠ Revisar y no entran al índice hasta reaprobarlas.
- **Índice al lanzar (cambio de comportamiento).** Cada sesión nueva recibe, después de la memoria,
  un índice de 1 KB como máximo (8 skills) con nombre, descripción y ruta de **todas** las skills
  asociadas al repo, también las `global` y de repo: antes las casillas de asociación no tenían
  efecto. Queda en `launch.json` como `skills`. Se apaga el aprendizaje por repo con "🧩 Aprender
  skills" o para el equipo con `COWORK_LEARNED_SKILLS=0`.
- **MCP.** `skills_pendientes(repo?)` y `resolver_skill(id, accion, hash?, contenido?)`, sólo en el
  scope completo. El token compartido sigue siendo un riesgo residual, igual que en la memoria.

### Ejecutor y modelo por etapa

Cada etapa declara **quién la ejecuta** y **con qué modelo**, y el prompt se genera desde ahí:

```json
{ "key": "implementing", "label": "Impl", "executor": "codex", "model": "gpt-5.3-codex" }
```

- `executor` es `claude`, `codex` o `agy`. **Ausente = hereda del flujo**, y esa herencia se ve
  escrita en el nodo: nunca queda en blanco.
- El grafo, el stepper y el modal muestran la herramienta con una chapa de monograma, y la chapa
  **no** usa colores de estado: el ejecutor de una etapa no dice nada sobre cómo fue.
- El verde tiene dos significados en la app, y los dos son «esto está comprobado»: en Pruebas,
  que una corrida pasó; en la vista **Harness**, que la etapa lleva un **sensor determinista**
  (`verifyCmd`) y no depende de que el agente diga que terminó. El ámbar y el rojo del medidor de
  cobertura son el mismo eje: cuánta evidencia verificable deja el loop. Lo que sigue prohibido es
  pintar de verde una etapa por su ejecutor o por su avance: eso hablaría del estado del flujo.
- Cada herramienta recibe el modelo a su manera: Claude lo cambia dentro de la sesión con
  `/model`, Codex lo toma con `--model`. **La bandera de modelo de `agy` es un hueco conocido**:
  hasta que su CLI documente una, el comando sale sin bandera y el modelo se menciona en prosa.
- Esto sustituye a escribir el ejecutor a mano en la instrucción. Las instrucciones dicen ahora
  **qué** hacer; **quién** lo hace lo redacta Ronin.

### Vista Harness del editor

![Vista Harness del workflow tmux-worker-loop con dos gates por comando encendidos](assets/readme/harness.png)

La cuarta vista del editor presenta una lista compacta por etapa: cada fila mantiene visibles ejecutor,
instrucción, gate y revisión, y se despliega in situ para editarlos. En el shell de escritorio (Ronin)
vive en `Workflows` → segmento `Grafo/Stepper/JSON/Harness`, sobre el catálogo de workflows. El catálogo
y los overrides por-repo permiten `verifyCmd`; el workflow global legacy lo mantiene deshabilitado.
Hay cuatro controles con interruptor:

- **Instrucción** edita `instruction`.
- **Ejecutor/modelo** edita `executor` y `model` como una unidad.
- **Verificador inferencial** selecciona cero o varias etapas en `verifyAfter`.
- **Gate de avance** edita `verifyCmd`; `maxRetries` es un parámetro del comando, no un quinto
  interruptor.

Los chips derivados de la instrucción —por ejemplo `junit.xml`, cobertura o ingesta— describen
intención, pero no prueban que el artefacto exista.

El medidor muestra `etapas con verifyCmd / etapas totales`: cuenta gates deterministas declarados,
no texto abundante ni revisiones por modelo. El servidor sólo ejecuta `verifyCmd` con el gate encendido
(lo está por defecto; `COWORK_VERIFY_GATE=0` lo apaga); apagado, el medidor sigue describiendo
configuración declarada, no comprobaciones realizadas. Al guardar un comando nuevo o cambiado, tanto
el catálogo como el override muestran una confirmación porque el comando ejecutará shell.

El botón «Probar ahora» y el último resultado del gate no forman parte de esta vista: requieren ejecución
a demanda o datos de una sesión concreta. El inspector de sesiones conserva `failed` e intentos.

### Gate de etapa por `verifyCmd` (opcional)

Una etapa del catálogo o del override por-repo puede declarar `verifyCmd` y `maxRetries`: cuando el worker marca
esa etapa, un bucle en el servidor lo ejecuta en su worktree mientras el worker está ocioso, con
reintentos y sin falsos verdes (agotados los intentos, el gate queda `failed` para siempre). Está
**encendido por defecto** (a diferencia del planificador de reportes, que sigue siendo opt-in) y se
apaga con `COWORK_VERIFY_GATE=0`. Ojo: ejecuta shell dentro del worktree de las sesiones vivas del
repo. El catálogo vive en `workflows.json`, que puede estar bajo git: revisar un cambio de catálogo
es también revisar shell ejecutable. El workflow global legacy (`PUT /api/workflow`) y `actions.json`
siguen rechazando `verifyCmd`; el catálogo y el override por-repo lo honran.

Si el repo declara `setupCommand`, Ronin lo corre en segundo plano al crear el worktree para armar
su entorno (`.venv`, `node_modules`), y el gate espera a que termine; si la provisión falla, se
salta **sin tocar el estado del gate** — un entorno roto no es un veredicto sobre el código.

> **Límite conocido:** esto sólo sirve en repos de una pieza. Un worktree de un repo paraguas que
> contiene otros repos independientes (ignorados por él) no trae el código de los sub-repos, así
> que no hay nada que probar ahí. Para esos casos, el camino es el MCP: que reporte el agente.

### Pendiente conocido: instrucción vacía

`server/src/templates.ts:44` intenta dar una instrucción por defecto así:

```ts
const instruction = fill(s.instruction ?? `etapa ${s.label}.`);
```

El operador `??` no atrapa la cadena vacía que produce la normalización del workflow. Al apagar
`instruction`, el prompt puede contener un paso numerado sin texto después del guion. El arreglo de
una línea pendiente es:

```ts
const instruction = fill(s.instruction?.trim() || `etapa ${s.label}.`);
```

No se aplica en este cambio porque altera el comportamiento del runner, que queda fuera de este
alcance.

## Telegram

Ronin puede recibir órdenes y avisos por Telegram, con su propio bot y sin depender de Kitsune. Usa
long polling (`getUpdates`): solo hay conexiones salientes, no se expone ningún puerto.

> **Estado de la verificación:** las pruebas automatizadas pasan, pero la prueba de punta a punta con
> un bot y un segundo usuario reales **está pendiente**. Ver `EVIDENCIA-telegram-dev.md`.

### Configurar (wizard ✈)

![Primer paso del wizard de Telegram: crear el bot con BotFather y pegar el token](assets/readme/telegram.png)

El icono ✈ de la barra lateral abre el wizard la primera vez; después muestra el estado (conectado,
grupo, repos con tema, último error).

1. **Bot.** Crea el bot con @BotFather y pega el token. Ronin lo valida con `getMe`.
2. **Tu usuario.** Abre el enlace del wizard (o envía `/start <código>` al bot por privado); Ronin guarda tu ID
   como único usuario autorizado. Los códigos son de un solo uso y caducan.
3. **Grupo.** Crea un grupo con Temas activados y agrega al bot como admin con el enlace del wizard
   (necesita `can_manage_topics`). Se vincula con otro código de un solo uso.
4. **Repos.** Marca los repos que quieres en Telegram; el bot crea un tema por cada uno.

El token se guarda en `<dataDir>/telegram-token` con modo `0600`, separado de `settings.json`, y
nunca vuelve a la interfaz ni aparece en logs.

### Un grupo, un tema por repo

Es un solo grupo con un tema por repo porque un bot no puede crear grupos, pero sí temas
(`createForumTopic`). El repo se deduce del tema donde escribes. El tema **General** queda para lo que
no es de un repo: `/reporte diario`, `/reporte semanal`, `/reporte <nombre>`, `/reportes` y `/estado`.

### Cómo se usa

- **Iniciar una sesión.** Escribe en lenguaje natural en el tema del repo. Ronin interpreta el
  mensaje y responde con repo, workflow y petición, con ✅ Lanzar, ✏️ Editar y ❌ Cancelar. El ✅
  muestra el texto completo que se va a lanzar. **Nada se lanza sin ✅**, y las propuestas caducan
  (1 hora). Si falta el workflow, lo pide con botones; elegirlo no lanza, vuelve a mostrar el ✅.
- **Responder a un agente.** Las preguntas del agente llegan al tema del repo indicando la sesión.
  Solo hay dos formas de que algo llegue a un agente: **un botón** (los menús numerados) o un mensaje
  enviado con **Responder** de Telegram sobre la pregunta. Cualquier otro texto en el tema es una
  orden nueva y pasa por ✅. Si la pregunta ya no es la que el agente tiene pendiente, no se entrega
  nada y se avisa; tocar el botón de una pregunta superada avisa y no entrega nada.
- **Qué se reenvía.** Una decisión —incluido un menú o diálogo— se reenvía siempre; un estado
  `idle` sólo se reenvía si su texto contiene `?`. Un `gate.failed` directo permanece silencioso,
  haya o no reintentos; si al agotarlos el agente pasa a una decisión o pregunta, se reenvía por la
  regla anterior.
- **Avisos conservados.** ✅ terminó (uno por ciclo, con **Ver resumen**), ⏸️ atascada y ⚠️ ya no
  está activa.
- **Comentarios.** "dame una respuesta para esto: …" devuelve un texto propuesto, con ✏️ Ajustar y
  🔨 Convertir en sesión. Ronin no publica nada en ningún lado.

### Qué sesiones se siguen

Las sesiones normales lanzadas desde Telegram y desde la app de Ronin, de repos con tema y creadas
**después** de activar la integración (cada lanzamiento registra su origen en `launch.json`). No se
siguen las creadas por MCP (por ejemplo, las de Kitsune), las adoptadas, las externas, las de repos
sin tema ni ninguna cuyo `launch.json` tenga `orchestrator`; estas últimas tampoco generan avisos de
Telegram. La sesión orquestadora no queda silenciada por ello: si es una sesión normal de Ronin que
cumple estas reglas, sí sigue hablando con Telegram. Consecuencia: una respuesta desde el celular
puede llegar a trabajo iniciado en el escritorio.

### Condiciones

- **La Mac encendida y despierta, con Ronin abierto.** Si duerme o Ronin está cerrado, nada responde
  hasta que vuelva. Ronin no hace nada para mantenerla despierta. Lo que llegó mientras tanto nunca
  lanza nada sin ✅.
- **Un bot por proceso.** Solo un proceso puede leer las actualizaciones de un bot. Kitsune sigue
  aparte con otro bot; usar el mismo en ambos los hace chocar.
- Requiere `claude` en el `PATH` para interpretar mensajes y redactar comentarios.

### Seguridad y riesgos aceptados

- Cada mensaje y cada botón se autoriza por **ID de usuario y por grupo**; ser miembro del grupo no da
  permiso. Todo rechazo se registra.
- **Los bots de Telegram no tienen cifrado de extremo a extremo. No pegues secretos ahí** (tokens,
  contraseñas, llaves, contenido de `.env`).
- La interpretación corre siempre con `claude -p --tools "" --strict-mcp-config --setting-sources ""`,
  en una carpeta neutra y sea cual sea el motor de ajustes; el mensaje va delimitado y marcado como
  datos, y lo pegado por terceros vuelve a delimitarse al lanzar. Los reportes sí usan el motor de
  ajustes.
- Los comentarios corren con Claude en la carpeta del repo con `Read`, `Grep` y `Glob`, sin MCP y sin
  escribir ni ejecutar. Una lista de **patrones** niega `.env*`, `*.pem`, `*.key`, `*credentials*`,
  `*secret*`, `id_rsa`, `*.p12`, `*.pfx`, `.npmrc` y `.netrc`; se probó con `claude -p` directo y
  archivos falsos que ni `Read` ni `Grep` ni `Glob` los alcanzan (no por Telegram; ver
  `EVIDENCIA-telegram-dev.md`). Depende de cómo la CLI aplica esas reglas y un secreto en un archivo
  con otro nombre sí es legible. De la salida se filtran el token del bot, el token de capability y
  los valores de `vars` del repo.
- Riesgos residuales aceptados:
  - un comentario malicioso podría hacer que aparezca código del repo en el grupo privado (la lista de
    archivos sensibles es de patrones y no cubre todo nombre posible);
  - las sesiones lanzadas desde Telegram usan el mismo modo que las del escritorio
    (`bypassPermissions` por defecto), con el ✅ como aprobación; un texto malicioso aún podría
    influir en un agente sin límites, también cuando este lee el ticket por su cuenta;
  - Telegram puede entregar mensajes acumulados al volver Ronin; no lanzan nada sin ✅.

## Arquitectura

```
server/   Express + TypeScript  → API local, sesiones tmux, workflows y servicios locales
web/      Vite + React + TS     → interfaz de sesiones, workflows, Skills y pruebas
```

**Server (`server/src/`):** `index.ts`, `engine.ts` (adopción), `tmux.ts` / `ttyd.ts`, `sessions.ts`, `session-launch.ts`, `workflow.ts`, `workflow-catalog.ts`, `workflow-insights/`, `repos.ts`, `repo-config.ts`, `repo-roots.ts`, `skills.ts`, `reports.ts`, `history.ts`, `preflight.ts`, `mcp.ts` + `agent-mcp.ts` (servidor MCP y su configuración para el worker), `verify.ts` + `verify-driver.ts` (gate de etapa), `provision.ts` (entorno del worktree), `telegram/` (bot: API, autorización, conversación, vigilante de sesiones y rutas del wizard) y `test-harness/`.

**Web (`web/src/`):** `App.tsx` y `DesktopApp.tsx` (el shell de escritorio), `screens/SessionsScreen.tsx`, `components/sessions/`, `components/PaneViewer.tsx`, `components/pane-terminal.ts`, `components/tests/` (calendario de actividad) y las pantallas de workflows, Skills y pruebas.

## Correr

```bash
npm install
npm run dev        # server (:8787) + web (:5180)
```

Abre **http://localhost:5180**. Requiere Node, `tmux` y `claude` en el PATH. `brew install ttyd` habilita la terminal interactiva embebida; sin ttyd, Ronin usa el visor de sólo lectura por pane.

### Desktop Electron

Ronin se usa normalmente como **aplicación de escritorio**: la misma interfaz web dentro de una
ventana Electron que además levanta el backend por su cuenta, así que no hay que arrancar nada a
mano ni dejar una pestaña abierta.

```bash
npm run dev:electron  # Vite + Electron; espera Vite hasta 30 s antes de navegar
npm run test:electron # build web/server/desktop y smoke de producción local
npm run package:desktop:dir # paquete sin instalador, útil para validar recursos/nativos
npm run package:desktop # DMG/ZIP en macOS; NSIS/portable en Windows; AppImage/deb en Linux
```

**Uso día a día.** `npm run package:desktop` deja el instalador y la app en `release/`
(`release/mac-arm64/Ronin.app` en macOS). Se abre como cualquier aplicación; el backend arranca
con ella y muere con ella. Al cerrarla **no se pierde nada**: las sesiones viven en tmux y siguen
corriendo, y al reabrir la app vuelven a aparecer en el inventario.

Los datos editables (workflows, overrides por repo, ajustes, journal de pruebas y artefactos) no
viven en el repo sino bajo `userData` — en macOS,
`~/Library/Application Support/claude-cowork/data`. Sólo los defaults no sensibles se empaquetan.

**Variables de entorno.** Una app abierta desde el Finder no hereda tu shell, así que las
variables opcionales hay que pasarlas lanzando el binario:

```bash
COWORK_REPORT_SCHEDULE=1 release/mac-arm64/Ronin.app/Contents/MacOS/Ronin   # p.ej. encender los reportes
COWORK_VERIFY_GATE=0 release/mac-arm64/Ronin.app/Contents/MacOS/Ronin       # o apagar el gate de verifyCmd
COWORK_MEMORY=0 release/mac-arm64/Ronin.app/Contents/MacOS/Ronin           # o apagar la memoria por repo
```

Sin firma ni notarización todavía: la primera vez, macOS pide abrirla con clic derecho → Abrir.

El Main sirve el renderer desde `app://ronin` con CSP estricta, `contextIsolation`,
`nodeIntegration:false` y un bridge allowlisted `window.roninDesktop.terminal`. La pantalla de
Sesiones usa `xterm.js` + `node-pty` para adjuntar a tmux en modo lectura; los destinos son IDs
`%N`, el PTY se cierra sin matar la sesión tmux y cualquier intento de escritura se rechaza hasta
que exista adopción/autorización explícita. En desarrollo, una barrera reintenta Vite y la
navegación dentro de un límite global de 30 s; si se agota, muestra recuperación para reintentar o
cerrar en vez de dejar una ventana vacía. El backend es un hijo local supervisado: `PORT` debe ser
un entero entre 1024 y 65535 (por defecto 8787), el hijo publica su puerto validado y el Main
espera health tokenizado antes de crear la ventana. Al cerrar, se destruyen PTYs/ventana y se
espera el cierre del hijo.

Los paquetes reconstruyen `node-pty` para la ABI de Electron, lo mantienen fuera del asar y
resuelven los datos editables bajo `userData`; sólo defaults no sensibles entran al paquete.

El smoke exige una sesión gráfica local compatible y sólo es válido si produce una única línea
`RONIN_SMOKE:PASS`. En el host de esta implementación queda
`BLOCKED_ENVIRONMENT_GUI_BEFORE_APP_CODE`: Electron aborta con `SIGABRT` en
LaunchServices/`NSApplication` antes de ejecutar código de la app. No es un PASS ni un fallo
atribuido a la aplicación. La firma/notarización sigue diferida; workflows, pruebas, skills,
preflight y la autorización de escritura quedan como siguientes bloques del producto.


## Skills

Los workflows usan Skills de Claude Code vendorizadas en [`skills/`](skills/), incluido `tmux-worker-loop` para coordinar panes tmux.

## Estado

Uso interno de LKMX. Requiere una suscripción de Claude Code activa.

---

<p align="center"><sub>🤖 Orquestado con Claude Code + el skill <code>/tmux-worker-loop</code>.</sub></p>
