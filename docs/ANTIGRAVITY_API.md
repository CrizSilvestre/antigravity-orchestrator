# API local de Antigravity — hallazgos verificados (2026-08-23)

Todo esto se comprobó EN VIVO contra Antigravity 2.0.11 en este Mac.
Los cambios de Antigravity 2.9.1 (verificados el 2026-10-21) están en §11 y §12:
léelos antes de tocar `sendMessage` o el polling del runner.
Usa la sesión OAuth ya autenticada de la app => consume la cuota de la
suscripción Antigravity Pro, NO la API de pago de Gemini.

## 1. Descubrimiento del endpoint

El proceso `language_server` de Antigravity.app expone connect-rpc en local.

- Proceso: `/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone ...`
- El token CSRF va en los ARGUMENTOS del proceso: `--csrf_token <uuid>`
- Los puertos son ALEATORIOS por arranque. El de HTTPS es el primero que
  escucha el PID del language_server.
- Descubrimiento fiable:
    PID  = pgrep -f "language_server --standalone"
    ARGS = ps -ww -p $PID -o command=      -> extraer --csrf_token
    PORT = lsof -nP -p $PID -iTCP -sTCP:LISTEN  -> puerto MÁS BAJO = HTTPS
- Base URL: `https://127.0.0.1:<PORT>`  (certificado autofirmado => rejectUnauthorized:false)
- Verificación: GET `https://127.0.0.1:<PORT>/` devuelve HTML con
  `window.__APP_CONFIG__ = {"csrfToken":"...","appVersion":"2.0.11"}` — sirve
  para confirmar puerto Y token sin depender de `ps`.

## 2. Transporte

- POST `https://127.0.0.1:<PORT>/exa.language_server_pb.LanguageServerService/<Metodo>`
- Headers: `content-type: application/json`, `x-codeium-csrf-token: <uuid>`
- Body: JSON del mensaje proto (connect-rpc JSON). Cuerpo vacío = `{}`
- Errores: JSON `{"code":"...","message":"..."}`. La API se autodocumenta:
  los errores dicen qué campo falta.

## 3. Métodos usados (verificados)

### StartCascade -> crea un agente/conversación
Request:
  { "source": "CORTEX_TRAJECTORY_SOURCE_AGENT_API",
    "workspaceUris": ["file:///ruta/al/workspace"] }
Response: { "cascadeId": "<uuid>" }

Enum `source` (valores reales): CORTEX_TRAJECTORY_SOURCE_AGENT_API, _CLI,
_PYTHON_SDK, _SDK, _SUBAGENT, _INTERACTIVE_CASCADE, _CASCADE_CLIENT, ...
Usar AGENT_API para uso externo.

### SendUserCascadeMessage -> manda el trabajo
Request:
  { "cascadeId": "<uuid>",
    "items": [{"text": "<el prompt>"}],
    "blocking": true|false,
    "cascadeConfig": {
      "plannerConfig": { "planModel": "MODEL_PLACEHOLDER_M72", "conversational": {} },
      "executorConfig": { "maxGeneratorInvocations": 15 },
      "agentApiConfig": { "enabled": true }
    } }
Response: `{}` (HTTP 200)
- `blocking:true` -> la llamada NO retorna hasta que el agente termina.
- `blocking:false` -> retorna al instante; hay que hacer polling.
- OBLIGATORIO especificar modelo o falla con
  "neither PlanModel nor RequestedModel specified".
- Desde 2.9.1, OBLIGATORIO también el tipo de planner (`conversational: {}`).
  Sin él el RPC devuelve 200 igual, pero la cascada muere al arrancar: ver §11.
- `maxGeneratorInvocations` = techo duro de invocaciones del modelo por tarea.
  Es el freno anti-desbocamiento por tarea.

