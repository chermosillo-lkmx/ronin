# Gate de pruebas unitarias (`scripts/unit-gate.sh`)

Regla que hace cumplir en **todos los workflows** de Ronin para el monorepo Liebre:

> Ningún PR se mergea sin pruebas unitarias que cubran sus líneas nuevas, sin la suite del
> servicio en verde y sin respetar el piso de cobertura del repo.

El gate es un `verifyCmd` de la etapa **`pre-merge`** (`mergeGate: true`, `maxRetries: 3`), que va
inmediatamente antes de la etapa que mergea (`pr` o `merge`). Se corre **una sola vez por ciclo**:
el worker no corre la suite ni `unit-gate.sh` en ninguna etapa; en `tests` sólo hace tests
dirigidos y los reporta con `reportar_pruebas`. Cuando el worker commitea, toca el sentinela de
`pre-merge` y termina su turno, Ronin corre el gate en el **worktree de la sesión**, deja el
veredicto en `<cycle>/verify-pre-merge.json` (la salida de la corrida, recortada, en
`<cycle>/verify-pre-merge.log`; un timeout queda con `reason: "timeout"` y no gasta intento) y en el medidor del
Harness, y le escribe al worker `UNIT-GATE: PASS` o `UNIT-GATE: FAIL` (con PASS sigue a la siguiente
etapa; con FAIL lee el `.log`, arregla con tests dirigidos, commitea y toca el sentinela otra vez).
Los fallos de infraestructura (timeout, provisión o árbol movido durante la corrida) no gastan
intento y permiten re-tocar el sentinela para correr de nuevo el mismo commit. `maxRetries` cuenta
FAIL de código en commits distintos: el FAIL que gasta el último dice
`UNIT-GATE: FAIL — intentos agotados (n/max); pide intervención humana` y la sesión pide atención
(`gate-agotado`). El gate sólo se re-arma mientras el worker sigue en `pre-merge`: tocado el
sentinela de la etapa siguiente, actualizar la rama ya no vuelve a correr la suite. Una etapa
`pre-merge` **sin** `verifyCmd` (catálogo empaquetado) recibe una vez `UNIT-GATE: SIN-GATE` y el
worker sigue. Antes de mergear, `pr`/`merge` exigen `status: "passed"` **y** que el HEAD sea el de
`shas` (un FAIL también guarda `shas`); si el HEAD cambió y el diff no es sólo `e2e_dev/`, mandan
volver a `pre-merge`. Como `verifyCmd` sólo se honra en fuentes gitignored, vive en:

Los gates normales (un `verifyCmd` sin `mergeGate`) también entregan su desenlace al worker. Ronin
lo hace en un tick posterior a la corrida y sólo si el worker está ocioso en esa misma etapa; si
está ocupado espera, y si ya avanzó no lo interrumpe. El mensaje usa el último prefijo válido
`<X>-GATE` que imprimió el comando —o `<ETAPA>-GATE` como respaldo— y distingue PASS, SIN-GATE,
timeout, FAIL corregible e intentos agotados. Antes de llamar a tmux persiste `notifiedAt`; así un
reinicio puede marcar una entrega perdida sin confundirla con un veredicto que aún espera a que el
worker quede ocioso. `notify: "sent" | "failed"` conserva la entrega única por desenlace y un fallo
de entrega aparece como `gate-sin-entregar` mientras el worker no haya tocado una etapa posterior.
Tras un FAIL avisado, el reintento sigue el ritmo ocupado→ocioso: el worker corrige, commitea y
termina su turno, y Ronin re-corre el gate y avisa el nuevo desenlace; si el worker no hace nada,
no hay re-corrida ni re-aviso. Mientras el aviso esté debido (worker en la etapa, entrega sin
resolver) el reintento no se arma; si el worker ya siguió o la entrega falló, rige el ritmo de siempre.

## Panel operativo de gates

