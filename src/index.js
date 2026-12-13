#!/usr/bin/env node
/**
 * Servidor MCP "antigravity-orchestrator".
 *
 * Claude Code hace de ORQUESTADOR y despacha tareas a agentes de Google
 * Antigravity (workers) que corren en este Mac, aprovechando la cuota de la
 * suscripción Antigravity Pro.
 *
 * Este fichero es SOLO la capa MCP: registra las herramientas, valida la
 * entrada, delega en los módulos de dominio (cliente, presupuesto, cola,
 * runner) y formatea la salida en texto legible en español.
 *
 * IMPORTANTE: el transporte es stdio, así que NUNCA se escribe en stdout.
 * Todo log va por console.error.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { Budget } from './budget.js';
import { TaskStore } from './store.js';
import * as client from './ls-client.js';
import * as runnerModule from './runner.js';

// ---------------------------------------------------------------------------
// Rutas y configuración por defecto
// ---------------------------------------------------------------------------

const SERVER_NAME = 'antigravity-orchestrator';
const SERVER_VERSION = '0.1.0';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(ROOT, 'state');
const TASKS_PATH = path.join(STATE_DIR, 'tasks.json');
const BUDGET_PATH = path.join(STATE_DIR, 'budget.json');

/**
 * Lee un número de una variable de entorno, o devuelve el valor por defecto.
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function numFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Config inicial del presupuesto. Antigravity no expone la cuota restante del
 * plan por RPC local (ver docs/ANTIGRAVITY_API.md §5), así que la contabilidad
 * es nuestra: ventana deslizante + reserva intocable.
 * @type {{windowHours:number, budgetTokens:number, reservePct:number, perTaskCapTokens:number, minEstimateTokens:number}}
 */
const DEFAULT_BUDGET_CONFIG = {
  windowHours: numFromEnv('AGY_WINDOW_HOURS', 5),
  budgetTokens: numFromEnv('AGY_BUDGET_TOKENS', 2_000_000),
  reservePct: numFromEnv('AGY_RESERVE_PCT', 0.15),
  perTaskCapTokens: numFromEnv('AGY_PER_TASK_CAP_TOKENS', 500_000),
  // 40k, alineado con DEFAULT_CONFIG de budget.js: el system prompt de
  // Antigravity pesa ~28k y una tarea trivial medida costó ~33k. Estimar por
  // debajo hace que el control de admisión deje pasar tareas que no caben.
  minEstimateTokens: numFromEnv('AGY_MIN_ESTIMATE_TOKENS', 40_000),
};

// ---------------------------------------------------------------------------
// Contexto compartido (cola + presupuesto), inicializado una sola vez
// ---------------------------------------------------------------------------

/** @type {Promise<{store: TaskStore, budget: Budget}>|null} */
let contextPromise = null;

/**
 * Crea (si hace falta) el directorio de estado y carga cola y presupuesto.
 * @returns {Promise<{store: TaskStore, budget: Budget}>}
 */
function getContext() {
  if (!contextPromise) {
    contextPromise = (async () => {
      await fs.mkdir(STATE_DIR, { recursive: true });
      const store = new TaskStore({ path: TASKS_PATH });
      await store.load();
      const budget = new Budget({ statePath: BUDGET_PATH, config: DEFAULT_BUDGET_CONFIG });
      await budget.load();
      return { store, budget };
    })().catch((err) => {
      // Si falla la carga no dejamos la promesa cacheada en estado roto:
      // el siguiente intento vuelve a probar.
      contextPromise = null;
      throw err;
    });
  }
  return contextPromise;
}

// ---------------------------------------------------------------------------
// Utilidades de formato (todo pensado para leerse en un terminal)
// ---------------------------------------------------------------------------

/**
 * Formatea tokens de forma compacta: 1.24M / 33.3k / 812.
 * @param {number|string|undefined|null} value
 * @returns {string}
 */
function fmtTokens(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/**
 * Formatea un entero con separadores de miles.
 * @param {number|string|undefined|null} value
 * @returns {string}
 */
function fmtInt(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('es-ES');
}

/**
 * Formatea un porcentaje 0..1.
 * @param {number} value
 * @returns {string}
 */
function fmtPct(value) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0%';
  return `${(n * 100).toFixed(1)}%`;
}

/**
 * Fecha y hora local legible.
 * @param {number|string|Date|undefined|null} ts
 * @returns {string}
 */
function fmtWhen(ts) {
  if (ts == null || ts === '') return '—';
  const d = ts instanceof Date ? ts : new Date(typeof ts === 'string' ? ts : Number(ts));
  if (Number.isNaN(d.getTime())) return String(ts);
  try {
    return d.toLocaleString('es-DO', { dateStyle: 'short', timeStyle: 'medium' });
  } catch {
    return d.toISOString();
  }
}

/**
 * Duración humana a partir de milisegundos.
 * @param {number|undefined|null} ms
 * @returns {string}
 */