### GetCascadeTrajectory -> resultado + consumo
Request: { "cascadeId": "<uuid>" }
Response:
  { "trajectory": { "trajectoryId","cascadeId","steps":[...],
                    "generatorMetadata":[...], "executorMetadatas":[...] },
    "status": "...", "numTotalSteps": N }

Cada paso: `{ type, status, metadata:{...} }` con variantes de metadata:
  userInput | plannerResponse | codeAction | checkpoint | conversationHistory | errorMessage

CONSUMO DE TOKENS (la pieza clave):
  trajectory.steps[].metadata.modelUsage = {
     model, inputTokens, outputTokens, responseOutputTokens, cacheReadTokens, apiProvider }
  (inputTokens/outputTokens vienen como STRING -> parsear a número)
  También en trajectory.generatorMetadata[].chatModel.usage
  Sumar sobre los pasos = coste real de la tarea.

Texto de salida del agente: pasos con `metadata.plannerResponse`.

### GetAllCascadeTrajectories -> listado/estado global
Request: {}
Response: { "trajectorySummaries": { "<convId>": {
    summary, stepCount, lastModifiedTime, trajectoryId,
    status: "CASCADE_RUN_STATUS_IDLE|RUNNING|BUSY|CANCELING", createdTime, ... } } }
Sirve para POLLING de estado sin bajar la trayectoria entera (que pesa ~276KB).

### CancelCascadeInvocation / ForceStopCascadeTree
Request: { "cascadeId": "<uuid>" }  -> parar un agente.

### GetDefaultProjectDir -> {} -> { "defaultProjectDirUri": "file:///Users/..." }
Útil como sonda de salud (barata, sin efectos).

## 4. Modelos

El enum es `exa.codeium_common_pb.Model`. Los modelos Gemini actuales están
ofuscados como `MODEL_PLACEHOLDER_M0..M650`. El modelo que el usuario tiene
seleccionado en la app se lee de:
  ~/.gemini/antigravity/antigravity_state.pbtxt -> `last_selected_agent_model:`
Valor actual comprobado: MODEL_PLACEHOLDER_M26 (funciona).
También existen MODEL_CLAUDE_*, MODEL_GPT_*, MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE.
ESTRATEGIA: leer el modelo del state file, permitir override por config.
NO hardcodear un placeholder sin fallback.
SUPERADO (2026-10-21): el modelo de la app es Claude (cuota cara) y NUNCA se
usa para mandar trabajo. Se elige por carril con el catálogo de §10; ver §11.

## 5. Señales de cuota agotada

Existe la cadena `MODEL_QUOTA_LIMIT_EXCEEDED` en el binario y
`RESOURCE_EXHAUSTED`. Detectar ambas en errores/pasos para hacer backoff.
NOTA: no se encontró un RPC local que devuelva la cuota restante del plan
(`FetchQuotaStatus`/`GetPlanStatus` dan 404 en el servidor local: son
cloud-side). => El presupuesto se lleva por CONTABILIDAD PROPIA sumando
`modelUsage` de las trayectorias.

## 6. Prueba end-to-end realizada

StartCascade (workspace temporal) -> SendUserCascadeMessage(blocking, M26,
maxGeneratorInvocations=15) -> el agente creó `hola.txt` con el contenido
pedido en 11 segundos. Consumo medido: ~33.3k input + 350 output tokens,
32.5k de ellos cache-read.

## 7. CORRECCIÓN VERIFICADA — dónde está la salida del agente

(Comprobado sobre una trayectoria real, 2026-08-23. Esto SUSTITUYE cualquier
suposición anterior sobre `metadata.plannerResponse`.)

Cada paso tiene esta forma:
    { type, status, metadata:{...}, plannerResponse?:{...}, ... }

`plannerResponse` es HERMANO de `metadata`, NO va dentro de metadata.

- Tipo de paso con la respuesta del agente:  type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
- TEXTO FINAL DEL AGENTE:  step.plannerResponse.response      (string, markdown)
  (también existe step.plannerResponse.modifiedResponse, normalmente igual;
   preferir `response`, y caer a `modifiedResponse` si falta)