La vista **Gates** de Ronin muestra las corridas activas, las colas pesada y ligera y el uso de sus
carriles. Actualiza el estado cada tres segundos y el tiempo transcurrido de las corridas en vivo.
Desde ahí un operador puede cancelar una corrida o pasar manualmente un gate mediante un diálogo
de confirmación propio.

- **Cancelar** termina únicamente el grupo de procesos que el driver registró al lanzar esa corrida.
  Una entrada que todavía está en cola se retira sin enviar señales a procesos. El resultado queda
  `pending` (gate normal) o `failed` (pre-merge), con razón `cancelado por el usuario`; no consume
  intento y conserva el mecanismo normal de aviso al worker.
- **Pasar** marca el gate como `passed` con `reason: "override manual"`, registra operador y fecha, y guarda
  en gates pre-merge los SHAs del HEAD actual como aprobados. Si la corrida ya empezó, sólo termina
  el PID que el propio driver entregó mediante `onSpawn`; si sigue en cola, no mata ningún proceso.
  El avance del flujo muestra `PASS manual (override)` para distinguirlo de una verificación real.

La API vive bajo `/api/gates`: `GET /` entrega la instantánea y los POST
`/:session/:stage/cancel` y `/:session/:stage/pass` ejecutan las acciones. Los POST requieren
`{ "confirm": true }`, validan el nombre seguro de sesión y una etapa con el patrón
`^[a-z0-9][a-z0-9-]{0,63}$`, y responden errores como `{ "error", "code" }`. El panel no acepta
cancelar ni pasar gates que no pertenezcan al flujo alcanzado de la sesión, y nunca señala un PID
que no provenga de `onSpawn` en una corrida viva del driver.

| dónde | etapa con gate | notas |
|---|---|---|
| `workflows.json` (catálogo): `tmux-worker-loop`, `claude-plan-codex-impl`, `hotfix-verificado` | `pre-merge` (entre `tests` y `pr`) | `tmux-worker-loop` y `hotfix-verificado` ganan una etapa `pr` explícita; `tests` ya no lleva gate |
| `workflows.json`: `pr-review-merge-dev` | `pre-merge` (antes de `merge`) | `arreglar` ya no lleva gate; `merge` sólo confirma que el HEAD sea el aprobado |
| `repo-config.json` → `monorepo.workflow` (default cuando no se elige del catálogo) | — | ya no existe en el `repo-config.json` vigente; no se recrea |
| `workflow.json` (global legacy, git-tracked) | — | sólo el texto de la regla; `verifyCmd` se ignora ahí por diseño (B3) |

El catálogo empaquetado (`server/data/workflows.json`) lleva los mismos textos y etapas pero sin
`verifyCmd` ni `mergeGate`. Para llevar un catálogo vivo a este esquema:
`node scripts/migrate-pre-merge.mjs <workflows.json>` (deja `<archivo>.bak-<YYYYMMDD-HHMMSS>`; es
idempotente: una segunda corrida no cambia nada).

Las sesiones ya creadas conservan su `flow.json` congelado: el gate aplica a sesiones nuevas.

## Carriles de concurrencia

`gate.maxConcurrent` (default 2, rango 1–8) limita suites pesadas y
`gate.maxConcurrentLight` (default 4, rango 1–16) limita gates ligeros. Una etapa puede declarar
`heavy: true` o `heavy: false` junto a su `verifyCmd` en el override por repo. Sin bandera, los
`flow.json` ya congelados se consideran pesados sólo cuando el primer token de `verifyCmd` tiene
basename `unit-gate.sh`; los demás gates usan el carril ligero. Una sesión nunca corre dos gates a
la vez, aunque pertenezcan a carriles distintos.

