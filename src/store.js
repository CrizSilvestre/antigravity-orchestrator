/**
 * store.js — Cola de tareas persistente del orquestador Antigravity.
 *
 * Guarda el estado en un único fichero JSON con escritura ATÓMICA
 * (fichero temporal + rename), de modo que un corte a mitad de escritura
 * nunca deja la cola a medias.
 *
 * Formato en disco:
 *   {
 *     "version": 1,
 *     "counter": 7,
 *     "updatedAt": "2026-08-23T18:00:00.000Z",
 *     "tasks": [ { ...task }, ... ]      // ordenadas por id
 *   }
 *
 * Decisiones importantes (documentadas porque otros módulos dependen de ellas):
 *
 *  1. IDs legibles y ordenables: 'T-' + contador con 4 dígitos ('T-0001').
 *     El contador vive en el fichero, así que los ids nunca se reutilizan
 *     mientras queden tareas en la cola. Si se pasa de 9999 el id crece a
 *     'T-10000'; por eso el orden se calcula con la parte NUMÉRICA del id,
 *     no con una comparación de cadenas.
 *
 *  2. nextRunnable() es SÍNCRONO. Devuelve la primera tarea 'pending' (por
 *     orden de creación) cuyas dependencias estén TODAS en 'done'. Cuando una
 *     dependencia está en 'failed' o 'cancelled' (o ya no existe), la tarea
 *     dependiente está BLOQUEADA: nextRunnable() simplemente la SALTA, no la
 *     marca. Marcar implica escribir en disco, y escribir es asíncrono; meter
 *     E/S dentro de un getter síncrono es una trampa. El marcado a 'failed'
 *     vive en resolveBlocked(), que es async y sí persiste. El orquestador
 *     debe llamar `await store.resolveBlocked()` antes de `store.nextRunnable()`
 *     en cada vuelta del bucle de despacho.
 *
 *  3. Carga perezosa: todo método público async llama a load() si aún no se
 *     cargó. Los métodos SÍNCRONOS (get/list/nextRunnable/stats) hacen la carga
 *     perezosa con readFileSync, así nunca devuelven "cola vacía" por el simple
 *     hecho de que nadie llamó a load() antes.
 *
 *  4. get()/list()/nextRunnable() devuelven REFERENCIAS VIVAS a las tareas, no
 *     copias. Modifícalas siempre con update() (que valida y persiste); si las
 *     tocas a mano, tendrás que llamar a save() tú mismo.
 *
 *  5. Las marcas de tiempo son cadenas ISO-8601 UTC (legibles al abrir el JSON).
 *
 * @module store
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Versión del formato en disco. */
const FILE_VERSION = 1;

/**
 * Estados válidos de una tarea.
 * @typedef {'pending'|'running'|'done'|'failed'|'deferred'|'cancelled'} TaskStatus
 */
export const TASK_STATUSES = Object.freeze([
  'pending',
  'running',
  'done',
  'failed',
  'deferred',
  'cancelled',
]);

/** Estados finales: la tarea ya no volverá a ejecutarse por sí sola. */
const TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled']);

/** Estados de una dependencia que BLOQUEAN para siempre a quien depende de ella. */
const BLOCKING_STATUSES = Object.freeze(['failed', 'cancelled']);

/**
 * @typedef {Object} Task
 * @property {string} id                 Identificador 'T-0001'.
 * @property {string} title              Título corto y humano.
 * @property {string} prompt             Instrucción completa para el worker.
 * @property {string} workspace          Ruta ABSOLUTA del workspace.
 * @property {string|null} model         Modelo forzado, o null para autodetectar.
 * @property {number} maxInvocations     Techo de invocaciones del generador.
 * @property {number} estimateTokens     Estimación manual de coste (0 = sin dato).
 * @property {TaskStatus} status         Estado actual.
 * @property {string|null} cascadeId     Cascade de Antigravity asociado.
 * @property {string|null} result        Texto de salida del agente.
 * @property {{inputTokens:number,outputTokens:number,cacheReadTokens:number,total:number}|null} usage
 * @property {number} attempts           Intentos de despacho realizados.
 * @property {string|null} error         Último error, si lo hubo.
 * @property {string[]} dependsOn        Ids de tareas que deben terminar en 'done'.
 * @property {string} createdAt          ISO-8601.
 * @property {string|null} startedAt     ISO-8601.
 * @property {string|null} finishedAt    ISO-8601.
 */

