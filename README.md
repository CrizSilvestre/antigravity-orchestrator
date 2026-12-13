# antigravity-orchestrator

Servidor MCP local que convierte a **Claude Code en orquestador** y a los agentes de
**Google Antigravity en workers**, para aprovechar la cuota de la suscripción Pro
que estaba sin usar.

Claude reparte el trabajo. Antigravity lo ejecuta. Nadie copia specs a mano.

```
   Claude Code  (líder: planifica, trocea, revisa)
        │  MCP stdio
        ▼
   antigravity-orchestrator
        │  connect-rpc  https://127.0.0.1:<puerto aleatorio>
        ▼
   language_server de Antigravity  ← sesión OAuth de tu cuenta Pro
        │
        ▼
   agentes ejecutando en tus carpetas
```

## Por qué así y no con el SDK de Python

El SDK oficial (`google-antigravity`) está instalado en este Mac, pero sus tres
estrategias de conexión son la **API de Gemini de pago**, LiteRT en local u
Ollama. Ninguna consume la suscripción. Usarlo habría significado pagar tokens
aparte teniendo la cuota Pro parada.

Este orquestador habla con el `language_server` de la app, que ya tiene la sesión
OAuth iniciada. Todo lo que ejecuta se descuenta de la suscripción.

El detalle completo de la API (descubierta por ingeniería inversa y verificada
en vivo) está en [`docs/ANTIGRAVITY_API.md`](docs/ANTIGRAVITY_API.md).

## Instalación

Ya está hecha, pero para reproducirla:

```bash
cd "/Users/usuario/Desktop/Cloude Code/antigravity-orchestrator" && npm install
```

El registro MCP vive en `../.mcp.json` (ámbito de proyecto). Para tenerlo
disponible desde **cualquier** carpeta, en una terminal interactiva:

```bash
claude mcp add antigravity --scope user -- node "/Users/usuario/Desktop/Cloude Code/antigravity-orchestrator/src/index.js"
```

Requisito: **Antigravity.app abierta y con sesión iniciada**. Si no lo está, el
orquestador la arranca solo (`open -a Antigravity`) y espera a que responda.

## Las 11 herramientas

| Herramienta | Para qué |
|---|---|
| `agy_estado` | Diagnóstico: app viva, puerto, modelo, presupuesto, cola |
| `agy_modelos` | Catálogo con **cuota real** y hora de reposición |
| `agy_presupuesto` | Consultar y ajustar el presupuesto de tokens |
| `agy_tarea_crear` | Encolar una tarea |
| `agy_tareas_crear_lote` | Encolar un plan entero de golpe |
| `agy_ejecutar` | **La principal.** Procesa la cola sola, con control de presupuesto |
| `agy_estado_tarea` | Estado y resultado de una tarea |
| `agy_tareas` | Listado resumido |
| `agy_cancelar` | Parar una tarea y su agente |
| `agy_reencolar` | Devolver a pendientes las diferidas por cuota |
| `agy_limpiar` | Limpiar la cola |

El flujo normal es una sola frase: *«reparte esto entre los agentes y ejecútalo»*.
Claude llama a `agy_tareas_crear_lote` y luego a `agy_ejecutar`.

## Carriles de coste

No todos los modelos cuestan lo mismo ni tienen la misma cuota libre. Cada tarea
lleva un `tier`; si no se fija un modelo concreto, el runner elige **el que más
cuota le quede dentro de ese carril**.

| `tier` | Modelos | Cuándo |
|---|---|---|
| `cheap` (por defecto) | Gemini 3.5 / 3.6 Flash | Lo rutinario. Es el depósito ocioso |
| `balanced` | Gemini 3.1 Pro (Low) | Trabajo con algo de criterio |
| `strong` | Claude Opus / Sonnet 4.6, Gemini 3.1 Pro (High) | Sólo lo difícil: es la cuota cara |

`model` también acepta texto suelto: `"opus"`, `"flash"`, `"Gemini 3.6 Flash (High)"`.

## El corte por tokens

El requisito era que **nunca quede una tarea a medias**. Por eso el control es de
**admisión, no de interrupción**: jamás se mata un agente en marcha; se decide
*antes de lanzar* si la tarea cabe entera.

Tres capas independientes:

1. **Cuota real del plan** — `quotaInfo.remainingFraction` leída de Antigravity.
   Por debajo de `quotaFloor` (10 %) no se despacha a ese modelo. Es el límite
   de verdad, no una estimación nuestra.
2. **Presupuesto propio** — ventana deslizante de 5 h sumando el consumo real de
   cada trayectoria. Una tarea sólo entra si
   `usado + estimación ≤ presupuesto × (1 − reserva)`.
   La reserva (15 %) es un colchón que no se toca nunca.
3. **Tope por tarea** — `maxInvocations` corta en seco a un agente desbocado.

La estimación por defecto es de 40.000 tokens y no es arbitraria: una tarea
trivial medida de verdad costó ~33.000, porque el *system prompt* de Antigravity
pesa unos 28.000 tokens él solo.

Lo que no cabe queda en `deferred` con el motivo y la hora en que se libera
cuota. Con `agy_reencolar` vuelve a la cola. Nada se pierde.

## Ajustar el presupuesto