Al vencer el timeout, Ronin envía `SIGTERM` al grupo completo y espera hasta 60 segundos para que
pytest/vitest ejecute sus `finally` y teardown; sólo entonces usa `SIGKILL` si el grupo sigue vivo.
Python muere con `SIGTERM` sin correr `finally` ni el teardown de los fixtures, así que el gate carga
`-p pytest_ronin_sigterm` (`scripts/pytest_ronin_sigterm.py`, vía `PYTHONPATH`): convierte el primer
`SIGTERM` en `KeyboardInterrupt` (pytest cierra la sesión y finaliza fixtures como `docker_pg`) e
ignora los siguientes para no cortar ese teardown. El `SIGKILL` del final alcanza al grupo entero
aunque el líder ya haya salido durante la gracia (nietos que ignoran `SIGTERM`).
La salida producida durante ese cierre queda incluida en `verify-<etapa>.log`.

### Cupo global de suites completas

Antes de pytest/vitest, `unit-gate.sh` toma atómicamente uno de los slots bajo
`UNIT_GATE_STATE_DIR/locks/`. Esto incluye corridas manuales: Ronin pasa
`UNIT_GATE_MAX_SUITES=gate.maxConcurrent`; fuera de Ronin, el script lee `gate.maxConcurrent` de
`$COWORK_DATA_DIR/settings.json` (por defecto `~/Library/Application Support/claude-cowork/data`,
y default de cupo 2). Un PID muerto se recupera; un cupo ocupado imprime periódicamente
`⏳ esperando cupo de suite completa (…)`. `UNIT_GATE_LOCK_POLL` ajusta ese periodo (default 15 s).

El slot se libera al terminar la suite y también en `EXIT`, `TERM` o `INT`. La espera ocurre dentro
del timeout del gate de Ronin; si lo agota, se trata como fallo de infraestructura y no gasta
intento, por lo que se puede re-tocar el sentinela para correr el mismo commit.

## Qué comprueba (por cada sub‑repo con cambios respecto a `origin/main`)

1. **Cambios en código de producto traen tests.** El código de producto (ver «Dónde está el código de producto» abajo), excluyendo
   `migrations/`, requiere al menos un archivo bajo `tests/` (o `*.test.*`/`*.spec.*`) tocado en la
   misma rama o working tree. Aviso (no bloquea) por cada módulo de `src` cuyo nombre no aparece en
   ningún test tocado.
2. **Los tests tocados existen y se ejecutan**: cada archivo de tests cambiado debe tener al menos un
   caso en el `junit` que pase (un archivo que pytest no colecta, o que sólo tiene skips, falla).
   Puede apoyarse en junits de corridas aparte vía `UNIT_GATE_EXTRA_JUNIT` (ver abajo).
3. **La suite completa pasa**: `0 failed / 0 errors` y `> 0` tests. Python ejecuta `pytest` con
   `--cov=<dir> --cov-report=xml:reports/coverage-gate.xml` (una `--cov` por directorio de producto) además del junit (`ant-ms-cfdis` añade
   `-o log_cli=false -m "not functional"` y corre con `RUN_REAL_PG=1` salvo que el llamador fije otro valor:
   se mide con Postgres real, la suite levanta su propio `postgres:15` y `fake-gcs-server`, así que la máquina del
   gate necesita Docker vivo; decisión del 2026-11-18). Node ejecuta `npx vitest run --coverage
   --coverage.reporter=cobertura --coverage.reportsDirectory=reports/coverage-gate` además del
   reporter junit. Intérprete Python: `<repo>/.venv/bin/python` y, si el worktree no tiene,
   `~/code/lkmx/liebre/<repo>/.venv/bin/python`.