- step.plannerResponse.messageId identifica el mensaje.

Otros tipos de paso observados:
  CORTEX_STEP_TYPE_USER_INPUT, _CONVERSATION_HISTORY, _PLANNER_RESPONSE,
  _CODE_ACTION (metadata.toolCall / toolSummary / toolAction), _CHECKPOINT

Estado de los pasos: status === "CORTEX_STEP_STATUS_DONE" | "_GENERATING" | ...

El consumo SÍ está en metadata: step.metadata.modelUsage
   { model, inputTokens (string), outputTokens (string), cacheReadTokens (string),
     apiProvider, responseId }

## 8. Polling — verificado en vivo

- El `cascadeId` devuelto por StartCascade ES la clave dentro de
  `trajectorySummaries` de GetAllCascadeTrajectories. Se puede sondear
  directamente con esa clave.
- Transición observada: CASCADE_RUN_STATUS_RUNNING -> CASCADE_RUN_STATUS_IDLE
- IDLE = terminado. GetAllCascadeTrajectories es la sonda BARATA
  (GetCascadeTrajectory devuelve cientos de KB, usarla sólo al final).
- Antigravity autogenera un título en `summary` ("Creating Sky Explanation File").
- El envío no bloqueante retorna en ~25 ms. La tarea de prueba tardó ~6 s.

## 9. Nota sobre modelos

MODEL_PLACEHOLDER_M26 devolvió apiProvider = "API_PROVIDER_ANTHROPIC_VERTEX".
Es decir, los placeholders NO son necesariamente Gemini: la suscripción de
Antigravity da acceso a varios proveedores. Tratar el identificador de modelo
como opaco y configurable, nunca asumir familia por el nombre.

## 10. CUOTA REAL — GetCascadeModelConfigData  (hallazgo clave)

Corrige la sección 5: SÍ existe una lectura de cuota real en el servidor local.

POST .../GetCascadeModelConfigData   body {}
Response: { clientModelConfigs: [ ... ], clientModelSorts, defaultOverrideModelConfig }

Cada entrada:
  { label: "Gemini 3.6 Flash (Medium)",
    modelOrAlias: { model: "MODEL_PLACEHOLDER_M72" },
    supportsImages, isRecommended,
    allowedTiers: ["TEAMS_TIER_PRO", ...],
    quotaInfo: { remainingFraction: 1, resetTime: "2026-08-24T04:18:29Z" },
    tagTitle, ... }

`quotaInfo.remainingFraction` (0..1) es la CUOTA RESTANTE REAL del plan para ese
modelo, y `resetTime` es cuándo se repone. ESTA es la señal autorizada para el
corte por límite. Se agrupa por "bucket": todos los Gemini comparten reset, y
Claude/GPT-OSS comparten otro.

Catálogo observado (plan Pro, 2026-08-23):
  Gemini 3.1 Pro (High)        MODEL_PLACEHOLDER_M16    100%  reset 04:18Z
  Gemini 3.1 Pro (Low)         MODEL_PLACEHOLDER_M36    100%
  Gemini 3.5 Flash (Low/Med/High) M187 / M20 / M84      100%
  Gemini 3.6 Flash (Low/Med/High) M73 / M72 / M71       100%
  Claude Sonnet 4.6 (Thinking) MODEL_PLACEHOLDER_M35     85%  reset 02:38Z
  Claude Opus 4.6 (Thinking)   MODEL_PLACEHOLDER_M26     85%  reset 02:38Z
  GPT-OSS 120B (Medium)        MODEL_OPENAI_GPT_OSS_120B_MEDIUM  85%

OJO: los IDs MODEL_PLACEHOLDER_M** NO son estables entre versiones de la app.
SIEMPRE resolver el modelo por `label` contra esta llamada en tiempo de
ejecución. Nunca hardcodear un placeholder.

