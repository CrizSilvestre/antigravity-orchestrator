/**
 * runner.js — bucle de despacho automático del orquestador.
 *
 * Este módulo es el que convierte una cola de tareas en trabajo real:
 * arranca Antigravity si hace falta, crea un cascade por tarea, le manda el
 * prompt envuelto en instrucciones de worker, hace polling barato del estado y
 * cierra la contabilidad de tokens en el presupuesto.
 *
 * Diseño:
 *  - El cliente, el store y el budget llegan SIEMPRE por parámetro (testeable).
 *  - Del módulo './ls-client.js' sólo se usan las clases de error y, como
 *    último recurso, summarizeTrajectory si el cliente inyectado no la trae.
 *  - Ningún error de logging (onEvent) puede tumbar una ejecución.
 *
 * @module runner
 */

import * as clientMod from './ls-client.js';
import { resolveModel, pickModel, quotaFor } from './models.js';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/**
 * @typedef {Object} Usage
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} total
 */

/**
 * @typedef {Object} TaskSummary
 * @property {string}   taskId
 * @property {string}   title
 * @property {'done'|'failed'|'deferred'} status
 * @property {boolean}  ok           true sólo si terminó en 'done'
 * @property {string|null} cascadeId
 * @property {string}   output       texto producido por el agente
 * @property {Usage}    usage
 * @property {string[]} errors       errores/avisos leídos de la trayectoria
 * @property {string|null} error     motivo principal del fallo (o avisos)
 * @property {number}   durationMs
 * @property {number}   attempts
 * @property {boolean}  timedOut
 * @property {boolean}  [waitingApproval] true si se canceló por un paso esperando aprobación en la app
 */

/** Valores por defecto del bucle de despacho. */
export const RUNNER_DEFAULTS = Object.freeze({
  /** milisegundos entre sondeos baratos (listTrajectories) */
  pollMs: 4000,
  /** tiempo máximo total por tarea antes de cancelarla */
  timeoutMs: 30 * 60 * 1000,
  /** cada cuántos sondeos se baja la trayectoria completa (pesa cientos de KB) */
  trajectoryEveryPolls: 5,
  /** margen inicial antes de creerse un estado "IDLE" recién creado el cascade */
  settleMs: 15000,
  /** espera máxima a que Antigravity arranque */
  ensureTimeoutMs: 90000,
  /** sondeos fallidos consecutivos tolerados antes de dar la tarea por perdida */
  maxPollErrors: 5,
  /**
   * Tiempo máximo que se tolera un paso en CORTEX_STEP_STATUS_WAITING: una
   * herramienta esperando que el usuario la apruebe en la app (p. ej. leer un
   * fichero fuera del workspace). Nadie la va a aprobar, así que pasado este
   * margen se cancela la cascada en vez de esperar al timeout de 30 min.
   */
  waitingMaxMs: 90 * 1000,
  /**
   * Suelo de cuota REAL (0..1) por debajo del cual no se despacha nada a ese
   * modelo. Es la segunda red de seguridad, independiente del presupuesto
   * propio: la lee de Antigravity (quotaInfo.remainingFraction), así que
   * respeta el límite de verdad del plan y no una estimación nuestra.
   */
  quotaFloor: 0.1,
  /** nivel de modelo por defecto cuando la tarea no dice nada */
  defaultTier: 'cheap',
});

/** Estados de conversación que significan "todavía trabajando". */
const RUNNING_STATUS_RE = /RUNNING|BUSY|CANCELING/i;

/** Señales de cuota agotada (ver docs/ANTIGRAVITY_API.md §5). */
const QUOTA_RE = /MODEL_QUOTA_LIMIT_EXCEEDED|RESOURCE_EXHAUSTED|QUOTA_EXCEEDED|quota[ _-]?(limit[ _-]?)?exceeded|out of quota/i;

/** Paso esperando aprobación del usuario en la app (docs/ANTIGRAVITY_API.md §12). */
const WAITING_STEP_RE = /_WAITING$/;

/** Ids de modelo reales del enum (MODEL_PLACEHOLDER_M72, MODEL_OPENAI_GPT_OSS_120B_MEDIUM…). */
const MODEL_ID_RE = /^MODEL_[A-Z0-9_]+$/;

// ---------------------------------------------------------------------------
// Utilidades internas
// ---------------------------------------------------------------------------

/** Espera pasiva. @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Número seguro con valor por defecto. */
function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Envuelve el callback de eventos para que nunca rompa la ejecución.
 * @param {(evento: string, datos: any) => any} [onEvent]
 * @returns {(evento: string, datos?: any) => void}
 */
function makeEmitter(onEvent) {
  if (typeof onEvent !== 'function') return () => {};
  return (evento, datos = {}) => {
    try {
      const r = onEvent(evento, datos);
      if (r && typeof r.then === 'function') r.then(undefined, () => {});
    } catch {
      // el logging nunca puede tumbar el runner
    }
  };
}

/** @returns {Usage} */
function zeroUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, total: 0 };
}

/**
 * Normaliza el uso que devuelve summarizeTrajectory (los campos pueden venir
 * como string desde el proto).
 * @param {any} raw
 * @returns {Usage}
 */
function normalizeUsage(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const inputTokens = numOr(u.inputTokens, 0);
  const outputTokens = numOr(u.outputTokens, 0);
  const cacheReadTokens = numOr(u.cacheReadTokens, 0);
  const total = numOr(u.total, inputTokens + outputTokens);
  return { inputTokens, outputTokens, cacheReadTokens, total };
}

/** ¿El estado de la conversación indica que sigue trabajando? */
function isRunningStatus(status) {
  return RUNNING_STATUS_RE.test(String(status || ''));
}

/** ¿Este error es de cuota agotada? */
export function isQuotaError(err) {
  if (!err) return false;
  const Quota = clientMod && clientMod.AgyQuotaError;
  if (typeof Quota === 'function' && err instanceof Quota) return true;
  if (err.name === 'AgyQuotaError') return true;
  return QUOTA_RE.test(String(err.message || ''));
}

/** ¿Este error significa que Antigravity no está corriendo? */
export function isNotRunningError(err) {
  if (!err) return false;
  const NotRunning = clientMod && clientMod.AgyNotRunningError;
  if (typeof NotRunning === 'function' && err instanceof NotRunning) return true;
  return err.name === 'AgyNotRunningError';
}

/** Construye un error de cuota usando la clase real si está disponible. */
function makeQuotaError(message) {
  const Quota = clientMod && clientMod.AgyQuotaError;
  if (typeof Quota === 'function') {
    try {
      return new Quota(message);
    } catch {
      // si la clase no acepta el mensaje, caemos al Error genérico
    }
  }
  const err = new Error(message);
  err.name = 'AgyQuotaError';
  return err;
}

/** Devuelve el primer mensaje de la lista que huela a cuota agotada. */
function findQuotaMessage(errors) {
  if (!Array.isArray(errors)) return null;
  for (const e of errors) {
    const text = String(e || '');
    if (QUOTA_RE.test(text)) return text;
  }
  return null;
}