function fmtDuration(ms) {
  const n = Number(ms ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 s';
  const s = Math.round(n / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m} min ${rs} s` : `${m} min`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h} h ${rm} min` : `${h} h`;
}

/**
 * Recorta un texto a un máximo, con elipsis.
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
function truncate(text, max) {
  const s = text == null ? '' : String(text);
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Línea "etiqueta ...... valor".
 * @param {Array<[string, unknown]>} rows
 * @param {number} [width]
 * @returns {string}
 */
function kv(rows, width = 26) {
  return rows
    .map(([label, value]) => `  ${String(label).padEnd(width, '.')} ${value == null ? '—' : String(value)}`)
    .join('\n');
}

/**
 * Tabla simple con guiones.
 * @param {string[]} headers
 * @param {Array<Array<unknown>>} rows
 * @returns {string}
 */
function table(headers, rows) {
  const norm = (v) => (v == null ? '' : String(v));
  const body = rows.map((r) => headers.map((_, i) => norm(r[i])));
  const widths = headers.map((h, i) => Math.max(norm(h).length, ...body.map((r) => r[i].length), 1));
  const renderRow = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  return [renderRow(headers.map(norm)), sep, ...body.map(renderRow)].join('\n');
}

/**
 * Título de sección subrayado.
 * @param {string} text
 * @returns {string}
 */
function heading(text) {
  return `${text}\n${'='.repeat(text.length)}`;
}

// ---------------------------------------------------------------------------
// Utilidades de errores
// ---------------------------------------------------------------------------

/**
 * ¿Es el error de "Antigravity no está corriendo"?
 * @param {unknown} err
 * @returns {boolean}
 */
function isNotRunningError(err) {
  if (!err) return false;
  const Ctor = /** @type {any} */ (client).AgyNotRunningError;
  if (typeof Ctor === 'function' && err instanceof Ctor) return true;
  return /** @type {any} */ (err).name === 'AgyNotRunningError';
}

/**
 * ¿Es el error de cuota agotada?
 * @param {unknown} err
 * @returns {boolean}
 */
function isQuotaError(err) {
  if (!err) return false;
  const Ctor = /** @type {any} */ (client).AgyQuotaError;
  if (typeof Ctor === 'function' && err instanceof Ctor) return true;
  const e = /** @type {any} */ (err);
  if (e.name === 'AgyQuotaError') return true;
  const msg = String(e.message ?? '');
  return /MODEL_QUOTA_LIMIT_EXCEEDED|RESOURCE_EXHAUSTED/i.test(msg);
}

/**
 * Convierte cualquier error en un texto útil para el usuario.
 * @param {unknown} err
 * @returns {string}
 */
function describeError(err) {
  const e = /** @type {any} */ (err ?? {});
  const msg = e.message ? String(e.message) : String(err);
  if (isNotRunningError(err)) {
    return [
      'Antigravity no está corriendo (no se encontró el proceso language_server).',
      '',
      'Qué hacer:',
      '  1. Abre la app: open -a "Antigravity"',
      '  2. Espera a que cargue del todo (el language_server tarda unos segundos).',
      '  3. Vuelve a lanzar agy_estado para confirmar.',
      '',
      `Detalle: ${msg}`,
    ].join('\n');
  }
  if (isQuotaError(err)) {
    return [
      'Antigravity ha rechazado la petición por CUOTA AGOTADA (MODEL_QUOTA_LIMIT_EXCEEDED / RESOURCE_EXHAUSTED).',
      '',
      'Qué hacer:',
      '  - Espera a que se libere la ventana de cuota (agy_estado indica cuándo).',
      '  - Luego usa agy_reencolar para devolver a pendientes las tareas diferidas.',
      '',
      `Detalle: ${msg}`,
    ].join('\n');
  }
  if (/ECONNREFUSED|ECONNRESET|fetch failed|socket hang up/i.test(msg)) {
    return [
      'No se pudo hablar con el language_server de Antigravity (conexión rechazada o caída).',
      'Suele significar que la app se cerró o que cambió de puerto (los puertos son aleatorios por arranque).',
      'Prueba agy_estado: fuerza un re-descubrimiento del puerto y del token CSRF.',
      '',
      `Detalle: ${msg}`,
    ].join('\n');
  }
  if (/Cannot find module|ERR_MODULE_NOT_FOUND/i.test(msg)) {
    return [
      'Falta un módulo del servidor o una dependencia sin instalar.',
      'Ejecuta  npm install  dentro de la carpeta antigravity-orchestrator.',
      '',
      `Detalle: ${msg}`,
    ].join('\n');
  }
  const name = e.name && e.name !== 'Error' ? `${e.name}: ` : '';
  return `${name}${msg}`;
}

/**
 * Resultado MCP de texto.
 * @param {string} text
 * @param {boolean} [isError]
 * @returns {{content: Array<{type:'text', text:string}>, isError?: boolean}}
 */
function textResult(text, isError = false) {
  /** @type {any} */
  const result = { content: [{ type: 'text', text }] };
  if (isError) result.isError = true;
  return result;
}

/**
 * Envuelve un handler para que NUNCA lance: los errores salen como texto.
 * @param {string} toolName
 * @param {(args: any) => Promise<any>} fn
 * @returns {(args: any) => Promise<any>}
 */
function wrap(toolName, fn) {
  return async (args) => {
    try {
      return await fn(args ?? {});
    } catch (err) {
      console.error(`[${SERVER_NAME}] error en ${toolName}:`, err);
      return textResult(`Fallo en ${toolName}\n\n${describeError(err)}`, true);
    }
  };
}

// ---------------------------------------------------------------------------
// Helpers de dominio
// ---------------------------------------------------------------------------

/**
 * Normaliza un workspace: acepta ruta absoluta, relativa, con ~ o URI file://.
 * @param {string} raw
 * @returns {string}
 */
function normalizeWorkspace(raw) {
  const s = String(raw ?? '').trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return s; // ya es una URI
  const expanded = s.startsWith('~') ? path.join(os.homedir(), s.slice(1)) : s;
  return path.resolve(expanded);
}

/**
 * Comprueba que el workspace existe (para avisar, no para bloquear).
 * @param {string} workspace
 * @returns {Promise<string|null>} aviso o null
 */
async function workspaceWarning(workspace) {
  let dir = workspace;
  if (dir.startsWith('file://')) {
    try {
      dir = fileURLToPath(dir);
    } catch {
      return null;
    }
  }
  try {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) return `el workspace "${dir}" existe pero no es un directorio`;
    return null;
  } catch {
    return `el workspace "${dir}" no existe en el disco`;
  }
}

/**
 * Instantánea del presupuesto lista para imprimir.
 * @param {Budget} budget
 * @returns {string}
 */
function budgetBlock(budget) {
  const now = Date.now();
  // Budget.snapshot() ya trae todo calculado; si no existiera, lo componemos.
  /** @type {any} */
  const snap =
    typeof budget.snapshot === 'function'
      ? budget.snapshot(now)
      : {
          config: budget.config,
          used: budget.usedInWindow(now),
          usable: null,
          remaining: budget.remaining(now),
          windowResetAt: budget.windowResetAt(now),
          movingAverage: null,
        };

  const cfg = snap.config ?? {};
  const used = snap.used ?? {};
  const total = Number(used.total ?? 0);
  const budgetTokens = Number(cfg.budgetTokens ?? 0);
  const reservePct = Number(cfg.reservePct ?? 0);
  const usable = Number(snap.usable ?? Math.floor(budgetTokens * (1 - reservePct)));
  const reserve = budgetTokens - usable;
  const pct = usable > 0 ? total / usable : 0;
  const barWidth = 24;
  const filled = Math.max(0, Math.min(barWidth, Math.round(pct * barWidth)));
  const bar = `[${'#'.repeat(filled)}${'.'.repeat(barWidth - filled)}]`;
  const entryCount = usedEntryCount(used);

  const rows = [
    ['Ventana', `${cfg.windowHours} h (deslizante)`],
    ['Presupuesto', `${fmtTokens(budgetTokens)} tokens (${fmtInt(budgetTokens)})`],
    ['Gastable (sin reserva)', `${fmtTokens(usable)} tokens`],
    ['Usado en ventana', `${fmtTokens(total)} (${fmtPct(pct)}) ${bar}`],
    ['  desglose', `entrada ${fmtTokens(used.input)} · salida ${fmtTokens(used.output)} · caché ${fmtTokens(used.cacheRead)}`],
    ['  tareas contadas', fmtInt(entryCount)],
    ['Reserva intocable', `${fmtTokens(reserve)} (${fmtPct(reservePct)})`],
    ['Disponible ahora', `${fmtTokens(snap.remaining)} tokens`],
    ['Tope por tarea', `${fmtTokens(cfg.perTaskCapTokens)} tokens`],
    ['Estimación mínima', `${fmtTokens(cfg.minEstimateTokens)} tokens`],
  ];
  if (snap.movingAverage) rows.push(['Media móvil por tarea', `${fmtTokens(snap.movingAverage)} tokens`]);
  if (snap.windowResetAt) {
    const delta = Number(snap.windowResetAt) - now;
    rows.push([
      'Se libera cuota',
      delta > 0 ? `${fmtWhen(snap.windowResetAt)} (en ${fmtDuration(delta)})` : 'ya (la ventana ha pasado)',
    ]);
  } else if (entryCount === 0) {
    rows.push(['Se libera cuota', 'n/a (ventana sin consumo)']);
  }
  return kv(rows);
}

/**
 * Cuenta las tareas contabilizadas en la ventana (usedInWindow devuelve
 * `count` y `entries` como lista).
 * @param {any} used
 * @returns {number}
 */
function usedEntryCount(used) {
  if (!used) return 0;
  if (Number.isFinite(Number(used.count))) return Number(used.count);
  if (Array.isArray(used.entries)) return used.entries.length;
  return Number(used.entries ?? 0);
}

/**
 * Stats de la cola en una línea.
 * @param {ReturnType<TaskStore['stats']>} stats
 * @returns {string}
 */
function statsLine(stats) {
  const s = stats ?? {};
  return [
    `pendientes ${fmtInt(s.pending)}`,
    `en curso ${fmtInt(s.running)}`,
    `hechas ${fmtInt(s.done)}`,
    `fallidas ${fmtInt(s.failed)}`,
    `diferidas ${fmtInt(s.deferred)}`,
    `canceladas ${fmtInt(s.cancelled)}`,
  ].join(' · ');
}

/**
 * Total de tokens de un objeto usage (tolerante a formas distintas).
 * @param {any} usage
 * @returns {number}
 */
function usageTotal(usage) {
  if (!usage) return 0;
  if (typeof usage === 'number') return usage;
  const t = Number(usage.total ?? 0);
  if (Number.isFinite(t) && t > 0) return t;
  return Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0);
}