/* -------------------------------------------------------------------------- */
/* Errores                                                                     */
/* -------------------------------------------------------------------------- */

/** Entrada inválida al crear o actualizar una tarea. */
export class TaskValidationError extends Error {
  /**
   * @param {string} message
   * @param {{issues?: unknown[]}} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'TaskValidationError';
    this.code = 'TASK_VALIDATION';
    /** @type {unknown[]} */
    this.issues = Array.isArray(opts.issues) ? opts.issues : [];
  }
}

/** Se pidió una tarea que no está en la cola. */
export class TaskNotFoundError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'TaskNotFoundError';
    this.code = 'TASK_NOT_FOUND';
  }
}

/* -------------------------------------------------------------------------- */
/* Validación (zod)                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Cadena obligatoria y no vacía (se recorta antes de comprobar).
 * @param {string} label
 */
const requiredText = (label) =>
  z.string()
    .trim()
    .min(1, `${label} es obligatorio y no puede estar vacío`);

const CreateInputSchema = z.object({
  title: requiredText('title'),
  prompt: requiredText('prompt'),
  workspace: requiredText('workspace'),
  model: z.string().trim().min(1, 'model no puede ser una cadena vacía').optional(),
  /**
   * Carril de coste. Si no se fija `model`, el runner elige dentro de este
   * nivel el modelo con MÁS cuota libre.
   *   cheap    -> Gemini Flash        (depósito ocioso, para lo rutinario)
   *   balanced -> Gemini Pro
   *   strong   -> Claude Opus/Sonnet  (cuota cara: sólo para lo difícil)
   */
  tier: z.enum(['cheap', 'balanced', 'strong']).optional(),
  maxInvocations: z.coerce
    .number()
    .int('maxInvocations debe ser un entero')
    .min(1, 'maxInvocations debe ser >= 1')
    .max(1000, 'maxInvocations debe ser <= 1000')
    .default(25),
  estimateTokens: z.coerce
    .number()
    .int('estimateTokens debe ser un entero')
    .min(0, 'estimateTokens no puede ser negativo')
    .default(0),
  dependsOn: z
    .array(z.string().trim().min(1, 'dependsOn no admite ids vacíos'))
    .default([]),
});

/**
 * Convierte un ZodError en un mensaje de una línea, legible.
 * @param {any} err
 * @returns {string}
 */
function formatZodError(err) {
  const issues = Array.isArray(err?.issues) ? err.issues : [];
  if (issues.length === 0) return String(err?.message ?? 'entrada inválida');
  return issues
    .map((i) => {
      const where = Array.isArray(i.path) && i.path.length ? i.path.join('.') : '(raíz)';
      return `${where}: ${i.message}`;
    })
    .join('; ');
}

/* -------------------------------------------------------------------------- */
/* Utilidades                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Expande '~' al home del usuario.
 * @param {string} p
 * @returns {string}
 */
function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Normaliza el workspace a ruta absoluta. Acepta rutas absolutas, rutas con
 * '~' y URIs 'file://' (por comodidad: ls-client habla en file:// URIs).
 * Rechaza cualquier ruta relativa con un error explícito.
 * @param {string} raw
 * @returns {string} ruta absoluta normalizada
 */
function normalizeWorkspace(raw) {
  let value = String(raw ?? '').trim();

  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch (err) {
      throw new TaskValidationError(
        `workspace: el URI "${raw}" no es un file:// válido (${err.message})`,
      );
    }
  } else {
    value = expandHome(value);
  }

  if (!path.isAbsolute(value)) {
    throw new TaskValidationError(
      `workspace debe ser una ruta ABSOLUTA (empezando por "/"); se recibió "${raw}". ` +
        'Los workers de Antigravity abren el workspace por ruta absoluta, no relativa al proceso.',
    );
  }
  return path.resolve(value);
}

