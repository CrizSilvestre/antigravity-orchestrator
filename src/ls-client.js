/**
 * Cliente de la API local de Antigravity (proceso `language_server`, connect-rpc sobre HTTPS).
 *
 * Responsabilidades:
 *  - Descubrir el endpoint local (puerto aleatorio por arranque + token CSRF).
 *  - Hablar connect-rpc con el servicio `exa.language_server_pb.LanguageServerService`.
 *  - Traducir una trayectoria cruda a un resumen usable (texto, consumo, errores).
 *
 * Notas de campo (verificadas en vivo contra Antigravity 2.0.11 el 2026-08-23):
 *  - El certificado del servidor local es autofirmado. Se acepta SOLO para 127.0.0.1
 *    y por petición; nunca se toca NODE_TLS_REJECT_UNAUTHORIZED (eso desactivaría
 *    la verificación TLS de TODO el proceso, incluidas llamadas a Internet).
 *  - `lsof -nP -p <PID> -iTCP -sTCP:LISTEN` NO filtra por AND: lsof aplica OR entre
 *    `-p` y `-i`, así que la salida trae también descriptores que no son sockets.
 *    Por eso el parseo exige explícitamente PID + TCP + "(LISTEN)".
 *  - El esquema real de los pasos difiere de la documentación en tres puntos, y por
 *    eso el resumen es defensivo (se soportan AMBAS formas):
 *      · el texto del agente vive en `step.plannerResponse.response`, HERMANO de
 *        `metadata` — no en `step.metadata.plannerResponse`;
 *      · los errores viven en `step.error.{userErrorMessage,shortError,fullError}`,
 *        no en `step.metadata.errorMessage` (y desde 2.9, en pasos
 *        CORTEX_STEP_TYPE_ERROR_MESSAGE, en `step.errorMessage.error.shortError`);
 *      · `plannerResponse` duplica el texto en `response` y `modifiedResponse`, así
 *        que hay que deduplicar o cada mensaje sale dos veces.
 *
 * @module ls-client
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import https from 'node:https';

const execFileAsync = promisify(execFile);

/** Nombre del servicio connect-rpc que expone el language_server. */
export const SERVICE = 'exa.language_server_pb.LanguageServerService';

/** Patrón con el que se localiza el proceso del language_server. */
const PROCESS_PATTERN = 'language_server --standalone';

/** Fichero de estado de la app del que se lee el modelo seleccionado por el usuario. */
const STATE_PATH = join(homedir(), '.gemini', 'antigravity', 'antigravity_state.pbtxt');

/**
 * Fallback de modelo, de ÚLTIMO recurso.
 *
 * Los ids están ofuscados (`MODEL_PLACEHOLDER_M0..M650`) y NO son estables entre
 * versiones de Antigravity, así que este valor puede caducar. La vía buena es el
 * catálogo en caliente: `GetCascadeModelConfigData` (ver docs/ANTIGRAVITY_API.md
 * §10), que es lo que usa models.js y lo que el runner prueba primero.
 *
 * Esta constante sólo entra en juego si no se puede leer ni el fichero de estado
 * ni el catálogo. M26 es el único con prueba empírica (verificado end-to-end con
 * la cuenta Pro el 2026-08-23, resultó ser Claude Opus 4.6 Thinking).
 *
 * Desde el 2026-10-21 detectModel() es sólo informativo (agy_estado): ninguna
 * tarea se manda con el modelo de la app; sendMessage exige uno explícito.
 */
const FALLBACK_MODEL = 'MODEL_PLACEHOLDER_M26';

/** Timeout por defecto de un RPC normal (ms). */
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
/** Timeout por defecto de un envío bloqueante: el agente puede tardar minutos (ms). */
const BLOCKING_TIMEOUT_MS = 30 * 60_000;
/** Timeout de las sondas de descubrimiento: son locales, deben responder ya (ms). */
const PROBE_TIMEOUT_MS = 4_000;

/** Cadenas que delatan cuota agotada del plan. */
const QUOTA_MARKERS = ['RESOURCE_EXHAUSTED', 'QUOTA_LIMIT_EXCEEDED', 'MODEL_QUOTA_LIMIT_EXCEEDED'];

/** Estados que significan "todavía trabajando". */
const BUSY_MARKERS = ['RUNNING', 'BUSY', 'CANCELING'];