/**
 * Intenta obtener el estado en vivo de la cascade de una tarea.
 * @param {any} task
 * @returns {Promise<any|null>}
 */
async function liveTaskInfo(task) {
  if (!task?.cascadeId) return null;
  try {
    const raw = await client.getTrajectory(task.cascadeId);
    return client.summarizeTrajectory(raw);
  } catch (err) {
    return { error: describeError(err) };
  }
}

/**
 * Resuelve la función del runner sin depender de un único nombre exportado.
 * (El runner es otro módulo del proyecto; aceptamos varias firmas razonables.)
 * @returns {(opts: any) => Promise<any>}
 */
function resolveRunner() {
  const mod = /** @type {any} */ (runnerModule);
  const names = ['runQueue', 'run', 'processQueue', 'runAll', 'execute', 'drain', 'default'];
  for (const name of names) {
    const fn = mod[name];
    if (typeof fn === 'function' && !/^class\s/.test(Function.prototype.toString.call(fn))) {
      return (opts) => fn(opts);
    }
  }
  // Variante clase: new Runner({...}).run({...})
  const Ctor = mod.Runner ?? mod.QueueRunner ?? mod.default;
  if (typeof Ctor === 'function') {
    return async (opts) => {
      const instance = new Ctor(opts);
      const method = instance.run ?? instance.runQueue ?? instance.start;
      if (typeof method !== 'function') {
        throw new Error('El runner exporta una clase sin método run()/runQueue()/start().');
      }
      return method.call(instance, opts);
    };
  }
  // Variante objeto con método
  const obj = mod.default ?? mod.runner;
  if (obj && typeof obj === 'object') {
    const method = obj.run ?? obj.runQueue ?? obj.processQueue;
    if (typeof method === 'function') return (opts) => method.call(obj, opts);
  }
  throw new Error(
    'No se encontró una función ejecutable en ./runner.js (se esperaba runQueue / run / processQueue).',
  );
}

/**
 * Formatea el informe que devuelve el runner. Es tolerante: imprime lo que
 * reconoce y añade en crudo lo que no, para no perder información.
 * @param {any} report
 * @param {{store: TaskStore, budget: Budget}} ctx
 * @param {number} elapsedMs
 * @returns {string}
 */
function formatRunReport(report, ctx, elapsedMs) {
  const parts = [heading('Ejecución de la cola')];

  if (report == null) {
    parts.push('  El runner no devolvió informe.');
  } else if (typeof report === 'string') {
    parts.push(report);
  } else {
    const r = /** @type {any} */ (report);
    // Claves del informe de runQueue (en español); se aceptan alias en inglés
    // por si el runner cambiara de nomenclatura.
    const known = new Set(['resumen', 'summary']);
    /** @param {string[]} keys @returns {any} */
    const pick = (keys) => {
      for (const k of keys) {
        known.add(k);
        if (r[k] !== undefined) return r[k];
      }
      return undefined;
    };

    const detalle = pick(['detalle', 'tasks', 'results', 'items']);
    const ejecutadas = pick(['ejecutadas', 'dispatched', 'executed']);
    const completadas = pick(['completadas', 'completed', 'done']);
    const fallidas = pick(['fallidas', 'failed']);
    const diferidas = pick(['diferidas', 'deferred', 'skipped']);
    const tokens = pick(['tokensUsados', 'usage', 'totalUsage', 'tokens']);
    const motivo = pick(['motivoParada', 'reason', 'stopReason', 'message']);
    const siguiente = pick(['siguienteVentana', 'nextWindowAt', 'retryAt']);
    const elapsed = pick(['elapsedMs', 'durationMs']);

    /** @param {unknown} v @returns {string} */
    const count = (v) => (Array.isArray(v) ? fmtInt(v.length) : fmtInt(v));

    const summary = [];
    if (ejecutadas !== undefined) summary.push(['Tareas ejecutadas', count(ejecutadas)]);
    if (completadas !== undefined) summary.push(['Completadas', count(completadas)]);
    if (fallidas !== undefined) summary.push(['Fallidas', count(fallidas)]);
    if (diferidas !== undefined) summary.push(['Diferidas', count(diferidas)]);
    if (tokens !== undefined) summary.push(['Tokens consumidos', fmtTokens(usageTotal(tokens))]);
    summary.push(['Duración', fmtDuration(elapsed ?? elapsedMs)]);
    if (motivo) summary.push(['Por qué paró', truncate(motivo, 180)]);
    if (siguiente) {
      const delta = Number(siguiente) - Date.now();
      summary.push(['Reintentar a partir de', `${fmtWhen(siguiente)}${delta > 0 ? ` (en ${fmtDuration(delta)})` : ''}`]);
    }
    parts.push(kv(summary));

    if (Array.isArray(detalle) && detalle.length) {
      const rows = detalle.map((d) => [
        d?.id ?? '—',
        String(d?.estado ?? d?.status ?? '—').toUpperCase(),
        truncate(d?.titulo ?? d?.title ?? '', 36),
        fmtTokens(d?.tokens !== undefined ? d.tokens : usageTotal(d?.usage)),
        d?.duracionMs ? fmtDuration(d.duracionMs) : '—',
        truncate(d?.motivo ?? d?.error ?? '', 40),
      ]);
      parts.push('', 'Detalle por tarea', table(['ID', 'ESTADO', 'TÍTULO', 'TOKENS', 'DURACIÓN', 'MOTIVO'], rows));

      // Salidas de las tareas completadas, recortadas: el texto íntegro queda
      // guardado en la tarea (agy_estado_tarea lo devuelve entero).
      const conSalida = detalle.filter((d) => d?.salida || d?.output);
      if (conSalida.length) {
        parts.push('', 'Qué dijo cada agente');
        for (const d of conSalida) {
          parts.push(`  [${d.id}] ${truncate(d.salida ?? d.output, 400)}`);
        }
      }
    }

    // Cualquier dato que no hayamos reconocido, para no perder información.
    const leftovers = Object.fromEntries(
      Object.entries(r).filter(([k, v]) => !known.has(k) && v !== undefined && typeof v !== 'function'),
    );
    if (Object.keys(leftovers).length) {
      let dump;
      try {
        dump = JSON.stringify(leftovers, null, 2);
      } catch {
        dump = String(leftovers);
      }
      if (dump.length > 1500) dump = `${dump.slice(0, 1500)}\n… (recortado)`;
      parts.push('', 'Otros datos del runner', dump);
    }
  }

  parts.push('', heading('Presupuesto tras la ejecución'), budgetBlock(ctx.budget));
  parts.push('', heading('Cola'), `  ${statsLine(ctx.store.stats())}`);

  const stats = ctx.store.stats() ?? {};
  if (Number(stats.deferred ?? 0) > 0) {
    // windowResetAt() nunca devuelve null (con la ventana vacía devuelve
    // `now`), así que la guarda de abajo era código muerto y podía afirmar
    // "libera cuota AHORA MISMO" cuando las diferidas no venían de consumo.
    // snapshot().windowResetAt sí es null si no hay nada en la ventana.
    const snap = typeof ctx.budget.snapshot === 'function' ? ctx.budget.snapshot(Date.now()) : null;
    const resetAt = snap ? snap.windowResetAt : null;
    parts.push(
      '',
      `Hay ${fmtInt(stats.deferred)} tarea(s) diferida(s) por presupuesto.` +
        (resetAt ? ` La ventana libera cuota el ${fmtWhen(resetAt)}.` : ''),
      'Cuando se libere, usa agy_reencolar y vuelve a llamar a agy_ejecutar.',
    );
  }
  if (Number(stats.pending ?? 0) > 0) {
    parts.push('', `Quedan ${fmtInt(stats.pending)} tarea(s) pendiente(s): vuelve a llamar a agy_ejecutar para seguir.`);
  }

  return parts.join('\n');
}