/**
 * Parte numérica de un id 'T-0007' -> 7. Devuelve null si no encaja.
 * @param {string} id
 * @returns {number|null}
 */
function idNumber(id) {
  const m = /^T-(\d+)$/.exec(String(id ?? ''));
  return m ? Number(m[1]) : null;
}

/**
 * Orden estable por id: primero por número (para que T-10000 vaya tras T-9999),
 * y como último recurso alfabético.
 * @param {string} a
 * @param {string} b
 */
function compareIds(a, b) {
  const na = idNumber(a);
  const nb = idNumber(b);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Entero tolerante con valores basura del fichero.
 * @param {unknown} v
 * @param {number} fallback
 */
function toInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * Normaliza una marca de tiempo (ISO o epoch ms) a ISO-8601.
 * @param {unknown} v
 * @param {string|null} [fallback]
 * @returns {string|null}
 */
function toIso(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}

/** @returns {string} ahora mismo en ISO-8601 */
function nowIso() {
  return new Date().toISOString();
}

/**
 * Reconstruye una tarea leída del disco, tolerando campos corruptos o de una
 * versión antigua. Conserva campos desconocidos (por si otro módulo los añadió).
 * @param {any} raw
 * @returns {Task|null} null si el registro es inservible
 */
function sanitizeTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  if (!id) return null;

  return {
    ...raw,
    id,
    title: typeof raw.title === 'string' ? raw.title : '(sin título)',
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    workspace: typeof raw.workspace === 'string' ? raw.workspace : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    modelLabel:
      typeof raw.modelLabel === 'string' && raw.modelLabel.trim() ? raw.modelLabel.trim() : null,
    tier: ['cheap', 'balanced', 'strong'].includes(raw.tier) ? raw.tier : null,
    maxInvocations: toInt(raw.maxInvocations, 25),
    estimateTokens: toInt(raw.estimateTokens, 0),
    status: TASK_STATUSES.includes(raw.status) ? raw.status : 'pending',
    cascadeId:
      typeof raw.cascadeId === 'string' && raw.cascadeId.trim() ? raw.cascadeId.trim() : null,
    result: typeof raw.result === 'string' ? raw.result : null,
    usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : null,
    attempts: toInt(raw.attempts, 0),
    error: typeof raw.error === 'string' && raw.error ? raw.error : null,
    dependsOn: Array.isArray(raw.dependsOn)
      ? [...new Set(raw.dependsOn.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim()))]
      : [],
    createdAt: toIso(raw.createdAt, nowIso()),
    startedAt: toIso(raw.startedAt, null),
    finishedAt: toIso(raw.finishedAt, null),
  };
}

/* -------------------------------------------------------------------------- */
/* TaskStore                                                                   */
/* -------------------------------------------------------------------------- */

export class TaskStore {
  /** @type {string} */
  #path;
  /** @type {Map<string, Task>} */
  #tasks = new Map();
  /** @type {number} */
  #counter = 0;
  /** @type {boolean} */
  #loaded = false;
  /**
   * mtime del fichero en el momento de cargarlo. Sirve para detectar que OTRO
   * proceso lo ha modificado: con el MCP registrado a nivel de usuario, cada
   * sesión de Claude Code arranca su propio servidor, y todos comparten
   * state/tasks.json. Sin esta comprobación, el segundo proceso trabajaría
   * sobre una foto vieja y al guardar borraría las tareas del primero.
   */
  #loadedMtimeMs = 0;
  /** Cadena de escrituras: serializa los save() para que no se pisen. */
  #saveChain = Promise.resolve();

  /**
   * Aviso de la última carga (p. ej. fichero corrupto puesto en cuarentena).
   * @type {string|null}
   */
  loadWarning = null;