4. **Cobertura (default-deny)**, después de las reglas 1‑3:
   - **4a. Líneas nuevas**: calcula las líneas agregadas o modificadas de cada archivo de `src`
     respecto al `merge-base`, incluyendo todas las líneas de archivos sin rastrear. Resuelve cada
     `class filename` de Cobertura contra sus elementos `<source>`. Las líneas ejecutables nuevas
     deben tener `hits > 0`; lista los fallos como `archivo:línea`. Una línea ausente del XML se
     considera no ejecutable y se ignora, pero un `.py`, `.ts`, `.tsx`, `.js` o `.jsx` cambiado que
     no aparece en el reporte falla con «no aparece en el reporte de cobertura».
   - **4b. Piso total**: multiplica por 100 el `line-rate` de `<coverage>` y lo redondea a dos
     decimales. Python declara el piso en `.coveragerc` (`[report] fail_under`), o como alternativas
     en `pyproject.toml` (`[tool.coverage.report]`) y `setup.cfg` (`[coverage:report]`). Node lo
     declara en `vitest.config.ts`, `coverage.thresholds.lines`. Un repo sin piso falla.
   - **4c. Trinquete**: el piso actual no puede ser menor que el del `merge-base`. También falla
     cualquier línea agregada fuera de `tests/` con `pragma: no cover`, `istanbul ignore`,
     `c8 ignore` o `v8 ignore`, así como entradas nuevas en `omit` o `coverage.exclude`.

### Piso heredado de main

Si la cobertura total queda debajo del piso declarado, el gate compara contra una medición
cacheada del `merge-base`. Si la rama está igual o mejor que esa base, emite WARN por “piso heredado
de main” y no falla la regla 4b; si bajó, falla. Las líneas nuevas sin cubrir siguen fallando sin
excepción. Sin una medición de base, el gate falla cerrado y explica cómo sembrarla.

La caché compartida vive en `UNIT_GATE_STATE_DIR/coverage/<repo>/` (por defecto
`~/.cowork/unit-gate/coverage/<repo>/`) y guarda un JSON por SHA y otro por árbol Git. Una suite
completa verde registra el HEAD cuando el checkout está limpio; el índice por árbol permite
reutilizar la medición cuando el merge commit de main tiene el mismo contenido.

Para sembrar main una sola vez, desde un checkout limpio:

```bash
UNIT_GATE_RECORD_BASE=1 scripts/unit-gate.sh <checkout-de-main>
```

Ese modo corre la suite completa, registra `{sha, tree, total, at}` y sale con el veredicto de la
regla 3, sin exigir cambios de rama ni aplicar el piso que precisamente se está heredando.

### Tests rojos heredados de main

Cuando una rama encuentra tests rojos, el gate consulta la medición de su `merge-base` en
`MAIN_HEALTH_DIR/<repo-remoto>/<sha>.json` (por defecto
`~/.cowork/main-health/<repo>/<sha>.json`). El nombre del repo sale de `origin`, no del nombre del
worktree. Si todos los failures y errors de la rama ya estaban rojos en esa base, los reporta como
`heredado de main`, muestra el incidente y su dueño cuando existen, y continúa con las reglas de
tests tocados y cobertura. Esto no vuelve permisivo al gate: un test rojo nuevo falla, y una rama
con rojas heredadas también falla si su cobertura total baja respecto a la medición de la base.
El HEAD de una rama con rojas heredadas no se registra como nueva base.

Sin medición de la base exacta, el gate busca primero la más reciente de sus ancestros de primer
padre (hasta `UNIT_GATE_MAIN_HEALTH_DEPTH`, 200 commits): el monitor mide la punta de main, y con
main moviéndose decenas de veces al día casi nunca existe la de la base exacta. Si todas las rojas
de la rama ya estaban en ese ancestro, son heredadas y el piso de cobertura se compara contra él.
Si no, el gate mide la base exacta con `scripts/main-health.sh <repo> --sha <merge-base>` (otra
suite completa, ~25 min en el API) y el lock de esa herramienta evita duplicarla. Para desactivar esa medición automática —por
ejemplo, en pruebas herméticas— se usa `UNIT_GATE_MAIN_HEALTH_AUTO=0`; en ese modo la ausencia de
la medición falla cerrado. `MAIN_HEALTH_DIR` permite aislar tanto la lectura como la escritura de
esta caché.

### Monitor de salud de main (server)