### GetUserStatus  body {} -> plan del usuario
  userStatus.planStatus.planInfo.teamsTier = "TEAMS_TIER_PRO", planName = "Pro"
  Incluye nombre y email de la cuenta. Sirve para confirmar que hay sesión válida.

### Implicación para el diseño del presupuesto
Doble control:
 1. AUTORIDAD: quotaInfo.remainingFraction del modelo elegido. No despachar si
    cae por debajo de un suelo configurable (p.ej. 0.12). Al llegar al suelo,
    esperar a resetTime.
 2. GRANULARIDAD: contabilidad propia sumando modelUsage, para estimar si la
    SIGUIENTE tarea cabe antes de tocar el suelo. Así nunca se parte una tarea.

### Enrutado por coste (aprovechar la cuota ociosa)
Los Gemini Flash están al 100% y son baratos; Claude Opus es el caro y el que
ya está al 85%. Para "no dejar de usar esos tokens" conviene mandar el trabajo
rutinario a Gemini Flash y reservar Claude/Gemini Pro para lo difícil.

## 11. Antigravity 2.9.1 — el planner exige tipo explícito (verificado 2026-10-21)

Desde la actualización a 2.9 (agosto de 2026) TODAS las tareas fallaban a los
pocos segundos con «El agente terminó sin producir ningún texto de salida». El
RPC `SendUserCascadeMessage` respondía 200; el fallo estaba dentro de la
trayectoria, que se quedaba en dos pasos:

    CORTEX_STEP_TYPE_USER_INPUT     CORTEX_STEP_STATUS_DONE
    CORTEX_STEP_TYPE_ERROR_MESSAGE  CORTEX_STEP_STATUS_DONE
      errorMessage.error.userErrorMessage = "Agent execution terminated due to error."
      errorMessage.error.shortError       = "failed to construct executor: planner config is not declarative: not set"

Causa: 2.9.1 exige un tipo de planner en `cascadeConfig.plannerConfig`. Hay que
mandar `plannerConfig: { planModel, conversational: {} }` (ver §3). Ya está
corregido en `src/ls-client.js`, función `sendMessage`.

Dos cosas que este fallo destapó y que ya están arregladas:

- **Formato nuevo de los errores.** En 2.9 el error llega en un paso
  `CORTEX_STEP_TYPE_ERROR_MESSAGE` con estado DONE, y el texto vive en
  `step.errorMessage.error.{shortError, modelErrorMessage, userErrorMessage,
  fullError}`, hermano de `metadata` (no en `step.error` ni en
  `step.metadata.errorMessage`, que es lo que se leía). Por eso el fallo salió
  dos meses como «sin texto de salida». `summarizeTrajectory` lee ya esta forma
  y prefiere `shortError`: `userErrorMessage` es genérico. Un error de cuota
  que llegue así también se detecta ahora.
- **Modelo siempre explícito.** `sendMessage` rellenaba el modelo con
  `detectModel()`, el seleccionado en la app, que es Claude Opus (cuota cara);
  un script directo que no pasó `model` agotó esa cuota con Gemini Flash
  intacto. Ahora `sendMessage` lanza error si no recibe `model`, y el runner
  elige siempre con `resolveModel(task.model)` o `pickModel({ tier })` de
  `src/models.js` (carril `cheap` por defecto). Si no puede leer el catálogo
  de modelos, la tarea falla con un error claro en vez de caer al de la app;
  solo se manda tal cual un id exacto (`MODEL_…`) fijado en la tarea.
  En un script: `const { model } = await pickModel({ tier: 'cheap' })`.

Prueba de punta a punta (T-0017, 21-oct): tarea trivial con `tier: cheap` →
Gemini 3.8 Flash (Medium), `hola.txt` creado en 20 s, 31,8 k tokens.