/**
 * Estados que sí significan "esto ya no avanza". IDLE es el que devuelve
 * Antigravity al terminar bien (verificado en vivo); el resto cubre finales
 * por error o cancelación.
 */
const DONE_MARKERS = ['IDLE', 'DONE', 'FINISHED', 'COMPLETE', 'ERROR', 'FAILED', 'CANCELLED', 'CANCELED'];

/**
 * @typedef {Object} Discovery
 * @property {string} baseUrl     Ej. `https://127.0.0.1:60429`
 * @property {string} csrfToken   Token CSRF vigente
 * @property {number} port        Puerto HTTPS
 * @property {number} pid         PID del language_server
 * @property {string} appVersion  Versión de la app (del HTML)
 */

/**
 * @typedef {Object} Usage
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} total
 */

/**
 * @typedef {Object} TrajectorySummary
 * @property {string} status
 * @property {number} stepCount
 * @property {Usage} usage
 * @property {string} output
 * @property {string[]} errors
 * @property {boolean} done
 */

/** Antigravity no está corriendo o su endpoint local no es alcanzable. */
export class AgyNotRunningError extends Error {
  /** @param {string} message @param {{cause?: unknown}} [options] */
  constructor(message, options) {
    super(message, options);
    this.name = 'AgyNotRunningError';
  }
}

/** La cuota del plan Antigravity se ha agotado. */
export class AgyQuotaError extends Error {
  /** @param {string} message @param {{cause?: unknown}} [options] */
  constructor(message, options) {
    super(message, options);
    this.name = 'AgyQuotaError';
  }
}

// ---------------------------------------------------------------------------
// Transporte HTTPS con certificado autofirmado
// ---------------------------------------------------------------------------

/**
 * Agente de node:https que acepta el certificado autofirmado del servidor local.
 * Ámbito limitado a las peticiones que hace este módulo (127.0.0.1).
 * @type {https.Agent}
 */
const localAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 8 });

/**
 * Dispatcher de undici, si undici es resoluble. Node 24 usa undici por dentro para
 * `fetch`, pero NO lo expone como paquete: si no está instalado, `import('undici')`
 * falla y se usa la ruta node:https, que es equivalente para este caso.
 * @type {Promise<any|null>|null}
 */
let dispatcherPromise = null;
let dispatcherUsable = true;

/** @returns {Promise<any|null>} */
async function getDispatcher() {
  if (!dispatcherUsable) return null;
  if (dispatcherPromise === null) {
    dispatcherPromise = (async () => {
      try {
        const { Agent } = await import('undici');
        return new Agent({ connect: { rejectUnauthorized: false } });
      } catch {
        return null; // undici no instalado: se tira de node:https
      }
    })();
  }
  return dispatcherPromise;
}

/**
 * @typedef {Object} HttpResponse
 * @property {number} status
 * @property {boolean} ok
 * @property {string} body
 */

/**
 * Petición HTTPS contra el servidor local usando node:https.
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: string, timeoutMs?: number}} opts
 * @returns {Promise<HttpResponse>}
 */