El server vigila `origin/main` de los repos de `mainHealth.repos` (settings.json; por defecto
`ant-liebre-api`, `ant-ms-cfdis`, `ant-liebre-data-extraction-contpaqi`, `ant-ms-permissions`,
`ant-ms-i18n` — `ant-liebre-app` queda fuera: no somos owners) cada `mainHealth.intervalMin` (60; era 10 hasta el 2026-11-25: con el API rojo, las mediciones
de ~25 min ocupaban los 2 cupos de suite casi todo el día) y
mide cada SHA nuevo una sola vez. Con main rojo abre un incidente por repo en
`~/.cowork/main-health/incidents/<repo>/` con un único dueño (lease de `leaseMin` = 30 min) y lo
cierra cuando una medición posterior queda verde. Defaults (decisión del humano, 2026-11-18):

| Clave | Default | Efecto |
|---|---|---|
| `remoteClaim` | **true** | Empuja (sin `--force`) un commit de claim a `refs/heads/fix/main-health-<repo>` del repo real; si lo rechazan, otra máquina ya tiene el incidente. |
| `autoFix` | **true** | El dueño lanza (o adopta) la sesión `cowork-main-health-<repo|alias>` con `claude-plan-codex-impl`. |
| `commentOnPr` | false | Comentar la atribución en el PR culpable. |

Apagar todo: `mainHealth.enabled: false`.

### Dónde está el código de producto

`scripts/gate-source-dirs.sh` (`source_dirs <repo>`), compartido con `i18n-gate.sh`, decide por repo:

1. `source` de coverage declarado (`.coveragerc [run]`, `pyproject [tool.coverage.run]`,
   `setup.cfg [coverage:run]`) → esos directorios. Si declara y ninguno existe → `FAIL`.
2. si no, existe `src/` → `src` (el comportamiento de siempre).
3. si no, `pyproject [tool.setuptools.packages.find] include` sin el `*` final, los que existan
   (messaging-gateway: `include = ["hub*"]` → `hub`).
4. si no → `FAIL` cerrado: «no sé dónde está el código de producto de <repo>».

Eso alimenta la regla 1, las `--cov=<dir>` y los «archivos/líneas nuevas» de la regla 4 (Cobertura
escribe `<source>…/hub</source>` con `filename` relativo a él, igual que con `src`). Node conserva
`src|app|lib`. Antes un cambio en `hub/` sin tests pasaba la regla 1 como «sin cambios en src» y la
cobertura se medía sobre `--cov=src`, que no existe.

La regla existe porque **la cobertura bajó una semana sin que nada se pusiera rojo; el gate usaba
`-o addopts=''` y anulaba el `--cov-fail-under` de cada `pytest.ini`**. Ahora `addopts` sigue
neutralizado para que la corrida sea homogénea, pero el gate produce Cobertura y aplica por sí
mismo el piso declarado en cada repo.

Default‑deny: sin intérprete, sin `junit`, sin XML Cobertura, sin piso, sin `merge-base` o sin runner
reconocible → `FAIL`.
Sub‑repos sin cambios se omiten; `*-base` (checkouts de control) se ignoran.

## Uso a mano

```bash
~/code/claude-cowork/scripts/unit-gate.sh /ruta/al/worktree     # default: cwd
UNIT_GATE_SKIP_SUITE=1 …   # sólo reglas 1‑2; salta suite y cobertura (reglas 3‑4)
UNIT_GATE_BASE=origin/main # base de comparación
UNIT_GATE_E2E_DIRS=a:b …   # rutas e2e extra (además de e2e_dev/) para el atajo sólo-e2e
UNIT_GATE_XDIST=…          # paralelismo de pytest (xdist) en la suite
UNIT_GATE_REPORTS_DIR=…    # carpeta (relativa al repo) de los reportes del gate; default reports
UNIT_GATE_MAIN_ROOT=…      # de dónde toma el .venv si el worktree no tiene (default ~/code/lkmx/liebre)
UNIT_GATE_EXTRA_JUNIT=a.xml:b.xml … # junits extra para la regla 2 (ver abajo)
```