  /**
   * @param {{path: string}} opts Ruta del fichero JSON de la cola.
   */
  constructor({ path: filePath } = /** @type {any} */ ({})) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new TaskValidationError(
        'TaskStore: hace falta { path: "<ruta del fichero JSON de la cola>" }',
      );
    }
    this.#path = path.resolve(expandHome(filePath.trim()));
  }

  /** Ruta absoluta del fichero de la cola. @returns {string} */
  get path() {
    return this.#path;
  }

  /** ¿Ya se leyó el fichero? @returns {boolean} */
  get loaded() {
    return this.#loaded;
  }

  /** Número de tareas en memoria. @returns {number} */
  get size() {
    this.#ensureLoadedSync();
    return this.#tasks.size;
  }

  /* ---------------------------------------------------------------------- */
  /* Persistencia                                                            */
  /* ---------------------------------------------------------------------- */

  /**
   * Lee el fichero de la cola. Si no existe, arranca con una cola vacía
   * (es lo normal la primera vez).
   * @param {{force?: boolean}} [opts] force:true relee aunque ya estuviera cargado.
   * @returns {Promise<TaskStore>} this, para encadenar
   */
  async load({ force = false } = {}) {
    if (this.#loaded && !force) return this;
    let raw;
    try {
      raw = await fsp.readFile(this.#path, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.#applyState(null);
        return this;
      }
      throw new Error(
        `No se pudo leer la cola de tareas en ${this.#path}: ${err.message}`,
        { cause: err },
      );
    }
    this.#ingest(raw);
    return this;
  }

  /**
   * Escribe la cola en disco de forma ATÓMICA: vuelca a `<path>.tmp`, hace
   * fsync y renombra sobre el fichero real. Las llamadas concurrentes se
   * serializan para que no se pisen entre ellas.
   * @returns {Promise<void>}
   */
  async save() {
    // No persistir un estado vacío "fantasma" si nadie llegó a cargar.
    this.#ensureLoadedSync();
    const payload = this.#serialize();
    const run = this.#saveChain.then(
      () => this.#writeAtomic(payload),
      () => this.#writeAtomic(payload), // un fallo anterior no debe romper la cadena
    );
    this.#saveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /* ---------------------------------------------------------------------- */
  /* API de tareas                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Crea una tarea nueva en estado 'pending' y la persiste.
   * @param {{title: string, prompt: string, workspace: string, model?: string|null,
   *          maxInvocations?: number, estimateTokens?: number, dependsOn?: string[]}} input
   * @returns {Promise<Task>} la tarea creada (referencia viva)
   */
  async create(input = /** @type {any} */ ({})) {
    await this.#ensureLoaded();

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TaskValidationError('create: se esperaba un objeto con { title, prompt, workspace }');
    }

    // null/undefined se descartan para que actúen los valores por defecto.
    /** @type {Record<string, unknown>} */
    const cleaned = {};
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined && value !== null) cleaned[key] = value;
    }

    let parsed;
    try {
      parsed = CreateInputSchema.parse(cleaned);
    } catch (err) {
      if (err && Array.isArray(err.issues)) {
        throw new TaskValidationError(`Tarea inválida: ${formatZodError(err)}`, {
          issues: err.issues,
        });
      }
      throw err;
    }

    const workspace = normalizeWorkspace(parsed.workspace);
    const dependsOn = [...new Set(parsed.dependsOn)];
    for (const dep of dependsOn) {
      if (!this.#tasks.has(dep)) {
        throw new TaskValidationError(
          `dependsOn: la tarea "${dep}" no existe en la cola. ` +
            'Las dependencias deben crearse ANTES que la tarea que depende de ellas.',
        );
      }
    }

    const id = this.#nextId();
    const createdAt = nowIso();

    /** @type {Task} */
    const task = {
      id,
      title: parsed.title,
      prompt: parsed.prompt,
      workspace,
      model: parsed.model ?? null,
      modelLabel: null,
      tier: parsed.tier ?? null,
      maxInvocations: parsed.maxInvocations,
      estimateTokens: parsed.estimateTokens,
      status: 'pending',
      cascadeId: null,
      result: null,
      usage: null,
      attempts: 0,
      error: null,
      dependsOn,
      createdAt,
      startedAt: null,
      finishedAt: null,
    };

    this.#tasks.set(id, task);
    try {
      await this.save();
    } catch (err) {
      // Rollback: si no se pudo persistir, la tarea no existe.
      this.#tasks.delete(id);
      const n = idNumber(id);
      if (n !== null && this.#counter === n) this.#counter = n - 1;
      throw err;
    }
    return task;
  }

  /**
   * Devuelve una tarea por id (referencia viva) o null.
   * Método SÍNCRONO: carga el fichero de forma perezosa si hace falta.
   * @param {string} id
   * @returns {Task|null}
   */
  get(id) {
    this.#ensureLoadedSync();
    return this.#tasks.get(String(id ?? '').trim()) ?? null;
  }

  /**
   * Lista tareas ordenadas por id (orden de creación).
   * @param {{status?: TaskStatus|TaskStatus[]}} [filter]
   * @returns {Task[]}
   */
  list({ status } = {}) {
    this.#ensureLoadedSync();
    let items = [...this.#tasks.values()];

    if (status !== undefined && status !== null) {
      const wanted = Array.isArray(status) ? status : [status];
      for (const s of wanted) {
        if (!TASK_STATUSES.includes(s)) {
          throw new TaskValidationError(
            `list: estado "${s}" desconocido. Válidos: ${TASK_STATUSES.join(', ')}`,
          );
        }
      }
      items = items.filter((t) => wanted.includes(t.status));
    }

    return items.sort((a, b) => compareIds(a.id, b.id));
  }

  /**
   * Merge SUPERFICIAL del patch sobre la tarea y persiste.
   *
   * Además ajusta las marcas de tiempo salvo que el patch las traiga:
   *  - pasar a 'running' desde otro estado -> startedAt = ahora, finishedAt = null
   *  - pasar a un estado terminal          -> finishedAt = ahora
   *  - volver a 'pending' (reencolar)      -> startedAt = null, finishedAt = null
   *
   * @param {string} id
   * @param {Partial<Task>} patch
   * @returns {Promise<Task>} la tarea actualizada
   */
  async update(id, patch = {}) {
    await this.#ensureLoaded();

    const key = String(id ?? '').trim();
    const current = this.#tasks.get(key);
    if (!current) {
      throw new TaskNotFoundError(`No existe la tarea "${key}" en ${this.#path}`);
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TaskValidationError('update: el patch debe ser un objeto');
    }
    if ('id' in patch && patch.id !== key) {
      throw new TaskValidationError('update: el id de una tarea no se puede cambiar');
    }
    if ('status' in patch && !TASK_STATUSES.includes(/** @type {any} */ (patch.status))) {
      throw new TaskValidationError(
        `update: estado "${patch.status}" no válido. Válidos: ${TASK_STATUSES.join(', ')}`,
      );
    }

    /** @type {Task} */
    const next = { ...current, ...patch, id: key };

    if ('workspace' in patch) {
      next.workspace = normalizeWorkspace(/** @type {string} */ (patch.workspace));
    }

    if ('dependsOn' in patch) {
      if (!Array.isArray(patch.dependsOn)) {
        throw new TaskValidationError('update: dependsOn debe ser un array de ids');
      }
      const deps = [...new Set(
        patch.dependsOn
          .filter((d) => typeof d === 'string' && d.trim())
          .map((d) => d.trim()),
      )];
      for (const dep of deps) {
        if (dep === key) {
          throw new TaskValidationError('update: una tarea no puede depender de sí misma');
        }
        if (!this.#tasks.has(dep)) {
          throw new TaskValidationError(`update: la dependencia "${dep}" no existe en la cola`);
        }
      }
      if (this.#wouldCycle(key, deps)) {
        throw new TaskValidationError(
          `update: esas dependencias crean un ciclo con ${key}; la cola nunca podría avanzar`,
        );
      }
      next.dependsOn = deps;
    }

    // Marcas de tiempo automáticas (solo si el patch no las fija a mano).
    if ('status' in patch && patch.status !== current.status) {
      const st = /** @type {TaskStatus} */ (patch.status);
      if (st === 'running') {
        if (!('startedAt' in patch)) next.startedAt = nowIso();
        if (!('finishedAt' in patch)) next.finishedAt = null;
      } else if (TERMINAL_STATUSES.includes(st)) {
        if (!('finishedAt' in patch)) next.finishedAt = nowIso();
      } else if (st === 'pending') {
        if (!('startedAt' in patch)) next.startedAt = null;
        if (!('finishedAt' in patch)) next.finishedAt = null;
      }
    }

    this.#tasks.set(key, next);
    try {
      await this.save();
    } catch (err) {
      this.#tasks.set(key, current); // rollback
      throw err;
    }
    return next;
  }

  /**
   * Primera tarea 'pending' (por orden de creación) cuyas dependencias están
   * TODAS en 'done'. Las tareas bloqueadas (alguna dependencia en 'failed' o
   * 'cancelled', o inexistente) se SALTAN: marcarlas es trabajo de
   * resolveBlocked(), que sí es async y persiste. Ver decisión 2 arriba.
   *
   * @returns {Task|null}
   */
  nextRunnable() {
    this.#ensureLoadedSync();
    for (const task of this.list({ status: 'pending' })) {
      if (this.#dependencyState(task) === 'ready') return task;
    }
    return null;
  }

  /**
   * Tareas 'pending' bloqueadas por una dependencia fallida, cancelada o
   * inexistente, con el motivo. No modifica nada (síncrono).
   * @returns {{task: Task, reason: string}[]}
   */
  blockedTasks() {
    this.#ensureLoadedSync();
    const out = [];
    for (const task of this.list({ status: 'pending' })) {
      const reason = this.#blockReason(task);
      if (reason) out.push({ task, reason });
    }
    return out;
  }

  /**
   * Marca como 'failed' toda tarea 'pending' bloqueada por una dependencia en
   * 'failed'/'cancelled' o inexistente, con un error explicativo, y propaga en
   * cascada (quien dependía de la recién fallida también falla). Persiste una
   * sola vez al final.
   *
   * @returns {Promise<Task[]>} tareas marcadas como fallidas
   */
  async resolveBlocked() {
    await this.#ensureLoaded();

    /** @type {Task[]} */
    const changed = [];
    /** @type {Map<string, Task>} estado previo para hacer rollback */
    const snapshots = new Map();

    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const task of this.list({ status: 'pending' })) {
        const reason = this.#blockReason(task);
        if (!reason) continue;
        if (!snapshots.has(task.id)) snapshots.set(task.id, { ...task });
        task.status = 'failed';
        task.error = reason;
        task.finishedAt = nowIso();
        changed.push(task);
        progressed = true; // puede bloquear a su vez a otras: otra vuelta
      }
    }

    if (changed.length > 0) {
      try {
        await this.save();
      } catch (err) {
        for (const [id, snap] of snapshots) this.#tasks.set(id, snap);
        throw err;
      }
    }
    return changed;
  }

  /**
   * Recuento de tareas por estado.
   * @returns {{pending:number,running:number,done:number,failed:number,
   *            deferred:number,cancelled:number,total:number}}
   */
  stats() {
    this.#ensureLoadedSync();
    /** @type {any} */
    const out = { total: 0 };
    for (const s of TASK_STATUSES) out[s] = 0;
    for (const task of this.#tasks.values()) {
      if (out[task.status] === undefined) out[task.status] = 0;
      out[task.status] += 1;
      out.total += 1;
    }
    // Orden de claves estable y legible.
    return {
      pending: out.pending,
      running: out.running,
      done: out.done,
      failed: out.failed,
      deferred: out.deferred,
      cancelled: out.cancelled,
      total: out.total,
    };
  }

  /**
   * Vacía la cola.
   * - keepDone:false (por defecto) borra TODO y reinicia el contador a T-0001.
   * - keepDone:true  conserva las tareas en 'done' y mantiene el contador, para
   *   que los ids nuevos nunca choquen con los conservados.
   *
   * @param {{keepDone?: boolean}} [opts]
   * @returns {Promise<{removed: number, kept: number}>}
   */
  async reset({ keepDone = false } = {}) {
    await this.#ensureLoaded();

    const prevTasks = this.#tasks;
    const prevCounter = this.#counter;

    const kept = keepDone ? this.list({ status: 'done' }) : [];
    const removed = this.#tasks.size - kept.length;

    this.#tasks = new Map(kept.map((t) => [t.id, t]));
    if (this.#tasks.size === 0) this.#counter = 0;

    try {
      await this.save();
    } catch (err) {
      this.#tasks = prevTasks;
      this.#counter = prevCounter;
      throw err;
    }
    return { removed, kept: kept.length };
  }

  /* ---------------------------------------------------------------------- */
  /* Interno                                                                 */
  /* ---------------------------------------------------------------------- */

  /** Carga perezosa para métodos async. */
  /**
   * ¿Ha tocado el fichero otro proceso desde que lo cargamos?
   * Comparar mtime es barato (un stat) y no necesita bloqueos.
   * @returns {boolean}
   */
  /** Guarda la mtime actual del fichero como referencia de "lo que tenemos cargado". */
  #stampMtime() {
    try {
      this.#loadedMtimeMs = fs.statSync(this.#path).mtimeMs;
    } catch {
      this.#loadedMtimeMs = 0; // aún no existe: la primera escritura lo sellará
    }
  }

  #isStale() {
    if (!this.#loaded) return true;
    try {
      const { mtimeMs } = fs.statSync(this.#path);
      return mtimeMs !== this.#loadedMtimeMs;
    } catch (err) {
      // Si el fichero ya no está, lo que tengamos en memoria es lo mejor que hay.
      if (err && err.code === 'ENOENT') return false;
      return false;
    }
  }

  async #ensureLoaded() {
    if (!this.#loaded || this.#isStale()) await this.load({ force: true });
  }

  /**
   * Carga perezosa para métodos síncronos. Usa readFileSync a propósito: es
   * preferible un bloqueo de milisegundos a devolver una cola vacía falsa.
   */
  #ensureLoadedSync() {
    if (this.#loaded && !this.#isStale()) return;
    let raw;
    try {
      raw = fs.readFileSync(this.#path, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.#applyState(null);
        return;
      }
      throw new Error(
        `No se pudo leer la cola de tareas en ${this.#path}: ${err.message}`,
        { cause: err },
      );
    }
    this.#ingest(raw);
  }

  /**
   * Parsea el contenido del fichero. Si el JSON está corrupto, aparta el
   * fichero con sufijo `.corrupt-<ts>` y arranca vacío: es preferible seguir
   * operando (con el aviso en loadWarning) a que el servidor no levante.
   * @param {string} raw
   */
  #ingest(raw) {
    let data = null;
    try {
      data = raw.trim() ? JSON.parse(raw) : null;
    } catch (err) {
      const backup = `${this.#path}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.#path, backup);
      } catch {
        /* si ni siquiera se puede apartar, seguimos igualmente */
      }
      this.loadWarning =
        `La cola de tareas ${this.#path} tenía JSON inválido (${err.message}). ` +
        `Se apartó una copia en ${backup} y se arrancó con la cola vacía.`;
      console.warn(`[store] ${this.loadWarning}`);
      data = null;
    }
    this.#applyState(data);
  }

  /**
   * Vuelca el objeto leído del disco al estado en memoria.
   * @param {any} data
   */
  #applyState(data) {
    // Sella la mtime con la que se corresponde este estado en memoria, para
    // que #isStale() pueda detectar escrituras de otros procesos.
    this.#stampMtime();
    /** @type {Map<string, Task>} */
    const tasks = new Map();
    let counter = 0;

    if (data && typeof data === 'object') {
      const rawTasks = Array.isArray(data.tasks)
        ? data.tasks
        : data.tasks && typeof data.tasks === 'object'
          ? Object.values(data.tasks)
          : [];

      for (const item of rawTasks) {
        const task = sanitizeTask(item);
        if (!task || tasks.has(task.id)) continue;
        tasks.set(task.id, task);
        const n = idNumber(task.id);
        if (n !== null && n > counter) counter = n;
      }

      const saved = Number(data.counter);
      if (Number.isFinite(saved) && saved > counter) counter = Math.trunc(saved);
    }

    this.#tasks = tasks;
    this.#counter = counter;
    this.#loaded = true;
  }

  /** @returns {string} JSON completo, ya formateado */
  #serialize() {
    const tasks = [...this.#tasks.values()].sort((a, b) => compareIds(a.id, b.id));
    return `${JSON.stringify(
      {
        version: FILE_VERSION,
        counter: this.#counter,
        updatedAt: nowIso(),
        tasks,
      },
      null,
      2,
    )}\n`;
  }

  /**
   * Escritura atómica real: tmp -> fsync -> rename.
   * @param {string} json
   * @returns {Promise<void>}
   */
  async #writeAtomic(json) {
    // Temporal único por proceso: con `--scope user` puede haber varias
    // sesiones de Claude Code, cada una con su servidor MCP, escribiendo el
    // mismo tasks.json. Un nombre fijo haría que dos procesos usaran el mismo
    // .tmp y el rename dejara un fichero mezclado.
    const tmp = `${this.#path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      await fsp.mkdir(path.dirname(this.#path), { recursive: true });
      const handle = await fsp.open(tmp, 'w');
      try {
        await handle.writeFile(json, 'utf8');
        try {
          await handle.sync();
        } catch {
          /* algunos sistemas de ficheros no soportan fsync: no es fatal */
        }
      } finally {
        await handle.close();
      }
      await fsp.rename(tmp, this.#path);
      // Re-sellar: el fichero que hay en disco es exactamente el nuestro, así
      // que no debe considerarse "modificado por otro" en la próxima lectura.
      this.#stampMtime();
    } catch (err) {
      try {
        await fsp.unlink(tmp);
      } catch {
        /* el temporal puede no existir */
      }
      throw new Error(
        `No se pudo guardar la cola de tareas en ${this.#path}: ${err.message}`,
        { cause: err },
      );
    }
  }

  /** @returns {string} siguiente id libre, 'T-0001', 'T-0002', ... */
  #nextId() {
    let n = this.#counter;
    let id;
    do {
      n += 1;
      id = `T-${String(n).padStart(4, '0')}`;
    } while (this.#tasks.has(id));
    this.#counter = n;
    return id;
  }

  /**
   * Estado de las dependencias de una tarea.
   * @param {Task} task
   * @returns {'ready'|'waiting'|'blocked'}
   */
  #dependencyState(task) {
    let waiting = false;
    for (const dep of task.dependsOn) {
      const d = this.#tasks.get(dep);
      if (!d) return 'blocked'; // dependencia inexistente: nunca llegará a 'done'
      if (d.status === 'done') continue;
      if (BLOCKING_STATUSES.includes(d.status)) return 'blocked';
      waiting = true; // pending / running / deferred
    }
    return waiting ? 'waiting' : 'ready';
  }

  /**
   * Motivo por el que una tarea está bloqueada, o null si no lo está.
   * @param {Task} task
   * @returns {string|null}
   */
  #blockReason(task) {
    /** @type {string[]} */
    const missing = [];
    /** @type {string[]} */
    const broken = [];
    for (const dep of task.dependsOn) {
      const d = this.#tasks.get(dep);
      if (!d) missing.push(dep);
      else if (BLOCKING_STATUSES.includes(d.status)) broken.push(`${dep} (${d.status})`);
    }
    if (missing.length === 0 && broken.length === 0) return null;

    const parts = [];
    if (broken.length > 0) parts.push(`dependencias que no terminarán bien: ${broken.join(', ')}`);
    if (missing.length > 0) parts.push(`dependencias inexistentes: ${missing.join(', ')}`);
    return `Tarea bloqueada, no se despachará: ${parts.join('; ')}.`;
  }

  /**
   * ¿Asignar `deps` a la tarea `id` crearía un ciclo de dependencias?
   * @param {string} id
   * @param {string[]} deps
   * @returns {boolean}
   */
  #wouldCycle(id, deps) {
    const seen = new Set();
    const stack = [...deps];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === id) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const t = this.#tasks.get(cur);
      if (t) stack.push(...t.dependsOn);
    }
    return false;
  }
}

export default TaskStore;