// ---------------------------------------------------------------------------
// Esquemas de entrada (zod para McpServer, JSON Schema para el modo bajo nivel)
// ---------------------------------------------------------------------------

const EMPTY_JSON_SCHEMA = { type: 'object', properties: {}, additionalProperties: false };

const budgetConfigShape = {
  budgetTokens: z.number().positive().optional().describe('Tokens totales permitidos por ventana.'),
  windowHours: z.number().positive().max(168).optional().describe('Horas de la ventana deslizante (por defecto 5).'),
  reservePct: z.number().min(0).max(0.9).optional().describe('Fracción 0-0.9 de colchón que nunca se gasta (por defecto 0.15).'),
  perTaskCapTokens: z.number().positive().optional().describe('Tope de tokens estimados para una sola tarea.'),
  minEstimateTokens: z.number().positive().optional().describe('Estimación mínima por tarea, para no infravalorar el coste.'),
};

const budgetJsonSchema = {
  type: 'object',
  properties: {
    budgetTokens: { type: 'number', description: 'Tokens totales permitidos por ventana.' },
    windowHours: { type: 'number', description: 'Horas de la ventana deslizante (por defecto 5).' },
    reservePct: { type: 'number', description: 'Fracción 0-0.9 de colchón que nunca se gasta.' },
    perTaskCapTokens: { type: 'number', description: 'Tope de tokens estimados para una sola tarea.' },
    minEstimateTokens: { type: 'number', description: 'Estimación mínima por tarea.' },
  },
  additionalProperties: false,
};

const taskInputShape = {
  title: z.string().min(1).max(200).describe('Título corto e identificable de la tarea.'),
  prompt: z.string().min(1).describe('Instrucciones completas para el agente de Antigravity. Autocontenidas: el worker no ve esta conversación.'),
  workspace: z.string().min(1).describe('Carpeta del proyecto sobre la que trabaja el agente (ruta absoluta o URI file://).'),
  model: z.string().optional().describe('Modelo concreto. Acepta el id interno, la etiqueta ("Gemini 3.6 Flash (High)") o un trozo de ella ("opus", "flash"). Si se omite, se elige por "tier".'),
  tier: z.enum(['cheap', 'balanced', 'strong']).optional().describe('Carril de coste, la forma recomendada de elegir modelo. cheap = Gemini Flash (rápido y con la cuota casi intacta: úsalo para lo rutinario). balanced = Gemini Pro. strong = Claude Opus/Sonnet (cuota cara: resérvalo para lo difícil). Por defecto cheap.'),
  maxInvocations: z.number().int().positive().max(200).optional().describe('Tope duro de invocaciones del modelo para esta tarea (freno anti-desbocamiento; por defecto lo pone el runner).'),
  estimateTokens: z.number().int().positive().optional().describe('Estimación de tokens de la tarea; si se omite se calcula por media móvil.'),
  dependsOn: z.array(z.string()).optional().describe('IDs de tareas que deben estar hechas antes de arrancar ésta.'),
};

const taskJsonSchemaProps = {
  title: { type: 'string', description: 'Título corto e identificable de la tarea.' },
  prompt: { type: 'string', description: 'Instrucciones completas y autocontenidas para el agente.' },
  workspace: { type: 'string', description: 'Carpeta del proyecto (ruta absoluta o URI file://).' },
  model: { type: 'string', description: 'Modelo concreto: id, etiqueta o parte de ella ("opus", "flash"). Opcional.' },
  tier: { type: 'string', enum: ['cheap', 'balanced', 'strong'], description: 'Carril de coste: cheap (Gemini Flash, por defecto), balanced (Gemini Pro), strong (Claude).' },
  maxInvocations: { type: 'integer', description: 'Tope de invocaciones del modelo para esta tarea.' },
  estimateTokens: { type: 'integer', description: 'Estimación de tokens de la tarea.' },
  dependsOn: { type: 'array', items: { type: 'string' }, description: 'IDs de tareas previas.' },
};

const statusEnum = ['pending', 'running', 'done', 'failed', 'deferred', 'cancelled'];

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * agy_estado — diagnóstico completo.
 */
async function handleEstado() {
  const ctx = await getContext();
  const parts = [heading('Antigravity')];

  /** @type {any} */
  let disc = null;
  /** @type {unknown} */
  let discErr = null;
  try {
    disc = await client.discover({ force: true });
  } catch (err) {
    discErr = err;
  }

  if (disc) {
    let model = '(no detectado)';
    try {
      model = await client.detectModel();
    } catch (err) {
      model = `(fallo al detectar: ${truncate(describeError(err), 80)})`;
    }
    const rows = [
      ['Estado', 'CORRIENDO'],
      ['Versión app', disc.appVersion ?? '—'],
      ['Puerto HTTPS', disc.port ?? '—'],
      ['Base URL', disc.baseUrl ?? '—'],
      ['PID language_server', disc.pid ?? '—'],
      ['Token CSRF', disc.csrfToken ? `${String(disc.csrfToken).slice(0, 8)}… (ok)` : '—'],
      ['Modelo detectado', model],
    ];
    parts.push(kv(rows));

    // Cascades vivas (barato: sólo resúmenes).
    try {
      const trajectories = await client.listTrajectories();
      const all = Object.values(trajectories ?? {});
      const active = all.filter((t) => /RUNNING|BUSY|CANCELING/i.test(String(/** @type {any} */ (t)?.status ?? '')));
      parts.push(kv([['Conversaciones', `${fmtInt(all.length)} en total · ${fmtInt(active.length)} activas`]]));
    } catch {
      /* informativo, si falla no pasa nada */
    }
  } else {
    let running = false;
    try {
      running = await client.isRunning();
    } catch {
      running = false;
    }
    parts.push(
      kv([
        ['Estado', running ? 'PROCESO VIVO PERO SIN RESPONDER' : 'NO CORRIENDO'],
        ['Detalle', truncate(describeError(discErr), 200)],
      ]),
      '',
      'Arranca la app con:  open -a "Antigravity"   (o usa agy_ejecutar, que la levanta sola).',
    );
  }

  parts.push('', heading('Presupuesto'), budgetBlock(ctx.budget));

  const stats = ctx.store.stats() ?? {};
  parts.push('', heading('Cola de tareas'), `  ${statsLine(stats)}`);

  // Tareas que dicen estar 'en curso'. Si no hay una ejecución viva ahora
  // mismo, son huérfanas de un servidor que murió a media faena: el agente de
  // Antigravity siguió por su cuenta y nadie recogió el resultado.
  // No se reconcilian aquí a propósito — este diagnóstico no debe mutar nada.
  if (Number(stats.running ?? 0) > 0) {
    parts.push(
      '',
      `  ${fmtInt(stats.running)} tarea(s) figuran EN CURSO.`,
      '  Si no hay ninguna ejecución en marcha ahora mismo, quedaron huérfanas de una',
      '  sesión anterior: el agente siguió trabajando por su cuenta. Lanza agy_ejecutar',
      '  y las reconciliará contra Antigravity (recupera salida y consumo, o las cierra).',
    );
  }

  const runnable = ctx.store.nextRunnable();
  if (runnable) {
    const check = ctx.budget.canDispatch(runnable, Date.now());
    parts.push(
      '',
      kv([
        ['Siguiente tarea', `${runnable.id} — ${truncate(runnable.title, 60)}`],
        ['Estimación', `${fmtTokens(check?.estimate)} tokens`],
        ['¿Cabe ahora?', check?.ok ? 'sí' : `no — ${check?.reason ?? 'sin presupuesto'}`],
      ]),
    );
  } else if (Number(stats.pending ?? 0) > 0) {
    parts.push('', '  Hay tareas pendientes pero todas esperan a sus dependencias.');
  }

  // Tareas atascadas por una dependencia rota (fallida, cancelada o inexistente).
  try {
    const blocked = typeof ctx.store.blockedTasks === 'function' ? ctx.store.blockedTasks() : [];
    if (blocked.length) {
      parts.push(
        '',
        heading('Tareas bloqueadas por dependencias'),
        table(
          ['ID', 'TÍTULO', 'MOTIVO'],
          blocked.map((b) => [b.task.id, truncate(b.task.title, 34), truncate(b.reason, 60)]),
        ),
      );
    }
  } catch {
    /* informativo */
  }

  return textResult(parts.join('\n'));
}