/**
 * Localiza el resumen de una conversación dentro de listTrajectories().
 * Las claves son convId, que normalmente coincide con el cascadeId, pero no lo
 * damos por hecho: buscamos también por campos internos.
 * @param {any} all
 * @param {string} cascadeId
 * @returns {any|null}
 */
function pickTrajectorySummary(all, cascadeId) {
  if (!all || typeof all !== 'object') return null;
  const map = all.trajectorySummaries && typeof all.trajectorySummaries === 'object'
    ? all.trajectorySummaries
    : all;
  if (!map || typeof map !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(map, cascadeId) && map[cascadeId]) {
    return map[cascadeId];
  }
  for (const [key, value] of Object.entries(map)) {
    if (!value || typeof value !== 'object') continue;
    if (value.cascadeId === cascadeId) return value;
    if (value.trajectoryId === cascadeId) return value;
    if (key.includes(cascadeId)) return value;
  }
  return null;
}

/** Resolutor de summarizeTrajectory: primero el cliente inyectado, luego el módulo. */
function resolveSummarize(client) {
  if (client && typeof client.summarizeTrajectory === 'function') {
    return (raw) => client.summarizeTrajectory(raw);
  }
  if (clientMod && typeof clientMod.summarizeTrajectory === 'function') {
    return (raw) => clientMod.summarizeTrajectory(raw);
  }
  throw new Error('No hay summarizeTrajectory disponible: el cliente no la expone y ls-client.js tampoco.');
}

/**
 * Valida el workspace de la tarea y lo devuelve como ruta absoluta.
 * @param {any} task
 * @returns {string}
 */
function resolveWorkspace(task) {
  let ws = String((task && task.workspace) || '').trim();
  const title = (task && task.title) || (task && task.id) || 'sin título';
  if (!ws) {
    throw new Error(`La tarea "${title}" no tiene workspace: hace falta una ruta absoluta donde trabajar.`);
  }
  if (ws.startsWith('file://')) {
    const path = ws.slice('file://'.length);
    try {
      ws = decodeURIComponent(path);
    } catch {
      ws = path;
    }
  }
  if (ws.length > 1 && ws.endsWith('/')) ws = ws.slice(0, -1);
  if (!isAbsolute(ws)) {
    throw new Error(`El workspace de "${title}" no es una ruta absoluta: ${ws}`);
  }
  if (!existsSync(ws)) {
    throw new Error(`El workspace de "${title}" no existe: ${ws}. Créalo antes de lanzar la tarea.`);
  }
  if (!statSync(ws).isDirectory()) {
    throw new Error(`El workspace de "${title}" no es un directorio: ${ws}`);
  }
  return ws;
}

/**
 * Convierte la ruta en URI de workspace.
 * Se concatena sin escapar (el language_server espera la ruta literal tras el
 * esquema; escaparla con %20 rompe las rutas con espacios).
 * @param {string} workspace
 */
function toWorkspaceUri(workspace) {
  return workspace.startsWith('file://') ? workspace : `file://${workspace}`;
}

/**
 * Hora (epoch ms) en que el paso entró en WAITING, sacada de
 * metadata.internalMetadata.statusTransitions. null si no viene.
 * @param {any} meta
 * @returns {number|null}
 */