## 12. Leer fuera del workspace deja al agente en WAITING (verificado 2026-10-21)

Si el agente llama a una herramienta sobre una ruta FUERA de los
`workspaceUris` de la cascada (p. ej. `view_file` de `~/.claude/agents/x.md`),
Antigravity no la ejecuta ni falla: la deja esperando a que el usuario la
apruebe en la app. Nadie la aprueba en una tarea desatendida, así que el agente
se queda parado indefinidamente (una tarea estuvo así 25 min) y, sin vigilancia,
el runner esperaba hasta su timeout de 30 min.

Cómo se ve:

- **Sonda barata** (`GetAllCascadeTrajectories`): `CASCADE_RUN_STATUS_RUNNING`,
  con `stepCount` y `lastModifiedTime` congelados. No distingue «pensando» de
  «esperando al usuario».
- **Trayectoria** (`GetCascadeTrajectory`): el paso de la herramienta tiene
  `status: "CORTEX_STEP_STATUS_WAITING"`; los siguientes quedan en `_PENDING`.

      { "type": "CORTEX_STEP_TYPE_GENERIC",
        "status": "CORTEX_STEP_STATUS_WAITING",
        "metadata": {
          "toolCall": { "id": "toolu_…", "name": "view_file",
                        "argumentsJson": "{\"AbsolutePath\":\"/ruta/fuera/dato.txt\",\"toolAction\":\"Viewing file\",\"toolSummary\":\"Read dato.txt\"}" },
          "internalMetadata": { "statusTransitions": [
            { "updatedStatus": "CORTEX_STEP_STATUS_PENDING", "timestamp": "…" },
            { "updatedStatus": "CORTEX_STEP_STATUS_RUNNING", "timestamp": "…" },
            { "updatedStatus": "CORTEX_STEP_STATUS_WAITING", "timestamp": "2026-10-21T09:32:15.18…Z" } ] } },
        "generic": { "args": { "AbsolutePath": "/ruta/fuera/dato.txt", … } } }

  `argumentsJson` es un STRING con JSON: la ruta va en `AbsolutePath`
  (`view_file`); otras herramientas usan `TargetFile`, `DirectoryPath`,
  `SearchPath`, `CommandLine`… El instante en que entró en espera es la última
  transición a WAITING de `statusTransitions` (UTC, con microsegundos;
  `Date.parse` la lee bien).
- Al cancelar con `ls.cancel` (CancelCascadeInvocation y, si falla,
  ForceStopCascadeTree), el paso en WAITING pasa por RUNNING a
  `CORTEX_STEP_STATUS_CANCELED`, los PENDING también quedan CANCELED y la
  cascada vuelve a IDLE.

Qué hace el orquestador (`src/runner.js`, `pollUntilDone`): mira los pasos en
cada trayectoria que ya baja (cada `trajectoryEveryPolls` sondeos, o al cierre)
y, si encuentra uno en WAITING, programa una sola bajada más para cuando venza
`waitingMaxMs` (90 s por defecto) contados desde la transición a WAITING. Si
sigue esperando, cancela la cascada con `ls.cancel` y marca la tarea `failed`
con un error que nombra la herramienta y la ruta («Cancelada: el agente se
quedó esperando aprobación en la app de Antigravity: la herramienta view_file
quería acceder a …, fuera del workspace …»). Un paso en WAITING impide dar la
tarea por terminada aunque la sonda diga IDLE.

Prueba de punta a punta (T-0018, 21-oct): `view_file` de un fichero fuera del
workspace → WAITING a los 12 s del envío, cancelada tras 93 s de espera (1 min
45 s en total, 25,9 k tokens); la cascada quedó IDLE con el paso CANCELED.

NO se aprueba nunca nada en nombre del usuario. La solución es de origen:
copiar dentro del workspace todo lo que el worker tenga que leer antes de
encargar la tarea (regla recogida en la skill `orquestador`).