/**
 * agy_presupuesto — informa y opcionalmente ajusta la config.
 * @param {any} args
 */
async function handlePresupuesto(args) {
  const ctx = await getContext();
  const patch = {};
  for (const key of ['budgetTokens', 'windowHours', 'reservePct', 'perTaskCapTokens', 'minEstimateTokens']) {
    if (args?.[key] !== undefined) patch[key] = Number(args[key]);
  }

  const parts = [];
  if (Object.keys(patch).length) {
    const before = { ...(ctx.budget.config ?? {}) };
    await ctx.budget.setConfig(patch);
    const after = ctx.budget.config ?? {};
    const rows = Object.keys(patch).map((k) => [k, String(before[k] ?? '—'), String(after[k] ?? '—')]);
    parts.push(heading('Configuración actualizada'), table(['CLAVE', 'ANTES', 'AHORA'], rows), '');
  } else {
    parts.push(heading('Presupuesto (sin cambios)'), '');
  }

  parts.push(budgetBlock(ctx.budget));

  const used = ctx.budget.usedInWindow(Date.now()) ?? {};
  if (usedEntryCount(used) === 0) {
    parts.push('', '  Aún no hay consumo registrado en la ventana actual.');
  }
  parts.push(
    '',
    'Recuerda: Antigravity no expone la cuota real del plan por RPC local, así que',
    'esta contabilidad es propia (suma del modelUsage de cada trayectoria).',
  );
  return textResult(parts.join('\n'));
}

/**
 * Texto para la ficha cuando la tarea no fija modelo: se elegirá por carril en
 * el momento de despachar, cogiendo el que más cuota libre tenga del nivel.
 * @param {any} task
 */
function modeloPorCarril(task) {
  const CARRIL = {
    cheap: 'se elegirá por carril "cheap" (Gemini Flash)',
    balanced: 'se elegirá por carril "balanced" (Gemini Pro)',
    strong: 'se elegirá por carril "strong" (Claude Opus/Sonnet)',
  };
  return CARRIL[task && task.tier] ?? CARRIL.cheap;
}

/**
 * Crea una tarea a partir de la entrada validada.
 * @param {TaskStore} store
 * @param {any} input
 * @returns {Promise<{task:any, warning:string|null}>}
 */
async function createOneTask(store, input) {
  const workspace = normalizeWorkspace(input.workspace);
  const warning = await workspaceWarning(workspace);
  const task = await store.create({
    title: input.title,
    prompt: input.prompt,
    workspace,
    model: input.model,
    tier: input.tier,
    maxInvocations: input.maxInvocations,
    estimateTokens: input.estimateTokens,
    dependsOn: Array.isArray(input.dependsOn) ? input.dependsOn : [],
  });
  return { task, warning };
}

/**
 * agy_tarea_crear
 * @param {any} args
 */
async function handleTareaCrear(args) {
  const ctx = await getContext();
  const { task, warning } = await createOneTask(ctx.store, args);
  const check = ctx.budget.canDispatch(task, Date.now());

  const parts = [
    heading('Tarea encolada'),
    kv([
      ['ID', task.id],
      ['Título', truncate(task.title, 70)],
      ['Workspace', task.workspace],
      ['Modelo', task.modelLabel ?? task.model ?? modeloPorCarril(task)],
      ['Máx. invocaciones', task.maxInvocations ?? '(por defecto del runner)'],
      ['Depende de', task.dependsOn?.length ? task.dependsOn.join(', ') : '—'],
      ['Estado', task.status],
      ['Estimación', `${fmtTokens(check?.estimate)} tokens`],
      ['¿Cabe ahora?', check?.ok ? 'sí' : `no — ${check?.reason ?? 'sin presupuesto'}`],
    ]),
  ];
  if (!check?.ok && check?.retryAfterMs) {
    parts.push('', `  Se podría despachar en ~${fmtDuration(check.retryAfterMs)}.`);
  }
  if (warning) parts.push('', `  AVISO: ${warning}.`);
  parts.push('', `  Cola: ${statsLine(ctx.store.stats())}`, '  Lanza agy_ejecutar para procesarla.');
  return textResult(parts.join('\n'));
}

/**
 * agy_tareas_crear_lote
 * @param {any} args
 */
async function handleTareasCrearLote(args) {
  const ctx = await getContext();
  const input = Array.isArray(args?.tasks) ? args.tasks : [];
  if (!input.length) return textResult('No se recibió ninguna tarea en "tasks".', true);

  /** @type {string[]} */
  const createdIds = [];
  /** @type {any[]} */
  const created = [];
  /** @type {string[]} */
  const warnings = [];

  for (let i = 0; i < input.length; i += 1) {
    const raw = input[i];
    // dependsOn admite "#0", "#1"… refiriéndose a la posición dentro de este lote.
    const deps = (Array.isArray(raw.dependsOn) ? raw.dependsOn : []).map((d) => {
      const m = /^#(\d+)$/.exec(String(d).trim());
      if (!m) return String(d);
      const idx = Number(m[1]);
      if (idx >= 0 && idx < createdIds.length) return createdIds[idx];
      throw new Error(`La tarea ${i} depende de "${d}", que no es una posición anterior válida del lote.`);
    });
    const { task, warning } = await createOneTask(ctx.store, { ...raw, dependsOn: deps });
    createdIds.push(task.id);
    created.push(task);
    if (warning) warnings.push(`[${task.id}] ${warning}`);
  }

  const now = Date.now();
  const rows = created.map((t) => {
    const check = ctx.budget.canDispatch(t, now);
    return [t.id, truncate(t.title, 42), fmtTokens(check?.estimate), t.dependsOn?.length ? t.dependsOn.join(',') : '—'];
  });

  const totalEstimate = created.reduce((acc, t) => acc + Number(ctx.budget.estimate(t) ?? 0), 0);
  const remaining = Number(ctx.budget.remaining(now) ?? 0);

  const parts = [
    heading(`${created.length} tarea(s) encoladas`),
    table(['ID', 'TÍTULO', 'ESTIMACIÓN', 'DEPENDE DE'], rows),
    '',
    kv([
      ['Estimación total del lote', `${fmtTokens(totalEstimate)} tokens`],
      ['Disponible en la ventana', `${fmtTokens(remaining)} tokens`],
      ['Veredicto', totalEstimate <= remaining ? 'cabe entero en esta ventana' : 'NO cabe entero: parte quedará diferida'],
    ]),
  ];
  if (warnings.length) parts.push('', 'AVISOS', ...warnings.map((w) => `  - ${w}`));
  parts.push('', `  Cola: ${statsLine(ctx.store.stats())}`, '  Lanza agy_ejecutar para procesarla.');
  return textResult(parts.join('\n'));
}

/** Candado para no lanzar dos ejecuciones a la vez. */
let executing = false;

/**
 * agy_ejecutar — procesa la cola delegando en el runner.
 * @param {any} args
 */