function httpsRequest(url, opts = {}) {
  const { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = opts;
  return new Promise((resolveP, rejectP) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const req = https.request(url, { method, headers, agent: localAgent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (err) => done(rejectP, err));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        done(resolveP, {
          status,
          ok: status >= 200 && status < 300,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    const timer = setTimeout(() => {
      const err = new Error(`Timeout de ${timeoutMs} ms esperando al language_server`);
      err.name = 'TimeoutError';
      req.destroy(err);
      done(rejectP, err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (err) => done(rejectP, err));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Petición HTTPS al servidor local. Usa fetch nativo + dispatcher de undici cuando
 * undici está disponible; si no, node:https. Nunca desactiva TLS globalmente.
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: string, timeoutMs?: number}} opts
 * @returns {Promise<HttpResponse>}
 */
async function httpRequest(url, opts = {}) {
  const dispatcher = await getDispatcher();
  if (dispatcher) {
    const { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = opts;
    try {
      const res = await fetch(url, {
        method,
        headers,
        body,
        dispatcher,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, ok: res.ok, body: await res.text() };
    } catch (err) {
      // Si esta build de Node rechaza un dispatcher externo, se degrada a node:https
      // una sola vez y se sigue adelante sin molestar al usuario.
      if (err instanceof TypeError && /dispatcher/i.test(String(err.message))) {
        dispatcherUsable = false;
      } else {
        throw err;
      }
    }
  }
  return httpsRequest(url, opts);
}

/**
 * ¿El fallo es de conexión NO establecida? Solo en ese caso es seguro reintentar:
 * si la conexión llegó a establecerse, el trabajo puede haber empezado en el agente
 * y un reintento lo duplicaría (y duplicaría el gasto de cuota).
 * @param {unknown} err
 * @returns {boolean}
 */
function isPreflightConnectionError(err) {
  const code = /** @type {any} */ (err)?.code ?? /** @type {any} */ (err)?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'EADDRNOTAVAIL';
}

// ---------------------------------------------------------------------------
// Descubrimiento del endpoint
// ---------------------------------------------------------------------------

/** @type {Discovery|null} */
let cachedDiscovery = null;

/** Mensaje único para cuando no hay endpoint utilizable. */
function notRunningMessage(detail) {
  return (
    'No se ha encontrado el servidor local de Antigravity. ' +
    'Abre la app Antigravity y espera a que cargue del todo antes de reintentar.' +
    (detail ? ` (detalle: ${detail})` : '')
  );
}

/**
 * PIDs del language_server, en el orden que los da pgrep.
 * @returns {Promise<number[]>}
 */
async function findPids() {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', PROCESS_PATTERN]);
    return stdout
      .split('\n')
      .map((l) => Number.parseInt(l.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    // pgrep sale con código 1 cuando no hay coincidencias: no es una excepción real.
    return [];
  }
}

/**
 * Extrae el token CSRF de los argumentos del proceso.
 * @param {number} pid
 * @returns {Promise<string|null>}
 */
async function csrfFromProcessArgs(pid) {
  try {
    const { stdout } = await execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'command=']);
    const m = stdout.match(/--csrf_token[=\s]+([^\s]+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Puertos TCP en escucha del proceso, ascendentes.
 * Ojo: lsof aplica OR entre `-p` y `-i`, así que hay que filtrar a mano por PID,
 * por tipo TCP y por estado (LISTEN); si no, se cuelan descriptores que no son sockets.
 * @param {number} pid
 * @returns {Promise<number[]>}
 */
async function listeningPorts(pid) {
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('lsof', ['-nP', '-p', String(pid), '-iTCP', '-sTCP:LISTEN']));
  } catch (err) {
    const partial = /** @type {any} */ (err)?.stdout;
    if (typeof partial === 'string' && partial.length > 0) stdout = partial;
    else return [];
  }

  const ports = new Set();
  for (const line of stdout.split('\n')) {
    if (!line.includes('(LISTEN)')) continue;
    const cols = line.trim().split(/\s+/);
    if (Number.parseInt(cols[1], 10) !== pid) continue;
    if (!/\bTCP\b/.test(line)) continue;
    // NAME es del tipo 127.0.0.1:60429 / *:7000 / [::1]:9870
    const m = line.match(/(?:\[[0-9a-f:]+\]|[\d.]+|\*):(\d+)\s+\(LISTEN\)/i);
    if (!m) continue;
    const port = Number.parseInt(m[1], 10);
    if (Number.isInteger(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Extrae el objeto JSON que sigue a `window.__APP_CONFIG__ =` haciendo balance de
 * llaves (respetando comillas), en vez de una regex frágil.
 * @param {string} html
 * @returns {{csrfToken?: string, appVersion?: string}|null}
 */
function parseAppConfig(html) {
  const anchor = html.indexOf('window.__APP_CONFIG__');
  if (anchor === -1) return null;
  const start = html.indexOf('{', anchor);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Confirma que un puerto es el HTTPS del language_server y devuelve su config.
 * @param {number} port
 * @returns {Promise<{csrfToken?: string, appVersion?: string}|null>}
 */
async function probePort(port) {
  try {
    const res = await httpRequest(`https://127.0.0.1:${port}/`, { timeoutMs: PROBE_TIMEOUT_MS });
    if (!res.ok) return null;
    return parseAppConfig(res.body);
  } catch {
    return null;
  }
}

/**
 * Localiza el endpoint local de Antigravity y lo cachea.
 *
 * @param {{force?: boolean}} [options] `force:true` ignora la caché y re-descubre.
 * @returns {Promise<Discovery>}
 * @throws {AgyNotRunningError} si no hay un endpoint utilizable.
 */
export async function discover({ force = false } = {}) {
  if (!force && cachedDiscovery) return cachedDiscovery;

  const pids = await findPids();
  if (pids.length === 0) {
    cachedDiscovery = null;
    throw new AgyNotRunningError(notRunningMessage('no hay proceso language_server'));
  }

  const problems = [];
  for (const pid of pids) {
    const ports = await listeningPorts(pid);
    if (ports.length === 0) {
      problems.push(`PID ${pid} sin puertos en escucha`);
      continue;
    }
    const argToken = await csrfFromProcessArgs(pid);

    // El menor es el HTTPS, pero se verifica de verdad: si la app cambia el orden,
    // el primero que devuelva __APP_CONFIG__ manda.
    for (const port of ports) {
      const config = await probePort(port);
      if (!config) continue;

      // El token del HTML gana al de `ps`: es el que el servidor considera vigente.
      const csrfToken = config.csrfToken || argToken;
      if (!csrfToken) {
        problems.push(`PID ${pid} puerto ${port} sin token CSRF`);
        continue;
      }

      cachedDiscovery = {
        baseUrl: `https://127.0.0.1:${port}`,
        csrfToken,
        port,
        pid,
        appVersion: config.appVersion || 'desconocida',
      };
      return cachedDiscovery;
    }
    problems.push(`PID ${pid}: ningún puerto (${ports.join(', ')}) respondió como servidor de Antigravity`);
  }

  cachedDiscovery = null;
  throw new AgyNotRunningError(notRunningMessage(problems.join('; ')));
}

/**
 * ¿Hay un endpoint de Antigravity utilizable ahora mismo?
 * @returns {Promise<boolean>}
 */
export async function isRunning() {
  const pids = await findPids();
  if (pids.length === 0) {
    cachedDiscovery = null;
    return false;
  }
  try {
    // force:true porque el puerto cambia en cada arranque: una caché vieja mentiría.
    await discover({ force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Garantiza que Antigravity está corriendo; si no, lanza la app y espera.
 *
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<Discovery>}
 * @throws {AgyNotRunningError} si no arranca a tiempo.
 */
export async function ensureRunning({ timeoutMs = 90_000 } = {}) {
  try {
    return await discover({ force: true });
  } catch {
    // sigue: hay que arrancarla
  }

  try {
    await execFileAsync('open', ['-a', 'Antigravity']);
  } catch (err) {
    throw new AgyNotRunningError(
      'No se ha podido lanzar Antigravity con `open -a "Antigravity"`. ' +
        '¿Está instalada en /Applications? Ábrela a mano y reintenta.',
      { cause: err },
    );
  }

  const deadline = Date.now() + timeoutMs;
  let delay = 750;
  while (Date.now() < deadline) {
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    try {
      return await discover({ force: true });
    } catch {
      delay = Math.min(Math.round(delay * 1.5), 5_000);
    }
  }

  throw new AgyNotRunningError(
    `Antigravity se lanzó pero su servidor local no respondió en ${Math.round(timeoutMs / 1000)} s. ` +
      'Comprueba que la app terminó de cargar y que has iniciado sesión.',
  );
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

/**
 * ¿El texto delata cuota agotada?
 * @param {string} text
 * @returns {boolean}
 */
function isQuotaMessage(text) {
  const upper = String(text).toUpperCase();
  return QUOTA_MARKERS.some((marker) => upper.includes(marker));
}

/**
 * Convierte una respuesta de error en la excepción adecuada.
 * @param {HttpResponse} res
 * @param {string} method
 * @returns {Error}
 */
function errorFromResponse(res, method) {
  let code = '';
  let message = '';
  try {
    const parsed = JSON.parse(res.body);
    code = parsed?.code ?? '';
    message = parsed?.message ?? '';
  } catch {
    // Los 404 del router no son JSON: llegan como texto plano ("404 page not found").
    message = res.body.trim().slice(0, 500);
  }

  const detail = message || code || `HTTP ${res.status}`;
  if (isQuotaMessage(detail) || isQuotaMessage(code)) {
    return new AgyQuotaError(
      `Cuota de Antigravity agotada al llamar a ${method}: ${detail}. ` +
        'Hay que esperar a que se renueve la ventana del plan.',
    );
  }

  const err = new Error(`Antigravity rechazó ${method} (HTTP ${res.status}${code ? `, ${code}` : ''}): ${detail}`);
  /** @type {any} */ (err).status = res.status;
  /** @type {any} */ (err).code = code;
  return err;
}

/**
 * Llama a un método del LanguageServerService.
 *
 * Reintenta UNA vez re-descubriendo el endpoint solo cuando es seguro: conexión
 * rechazada (nada llegó a enviarse) o 401 (rechazado sin ejecutar). Un timeout o un
 * corte a media petición NO se reintentan: el agente podría estar ya trabajando.
 *
 * @param {string} method Nombre del método, ej. `StartCascade`.
 * @param {Record<string, unknown>} [body] Cuerpo del mensaje; vacío = `{}`.
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<any>} JSON de respuesta.
 */
export async function rpc(method, body = {}, options = {}) {
  const { timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = options;
  const payload = JSON.stringify(body ?? {});

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const discovery = await discover({ force: attempt > 0 });
    let res;
    try {
      res = await httpRequest(`${discovery.baseUrl}/${SERVICE}/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-codeium-csrf-token': discovery.csrfToken,
        },
        body: payload,
        timeoutMs,
      });
    } catch (err) {
      // Puerto muerto (la app se reinició y cambió de puerto): re-descubrir y reintentar.
      if (attempt === 0 && isPreflightConnectionError(err)) {
        cachedDiscovery = null;
        attempt++;
        continue;
      }
      if (isPreflightConnectionError(err)) {
        cachedDiscovery = null;
        throw new AgyNotRunningError(notRunningMessage(`conexión rechazada en ${discovery.baseUrl}`), { cause: err });
      }
      throw new Error(`Fallo de red hablando con Antigravity (${method}): ${/** @type {Error} */ (err).message}`, {
        cause: err,
      });
    }

    // 401 = token CSRF caducado porque la app reinició: re-descubrir y reintentar.
    if (res.status === 401 && attempt === 0) {
      cachedDiscovery = null;
      attempt++;
      continue;
    }

    if (!res.ok) throw errorFromResponse(res, method);

    if (res.body.trim() === '') return {};
    try {
      return JSON.parse(res.body);
    } catch (err) {
      throw new Error(`Antigravity devolvió una respuesta no-JSON en ${method}: ${res.body.slice(0, 200)}`, {
        cause: err,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Modelo
// ---------------------------------------------------------------------------

/** @type {{value: string, at: number}|null} */
let cachedModel = null;
/** El usuario puede cambiar de modelo en la app, así que la caché caduca pronto. */
const MODEL_TTL_MS = 30_000;

/**
 * Modelo seleccionado por el usuario en la app. Sólo informativo: no lo uses
 * para mandar trabajo (hoy es Claude, la cuota cara).
 * @param {{force?: boolean}} [options]
 * @returns {Promise<string>}
 */
export async function detectModel({ force = false } = {}) {
  if (!force && cachedModel && Date.now() - cachedModel.at < MODEL_TTL_MS) return cachedModel.value;

  let value = FALLBACK_MODEL;
  try {
    const raw = await readFile(STATE_PATH, 'utf8');
    const m = raw.match(/last_selected_agent_model:\s*"?([A-Za-z0-9_.-]+)"?/);
    if (m && m[1]) value = m[1];
  } catch {
    // Sin fichero de estado (instalación nueva o permisos): se usa el fallback.
  }

  cachedModel = { value, at: Date.now() };
  return value;
}

// ---------------------------------------------------------------------------
// Operaciones de alto nivel
// ---------------------------------------------------------------------------

/**
 * Normaliza un workspace a URI `file://`.
 * @param {string} workspaceUri Ruta absoluta o URI file://
 * @returns {string}
 */
function normalizeWorkspaceUri(workspaceUri) {
  if (typeof workspaceUri !== 'string' || workspaceUri.trim() === '') {
    throw new Error('startCascade necesita un workspaceUri (ruta absoluta o URI file://).');
  }
  const value = workspaceUri.trim();
  if (value.startsWith('file://')) return value;
  return pathToFileURL(resolvePath(value)).href;
}

/**
 * Crea una conversación/agente nuevo.
 * @param {{workspaceUri: string}} params
 * @returns {Promise<string>} cascadeId
 */
export async function startCascade({ workspaceUri }) {
  const uri = normalizeWorkspaceUri(workspaceUri);
  const res = await rpc('StartCascade', {
    source: 'CORTEX_TRAJECTORY_SOURCE_AGENT_API',
    workspaceUris: [uri],
  });

  const cascadeId = res?.cascadeId;
  if (typeof cascadeId !== 'string' || cascadeId === '') {
    throw new Error(`StartCascade no devolvió cascadeId (respuesta: ${JSON.stringify(res).slice(0, 200)}).`);
  }
  return cascadeId;
}

/**
 * Manda el trabajo a un agente ya creado.
 *
 * @param {Object} params
 * @param {string} params.cascadeId
 * @param {string} params.text Prompt para el agente.
 * @param {string} params.model Obligatorio: elígelo con pickModel({ tier }) de models.js.
 * @param {number} [params.maxInvocations=15] Techo duro de invocaciones del modelo.
 * @param {boolean} [params.blocking=false] `true` no retorna hasta que el agente acaba.
 * @param {number} [params.timeoutMs] Por defecto 30 min si blocking, 60 s si no.
 * @returns {Promise<any>} Respuesta cruda (normalmente `{}`).
 */
export async function sendMessage({
  cascadeId,
  text,
  model,
  maxInvocations = 15,
  blocking = false,
  timeoutMs,
} = {}) {
  if (typeof cascadeId !== 'string' || cascadeId === '') {
    throw new Error('sendMessage necesita un cascadeId.');
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('sendMessage necesita un texto de prompt no vacío.');
  }

  // El servidor rechaza la petición si no se especifica modelo
  // ("neither PlanModel nor RequestedModel specified"). Antes se rellenaba con
  // detectModel(), el seleccionado en la app; es Claude, y un script que no
  // pasó modelo agotó esa cuota. Ahora se exige explícito.
  if (typeof model !== 'string' || model.trim() === '') {
    throw new Error(
      'sendMessage necesita un modelo explícito: elígelo con pickModel({ tier: \'cheap\' }) de models.js. ' +
        'Sin él se usaría el seleccionado en la app (Claude, cuota cara).',
    );
  }
  const planModel = model;
  const effectiveTimeout = timeoutMs ?? (blocking ? BLOCKING_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS);

  return rpc(
    'SendUserCascadeMessage',
    {
      cascadeId,
      items: [{ text }],
      blocking,
      cascadeConfig: {
        // Desde Antigravity 2.9 el planner exige un tipo explícito; sin él la
        // cascada muere con "planner config is not declarative: not set".
        plannerConfig: { planModel, conversational: {} },
        executorConfig: { maxGeneratorInvocations: maxInvocations },
        agentApiConfig: { enabled: true },
      },
    },
    { timeoutMs: effectiveTimeout },
  );
}

/**
 * Trayectoria completa de un agente (pesada: cientos de KB).
 * @param {string} cascadeId
 * @returns {Promise<any>} Objeto crudo.
 */
export async function getTrajectory(cascadeId) {
  if (typeof cascadeId !== 'string' || cascadeId === '') {
    throw new Error('getTrajectory necesita un cascadeId.');
  }
  // La trayectoria puede pesar mucho; se da margen por encima del RPC normal.
  return rpc('GetCascadeTrajectory', { cascadeId }, { timeoutMs: 120_000 });
}

/**
 * Resúmenes de todas las conversaciones. Es la vía barata para hacer polling de estado.
 * @returns {Promise<Record<string, any>>} Mapa convId -> resumen.
 */
export async function listTrajectories() {
  const res = await rpc('GetAllCascadeTrajectories', {});
  return res?.trajectorySummaries ?? {};
}

/**
 * ¿El fallo solo significa que ya no hay nada que parar?
 * @param {unknown} err
 * @returns {boolean}
 */
function isAlreadyStoppedError(err) {
  const message = String(/** @type {any} */ (err)?.message ?? '');
  return /could not find conversation|no such conversation|not found|not running|no active invocation/i.test(message);
}

/**
 * Para un agente en marcha. Intenta la cancelación limpia y, si falla, el corte duro.
 *
 * Cancelar algo que ya terminó no es un error: pasa cuando la tarea acaba justo antes
 * de que llegue la cancelación, y hacer saltar al orquestador por eso sería ruido.
 * En ese caso se devuelve `cancelled:false` en vez de lanzar.
 *
 * @param {string} cascadeId
 * @returns {Promise<{cancelled: boolean, method: string, reason?: string}>}
 */
export async function cancel(cascadeId) {
  if (typeof cascadeId !== 'string' || cascadeId === '') {
    throw new Error('cancel necesita un cascadeId.');
  }

  /** @type {Error[]} */
  const failures = [];
  for (const method of ['CancelCascadeInvocation', 'ForceStopCascadeTree']) {
    try {
      await rpc(method, { cascadeId });
      return { cancelled: true, method };
    } catch (err) {
      if (err instanceof AgyNotRunningError || err instanceof AgyQuotaError) throw err;
      failures.push(/** @type {Error} */ (err));
    }
  }

  if (failures.some(isAlreadyStoppedError)) {
    return { cancelled: false, method: 'none', reason: 'La conversación ya no estaba activa.' };
  }
  throw failures[failures.length - 1];
}

// ---------------------------------------------------------------------------
// Resumen de trayectorias
// ---------------------------------------------------------------------------

/** Claves cuyo valor es texto del agente (incluye camelCase: `modifiedResponse`). */
const TEXT_KEY_RE = /(?:^|[a-z0-9])(texts?|contents?|messages?|responses?)$/i;

/**
 * ¿Es un identificador o un enum en vez de prosa?
 * @param {string} value
 * @returns {boolean}
 */
function looksLikeIdOrEnum(value) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  // Los enums de esta API SIEMPRE llevan guion bajo (CORTEX_STEP_TYPE_..., MODEL_PLACEHOLDER_M26).
  // Exigirlo es lo que salva una respuesta corta y legítima en mayúsculas del agente
  // ("LISTO", "OK", "DONE"), que si no se descartaría y dejaría la salida vacía.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return true;
  return false;
}

/**
 * Añade un texto evitando duplicados y solapamientos.
 * `plannerResponse` trae `response` y `modifiedResponse`, casi siempre idénticos:
 * sin esto, cada mensaje del agente saldría dos veces.
 * @param {string[]} list
 * @param {string} value
 */
function pushUnique(list, value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === text || list[i].includes(text)) return;
    if (text.includes(list[i])) {
      list[i] = text; // el más completo se queda
      return;
    }
  }
  list.push(text);
}

/**
 * Recorre un objeto recogiendo strings de campos que parezcan texto.
 * Defensivo a propósito: el esquema exacto de plannerResponse varía entre versiones,
 * así que no se asume ninguna ruta fija.
 * @param {unknown} node
 * @param {string[]} out
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 */
function collectText(node, out, depth = 0, seen = new WeakSet()) {
  if (node === null || node === undefined || depth > 6) return;
  if (typeof node !== 'object') return;
  if (seen.has(/** @type {object} */ (node))) return;
  seen.add(/** @type {object} */ (node));

  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out, depth + 1, seen);
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string') {
      if (TEXT_KEY_RE.test(key) && !looksLikeIdOrEnum(value)) pushUnique(out, value);
    } else if (value && typeof value === 'object') {
      collectText(value, out, depth + 1, seen);
    }
  }
}

/**
 * Recoge los errores de un paso.
 * @param {any} step
 * @param {string[]} out
 */
function collectStepErrors(step, out) {
  let found = false;

  const stepError = step?.error;
  if (stepError) {
    found = true;
    if (typeof stepError === 'string') pushUnique(out, stepError);
    else pushUnique(out, stepError.userErrorMessage || stepError.shortError || stepError.fullError || '');
  }

  // Antigravity 2.9: paso CORTEX_STEP_TYPE_ERROR_MESSAGE (status DONE) con el
  // error en `step.errorMessage.error`, hermano de metadata. Su userErrorMessage
  // es genérico ("Agent execution terminated due to error."): manda shortError.
  // Sin esto, el fallo del planner de 2.9.1 salía como "sin texto de salida".
  const errorMessage = step?.errorMessage;
  if (errorMessage) {
    found = true;
    const e = errorMessage.error ?? errorMessage;
    if (typeof e === 'string') pushUnique(out, e);
    else {
      pushUnique(
        out,
        e.shortError || e.modelErrorMessage || e.userErrorMessage || String(e.fullError || '').split('\n')[0],
      );
    }
  }

  // Forma documentada, por si alguna versión la usa.
  const metaError = step?.metadata?.errorMessage;
  if (metaError) {
    found = true;
    if (typeof metaError === 'string') pushUnique(out, metaError);
    else pushUnique(out, metaError.message || metaError.text || metaError.error || JSON.stringify(metaError).slice(0, 300));
  }

  if (!found && typeof step?.status === 'string' && step.status.includes('ERROR')) {
    pushUnique(out, `El paso ${step.type || 'desconocido'} terminó en estado ${step.status}`);
  }
}

/**
 * Suma un bloque de uso de modelo al acumulador. Los tokens llegan como STRING.
 * @param {any} modelUsage
 * @param {{inputTokens: number, outputTokens: number, cacheReadTokens: number}} acc
 */
function addUsage(modelUsage, acc) {
  acc.inputTokens += Number(modelUsage.inputTokens ?? 0) || 0;
  acc.outputTokens += Number(modelUsage.outputTokens ?? 0) || 0;
  acc.cacheReadTokens += Number(modelUsage.cacheReadTokens ?? 0) || 0;
}

/**
 * Convierte una trayectoria cruda en un resumen usable.
 *
 * @param {any} raw Respuesta de `getTrajectory` (o una trayectoria suelta).
 * @returns {TrajectorySummary}
 */
export function summarizeTrajectory(raw) {
  const trajectory = raw?.trajectory ?? raw ?? {};
  const steps = Array.isArray(trajectory?.steps) ? trajectory.steps : [];
  const status = String(raw?.status ?? trajectory?.status ?? 'UNKNOWN');

  const acc = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  let stepsWithUsage = 0;
  /** @type {string[]} */
  const textParts = [];
  /** @type {string[]} */
  const errors = [];

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;

    const modelUsage = step?.metadata?.modelUsage ?? step?.modelUsage;
    if (modelUsage && typeof modelUsage === 'object') {
      addUsage(modelUsage, acc);
      stepsWithUsage++;
    }

    // El texto del agente: `step.plannerResponse` en el esquema real (hermano de
    // metadata) y `step.metadata.plannerResponse` en el documentado. Si no hay
    // ninguno pero el paso ES de tipo planner, se rastrea el paso entero salvo
    // metadata (que solo tiene telemetría y ensuciaría la salida).
    const planner = step.plannerResponse ?? step?.metadata?.plannerResponse;
    if (planner) {
      collectText(planner, textParts);
    } else if (typeof step.type === 'string' && step.type.includes('PLANNER_RESPONSE')) {
      const { metadata, ...rest } = step;
      collectText(rest, textParts);
    }

    collectStepErrors(step, errors);
  }

  // Respaldo: si ningún paso trae modelUsage, se usa el consumo por generación.
  // Solo cuando los pasos no lo dieron, para no contar el mismo gasto dos veces.
  if (stepsWithUsage === 0 && Array.isArray(trajectory?.generatorMetadata)) {
    for (const gm of trajectory.generatorMetadata) {
      const usage = gm?.chatModel?.usage;
      if (usage && typeof usage === 'object') addUsage(usage, acc);
    }
  }

  const upperStatus = status.toUpperCase();
  // Un paso puede reportar cuota agotada sin que el RPC falle: se deja visible.
  for (const message of errors) {
    if (isQuotaMessage(message)) {
      pushUnique(errors, 'Cuota de Antigravity agotada: conviene esperar a que se renueve la ventana del plan.');
      break;
    }
  }

  return {
    status,
    stepCount: Number(raw?.numTotalSteps ?? steps.length) || steps.length,
    usage: {
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      // cacheRead se reporta aparte y NO entra en el total: son tokens leídos de la
      // caché del proveedor, que ya se facturaron al escribirse. Sumarlos inflaría
      // el gasto (en las pruebas suponían ~90% del input) y el presupuesto se
      // agotaría en falso.
      total: acc.inputTokens + acc.outputTokens,
    },
    output: textParts.join('\n\n'),
    errors,
    // Falla CERRADO a propósito: sólo se da por terminada una tarea si el
    // estado contiene un marcador terminal RECONOCIDO. Con la lógica inversa
    // («todo lo que no diga RUNNING está hecho»), un status ausente o un enum
    // nuevo de una versión futura de Antigravity daría la tarea por acabada
    // con la salida vacía, y el agente seguiría gastando cuota por detrás.
    // Prefiere seguir sondeando: para eso está el timeout del runner.
    done:
      !BUSY_MARKERS.some((marker) => upperStatus.includes(marker)) &&
      DONE_MARKERS.some((marker) => upperStatus.includes(marker)),
  };
}