### Atajo sólo-e2e

Si el diff contra la base de un sub-repo sólo toca rutas e2e (`e2e_dev/` y las de
`UNIT_GATE_E2E_DIRS`, comparadas por prefijo de directorio), ese sub-repo se omite con
`✅ <repo>: sólo e2e — suite unitaria no requerida`. Un PR (o el PR de seguimiento con sólo
`e2e_dev/`) no exige entonces la suite unitaria. Si el diff contra la base falla, no hay atajo.

### Evidencia extra para la regla 2: `UNIT_GATE_EXTRA_JUNIT`

Por qué existe: en `ant-liebre-api` las pruebas de BD real se **saltan** si no hay un Postgres
migrado en `localhost:5432` (`test_db`/`test_user`, ver `tests/conftest.py`), y la suite **no es
hermética**: con esa BD disponible fallan ~267 pruebas unitarias ajenas (sólo está verde SIN BD).
Un PR que tiene que editar un archivo de pruebas de BD real no podía pasar nunca: sin BD falla la
regla 2 (sólo skips); con BD falla la regla 3.

`UNIT_GATE_EXTRA_JUNIT` es una lista de junits separados por `:` (como `PATH`; vale una sola ruta),
relativos al repo gateado. **Sólo afecta a la regla 2**: un archivo de tests tocado cuenta como
ejecutado si tiene ≥1 caso que pasa en el junit de la suite **o** en algún junit extra. La
**regla 3 no cambia**: la suite en verde se calcula sólo con la corrida propia del gate.

```bash
# 1) correr sólo las pruebas de BD real tocadas, con Postgres migrado (test_db/test_user en :5432)
.venv/bin/python -m pytest tests/periods/test_x_db.py -q -o addopts='' --junitxml=reports/junit-realdb.xml
# 2) apagar esa BD y correr el gate con la evidencia extra
UNIT_GATE_EXTRA_JUNIT=reports/junit-realdb.xml ~/code/claude-cowork/scripts/unit-gate.sh <wt>
```

Fail‑closed:
- junit extra inexistente o ilegible → `FAIL` (nunca se ignora en silencio);
- junit extra más viejo (mtime) que el último commit del repo (`git log -1 --format=%ct`) → `FAIL`
  con «junit extra anterior al último commit: vuelve a correr esas pruebas»;
- un archivo tocado con algún caso en `failure`/`error` en un junit extra **no cuenta** (❌ aparte).

Cuando la evidencia extra cubre archivos, el gate lo dice:
`✅ <repo>: tests tocados ejecutados vía UNIT_GATE_EXTRA_JUNIT: <archivos>`.

Pruebas del propio gate: `node --test scripts/unit-gate.test.mjs` (`npm run test:scripts`).

Salida: una línea `✅/❌` por regla y repo, cola de `reports/unit-gate.log` cuando la suite falla,
y al final `UNIT-GATE: PASS` o `UNIT-GATE: FAIL` (exit 0 / 1). El log completo de la suite queda
en `<repo>/reports/unit-gate.log`, el junit en `<repo>/reports/junit-gate.xml` y Cobertura en
`<repo>/reports/coverage-gate.xml` (Python) o
`<repo>/reports/coverage-gate/cobertura-coverage.xml` (Node). En Python el `.coverage` de
`pytest --cov` también va ahí (`COVERAGE_FILE=<repo>/reports/.coverage`), no a la raíz del sub-repo:
en repos que no lo ignoran dejaba el árbol sucio. Con `UNIT_GATE_REPORTS_DIR` todo esto cambia de
`reports/` a esa carpeta.

## Qué NO es

- No sustituye a `mcp__ronin__reportar_pruebas` (el gate no registra corridas en el harness).
- No detecta pruebas vacuas (mocks que afirman llamadas, `assert x is not None`): eso sigue siendo
  revisión humana/de Main con mutantes.