async function handleEjecutar(args) {
  if (executing) {
    return textResult(
      'Ya hay una ejecución de la cola en curso en este servidor.\n' +
        'Espera a que termine, o usa agy_estado / agy_tareas para ver el progreso.',
      true,
    );
  }

  const ctx = await getContext();
  const stats = ctx.store.stats() ?? {};
  if (Number(stats.pending ?? 0) === 0 && Number(stats.running ?? 0) === 0) {
    return textResult(
      [
        heading('Nada que ejecutar'),
        `  ${statsLine(stats)}`,
        '',
        Number(stats.deferred ?? 0) > 0
          ? '  Hay tareas diferidas: usa agy_reencolar cuando se libere la ventana de cuota.'
          : '  Crea tareas con agy_tarea_crear o agy_tareas_crear_lote.',
      ].join('\n'),
    );
  }

  const maxTasks = args?.maxTasks === undefined ? undefined : Number(args.maxTasks);
  const stopOnFailure = args?.stopOnFailure === undefined ? false : Boolean(args.stopOnFailure);

  const runner = resolveRunner();
  const startedAt = Date.now();
  executing = true;
  try {
    const report = await runner({
      client,
      store: ctx.store,
      budget: ctx.budget,
      maxTasks,
      stopOnFailure,
      // Los eventos van a stderr: stdout es el canal del protocolo MCP.
      onEvent: (/** @type {string} */ evento, /** @type {unknown} */ datos) => {
        console.error(`[${SERVER_NAME}] ${evento}`, datos === undefined ? '' : datos);
      },
      /** @param {...unknown} a */
      log: (...a) => console.error(`[${SERVER_NAME}]`, ...a),
    });
    return textResult(formatRunReport(report, ctx, Date.now() - startedAt));
  } finally {
    executing = false;
  }
}

/**
 * agy_estado_tarea
 * @param {any} args
 */
async function handleEstadoTarea(args) {
  const ctx = await getContext();
  const id = String(args?.id ?? '').trim();
  const task = ctx.store.get(id);
  if (!task) {
    const known = ctx.store.list().slice(0, 12).map((t) => t.id);
    return textResult(
      `No existe la tarea "${id}".` + (known.length ? `\nIDs conocidos: ${known.join(', ')}` : ''),
      true,
    );
  }

  const parts = [
    heading(`Tarea ${task.id}`),
    kv([
      ['Título', truncate(task.title, 70)],
      ['Estado', String(task.status).toUpperCase()],
      ['Workspace', task.workspace],
      ['Modelo', task.modelLabel ?? task.model ?? modeloPorCarril(task)],
      ['Máx. invocaciones', task.maxInvocations ?? '—'],
      ['Cascade ID', task.cascadeId ?? '—'],
      ['Intentos', fmtInt(task.attempts ?? 0)],
      ['Depende de', task.dependsOn?.length ? task.dependsOn.join(', ') : '—'],
      ['Creada', fmtWhen(task.createdAt)],
      ['Iniciada', fmtWhen(task.startedAt)],
      ['Terminada', fmtWhen(task.finishedAt)],
      ['Tokens usados', task.usage ? fmtTokens(usageTotal(task.usage)) : '—'],
      ['Estimación', `${fmtTokens(ctx.budget.estimate(task))} tokens`],
    ]),
  ];

  if (task.usage) {
    parts.push(
      '',
      kv([
        ['  entrada', fmtInt(task.usage.inputTokens)],
        ['  salida', fmtInt(task.usage.outputTokens)],
        ['  caché leída', fmtInt(task.usage.cacheReadTokens)],
      ]),
    );
  }

  if (task.status === 'running' && task.cascadeId) {
    const live = await liveTaskInfo(task);
    if (live?.error) {
      parts.push('', `  No se pudo consultar el estado en vivo: ${truncate(live.error, 160)}`);
    } else if (live) {
      parts.push(
        '',
        heading('Progreso en vivo'),
        kv([
          ['Estado cascade', live.status ?? '—'],
          ['Pasos', fmtInt(live.stepCount)],
          ['Tokens hasta ahora', fmtTokens(usageTotal(live.usage))],
          ['¿Terminado?', live.done ? 'sí' : 'no'],
        ]),
      );
      if (live.output) parts.push('', 'Últimas salidas del agente:', truncate(live.output.slice(-1200), 1200));
      if (live.errors?.length) parts.push('', 'Errores reportados:', ...live.errors.slice(-5).map((e) => `  - ${truncate(e, 160)}`));
    }
  }

  if (task.error) {
    parts.push('', heading('Error'), String(task.error).slice(0, 2000));
  }

  if (task.result) {
    const result = String(task.result);
    parts.push('', heading('Resultado'), result.length > 6000 ? `${result.slice(0, 6000)}\n… (recortado, ${fmtInt(result.length)} caracteres en total)` : result);
  }

  return textResult(parts.join('\n'));
}

/**
 * agy_tareas
 * @param {any} args
 */
async function handleTareas(args) {
  const ctx = await getContext();
  const status = args?.status ? String(args.status) : undefined;
  const tasks = ctx.store.list(status ? { status } : {});

  if (!tasks.length) {
    return textResult(
      `No hay tareas${status ? ` con estado "${status}"` : ''}.\n  ${statsLine(ctx.store.stats())}`,
    );
  }

  const rows = tasks.map((t) => [
    t.id,
    String(t.status).toUpperCase(),
    truncate(t.title, 40),
    t.usage ? fmtTokens(usageTotal(t.usage)) : `~${fmtTokens(ctx.budget.estimate(t))}`,
    fmtInt(t.attempts ?? 0),
    t.dependsOn?.length ? t.dependsOn.join(',') : '—',
    fmtWhen(t.finishedAt ?? t.startedAt ?? t.createdAt),
  ]);

  return textResult(
    [
      heading(`Tareas${status ? ` (${status})` : ''}: ${tasks.length}`),
      table(['ID', 'ESTADO', 'TÍTULO', 'TOKENS', 'INT', 'DEPS', 'ÚLTIMO CAMBIO'], rows),
      '',
      `  ${statsLine(ctx.store.stats())}`,
      '  Usa agy_estado_tarea {id} para ver el prompt/resultado completo.',
    ].join('\n'),
  );
}

/**
 * agy_cancelar
 * @param {any} args
 */
async function handleCancelar(args) {
  const ctx = await getContext();
  const id = String(args?.id ?? '').trim();
  const task = ctx.store.get(id);
  if (!task) return textResult(`No existe la tarea "${id}".`, true);

  if (['done', 'failed', 'cancelled'].includes(task.status)) {
    return textResult(`La tarea ${id} ya está en estado ${task.status.toUpperCase()}: no hay nada que cancelar.`);
  }

  const notes = [];
  if (task.cascadeId) {
    try {
      await client.cancel(task.cascadeId);
      notes.push(`Cascade ${task.cascadeId} cancelada en Antigravity.`);
    } catch (err) {
      notes.push(`No se pudo cancelar la cascade en Antigravity: ${truncate(describeError(err), 200)}`);
    }
  } else {
    notes.push('La tarea aún no tenía cascade asociada (no llegó a arrancar).');
  }

  const updated = await ctx.store.update(id, {
    status: 'cancelled',
    finishedAt: new Date().toISOString(),
    error: task.error ?? 'Cancelada por el orquestador.',
  });

  return textResult(
    [
      heading(`Tarea ${id} cancelada`),
      kv([
        ['Título', truncate(task.title, 70)],
        ['Estado', String((updated ?? task).status ?? 'cancelled').toUpperCase()],
      ]),
      '',
      ...notes.map((n) => `  ${n}`),
      '',
      `  Cola: ${statsLine(ctx.store.stats())}`,
    ].join('\n'),
  );
}

/**
 * agy_reencolar
 */
/**
 * agy_modelos — catálogo con la cuota REAL leída de Antigravity.
 *
 * Es la única fuente autorizada de "cuánto me queda": el presupuesto de
 * budget.js es contabilidad propia, esto es el límite del plan.
 */