function waitingSinceOf(meta) {
  const transitions = meta && meta.internalMetadata && meta.internalMetadata.statusTransitions;
  if (!Array.isArray(transitions)) return null;
  for (let i = transitions.length - 1; i >= 0; i--) {
    const t = transitions[i];
    if (t && WAITING_STEP_RE.test(String(t.updatedStatus || ''))) {
      const ms = Date.parse(t.timestamp);
      return Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}

/**
 * Qué pedía la herramienta: la ruta, la URL o el comando de argumentsJson.
 * @param {any} args
 * @returns {{kind:'ruta'|'url'|'comando'|'otro', value:string}|null}
 */
function toolTargetOf(args) {
  if (!args || typeof args !== 'object') return null;
  const strings = Object.entries(args).filter(([, v]) => typeof v === 'string' && v.trim() !== '');
  const byName = (re) => strings.find(([k]) => re.test(k));
  const path = byName(/path|file|dir|uri|url/i);
  if (path && /^https?:\/\//i.test(path[1])) return { kind: 'url', value: path[1] };
  if (path) return { kind: 'ruta', value: path[1].replace(/^file:\/\//, '') };
  const command = byName(/command/i);
  if (command) return { kind: 'comando', value: command[1] };
  // Lo demás (toolAction/toolSummary son la descripción que se da el propio agente).
  const rest = strings.filter(([k]) => !/^tool(Action|Summary)$/.test(k));
  if (!rest.length) return null;
  return { kind: 'otro', value: rest.map(([k, v]) => `${k}=${v}`).join(', ').slice(0, 300) };
}

/**
 * Pasos de la trayectoria que esperan aprobación del usuario en la app.
 * @param {any} raw respuesta cruda de getTrajectory
 * @returns {Array<{key:string, index:number, tool:string, target:{kind:string, value:string}|null, since:number|null}>}
 */
export function findWaitingSteps(raw) {
  const trajectory = (raw && raw.trajectory) || raw || {};
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  const waiting = [];
  steps.forEach((step, index) => {
    if (!step || !WAITING_STEP_RE.test(String(step.status || ''))) return;
    const meta = step.metadata || {};
    const call = meta.toolCall || {};
    let args = null;
    try {
      args = JSON.parse(call.argumentsJson || 'null');
    } catch {
      args = null;
    }
    if (!args && step.generic && typeof step.generic.args === 'object') args = step.generic.args;
    waiting.push({
      key: call.id || `paso-${index}`,
      index,
      tool: call.name || String(step.type || 'desconocida'),
      target: toolTargetOf(args),
      since: waitingSinceOf(meta),
    });
  });
  return waiting;
}

/**
 * Error en español para una tarea cancelada por un paso en WAITING.
 * @param {{tool:string, target:{kind:string, value:string}|null, waitedMs:number}} stuck
 * @param {string} workspace
 * @param {string} cancelNote
 */
function waitingErrorMessage(stuck, workspace, cancelNote) {
  const { tool, target } = stuck;
  let what = `la herramienta ${tool}`;
  if (target && target.kind === 'ruta') {
    const inside = target.value === workspace || target.value.startsWith(`${workspace}/`);
    what += ` quería acceder a ${target.value}` + (inside ? '' : `, fuera del workspace ${workspace}`);
  } else if (target && target.kind === 'url') {
    what += ` quería abrir ${target.value}`;
  } else if (target && target.kind === 'comando') {
    what += ` quería ejecutar «${target.value}»`;
  } else if (target) {
    what += ` (${target.value})`;
  }
  const cancelado = cancelNote
    ? `se intentó cancelar${cancelNote}; revisa la conversación en la app`
    : 'así que se canceló';
  return (
    `Cancelada: el agente se quedó esperando aprobación en la app de Antigravity: ${what}. ` +
    `Llevaba ${Math.round(stuck.waitedMs / 1000)} s en espera y nadie la iba a aprobar, ${cancelado}. ` +
    'Copia dentro del workspace lo que tenga que leer y vuelve a lanzar la tarea.'
  );
}

/** Apunta el consumo en el presupuesto sin dejar que un fallo pierda el resultado. */
async function recordBudget(budget, taskId, usage, emit) {
  if (!budget || typeof budget.record !== 'function') return;
  try {
    await budget.record({ taskId, usage, at: Date.now() });
    emit('budget:recorded', { taskId, usage });
  } catch (err) {
    emit('warn', {
      mensaje: 'No se pudo registrar el consumo en el presupuesto.',
      taskId,
      detalle: String(err && err.message ? err.message : err),
    });
  }
}

/** Duración legible en español (para mensajes de timeout). */
function formatDuration(ms) {
  if (ms < 60000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  const minutos = Math.round(ms / 60000);
  return `${minutos} min`;
}

/** Resumen vacío por si nunca llegamos a bajar una trayectoria. */
function emptySummary() {
  return {
    status: 'DESCONOCIDO',
    stepCount: 0,
    usage: zeroUsage(),
    output: '',
    errors: [],
    done: false,
  };
}

// ---------------------------------------------------------------------------
// Prompt del worker
// ---------------------------------------------------------------------------

/**
 * Envuelve el prompt del usuario con las instrucciones de worker autónomo.
 * Se mantiene compacto a propósito: cada token cuenta contra la cuota.
 * @param {any} task
 * @returns {string}
 */
export function buildPrompt(task) {
  const title = String((task && task.title) || 'Tarea sin título').trim();
  const workspace = String((task && task.workspace) || '').trim();
  const body = String((task && task.prompt) || '').trim();
  const lines = [];
  lines.push(`TAREA: ${title}`);
  if (workspace) lines.push(`WORKSPACE: ${workspace}`);
  lines.push('');
  lines.push(body);
  lines.push('');
  lines.push('REGLAS DE TRABAJO:');
  if (workspace) {
    lines.push(`- Trabaja SOLO dentro de ${workspace}. No toques nada fuera de ahí.`);
  } else {
    lines.push('- Trabaja sólo dentro del workspace abierto. No toques nada fuera.');
  }
  lines.push('- Eres autónomo: decide y ejecuta hasta el final, sin pedir confirmación ni hacer preguntas.');
  lines.push('- Al terminar escribe un resumen breve: qué hiciste y la lista de ficheros creados o modificados.');
  lines.push('- Si algo no lo puedes completar, dilo de forma explícita y explica por qué. No finjas haberlo hecho.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

/**
 * Sondea hasta que la conversación termina o se agota el tiempo.
 * Estrategia: listTrajectories (barato) en cada ciclo y getTrajectory
 * (caro, cientos de KB) sólo al final o cada trajectoryEveryPolls sondeos.
 *
 * El último resumen leído se va dejando en `state` para que quien llama pueda
 * apuntar el consumo real aunque esto acabe lanzando (cuota, red, etc.).
 *
 * Un paso en WAITING (herramienta esperando aprobación del usuario en la app)
 * no se ve en la sonda barata: la cascada sigue RUNNING y no avanza. Se
 * detecta en la trayectoria que ya se baja, y si sigue ahí al cumplirse
 * cfg.waitingMaxMs se devuelve `stuck` para que runTask la cancele.
 *
 * @param {Object} args
 * @param {{summary:any}} args.state
 * @returns {Promise<{timedOut:boolean, stuck?:any, summary:any|null, polls:number}>}
 */
async function pollUntilDone({ client, cascadeId, cfg, emit, taskId, summarize, state }) {
  const startedAt = Date.now();
  let polls = 0;
  let sawRunning = false;
  let consecutiveErrors = 0;
  let lastSummary = null;
  /** Primera vez que vimos cada paso en WAITING, por si la trayectoria no trae la hora. */
  const waitingSeen = new Map();
  /** Cuándo vence el margen del paso en WAITING más antiguo (null = ninguno). */
  let waitingDeadline = null;

  for (;;) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= cfg.timeoutMs) {
      return { timedOut: true, summary: lastSummary, polls };
    }
    const wait = Math.min(cfg.pollMs, Math.max(250, cfg.timeoutMs - elapsed));
    await sleep(wait);
    polls += 1;

    // 1) Sondeo barato del estado.
    let entry = null;
    let listOk = false;
    try {
      const all = await client.listTrajectories();
      entry = pickTrajectorySummary(all, cascadeId);
      listOk = true;
      consecutiveErrors = 0;
    } catch (err) {
      if (isQuotaError(err)) throw err;
      consecutiveErrors += 1;
      emit('task:poll-error', {
        taskId,
        cascadeId,
        intentos: consecutiveErrors,
        detalle: String(err && err.message ? err.message : err),
      });
      if (consecutiveErrors >= cfg.maxPollErrors) {
        throw new Error(
          `No se pudo consultar el estado del agente ${cfg.maxPollErrors} veces seguidas: ${String(err && err.message ? err.message : err)}`,
        );
      }
    }

    const runningNow = listOk ? (entry ? isRunningStatus(entry.status) : false) : null;
    if (runningNow === true) sawRunning = true;

    // Recién creado el cascade, el estado puede seguir en IDLE unos segundos:
    // no damos nada por terminado hasta ver RUNNING o pasar el margen inicial.
    const settled = sawRunning || Date.now() - startedAt >= cfg.settleMs;
    const looksFinished = listOk && runningNow === false && settled;
    const periodic = polls % cfg.trajectoryEveryPolls === 0;
    // Con un paso en WAITING la sonda barata no trae nada nuevo: la trayectoria
    // se vuelve a mirar sólo al vencer el margen (o en el sondeo periódico).
    const needSteps = waitingDeadline !== null
      ? Date.now() >= waitingDeadline || periodic
      : looksFinished || periodic;

    if (!needSteps) {
      emit('task:poll', {
        taskId,
        cascadeId,
        sondeo: polls,
        estado: entry ? entry.status : 'sin-entrada',
        pasos: entry ? entry.stepCount : null,
        transcurridoMs: Date.now() - startedAt,
      });
      continue;
    }

    // 2) Trayectoria completa (cara): sólo al cierre, cada N sondeos o al
    //    vencer el margen de un paso en WAITING.
    let raw = null;
    let summary = null;
    try {
      raw = await client.getTrajectory(cascadeId);
      summary = summarize(raw);
      consecutiveErrors = 0;
    } catch (err) {
      if (isQuotaError(err)) throw err;
      consecutiveErrors += 1;
      emit('task:poll-error', {
        taskId,
        cascadeId,
        intentos: consecutiveErrors,
        detalle: String(err && err.message ? err.message : err),
      });
      if (consecutiveErrors >= cfg.maxPollErrors) {
        throw new Error(
          `No se pudo leer la trayectoria del agente ${cfg.maxPollErrors} veces seguidas: ${String(err && err.message ? err.message : err)}`,
        );
      }
      continue;
    }

    lastSummary = summary;
    if (state) state.summary = summary;
    const quotaMsg = findQuotaMessage(summary && summary.errors);
    if (quotaMsg) {
      throw makeQuotaError(`Cuota de Antigravity agotada: ${quotaMsg}`);
    }

    emit('task:progress', {
      taskId,
      cascadeId,
      estado: summary.status,
      pasos: summary.stepCount,
      usage: normalizeUsage(summary.usage),
      transcurridoMs: Date.now() - startedAt,
    });

    // 3) ¿Algún paso esperando aprobación del usuario en la app? Se mide desde
    //    que entró en WAITING (hora de la propia trayectoria; si no viene o no
    //    cuadra, desde que lo vimos nosotros).
    const waiting = findWaitingSteps(raw);
    if (waiting.length) {
      const now = Date.now();
      let worst = null;
      for (const w of waiting) {
        if (!waitingSeen.has(w.key)) waitingSeen.set(w.key, now);
        const since = w.since !== null && w.since >= startedAt && w.since <= now ? w.since : waitingSeen.get(w.key);
        if (!worst || since < worst.since) worst = { ...w, since, waitedMs: now - since };
      }
      emit('task:waiting', {
        taskId,
        cascadeId,
        herramienta: worst.tool,
        objetivo: worst.target ? worst.target.value : null,
        esperaMs: worst.waitedMs,
      });
      if (worst.waitedMs >= cfg.waitingMaxMs) {
        return { timedOut: false, stuck: worst, summary, polls };
      }
      waitingDeadline = worst.since + cfg.waitingMaxMs;
      // Con un paso parado esperando al usuario la tarea no ha terminado,
      // diga lo que diga el estado de la cascada.
      continue;
    }
    waitingSeen.clear();
    waitingDeadline = null;

    // Sólo se da por terminada cuando las dos señales coinciden: el sondeo
    // barato dice que ya no corre Y la trayectoria completa se ve cerrada.
    // Si el sondeo barato está fallando, manda la trayectoria.
    const puedeCerrar = looksFinished || !listOk;
    if (summary.done && settled && puedeCerrar) {
      return { timedOut: false, summary, polls };
    }
  }
}

// ---------------------------------------------------------------------------
// Ejecución de una tarea
// ---------------------------------------------------------------------------

/**
 * Ejecuta una tarea de principio a fin contra un agente de Antigravity.
 *
 * Lanza (en vez de devolver) cuando el fallo hace inútil seguir con la cola:
 * cuota agotada o Antigravity caído. En esos casos la tarea queda 'deferred'.
 * Cualquier otro fallo deja la tarea en 'failed' y se devuelve el resumen.
 *
 * @param {any} task
 * @param {Object} deps
 * @param {any} deps.client   cliente de ls-client.js (inyectado para poder testear)
 * @param {any} deps.store    TaskStore
 * @param {any} [deps.budget] Budget
 * @param {(evento:string, datos:any)=>any} [deps.onEvent]
 * @param {number} [deps.pollMs]
 * @param {number} [deps.timeoutMs]
 * @param {number} [deps.trajectoryEveryPolls]
 * @param {number} [deps.settleMs]
 * @param {number} [deps.ensureTimeoutMs]
 * @param {number} [deps.maxPollErrors]
 * @param {number} [deps.waitingMaxMs]
 * @returns {Promise<TaskSummary>}
 */
export async function runTask(task, deps = {}) {
  const { client, store, budget, onEvent } = deps;
  const emit = makeEmitter(onEvent);

  if (!task || !task.id) throw new Error('runTask: falta la tarea o su id.');
  if (!client) throw new Error('runTask: falta el cliente de Antigravity.');
  if (!store || typeof store.update !== 'function') throw new Error('runTask: falta el TaskStore.');

  const cfg = {
    pollMs: numOr(deps.pollMs, RUNNER_DEFAULTS.pollMs),
    timeoutMs: numOr(deps.timeoutMs, RUNNER_DEFAULTS.timeoutMs),
    trajectoryEveryPolls: Math.max(1, numOr(deps.trajectoryEveryPolls, RUNNER_DEFAULTS.trajectoryEveryPolls)),
    settleMs: numOr(deps.settleMs, RUNNER_DEFAULTS.settleMs),
    ensureTimeoutMs: numOr(deps.ensureTimeoutMs, RUNNER_DEFAULTS.ensureTimeoutMs),
    maxPollErrors: Math.max(1, numOr(deps.maxPollErrors, RUNNER_DEFAULTS.maxPollErrors)),
    waitingMaxMs: numOr(deps.waitingMaxMs, RUNNER_DEFAULTS.waitingMaxMs),
    // quotaFloor es fracción (0..1), no milisegundos: si faltara aquí, la
    // comparación `x <= undefined` sería siempre false y la puerta de cuota
    // real no dispararía nunca.
    quotaFloor: numOr(deps.quotaFloor, RUNNER_DEFAULTS.quotaFloor),
    // defaultTier es texto: numOr no sirve.
    defaultTier: deps.defaultTier || RUNNER_DEFAULTS.defaultTier,
  };

  const summarize = resolveSummarize(client);
  const startedAt = Date.now();
  const attempts = numOr(task.attempts, 0) + 1;
  const title = String(task.title || task.id);

  // 1) Marcar la tarea en ejecución antes de nada.
  // `startedAt` (epoch) se queda para la aritmética de duración; a disco va en
  // ISO-8601, que es el formato que store.js documenta y usa para createdAt.
  await store.update(task.id, {
    status: 'running',
    startedAt: new Date(startedAt).toISOString(),
    attempts,
    error: null,
  });
  emit('task:start', { taskId: task.id, titulo: title, intento: attempts });

  let cascadeId = null;
  let dispatched = false;
  /**
   * El consumo de una tarea se apunta UNA sola vez. Sin esta bandera, si el
   * store.update() posterior a recordBudget() lanza (disco lleno, fichero
   * bloqueado), el catch recalcula el mismo `usage` y lo vuelve a registrar:
   * el presupuesto contaría el doble y se agotaría en falso.
   */
  let budgetRecorded = false;
  /** Compartido con el polling: guarda el último resumen aunque el sondeo lance. */
  const pollState = { summary: null };
  let lastSummary = null;

  try {
    const workspace = resolveWorkspace(task);

    // 2) Asegurar que Antigravity está vivo.
    if (typeof client.ensureRunning === 'function') {
      await client.ensureRunning({ timeoutMs: cfg.ensureTimeoutMs });
    }

    // Modelo. Orden de preferencia:
    //   1) el que pida la tarea (id exacto, etiqueta o alias: "opus", "flash"…)
    //   2) el nivel pedido (task.tier: cheap | balanced | strong), eligiendo
    //      dentro del nivel el que MÁS cuota libre tenga
    // Por defecto se tira a 'cheap' (Gemini Flash) a propósito: es el depósito
    // que está ocioso, y así la cuota cara de Claude queda para lo difícil.
    // NUNCA se usa el modelo seleccionado en la app (detectModel): hoy es
    // Claude, y una tarea que lo heredó en silencio agotó esa cuota.
    const tier = task.tier || cfg.defaultTier;
    let model = null;
    let modelLabel = null;
    try {
      const chosen = task.model
        ? await resolveModel(task.model)
        : await pickModel({ tier, minFraction: cfg.quotaFloor });
      model = chosen.model;
      modelLabel = chosen.label;

      // Puerta de cuota REAL: si el modelo concreto está por debajo del suelo,
      // no se lanza. Se distingue de la falta de presupuesto propio porque
      // aquí manda el límite del plan, que no podemos negociar.
      if (chosen.remainingFraction <= cfg.quotaFloor) {
        const err = new Error(
          `Cuota agotada para "${chosen.label}": queda el ` +
            `${(chosen.remainingFraction * 100).toFixed(1)} % (suelo ${(cfg.quotaFloor * 100).toFixed(0)} %).` +
            (chosen.resetTime ? ` Se repone a las ${chosen.resetTime}.` : ''),
        );
        err.name = 'AgyQuotaError';
        throw err;
      }
    } catch (err) {
      // Familias de fallo:
      //   · AgyQuotaError      -> el catálogo dice que NO hay cuota. Propagar:
      //                           degradarse aquí sería saltarse el control justo
      //                           cuando más importa.
      //   · AgyModelNotFound   -> el usuario pidió un modelo que no existe.
      //                           Propagar: sustituirlo en silencio da resultados
      //                           con un modelo que nadie eligió.
      //   · AgyNotRunningError -> la app está caída: propagar para diferir.
      //   · resto              -> no se pudo LEER el catálogo. Sólo vale un id
      //                           exacto que haya puesto la tarea; sin él no se
      //                           manda nada (el de la app sería Claude).
      if (err && (err.name === 'AgyQuotaError' || err.name === 'AgyModelNotFound')) throw err;
      if (isNotRunningError(err)) throw err;
      const detalle = String(err && err.message ? err.message : err);
      if (!(task.model && MODEL_ID_RE.test(String(task.model)))) {
        throw new Error(
          `No se pudo leer el catálogo de modelos de Antigravity para elegir uno ` +
            `${task.model ? `que encaje con "${task.model}"` : `del carril "${tier}"`}: ${detalle}. ` +
            'La tarea no se manda con el modelo seleccionado en la app (Claude, cuota cara); ' +
            'reinténtala cuando el catálogo responda o fija en la tarea un id exacto (MODEL_…).',
        );
      }
      emit('warn', {
        mensaje: `No se pudo leer el catálogo de modelos; se usa tal cual el id fijado en la tarea (${task.model}).`,
        detalle,
      });
      model = String(task.model);
    }
    if (!model) {
      // Red de seguridad: sendMessage sin modelo heredaría el de la app.
      throw new Error('No se eligió modelo para la tarea; no se manda nada sin modelo explícito.');
    }
    if (model !== task.model || (modelLabel && modelLabel !== task.modelLabel)) {
      await store.update(task.id, { model, ...(modelLabel ? { modelLabel } : {}) });
    }

    // 3) Crear el agente y guardar su id de inmediato (para poder cancelar/reanudar).
    cascadeId = await client.startCascade({ workspaceUri: toWorkspaceUri(workspace) });
    if (!cascadeId) throw new Error('Antigravity no devolvió cascadeId al crear el agente.');
    await store.update(task.id, { cascadeId });
    emit('task:cascade', { taskId: task.id, cascadeId, workspace, model });

    // 4) Mandar el trabajo sin bloquear: el seguimiento lo hace el polling.
    // dispatched se marca ANTES del await: en cuanto el prompt sale, el gasto
    // es posible, y hay que contabilizarlo y limpiar el cascade aunque la
    // respuesta del RPC no llegue.
    dispatched = true;
    await client.sendMessage({
      cascadeId,
      text: buildPrompt({ ...task, workspace }),
      model,
      maxInvocations: task.maxInvocations,
      blocking: false,
    });
    // Ya marcado antes del envío (ver arriba): si sendMessage entrega el
    // mensaje pero la respuesta se pierde (timeout, ECONNRESET, app
    // reiniciando), el agente está trabajando y quemando cuota igualmente.
    emit('task:dispatched', { taskId: task.id, cascadeId, model, maxInvocations: task.maxInvocations });

    // 5) Polling hasta terminar o agotar el tiempo.
    const outcome = await pollUntilDone({
      client,
      cascadeId,
      cfg,
      emit,
      taskId: task.id,
      summarize,
      state: pollState,
    });
    lastSummary = outcome.summary || pollState.summary;

    const summary = lastSummary || emptySummary();
    let usage = normalizeUsage(summary.usage);
    if (dispatched && usage.total === 0) usage = fallbackUsage(task, budget, emit, task.id);

    if (outcome.timedOut || outcome.stuck) {
      // Cancelar de verdad: el agente sigue vivo al otro lado (o parado
      // esperando una aprobación que nadie va a dar).
      let cancelNote = '';
      try {
        if (typeof client.cancel === 'function') await client.cancel(cascadeId);
        emit('task:cancelled', {
          taskId: task.id,
          cascadeId,
          motivo: outcome.stuck ? 'paso esperando aprobación en la app' : 'timeout',
        });
      } catch (err) {
        cancelNote = outcome.stuck
          ? ` (falló: ${String(err && err.message ? err.message : err)})`
          : ` (además falló la cancelación: ${String(err && err.message ? err.message : err)})`;
      }
      const error = outcome.stuck
        ? waitingErrorMessage(outcome.stuck, workspace, cancelNote)
        : `Timeout: el agente superó ${formatDuration(cfg.timeoutMs)} y fue cancelado${cancelNote}.`;

      // 6) El consumo se apunta pase lo que pase: los tokens ya se gastaron.
      if (!budgetRecorded) { await recordBudget(budget, task.id, usage, emit); budgetRecorded = true; }
      await store.update(task.id, {
        status: 'failed',
        result: summary.output || null,
        usage,
        finishedAt: new Date().toISOString(),
        error,
      });
      emit('task:failed', { taskId: task.id, titulo: title, error, usage });
      return {
        taskId: task.id,
        title,
        status: 'failed',
        ok: false,
        cascadeId,
        output: summary.output || '',
        usage,
        errors: Array.isArray(summary.errors) ? summary.errors : [],
        error,
        durationMs: Date.now() - startedAt,
        attempts,
        timedOut: Boolean(outcome.timedOut),
        waitingApproval: Boolean(outcome.stuck),
      };
    }

    // Cierre normal.
    const output = String(summary.output || '');
    const errors = Array.isArray(summary.errors) ? summary.errors.map(String) : [];
    const hasOutput = output.trim().length > 0;
    const failed = !hasOutput;
    let error = null;
    if (failed) {
      error = errors.length
        ? errors.join(' | ')
        : 'El agente terminó sin producir ningún texto de salida.';
    } else if (errors.length) {
      // Hubo tropiezos pero el agente entregó: se guardan como aviso, no como fallo.
      error = `Avisos del agente: ${errors.join(' | ')}`;
    }

    if (!budgetRecorded) { await recordBudget(budget, task.id, usage, emit); budgetRecorded = true; }
    await store.update(task.id, {
      status: failed ? 'failed' : 'done',
      result: output || null,
      usage,
      finishedAt: new Date().toISOString(),
      error,
    });
    emit(failed ? 'task:failed' : 'task:done', {
      taskId: task.id,
      titulo: title,
      usage,
      pasos: summary.stepCount,
      error,
    });

    return {
      taskId: task.id,
      title,
      status: failed ? 'failed' : 'done',
      ok: !failed,
      cascadeId,
      output,
      usage,
      errors,
      error,
      durationMs: Date.now() - startedAt,
      attempts,
      timedOut: false,
    };
  } catch (err) {
    const quota = isQuotaError(err);
    const notRunning = isNotRunningError(err);
    const mensaje = String(err && err.message ? err.message : err);
    // Aunque el sondeo lanzara, el último resumen leído trae el consumo real.
    const parcial = lastSummary || pollState.summary;

    let usage = normalizeUsage(parcial && parcial.usage);
    if (dispatched && usage.total === 0) usage = fallbackUsage(task, budget, emit, task.id);

    // El consumo se apunta también cuando la cosa acaba mal.
    if (!budgetRecorded) { await recordBudget(budget, task.id, usage, emit); budgetRecorded = true; }

    const status = quota || notRunning ? 'deferred' : 'failed';
    const error = quota
      ? `Cuota de Antigravity agotada: ${mensaje}`
      : notRunning
        ? `Antigravity no está disponible: ${mensaje}`
        : mensaje;

    try {
      await store.update(task.id, {
        status,
        result: (parcial && parcial.output) || null,
        usage,
        finishedAt: new Date().toISOString(),
        error,
      });
    } catch (updateErr) {
      emit('warn', {
        mensaje: 'No se pudo actualizar la tarea tras el fallo.',
        taskId: task.id,
        detalle: String(updateErr && updateErr.message ? updateErr.message : updateErr),
      });
    }

    emit(status === 'deferred' ? 'task:deferred' : 'task:failed', {
      taskId: task.id,
      titulo: title,
      error,
      usage,
    });

    // Cuota agotada o app caída: seguir lanzando tareas no tiene sentido.
    if (quota || notRunning) throw err;

    return {
      taskId: task.id,
      title,
      status: 'failed',
      ok: false,
      cascadeId,
      output: (parcial && parcial.output) || '',
      usage,
      errors: (parcial && Array.isArray(parcial.errors) ? parcial.errors : []).map(String),
      error,
      durationMs: Date.now() - startedAt,
      attempts,
      timedOut: false,
    };
  }
}

/**
 * Cuando se despachó trabajo pero no se pudo medir el consumo, se apunta una
 * estimación conservadora: es mejor pasarse contando que quedarse sin cuota a
 * mitad de la siguiente tarea.
 * @returns {Usage}
 */
function fallbackUsage(task, budget, emit, taskId) {
  let estimate = 0;
  if (budget && typeof budget.estimate === 'function') {
    try {
      estimate = numOr(budget.estimate(task), 0);
    } catch {
      estimate = 0;
    }
  }
  if (estimate <= 0) return zeroUsage();
  emit('warn', {
    mensaje: 'No se pudo medir el consumo real; se apunta la estimación para no descuadrar el presupuesto.',
    taskId,
    estimacion: estimate,
  });
  return { inputTokens: estimate, outputTokens: 0, cacheReadTokens: 0, total: estimate };
}

// ---------------------------------------------------------------------------
// Bucle de cola
// ---------------------------------------------------------------------------

/**
 * Vacía la cola: coge tareas ejecutables, las pasa por el presupuesto y las
 * despacha una a una.
 *
 * Contabilidad del informe: `ejecutadas` = `completadas` + `fallidas` (tareas
 * que llegaron a un desenlace propio). Las que no se lanzaron o se aparcaron
 * por cuota cuentan sólo en `diferidas`.
 *
 * @param {Object} opts
 * @param {any} opts.store
 * @param {any} [opts.budget]
 * @param {any} opts.client
 * @param {(evento:string, datos:any)=>any} [opts.onEvent]
 * @param {number} [opts.maxTasks]
 * @param {boolean} [opts.stopOnFailure]
 * @returns {Promise<Object>} informe en español
 */
/**
 * Recupera las tareas que quedaron huérfanas.
 *
 * EL PROBLEMA QUE RESUELVE: el agente de Antigravity NO vive dentro de este
 * proceso — corre en el language_server de la app. Si el servidor MCP muere a
 * mitad de una ejecución (se cierra la ventana de Claude Code, se reinicia el
 * equipo), el agente sigue trabajando y gastando cuota, pero aquí la tarea se
 * queda en 'running' para siempre: nadie recoge su salida, su consumo nunca se
 * apunta en el presupuesto, y todo lo que dependiera de ella queda bloqueado.
 *
 * Esta función mira cada tarea 'running' con cascadeId y la reconcilia contra
 * la realidad de Antigravity:
 *   · terminada  -> recoge salida y consumo, la cierra como done o failed
 *   · en marcha  -> la deja en paz y la reporta (el trabajo sigue vivo)
 *   · sin rastro -> la marca failed explicando que se perdió el hilo
 *
 * @param {{store:any, budget?:any, client:any, onEvent?:Function}} opts
 * @returns {Promise<{recuperadas:number, enMarcha:number, perdidas:number, detalle:any[]}>}
 */
export async function reconcileRunning({ store, budget, client, onEvent } = {}) {
  const emit = makeEmitter(onEvent);
  const resultado = { recuperadas: 0, enMarcha: 0, perdidas: 0, detalle: [] };
  if (!store || typeof store.list !== 'function') return resultado;

  const running = store.list({ status: 'running' });
  if (!running.length) return resultado;

  const summarize = resolveSummarize(client);

  /** Un solo sondeo barato para todas: la lista completa de conversaciones. */
  let todas = null;
  try {
    todas = await client.listTrajectories();
  } catch (err) {
    emit('warn', {
      mensaje: 'No se pudo consultar Antigravity para recuperar tareas huérfanas.',
      detalle: String(err && err.message ? err.message : err),
    });
    return resultado;
  }

  for (const task of running) {
    // Sin cascadeId no hay nada contra lo que reconciliar: se despachó a medias
    // o murió antes de crear el agente.
    if (!task.cascadeId) {
      await store.update(task.id, {
        status: 'failed',
        error:
          'Quedó en ejecución sin agente asociado (el servidor murió antes de crearlo). ' +
          'No llegó a gastar cuota: se puede reencolar sin miedo.',
        finishedAt: new Date().toISOString(),
      });
      resultado.perdidas += 1;
      resultado.detalle.push({ id: task.id, titulo: task.title, estado: 'perdida' });
      emit('recover:lost', { taskId: task.id, motivo: 'sin cascadeId' });
      continue;
    }

    const resumen = pickTrajectorySummary(todas, task.cascadeId);

    if (!resumen) {
      await store.update(task.id, {
        status: 'failed',
        error:
          `Se perdió el hilo con el agente ${task.cascadeId}: Antigravity ya no lo lista. ` +
          'Puede que la conversación se borrara. Revisa el workspace antes de reencolar: ' +
          'el agente pudo dejar ficheros a medias.',
        finishedAt: new Date().toISOString(),
      });
      resultado.perdidas += 1;
      resultado.detalle.push({ id: task.id, titulo: task.title, estado: 'perdida' });
      emit('recover:lost', { taskId: task.id, cascadeId: task.cascadeId });
      continue;
    }

    if (isRunningStatus(resumen.status)) {
      // Sigue trabajando de verdad. No se toca: matarlo tiraría trabajo hecho.
      resultado.enMarcha += 1;
      resultado.detalle.push({
        id: task.id,
        titulo: task.title,
        estado: 'sigue en marcha',
        cascadeId: task.cascadeId,
      });
      emit('recover:running', { taskId: task.id, cascadeId: task.cascadeId, estado: resumen.status });
      continue;
    }

    // Terminó mientras no mirábamos: se recupera salida y consumo.
    let final = null;
    try {
      final = summarize(await client.getTrajectory(task.cascadeId));
    } catch (err) {
      emit('warn', {
        mensaje: `No se pudo bajar la trayectoria de ${task.id} para recuperarla.`,
        detalle: String(err && err.message ? err.message : err),
      });
      continue;
    }

    const usage = normalizeUsage(final && final.usage);
    // El consumo se apunta SIEMPRE: esos tokens se gastaron de verdad, aunque
    // nosotros no estuviéramos delante para verlo.
    await recordBudget(budget, task.id, usage, emit);

    const errores = Array.isArray(final && final.errors) ? final.errors : [];
    const salida = final && typeof final.output === 'string' ? final.output : '';
    const ok = salida.trim().length > 0;

    await store.update(task.id, {
      status: ok ? 'done' : 'failed',
      result: salida || null,
      usage,
      error: ok
        ? null
        : errores[0] ||
          'Terminó sin producir texto mientras el orquestador estaba caído.',
      finishedAt: new Date().toISOString(),
    });

    resultado.recuperadas += 1;
    resultado.detalle.push({
      id: task.id,
      titulo: task.title,
      estado: ok ? 'recuperada (completada)' : 'recuperada (fallida)',
      tokens: usage.total,
    });
    emit('recover:done', { taskId: task.id, ok, usage });
  }

  return resultado;
}

export async function runQueue(opts = {}) {
  const {
    store,
    budget,
    client,
    onEvent,
    maxTasks = Infinity,
    stopOnFailure = false,
  } = opts;

  if (!store || typeof store.nextRunnable !== 'function') {
    throw new Error('runQueue: falta el TaskStore.');
  }
  if (!client) throw new Error('runQueue: falta el cliente de Antigravity.');

  const emit = makeEmitter(onEvent);
  const limite = Number.isFinite(maxTasks) ? Math.max(0, maxTasks) : Infinity;

  /** Opciones de runner que se pasan tal cual a runTask. */
  const runnerOpts = {
    pollMs: opts.pollMs,
    timeoutMs: opts.timeoutMs,
    trajectoryEveryPolls: opts.trajectoryEveryPolls,
    settleMs: opts.settleMs,
    ensureTimeoutMs: opts.ensureTimeoutMs,
    maxPollErrors: opts.maxPollErrors,
    waitingMaxMs: opts.waitingMaxMs,
  };

  const informe = {
    ejecutadas: 0,
    completadas: 0,
    fallidas: 0,
    diferidas: 0,
    tokensUsados: 0,
    detalle: [],
    resumen: '',
  };

  const vistas = new Map();
  let motivoParada = 'Cola vacía: no quedan tareas ejecutables.';
  let proximaVentana = null;

  emit('queue:start', { limite: limite === Infinity ? 'sin límite' : limite, stopOnFailure });

  /**
   * Marca como fallidas las tareas cuya dependencia murió. Se llama ANTES del
   * bucle además de dentro: con maxTasks=0 (o con la cola llena sólo de
   * bloqueadas) el while no llega a entrar ni una vez, y esas tareas se
   * quedarían 'pending' para siempre.
   */
  const resolverBloqueadas = async () => {
    if (typeof store.resolveBlocked !== 'function') return;
    try {
      const bloqueadas = (await store.resolveBlocked()) || [];
      for (const b of bloqueadas) {
        const motivo = b?.error || 'Dependencia fallida o inexistente.';
        informe.fallidas += 1;
        informe.detalle.push({
          id: b?.id ?? '?',
          titulo: b?.title || b?.id || '?',
          estado: 'fallida',
          motivo,
          tokens: 0,
        });
        emit('queue:blocked', { taskId: b?.id, motivo });
      }
    } catch (err) {
      emit('warn', {
        mensaje: 'No se pudieron resolver las tareas bloqueadas por dependencias.',
        detalle: String(err && err.message ? err.message : err),
      });
    }
  };

  // Antes que nada: cerrar lo que quedó abierto de una ejecución anterior que
  // murió a medias. Si no, esas tareas bloquean la cola para siempre y su
  // consumo nunca entra en el presupuesto.
  try {
    const rec = await reconcileRunning({ store, budget, client, onEvent });
    if (rec.recuperadas || rec.perdidas || rec.enMarcha) {
      informe.recuperadas = rec.recuperadas;
      informe.perdidas = rec.perdidas;
      informe.enMarcha = rec.enMarcha;
      informe.detalle.push(...rec.detalle.map((d) => ({ ...d, motivo: 'recuperada de una ejecución anterior' })));
      emit('queue:reconciled', rec);
    }
  } catch (err) {
    emit('warn', {
      mensaje: 'Falló la recuperación de tareas huérfanas; se sigue igualmente.',
      detalle: String(err && err.message ? err.message : err),
    });
  }

  await resolverBloqueadas();

  while (informe.ejecutadas < limite) {
    // Una tarea que acaba de fallar puede bloquear a otras: hay que reevaluar
    // en cada vuelta, no sólo al entrar.
    await resolverBloqueadas();

    const task = await store.nextRunnable();
    if (!task) break;

    // Red de seguridad: si una tarea vuelve a salir sin haber cambiado de
    // estado, se aparta para no entrar en bucle infinito.
    const veces = (vistas.get(task.id) || 0) + 1;
    vistas.set(task.id, veces);
    if (veces > 2) {
      const motivo = 'La tarea no cambió de estado tras ejecutarse; se aparta para no bloquear la cola.';
      await store.update(task.id, { status: 'deferred', error: motivo });
      informe.diferidas += 1;
      informe.detalle.push({
        id: task.id,
        titulo: task.title || task.id,
        estado: 'diferida',
        motivo,
        tokens: 0,
      });
      emit('queue:deferred', { taskId: task.id, motivo });
      // Cortar, no seguir: `informe.ejecutadas` es lo único que acota el while,
      // y una tarea que reaparece sin cambiar de estado no lo incrementa. Con
      // `continue` se giraría en vacío indefinidamente.
      motivoParada = motivo;
      break;
    }

    // ¿Cabe en el presupuesto?
    const ahora = Date.now();
    let decision = { ok: true };
    if (budget && typeof budget.canDispatch === 'function') {
      try {
        decision = budget.canDispatch(task, ahora) || { ok: false, reason: 'El presupuesto no devolvió decisión.' };
      } catch (err) {
        decision = {
          ok: false,
          reason: `Fallo al consultar el presupuesto: ${String(err && err.message ? err.message : err)}`,
        };
      }
    }

    if (!decision.ok) {
      const motivo = decision.reason || 'Sin presupuesto disponible en la ventana actual.';
      await store.update(task.id, { status: 'deferred', error: motivo });
      informe.diferidas += 1;
      informe.detalle.push({
        id: task.id,
        titulo: task.title || task.id,
        estado: 'diferida',
        motivo,
        tokens: 0,
        estimacion: decision.estimate ?? null,
        disponible: decision.remaining ?? null,
      });
      emit('queue:deferred', {
        taskId: task.id,
        motivo,
        estimacion: decision.estimate ?? null,
        disponible: decision.remaining ?? null,
        reintentarEnMs: decision.retryAfterMs ?? null,
      });
      proximaVentana = calcNextWindow(proximaVentana, decision, budget, ahora);
      // Se sigue con la siguiente: puede que sea más pequeña y sí quepa.
      continue;
    }

    // Despacho real.
    try {
      const resultado = await runTask(task, { client, store, budget, onEvent, ...runnerOpts });
      informe.ejecutadas += 1;
      informe.tokensUsados += numOr(resultado.usage && resultado.usage.total, 0);
      const completada = resultado.status === 'done';
      if (completada) informe.completadas += 1;
      else informe.fallidas += 1;
      informe.detalle.push({
        id: task.id,
        titulo: resultado.title,
        estado: completada ? 'completada' : 'fallida',
        motivo: resultado.error || null,
        tokens: numOr(resultado.usage && resultado.usage.total, 0),
        duracionMs: resultado.durationMs,
        salida: resumirSalida(resultado.output),
      });
      if (!completada && stopOnFailure) {
        motivoParada = `Se detuvo la cola tras fallar "${resultado.title}" (stopOnFailure).`;
        emit('queue:stopped', { motivo: motivoParada, taskId: task.id });
        break;
      }
    } catch (err) {
      const quota = isQuotaError(err);
      const notRunning = isNotRunningError(err);
      const mensaje = String(err && err.message ? err.message : err);
      const guardada = (typeof store.get === 'function' ? await store.get(task.id) : null) || {};
      const tokens = numOr(guardada.usage && guardada.usage.total, 0);
      informe.tokensUsados += tokens;

      if (quota || notRunning) {
        // runTask ya la dejó en 'deferred', pero nos aseguramos.
        if (guardada.status !== 'deferred') {
          await store.update(task.id, { status: 'deferred', error: mensaje });
        }
        informe.diferidas += 1;
        informe.detalle.push({
          id: task.id,
          titulo: task.title || task.id,
          estado: 'diferida',
          motivo: mensaje,
          tokens,
        });
        motivoParada = quota
          ? 'Cuota de Antigravity agotada: se detuvo la cola y el resto queda diferido.'
          : 'Antigravity no está disponible: se detuvo la cola y el resto queda diferido.';
        emit(quota ? 'queue:quota' : 'queue:unavailable', { motivo: motivoParada, taskId: task.id, detalle: mensaje });
        break;
      }

      // Fallo inesperado fuera de runTask: se cuenta como ejecución fallida.
      if (guardada.status === 'running' || !guardada.status) {
        await store.update(task.id, { status: 'failed', error: mensaje, finishedAt: new Date().toISOString() });
      }
      informe.ejecutadas += 1;
      informe.fallidas += 1;
      informe.detalle.push({
        id: task.id,
        titulo: task.title || task.id,
        estado: 'fallida',
        motivo: mensaje,
        tokens,
      });
      emit('queue:error', { taskId: task.id, detalle: mensaje });
      if (stopOnFailure) {
        motivoParada = `Se detuvo la cola tras un error en "${task.title || task.id}" (stopOnFailure).`;
        break;
      }
    }
  }

  if (informe.ejecutadas >= limite && limite !== Infinity) {
    motivoParada = `Se alcanzó el máximo de ${limite} tarea(s) por tanda.`;
  }

  if (proximaVentana) informe.siguienteVentana = proximaVentana;
  informe.motivoParada = motivoParada;
  informe.resumen =
    `${informe.ejecutadas} ejecutada(s): ${informe.completadas} completada(s), ` +
    `${informe.fallidas} fallida(s), ${informe.diferidas} diferida(s). ` +
    `${informe.tokensUsados.toLocaleString('es-ES')} tokens gastados. ${motivoParada}`;

  emit('queue:end', informe);
  return informe;
}

/** Calcula cuándo tiene sentido reintentar las tareas diferidas por presupuesto. */
function calcNextWindow(actual, decision, budget, ahora) {
  let candidato = null;
  // Ojo con null: Number(null) es 0 y Number.isFinite(0) es true, así que un
  // veredicto con retryAfterMs === null —que por contrato significa "esperar no
  // sirve para esta tarea"— se convertiría en "reintenta ahora mismo".
  const ra = decision ? decision.retryAfterMs : undefined;
  if (ra === null) {
    return actual;
  }
  if (typeof ra === 'number' && Number.isFinite(ra)) {
    candidato = ahora + ra;
  } else if (budget && typeof budget.windowResetAt === 'function') {
    try {
      const t = Number(budget.windowResetAt(ahora));
      if (Number.isFinite(t)) candidato = t;
    } catch {
      candidato = null;
    }
  }
  if (candidato == null) return actual;
  if (actual == null) return candidato;
  return Math.min(actual, candidato);
}

/** Recorta la salida del agente para el informe (el texto completo vive en la tarea). */
function resumirSalida(output) {
  const texto = String(output || '').trim();
  if (!texto) return '';
  if (texto.length <= 400) return texto;
  return `${texto.slice(0, 400)}…`;
}

/**
 * Devuelve a la cola todas las tareas diferidas (deferred -> pending).
 * Se limpian los restos de la ejecución anterior para que arranquen limpias.
 * @param {any} store
 * @returns {Promise<{reencoladas:number, ids:string[]}>}
 */
export async function requeueDeferred(store) {
  if (!store || typeof store.list !== 'function') {
    throw new Error('requeueDeferred: falta el TaskStore.');
  }
  const diferidas = (await store.list({ status: 'deferred' })) || [];
  const ids = [];
  for (const task of diferidas) {
    if (!task || !task.id) continue;
    await store.update(task.id, {
      status: 'pending',
      error: null,
      cascadeId: null,
      startedAt: null,
      finishedAt: null,
    });
    ids.push(task.id);
  }
  return { reencoladas: ids.length, ids };
}