```
agy_presupuesto  budgetTokens=3000000  reservePct=0.2  windowHours=5
```

`budgetTokens` es un techo **autoimpuesto** por ti: sirve para repartir el gasto
a lo largo del día. El límite real del plan lo vigila la capa 1.

## Usarlo desde cualquier chat

Está registrado a **nivel de usuario**, así que carga en cualquier sesión de
Claude Code, sea cual sea la carpeta:

```bash
claude mcp list      # debe aparecer: antigravity ... ✔ Connected
```

El estado es **compartido y centralizado**: da igual desde qué carpeta lo uses,
la cola y el presupuesto viven siempre en `antigravity-orchestrator/state/`. Eso
es deliberado — el presupuesto sólo tiene sentido si es uno para todo.

### Varias sesiones a la vez

Cada sesión de Claude Code arranca **su propio proceso** del servidor, y todos
escriben los mismos ficheros. Eso obligó a dos cosas:

- **Escritura atómica con temporal único por proceso.** Con un nombre de
  temporal fijo, dos procesos usarían el mismo `.tmp` y el `rename` dejaría un
  fichero mezclado.
- **Relectura por `mtime`.** Antes de leer o mutar, cada proceso comprueba si el
  fichero cambió y lo relee. Sin esto, el segundo proceso trabajaría sobre una
  foto vieja y al guardar borraría las tareas del primero. La relectura del
  presupuesto es **síncrona** a propósito: `canDispatch()` no puede decidir con
  un consumo desactualizado, porque otra sesión puede haber gastado la cuota.

Verificado con dos procesos concurrentes: ninguno pierde datos y ambos
convergen al mismo estado.

Aun así, **no lances `agy_ejecutar` desde dos chats a la vez** sobre las mismas
carpetas. El estado aguanta, pero dos agentes editando los mismos ficheros se
pisan igual: eso ya no es problema de la cola, sino del disco.

## Si el servidor se apaga a media faena

El agente de Antigravity **no vive dentro de este proceso**: corre en el
`language_server` de la app. Si el servidor MCP muere mientras hay tareas
despachadas —cierras la ventana de Claude Code, se reinicia el Mac— el agente
sigue trabajando y gastando cuota por su cuenta.

Sin recuperación, eso dejaba tres destrozos: la tarea congelada en `running`
para siempre, su consumo nunca apuntado en el presupuesto, y todo lo que
dependiera de ella bloqueado. Y el informe decía «cola vacía», que era mentira.

`agy_ejecutar` ahora **reconcilia antes de despachar nada**. Por cada tarea en
`running` con agente asociado, pregunta a Antigravity qué pasó de verdad:

| Situación real | Qué hace |
|---|---|
| El agente terminó | Recoge su salida y su consumo, cierra la tarea, desbloquea las que dependían |
| El agente sigue trabajando | **No lo toca** — matarlo tiraría trabajo hecho. Lo reporta |
| Antigravity ya no lo conoce | La marca fallida y avisa de revisar el workspace: pudo dejar ficheros a medias |

`agy_estado` no reconcilia (un diagnóstico no debe mutar nada), pero sí avisa
cuando ve tareas en curso sospechosas.

## Estado en disco

```
state/tasks.json    cola de tareas (escritura atómica)
state/budget.json   histórico de consumo, podado a 7 días
```

Se pueden borrar sin miedo: se regeneran vacíos.

## Verificado

Pruebas reales ejecutadas contra Antigravity 2.0.11 el 2026-08-23:

- Tarea suelta end-to-end — 16 s, 34.538 tokens, fichero creado correctamente
- Corte por presupuesto — con techo de 50k: 1 tarea ejecutada, 2 diferidas
  *antes de arrancar*, ninguna a medias
- Carriles y dependencias — 2 tareas encadenadas, elección automática de
  Gemini Flash, la segunda leyó la salida de la primera
- Servidor MCP — arranca por stdio y expone las 11 herramientas

### Revisión adversarial (2026-08-24)

Tres revisores independientes auditaron el código por separado (coherencia entre
módulos, fidelidad a la API real y lógica de presupuesto). Sacaron 16 problemas
únicos, 4 de ellos graves, **todos corregidos y con prueba de regresión**:

| Qué estaba mal | Consecuencia |
|---|---|
| `cfg` no copiaba `quotaFloor` | La puerta de cuota real no disparaba nunca |
| `tier` no llegaba al store | Pedir `strong` daba Gemini Flash en silencio |
| El catch tragaba errores de cuota | Se despachaba igual con la cuota agotada |
| La media móvil no tenía techo | La cola se atascaba entera con el tiempo |
| Faltaba `resolveBlocked()` | Tareas con dependencia rota, `pending` eternas |
| `done` fallaba en abierto | Un estado desconocido daba la tarea por hecha |
| `retryAfterMs: null` → 0 | «Reintenta ahora» cuando esperar no servía |
| Registro de consumo no idempotente | El presupuesto podía contar el doble |

Los tres graves de la puerta de cuota y el carril estaban en el código de
integración escrito a mano, no en el generado. Las pruebas iniciales no los
vieron porque todas corrieron con cuota de sobra y en el carril por defecto:
justo los caminos donde esos fallos no se manifiestan.