async function handleModelos() {
  const { listModels, quotaBuckets } = await import('./models.js');
  const models = await listModels({ force: true });

  if (!models.length) {
    return textResult(
      heading('Antigravity no devolvió ningún modelo') +
        '\n  Comprueba que la app está abierta y con la sesión iniciada.',
      true,
    );
  }

  const TIER_ES = { cheap: 'barato', balanced: 'medio', strong: 'fuerte' };
  const orden = { cheap: 0, balanced: 1, strong: 2 };
  const filas = [...models]
    .sort(
      (a, b) =>
        (orden[a.strength] ?? 9) - (orden[b.strength] ?? 9) ||
        b.remainingFraction - a.remainingFraction,
    )
    .map((m) => [
      truncate(m.label, 30),
      TIER_ES[m.strength] ?? m.strength,
      `${(m.remainingFraction * 100).toFixed(1)} %`,
      m.resetTime ? new Date(m.resetTime).toLocaleString('es-ES') : '—',
    ]);

  const buckets = await quotaBuckets();
  const lineasBucket = buckets.map(
    (b) =>
      `  ${(b.remainingFraction * 100).toFixed(1).padStart(6)} %  ·  ${b.labels.length} modelo(s)` +
      (b.resetTime ? `  ·  repone ${new Date(b.resetTime).toLocaleString('es-ES')}` : ''),
  );

  return textResult(
    [
      heading('Modelos disponibles y cuota real del plan'),
      table(['MODELO', 'CARRIL', 'CUOTA', 'REPOSICIÓN'], filas),
      '',
      heading('Depósitos de cuota'),
      ...lineasBucket,
      '',
      '  Los modelos que comparten hora de reposición comparten depósito.',
      '  Manda el trabajo rutinario al carril con más cuota libre (tier: "cheap")',
      '  y reserva el carril "strong" para lo que de verdad lo necesite.',
    ].join('\n'),
  );
}

async function handleReencolar() {
  const ctx = await getContext();
  const deferred = ctx.store.list({ status: 'deferred' });
  if (!deferred.length) {
    return textResult(
      [heading('No hay tareas diferidas'), `  ${statsLine(ctx.store.stats())}`].join('\n'),
    );
  }

  const now = Date.now();
  // El runner sabe cómo dejarlas limpias (borra restos del intento anterior);
  // si no expusiera el helper, lo hacemos a mano.
  const requeue = /** @type {any} */ (runnerModule).requeueDeferred;
  if (typeof requeue === 'function') {
    await requeue(ctx.store);
  } else {
    for (const t of deferred) {
      await ctx.store.update(t.id, { status: 'pending', error: null });
    }
  }

  const remaining = Number(ctx.budget.remaining(now) ?? 0);
  const totalEstimate = deferred.reduce((acc, t) => acc + Number(ctx.budget.estimate(t) ?? 0), 0);

  return textResult(
    [
      heading(`${deferred.length} tarea(s) devueltas a pendiente`),
      table(
        ['ID', 'TÍTULO', 'ESTIMACIÓN'],
        deferred.map((t) => [t.id, truncate(t.title, 46), fmtTokens(ctx.budget.estimate(t))]),
      ),
      '',
      kv([
        ['Estimación total', `${fmtTokens(totalEstimate)} tokens`],
        ['Disponible ahora', `${fmtTokens(remaining)} tokens`],
        ['Veredicto', totalEstimate <= remaining ? 'cabe todo' : 'no cabe todo: se volverá a diferir lo que sobre'],
      ]),
      '',
      '  Lanza agy_ejecutar para procesarlas.',
    ].join('\n'),
  );
}

/**
 * agy_limpiar
 * @param {any} args
 */
async function handleLimpiar(args) {
  const ctx = await getContext();
  const keepDone = Boolean(args?.keepDone);
  const before = ctx.store.stats() ?? {};

  if (Number(before.total ?? 0) === 0) {
    return textResult([heading('La cola ya está vacía'), `  ${statsLine(before)}`].join('\n'));
  }

  // Con tareas en curso hay agentes vivos en Antigravity: borrar la cola
  // perdería la referencia a esas cascades y seguirían gastando cuota.
  if (Number(before.running ?? 0) > 0) {
    const running = ctx.store.list({ status: 'running' });
    return textResult(
      [
        heading('No se limpia: hay tareas en curso'),
        `  ${fmtInt(before.running)} tarea(s) están corriendo ahora mismo en Antigravity:`,
        ...running.map((t) => `    - ${t.id} ${truncate(t.title, 50)} (cascade ${t.cascadeId ?? '—'})`),
        '',
        '  Cancélalas primero con agy_cancelar {id} y vuelve a limpiar.',
        '  Si se borran de la cola, el agente sigue vivo y seguiría consumiendo cuota.',
      ].join('\n'),
      true,
    );
  }

  const { removed, kept } = await ctx.store.reset({ keepDone });

  return textResult(
    [
      heading('Cola limpiada'),
      kv([
        ['Tareas eliminadas', fmtInt(removed)],
        ['Tareas conservadas', `${fmtInt(kept)}${keepDone ? ' (las completadas)' : ''}`],
        ['Criterio', keepDone ? 'se conservan las completadas, se borra el resto' : 'se vacía la cola entera'],
      ]),
      '',
      `  Cola: ${statsLine(ctx.store.stats())}`,
      '  El histórico de consumo del presupuesto NO se toca: la ventana sigue contando.',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// Catálogo de herramientas
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} ToolDef
 * @property {string} name
 * @property {string} title
 * @property {string} description
 * @property {Record<string, import('zod').ZodTypeAny>} inputShape
 * @property {Record<string, unknown>} jsonSchema
 * @property {(args:any)=>Promise<any>} handler
 */

/** @type {ToolDef[]} */
const TOOLS = [
  {
    name: 'agy_estado',
    title: 'Estado de Antigravity y del orquestador',
    description:
      'Diagnóstico completo del sistema: si la app Antigravity está corriendo, su versión, el puerto del language_server, el modelo detectado, el estado del presupuesto de tokens (usado, disponible, cuándo se libera la ventana) y las estadísticas de la cola de tareas. Úsala PRIMERO cuando algo falle o antes de encolar trabajo grande, para saber con qué margen se cuenta.',
    inputShape: {},
    jsonSchema: EMPTY_JSON_SCHEMA,
    handler: handleEstado,
  },
  {
    name: 'agy_presupuesto',
    title: 'Ver o ajustar el presupuesto de tokens',
    description:
      'Consulta el presupuesto de tokens y, opcionalmente, lo ajusta. Sin argumentos sólo informa. Con argumentos cambia la configuración: budgetTokens (techo por ventana), windowHours (ventana deslizante, por defecto 5), reservePct (colchón que nunca se gasta, por defecto 0.15), perTaskCapTokens (tope por tarea) y minEstimateTokens (estimación mínima). Antigravity no expone la cuota real del plan, así que esta contabilidad la lleva el orquestador sumando el consumo real de cada trayectoria.',
    inputShape: budgetConfigShape,
    jsonSchema: budgetJsonSchema,
    handler: handlePresupuesto,
  },
  {
    name: 'agy_tarea_crear',
    title: 'Encolar una tarea para un agente de Antigravity',
    description:
      'Crea UNA tarea en la cola para que la ejecute un agente de Antigravity. El prompt debe ser autocontenido (el worker no ve esta conversación): incluye qué hacer, en qué ficheros y qué cuenta como terminado. workspace es la carpeta del proyecto. Opcionalmente: model, maxInvocations (freno de invocaciones del modelo), estimateTokens y dependsOn (IDs de tareas previas). Devuelve el ID y si cabe en el presupuesto actual. No ejecuta nada: para eso está agy_ejecutar.',
    inputShape: taskInputShape,
    jsonSchema: {
      type: 'object',
      properties: taskJsonSchemaProps,
      required: ['title', 'prompt', 'workspace'],
      additionalProperties: false,
    },
    handler: handleTareaCrear,
  },
  {
    name: 'agy_tareas_crear_lote',
    title: 'Encolar varias tareas de golpe',
    description:
      'Encola varias tareas en una sola llamada. Es la herramienta para repartir un plan grande entre varios agentes de Antigravity: divide el trabajo en piezas independientes y mándalas todas juntas. Cada elemento de "tasks" acepta los mismos campos que agy_tarea_crear. En dependsOn puedes usar "#0", "#1"… para referirte a la posición de una tarea ANTERIOR del mismo lote, además de IDs ya existentes. Devuelve los IDs y si el lote entero cabe en la ventana de presupuesto.',
    inputShape: {
      tasks: z
        .array(z.object(taskInputShape))
        .min(1)
        .max(50)
        .describe('Lista de tareas a encolar, en orden. dependsOn admite "#N" para referirse a una tarea anterior del lote.'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: taskJsonSchemaProps,
            required: ['title', 'prompt', 'workspace'],
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
    handler: handleTareasCrearLote,
  },
  {
    name: 'agy_ejecutar',
    title: 'Ejecutar la cola con control de presupuesto',
    description:
      'HERRAMIENTA PRINCIPAL. Arranca el procesado automático de la cola: levanta Antigravity si hace falta, despacha las tareas pendientes cuyas dependencias estén hechas, vigila el consumo de tokens y difiere las que no quepan en la ventana de presupuesto. Una sola llamada y trabaja sola hasta vaciar la cola o quedarse sin margen. Puede tardar minutos. Opcional: maxTasks (limita cuántas tareas despacha en esta pasada) y stopOnFailure (parar al primer fallo; por defecto sigue con las demás). Devuelve el informe completo con resultados, consumo y presupuesto restante.',
    inputShape: {
      maxTasks: z.number().int().positive().max(100).optional().describe('Máximo de tareas a despachar en esta pasada.'),
      stopOnFailure: z.boolean().optional().describe('Si es true, para en cuanto una tarea falle. Por defecto false.'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        maxTasks: { type: 'integer', description: 'Máximo de tareas a despachar en esta pasada.' },
        stopOnFailure: { type: 'boolean', description: 'Parar al primer fallo (por defecto false).' },
      },
      additionalProperties: false,
    },
    handler: handleEjecutar,
  },
  {
    name: 'agy_estado_tarea',
    title: 'Ver una tarea concreta',
    description:
      'Devuelve el estado y el resultado de una tarea por su ID: estado, workspace, modelo, cascade asociada, intentos, tokens consumidos, error si lo hubo y el texto completo que produjo el agente. Si la tarea está en curso, además consulta el progreso en vivo (pasos dados y salida parcial).',
    inputShape: { id: z.string().min(1).describe('ID de la tarea.') },
    jsonSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'ID de la tarea.' } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: handleEstadoTarea,
  },
  {
    name: 'agy_tareas',
    title: 'Listar tareas de la cola',
    description:
      'Lista las tareas de la cola en formato resumido (ID, estado, título, tokens, intentos, dependencias), sin volcar los prompts enteros. Opcionalmente filtra por status: pending, running, done, failed, deferred o cancelled. Para ver el detalle completo de una, usa agy_estado_tarea.',
    inputShape: {
      status: z.enum(/** @type {any} */ (statusEnum)).optional().describe('Filtra por estado.'),
    },
    jsonSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: statusEnum, description: 'Filtra por estado.' } },
      additionalProperties: false,
    },
    handler: handleTareas,
  },
  {
    name: 'agy_cancelar',
    title: 'Cancelar una tarea en curso',
    description:
      'Cancela una tarea: para la cascade asociada en Antigravity (si ya estaba corriendo) y marca la tarea como cancelada en la cola. Úsala cuando un agente se esté desbocando o la tarea ya no haga falta.',
    inputShape: { id: z.string().min(1).describe('ID de la tarea a cancelar.') },
    jsonSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'ID de la tarea a cancelar.' } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: handleCancelar,
  },
  {
    name: 'agy_reencolar',
    title: 'Devolver a pendientes las tareas diferidas',
    description:
      'Pasa a pendiente todas las tareas que se quedaron diferidas por falta de presupuesto. Úsala cuando la ventana de cuota se haya liberado (agy_estado dice cuándo ocurre) y luego llama a agy_ejecutar para seguir procesándolas.',
    inputShape: {},
    jsonSchema: EMPTY_JSON_SCHEMA,
    handler: handleReencolar,
  },
  {
    name: 'agy_limpiar',
    title: 'Limpiar la cola de tareas terminadas',
    description:
      'Vacía la cola de tareas. Con keepDone en true conserva las tareas completadas y borra el resto (pendientes, diferidas, fallidas y canceladas). Se niega a limpiar si hay tareas en curso, para no dejar agentes vivos en Antigravity sin referencia: cancélalas antes con agy_cancelar. El histórico de consumo del presupuesto no se altera.',
    inputShape: {
      keepDone: z.boolean().optional().describe('Si es true, conserva las tareas completadas con éxito.'),
    },
    jsonSchema: {
      type: 'object',
      properties: { keepDone: { type: 'boolean', description: 'Conservar las tareas completadas con éxito.' } },
      additionalProperties: false,
    },
    handler: handleLimpiar,
  },
  {
    name: 'agy_modelos',
    title: 'Catálogo de modelos y cuota real del plan',
    description:
      'Lista los modelos que ofrece la suscripción de Antigravity con su CUOTA REAL restante y su hora de reposición, leída del propio Antigravity (no es una estimación). Úsala antes de repartir un plan grande para decidir a qué carril mandas cada tarea: los modelos con la cuota casi intacta son los que conviene explotar. También indica qué carril (tier) corresponde a cada modelo.',
    inputShape: {},
    jsonSchema: EMPTY_JSON_SCHEMA,
    handler: handleModelos,
  },
];

// ---------------------------------------------------------------------------
// Arranque del servidor
// ---------------------------------------------------------------------------

/**
 * Crea el servidor MCP. Vía principal: McpServer (API moderna del SDK).
 * Si esa ruta de import no existiera en la versión instalada del SDK, se cae
 * automáticamente a la clase Server de bajo nivel + setRequestHandler, usando
 * los JSON Schema declarados en cada herramienta.
 * @returns {Promise<{server: any, mode: string}>}
 */
async function createServer() {
  try {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
    for (const tool of TOOLS) {
      server.registerTool(
        tool.name,
        { title: tool.title, description: tool.description, inputSchema: tool.inputShape },
        wrap(tool.name, tool.handler),
      );
    }
    return { server, mode: 'McpServer' };
  } catch (err) {
    console.error(
      `[${SERVER_NAME}] McpServer no disponible (${/** @type {any} */ (err)?.message}); usando la API de bajo nivel Server + setRequestHandler.`,
    );
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

    const server = new Server(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.jsonSchema,
      })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = TOOLS.find((t) => t.name === request.params.name);
      if (!tool) return textResult(`Herramienta desconocida: ${request.params.name}`, true);
      const parsed = z.object(tool.inputShape).safeParse(request.params.arguments ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(raíz)'}: ${i.message}`).join('\n');
        return textResult(`Argumentos inválidos para ${tool.name}:\n${issues}`, true);
      }
      return wrap(tool.name, tool.handler)(parsed.data);
    });

    return { server, mode: 'Server (bajo nivel)' };
  }
}

/** Arranque. */
async function main() {
  // Nada de console.log: stdout es el canal del protocolo.
  process.on('uncaughtException', (err) => {
    console.error(`[${SERVER_NAME}] excepción no capturada:`, err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error(`[${SERVER_NAME}] promesa rechazada sin capturar:`, reason);
  });

  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { server, mode } = await createServer();

  // Precalentamos el estado para fallar pronto y con un mensaje claro.
  try {
    await getContext();
  } catch (err) {
    console.error(`[${SERVER_NAME}] no se pudo cargar el estado en ${STATE_DIR}:`, err);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] v${SERVER_VERSION} listo por stdio (${mode}); estado en ${STATE_DIR}`);
}

main().catch((err) => {
  console.error(`[${SERVER_NAME}] fallo fatal al arrancar:`, err);
  process.exit(1);
});
