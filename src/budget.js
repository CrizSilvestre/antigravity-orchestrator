/**
 * budget.js — Control de presupuesto de tokens del orquestador.
 *
 * FILOSOFÍA (importante, no es un detalle de implementación):
 *
 *   Esto es un control de ADMISIÓN, no un interruptor de emergencia.
 *   Nunca se mata una tarea a mitad: se decide ANTES de lanzarla si cabe
 *   entera en lo que queda de presupuesto. Si no cabe, la tarea se difiere
 *   y se reintenta cuando la ventana deslizante libere tokens.
 *
 *   - Ventana DESLIZANTE de `windowHours` (por defecto 5 h, que es la ventana
 *     de límites de Antigravity). Las entradas más viejas que la ventana
 *     dejan de contar automáticamente.
 *   - `reservePct` (0.15 por defecto) es un colchón INTOCABLE. Una tarea sólo
 *     se admite si  usado + estimación <= budgetTokens * (1 - reservePct).
 *     Ese colchón es justo lo que garantiza que una tarea ya admitida pueda
 *     terminar aunque consuma más de lo estimado.
 *   - `perTaskCapTokens` rechaza tareas demasiado grandes: no se difieren,
 *     hay que trocearlas.
 *
 * OJO CON `budgetTokens`:
 *   Es una cifra AUTOIMPUESTA que fija el usuario, no una lectura de la cuota
 *   real de Google. Aquí llevamos CONTABILIDAD PROPIA sumando el `modelUsage`
 *   de las trayectorias: sirve para repartir el gasto a lo largo del día.
 *
 *   La cuota REAL del plan sí es legible, pero NO desde este módulo: está en
 *   `GetCascadeModelConfigData` -> `quotaInfo.remainingFraction` / `resetTime`
 *   (ver docs/ANTIGRAVITY_API.md §10), y la consulta models.js. El runner
 *   aplica las dos capas: primero la cuota real (`quotaFloor`), luego este
 *   presupuesto. (`FetchQuotaStatus`/`GetPlanStatus` sí dan 404 en el servidor
 *   local: son cloud-side. De ahí venía la confusión inicial.)
 *
 * Persistencia: JSON en `statePath` con { version, config, entries }.
 * Escritura atómica (fichero temporal + rename) y poda de entradas de más de
 * 7 días en cada guardado.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { statSync, readFileSync } from 'node:fs';
import { z } from 'zod';

/* ------------------------------------------------------------------ *
 * Constantes
 * ------------------------------------------------------------------ */

/**
 * Configuración por defecto del presupuesto.
 *
 * `minEstimateTokens` = 40 000 no es un número inventado: está calibrado con
 * una medición real contra Antigravity 2.0.11. Una tarea trivial ("crea un
 * fichero hola.txt") consumió ~33,3k tokens de input y ~350 de output, porque
 * el system prompt de Antigravity pesa por sí solo ~28k tokens (32,5k de esos
 * 33,3k fueron cache-read). Conclusión: NINGUNA tarea, por tonta que sea,
 * cuesta menos de ~33k; 40k deja un margen razonable sobre ese suelo.
 *
 * @type {Readonly<{windowHours:number,budgetTokens:number,reservePct:number,perTaskCapTokens:number,minEstimateTokens:number}>}
 */
export const DEFAULT_CONFIG = Object.freeze({
  windowHours: 5,
  budgetTokens: 2_000_000,
  reservePct: 0.15,
  perTaskCapTokens: 400_000,
  minEstimateTokens: 40_000,
});

/** Las entradas de contabilidad se podan a los 7 días. */
const ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Cuántas tareas completadas entran en la media móvil. */
const MOVING_AVERAGE_SAMPLES = 10;

/** Margen de seguridad sobre la media móvil (30 %). */
const MOVING_AVERAGE_MARGIN = 1.3;

/** Versión del formato del fichero de estado. */
const STATE_VERSION = 1;

const NUMBER_FORMAT = new Intl.NumberFormat('es-ES');

/* ------------------------------------------------------------------ *
 * Esquemas de validación (zod)
 * ------------------------------------------------------------------ */

const configSchema = z.object({
  windowHours: z.number().min(0.05).max(720),
  budgetTokens: z.number().int().min(1),
  reservePct: z.number().min(0).max(0.9),
  perTaskCapTokens: z.number().int().min(1),
  minEstimateTokens: z.number().int().min(0),
});

const usageSchema = z.object({
  inputTokens: z.number().min(0),
  outputTokens: z.number().min(0),
  cacheReadTokens: z.number().min(0),
  total: z.number().min(0),
});

const entrySchema = z.object({
  taskId: z.string().min(1),
  at: z.number().int().min(0),
  usage: usageSchema,
});

/* ------------------------------------------------------------------ *
 * Utilidades internas
 * ------------------------------------------------------------------ */

/**
 * Convierte a número no negativo. Acepta strings porque la API de Antigravity
 * devuelve inputTokens/outputTokens como STRING (ver docs §3).
 * @param {unknown} value
 * @param {number} [fallback=0]
 * @returns {number}
 */
function toNonNegativeNumber(value, fallback = 0) {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/**
 * Normaliza el `usage` que devuelve summarizeTrajectory().
 *
 * Nota: `cacheReadTokens` es un SUBCONJUNTO de `inputTokens` (en la medición
 * real, 32,5k de los 33,3k de input eran cache-read), así que NUNCA se suma
 * aparte al total; sólo se guarda como información.
 *
 * @param {{inputTokens?:unknown,outputTokens?:unknown,cacheReadTokens?:unknown,total?:unknown}|null|undefined} usage
 * @returns {{inputTokens:number,outputTokens:number,cacheReadTokens:number,total:number}}
 */
function normalizeUsage(usage) {
  const src = usage && typeof usage === 'object' ? usage : {};
  const inputTokens = Math.round(toNonNegativeNumber(src.inputTokens));
  const outputTokens = Math.round(toNonNegativeNumber(src.outputTokens));
  const cacheReadTokens = Math.round(toNonNegativeNumber(src.cacheReadTokens));
  const declaredTotal = Math.round(toNonNegativeNumber(src.total));
  const total = declaredTotal > 0 ? declaredTotal : inputTokens + outputTokens;
  return { inputTokens, outputTokens, cacheReadTokens, total };
}

/**
 * Normaliza un parche de configuración venido del disco o del usuario:
 * descarta claves desconocidas, convierte strings a número y redondea los
 * campos que son cuentas de tokens.
 * @param {Record<string, unknown>|null|undefined} patch
 * @returns {Partial<typeof DEFAULT_CONFIG>}
 */
function normalizeConfigPatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  /** @type {Record<string, number>} */
  const out = {};
  const integerKeys = ['budgetTokens', 'perTaskCapTokens', 'minEstimateTokens'];
  const floatKeys = ['windowHours', 'reservePct'];
  for (const key of [...integerKeys, ...floatKeys]) {
    if (!(key in patch)) continue;
    const raw = /** @type {Record<string, unknown>} */ (patch)[key];
    const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
    if (!Number.isFinite(n)) continue;
    out[key] = integerKeys.includes(key) ? Math.round(n) : n;
  }
  return out;
}

/**
 * Formatea tokens para los mensajes en español (1234567 -> "1.234.567").
 * @param {number} n
 * @returns {string}
 */
function fmt(n) {
  return NUMBER_FORMAT.format(Math.round(Number.isFinite(n) ? n : 0));
}

/**
 * Formatea un instante para los mensajes al usuario.
 * @param {number} ts
 * @returns {string}
 */
function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleString('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

/**
 * Aviso por stderr. NUNCA por stdout: en un servidor MCP stdout es el
 * canal del protocolo y escribir ahí lo rompe.
 * @param {string} message
 */
function warn(message) {
  process.stderr.write(`[budget] ${message}\n`);
}

/* ------------------------------------------------------------------ *
 * Tipos JSDoc públicos
 * ------------------------------------------------------------------ */

/**
 * @typedef {Object} BudgetConfig
 * @property {number} windowHours     Tamaño de la ventana deslizante en horas.
 * @property {number} budgetTokens    Techo autoimpuesto de tokens por ventana.
 * @property {number} reservePct      Fracción intocable del presupuesto (0..0.9).
 * @property {number} perTaskCapTokens Estimación máxima admitida por tarea.
 * @property {number} minEstimateTokens Suelo de estimación por tarea.
 */

/**
 * @typedef {Object} TokenUsage
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} total
 */

/**
 * @typedef {Object} BudgetEntry
 * @property {string} taskId
 * @property {number} at      Epoch ms del momento en que se contabilizó.
 * @property {TokenUsage} usage
 */

/**
 * @typedef {Object} UsedInWindow
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} total
 * @property {BudgetEntry[]} entries  Entradas vivas dentro de la ventana.
 * @property {number} count           Número de entradas vivas (comodidad).
 */

/**
 * @typedef {Object} DispatchVerdict
 * @property {boolean} ok
 * @property {string|null} reason      Motivo EN ESPAÑOL cuando ok === false.
 * @property {number} estimate         Tokens estimados para la tarea.
 * @property {number} remaining        Tokens libres (puede ser negativo si se pasó).
 * @property {number|null} retryAfterMs ms hasta reintentar; null = reintentar no sirve.
 */

/* ------------------------------------------------------------------ *
 * Budget
 * ------------------------------------------------------------------ */

export class Budget {
  /** @type {string} */
  #statePath;
  /** @type {BudgetConfig} */
  #config;
  /** @type {BudgetEntry[]} */
  #entries = [];
  /** @type {boolean} */
  #loaded = false;
  /**
   * mtime del estado al cargarlo. Con el MCP a nivel de usuario cada sesión de
   * Claude Code levanta su propio servidor, y todos comparten budget.json: sin
   * esto, un proceso con la foto vieja borraría el consumo apuntado por otro y
   * el control de admisión decidiría con números falsos.
   */
  #loadedMtimeMs = 0;
  /** @type {Promise<void>} Cadena para serializar escrituras. */
  #saveChain = Promise.resolve();

  /**
   * @param {Object} options
   * @param {string} options.statePath Ruta del JSON de estado.
   * @param {Partial<BudgetConfig>} [options.config] Configuración inicial.
   *   Sirve de semilla: si el fichero de estado ya existe, MANDA lo que hay
   *   en el fichero (que refleja los setConfig() explícitos del usuario).
   */
  constructor({ statePath, config } = /** @type {any} */ ({})) {
    if (typeof statePath !== 'string' || statePath.trim() === '') {
      throw new Error('Budget: hace falta "statePath" (ruta del JSON de estado).');
    }
    this.#statePath = statePath;

    const seeded = { ...DEFAULT_CONFIG, ...normalizeConfigPatch(config) };
    const parsed = configSchema.safeParse(seeded);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Budget: configuración inicial inválida (${detail}).`);
    }
    this.#config = parsed.data;
  }

  /** @returns {string} Ruta del fichero de estado. */
  get statePath() {
    return this.#statePath;
  }

  /** @returns {boolean} true si ya se llamó a load(). */
  get loaded() {
    return this.#loaded;
  }

  /**
   * Configuración vigente (copia congelada; para cambiarla usa setConfig()).
   * @returns {BudgetConfig}
   */
  get config() {
    return Object.freeze({ ...this.#config });
  }

  /**
   * Carga el estado del disco. Si el fichero no existe, arranca con los
   * valores por defecto y lo crea. Si el fichero está corrupto, lo aparta con
   * sufijo `.corrupt-<ts>` y arranca limpio (mejor perder contabilidad vieja
   * que quedarse sin servicio).
   * @returns {Promise<Budget>} this
   */
  /**
   * Vuelca al estado en memoria el objeto ya parseado del fichero.
   * Extraído de load() para que la recarga síncrona use exactamente la misma
   * lógica de validación y no se desincronicen con el tiempo.
   * @param {any} data
   */
  #applyData(data) {
    if (!data || typeof data !== 'object') return;

    const merged = { ...this.#config, ...normalizeConfigPatch(data.config) };
    const parsedCfg = configSchema.safeParse(merged);
    if (parsedCfg.success) {
      this.#config = parsedCfg.data;
    } else {
      warn('La configuración guardada no es válida; mantengo la que tenía en memoria.');
    }

    const rawEntries = Array.isArray(data.entries) ? data.entries : [];
    /** @type {BudgetEntry[]} */
    const entries = [];
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object') continue;
      const candidate = {
        taskId: typeof item.taskId === 'string' && item.taskId ? item.taskId : 'sin-id',
        at: Math.round(toNonNegativeNumber(item.at)),
        usage: normalizeUsage(item.usage),
      };
      const ok = entrySchema.safeParse(candidate);
      if (ok.success) entries.push(ok.data);
    }
    entries.sort((a, b) => a.at - b.at);
    this.#entries = entries;
  }

  /**
   * Relee el estado del disco de forma SÍNCRONA si otro proceso lo ha tocado.
   *
   * Los métodos de lectura (usedInWindow, canDispatch, snapshot...) son
   * síncronos por contrato, así que aquí no vale un await. Un readFileSync de
   * un JSON pequeño cuesta microsegundos, y la alternativa —decidir la
   * admisión con un consumo desactualizado— es justo lo que este módulo
   * existe para evitar: otra sesión podría haber gastado la cuota.
   */
  #refreshIfStale() {
    if (!this.#loaded || !this.#isStale()) return;
    try {
      const raw = readFileSync(this.#statePath, 'utf8');
      this.#applyData(JSON.parse(raw));
      this.#stampMtime();
    } catch {
      // Si no se puede releer (fichero a medio escribir, permisos), nos
      // quedamos con lo que hay en memoria: es mejor que reventar.
    }
  }

  /** Sella la mtime del estado que tenemos cargado en memoria. */
  #stampMtime() {
    try {
      this.#loadedMtimeMs = statSync(this.#statePath).mtimeMs;
    } catch {
      this.#loadedMtimeMs = 0;
    }
  }

  /** ¿Ha escrito otro proceso desde que cargamos? */
  #isStale() {
    if (!this.#loaded) return true;
    try {
      return statSync(this.#statePath).mtimeMs !== this.#loadedMtimeMs;
    } catch {
      return false;
    }
  }

  async load() {
    /** @type {string} */
    let raw;
    try {
      raw = await readFile(this.#statePath, 'utf8');
    } catch (err) {
      const e = /** @type {NodeJS.ErrnoException} */ (err);
      if (e && e.code === 'ENOENT') {
        // Primer arranque: creamos el fichero con los defaults.
        this.#loaded = true;
    this.#stampMtime();
        await this.save();
        return this;
      }
      throw new Error(
        `Budget: no se pudo leer el estado en ${this.#statePath}: ${e?.message ?? String(err)}`,
        { cause: err },
      );
    }

    /** @type {any} */
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      const backup = `${this.#statePath}.corrupt-${Date.now()}`;
      try {
        await rename(this.#statePath, backup);
        warn(`Estado corrupto; lo he apartado en ${backup} y arranco con los valores por defecto.`);
      } catch {
        warn('Estado corrupto y no he podido apartarlo; arranco con los valores por defecto.');
      }
      data = null;
    }

    this.#applyData(data);

    this.#loaded = true;
    this.#stampMtime();
    return this;
  }

  /**
   * Guarda el estado en disco de forma ATÓMICA (tmp + rename) y podando
   * entradas de más de 7 días. Las escrituras se serializan entre sí.
   * @returns {Promise<void>}
   */
  async save() {
    const run = () => this.#writeState();
    this.#saveChain = this.#saveChain.then(run, run);
    return this.#saveChain;
  }

  /**
   * Cambia la configuración (parche parcial), la valida y la persiste.
   * @param {Partial<BudgetConfig>} patch
   * @returns {Promise<BudgetConfig>} la configuración resultante
   */
  async setConfig(patch) {
    const clean = normalizeConfigPatch(patch);
    if (Object.keys(clean).length === 0) {
      throw new Error(
        'Budget.setConfig: no has pasado ningún campo válido. Acepta windowHours, ' +
          'budgetTokens, reservePct, perTaskCapTokens y minEstimateTokens.',
      );
    }
    const parsed = configSchema.safeParse({ ...this.#config, ...clean });
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Budget.setConfig: configuración inválida (${detail}).`);
    }
    this.#config = parsed.data;
    await this.save();
    return this.config;
  }

  /**
   * Contabiliza el consumo real de una tarea terminada.
   * @param {Object} record
   * @param {string} record.taskId
   * @param {Partial<TokenUsage>} record.usage  El `usage` de summarizeTrajectory().
   * @param {number} [record.at] Epoch ms; por defecto, ahora.
   * @returns {Promise<BudgetEntry>} la entrada guardada
   */
  async record({ taskId, usage, at } = /** @type {any} */ ({})) {
    await this.#ensureLoaded();

    const entry = {
      taskId: typeof taskId === 'string' && taskId.trim() ? taskId.trim() : 'sin-id',
      at: Math.round(toNonNegativeNumber(at, Date.now())),
      usage: normalizeUsage(usage),
    };
    const parsed = entrySchema.safeParse(entry);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Budget.record: entrada inválida (${detail}).`);
    }

    const last = this.#entries[this.#entries.length - 1];
    this.#entries.push(parsed.data);
    // Sólo reordenamos si llega algo fuera de orden (registro retroactivo).
    if (last && last.at > parsed.data.at) this.#entries.sort((a, b) => a.at - b.at);

    await this.save();
    return parsed.data;
  }

  /**
   * Consumo acumulado dentro de la ventana deslizante.
   * @param {number} [now=Date.now()]
   * @returns {UsedInWindow}
   */
  usedInWindow(now = Date.now()) {
    this.#refreshIfStale();
    const from = now - this.#windowMs();
    const entries = this.#entries.filter((e) => e.at > from && e.at <= now + 1000);
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let total = 0;
    for (const e of entries) {
      input += e.usage.inputTokens;
      output += e.usage.outputTokens;
      cacheRead += e.usage.cacheReadTokens;
      total += e.usage.total;
    }
    return {
      input,
      output,
      cacheRead,
      total,
      entries: entries.map((e) => ({ ...e, usage: { ...e.usage } })),
      count: entries.length,
    };
  }

  /**
   * Tokens libres: presupuesto - usado - reserva.
   * Puede salir NEGATIVO si en algún momento se gastó más de lo estimado
   * (justo lo que el colchón está ahí para absorber).
   * @param {number} [now=Date.now()]
   * @returns {number}
   */
  remaining(now = Date.now()) {
    return this.#usableTokens() - this.usedInWindow(now).total;
  }

  /**
   * Estimación de coste de una tarea, en tokens.
   *
   * max( task.estimateTokens , media móvil de las 10 últimas tareas * 1.3 ,
   *      minEstimateTokens )
   *
   * El suelo `minEstimateTokens` es imprescindible: el system prompt de
   * Antigravity ya cuesta ~28k tokens por tarea, así que estimar menos que eso
   * sería mentirse (ver comentario de DEFAULT_CONFIG).
   *
   * @param {{estimateTokens?:number}|null|undefined} task
   * @returns {number}
   */
  estimate(task) {
    const asked = toNonNegativeNumber(task && typeof task === 'object' ? task.estimateTokens : 0);
    const average = this.#movingAverage();
    // El suelo por historia se ACOTA al tope por tarea. Sin ese techo, un par
    // de tareas caras (cada paso del planner reenvía el contexto entero) inflan
    // la media, y como aquí se usa con Math.max la estimación crece sin límite:
    // llegaría un punto en que ninguna tarea "cabe" y la cola se atasca entera
    // aunque quede presupuesto de sobra.
    const fromHistory =
      average > 0 ? Math.min(average * MOVING_AVERAGE_MARGIN, this.#config.perTaskCapTokens) : 0;
    return Math.round(Math.max(asked, fromHistory, this.#config.minEstimateTokens));
  }

  /**
   * ¿Cabe esta tarea ENTERA en lo que queda de presupuesto?
   * Este es el único punto donde se decide lanzar o no: nunca se corta una
   * tarea a mitad, se corta ANTES de empezar.
   *
   * @param {{estimateTokens?:number, id?:string, title?:string}|null|undefined} task
   * @param {number} [now=Date.now()]
   * @returns {DispatchVerdict}
   */
  canDispatch(task, now = Date.now()) {
    const estimate = this.estimate(task);
    const used = this.usedInWindow(now);
    const usable = this.#usableTokens();
    const remaining = usable - used.total;
    const cfg = this.#config;

    if (!this.#loaded) {
      return {
        ok: false,
        reason:
          'El presupuesto todavía no se ha cargado desde disco: llama a load() antes de ' +
          'despachar. No admito tareas a ciegas porque me arriesgaría a pasarme del límite.',
        estimate,
        remaining,
        retryAfterMs: 0,
      };
    }

    // 1) Demasiado grande para una sola tarea: esperar no arregla nada.
    if (estimate > cfg.perTaskCapTokens) {
      return {
        ok: false,
        reason:
          `La tarea es demasiado grande y hay que trocearla: se estiman ${fmt(estimate)} tokens ` +
          `y el tope por tarea (perTaskCapTokens) es de ${fmt(cfg.perTaskCapTokens)}. ` +
          'Divídela en subtareas más pequeñas.',
        estimate,
        remaining,
        retryAfterMs: null,
      };
    }

    // 2) No cabe ni con la ventana completamente vacía.
    if (estimate > usable) {
      return {
        ok: false,
        reason:
          `La tarea no cabe ni con la ventana vacía: se estiman ${fmt(estimate)} tokens y el ` +
          `presupuesto utilizable es de ${fmt(usable)} (${fmt(cfg.budgetTokens)} menos un ` +
          `${this.#reservePctLabel()} % de reserva). Sube budgetTokens, baja reservePct o ` +
          'trocea la tarea.',
        estimate,
        remaining,
        retryAfterMs: null,
      };
    }

    // 3) No cabe AHORA, pero cabrá cuando expiren entradas de la ventana.
    if (estimate > remaining) {
      const needed = estimate - remaining;
      const resetAt = this.windowResetAt(now, needed);
      const retryAfterMs = Math.max(0, Math.round(resetAt - now));
      return {
        ok: false,
        reason:
          `No cabe en la ventana de ${cfg.windowHours} h: quedan ${fmt(Math.max(0, remaining))} ` +
          `tokens libres (usados ${fmt(used.total)} de ${fmt(usable)} utilizables, con un ` +
          `${this.#reservePctLabel()} % de reserva intocable) y esta tarea necesita ` +
          `${fmt(estimate)}. Se podrá lanzar a partir de las ${fmtTime(resetAt)}.`,
        estimate,
        remaining,
        retryAfterMs,
      };
    }

    // 4) Cabe entera, con el colchón intacto.
    return { ok: true, reason: null, estimate, remaining, retryAfterMs: 0 };
  }

  /**
   * Momento en que la ventana deslizante libera presupuesto.
   *
   * Sin `neededTokens`: cuándo expira la entrada MÁS ANTIGUA de la ventana.
   * Con `neededTokens`: cuándo habrán expirado suficientes entradas como para
   * liberar esa cantidad (que es lo que usa canDispatch para el retryAfterMs).
   *
   * @param {number} [now=Date.now()]
   * @param {number} [neededTokens=0]
   * @returns {number} epoch ms
   */
  windowResetAt(now = Date.now(), neededTokens = 0) {
    this.#refreshIfStale();
    const windowMs = this.#windowMs();
    const inWindow = this.usedInWindow(now).entries;
    if (inWindow.length === 0) return now; // nada que esperar: la ventana está vacía

    const needed = toNonNegativeNumber(neededTokens);
    if (needed <= 0) return inWindow[0].at + windowMs;

    let freed = 0;
    for (const entry of inWindow) {
      freed += entry.usage.total;
      if (freed >= needed) return entry.at + windowMs;
    }
    // Ni vaciando la ventana entera se libera lo pedido: al menos, cuando
    // caduque todo el presupuesto estará libre por completo.
    return inWindow[inWindow.length - 1].at + windowMs;
  }

  /**
   * Foto del estado, pensada para mostrársela al usuario desde una tool MCP.
   * @param {number} [now=Date.now()]
   * @returns {{config:BudgetConfig, used:UsedInWindow, usable:number, remaining:number,
   *            usedPct:number, windowResetAt:number|null, movingAverage:number,
   *            totalEntries:number, statePath:string, loaded:boolean}}
   */
  snapshot(now = Date.now()) {
    this.#refreshIfStale();
    const used = this.usedInWindow(now);
    const usable = this.#usableTokens();
    return {
      config: this.config,
      used,
      usable,
      remaining: usable - used.total,
      usedPct: usable > 0 ? Math.round((used.total / usable) * 1000) / 10 : 100,
      windowResetAt: used.count > 0 ? this.windowResetAt(now) : null,
      movingAverage: Math.round(this.#movingAverage()),
      totalEntries: this.#entries.length,
      statePath: this.#statePath,
      loaded: this.#loaded,
    };
  }

  /* ---------------------------------------------------------------- *
   * Privado
   * ---------------------------------------------------------------- */

  /** @returns {number} duración de la ventana en ms */
  #windowMs() {
    return this.#config.windowHours * 60 * 60 * 1000;
  }

  /** @returns {number} presupuesto realmente gastable (sin tocar la reserva) */
  #usableTokens() {
    return Math.floor(this.#config.budgetTokens * (1 - this.#config.reservePct));
  }

  /** @returns {string} la reserva en porcentaje, para los mensajes */
  #reservePctLabel() {
    return String(Math.round(this.#config.reservePct * 1000) / 10);
  }

  /**
   * Media de tokens de las últimas tareas contabilizadas (con consumo > 0).
   * @returns {number}
   */
  #movingAverage() {
    const samples = [];
    for (let i = this.#entries.length - 1; i >= 0 && samples.length < MOVING_AVERAGE_SAMPLES; i--) {
      const total = this.#entries[i].usage.total;
      if (total > 0) samples.push(total);
    }
    if (samples.length === 0) return 0;
    return samples.reduce((a, b) => a + b, 0) / samples.length;
  }

  /** Carga perezosa antes de tocar el fichero, para no pisar lo que ya hay. */
  async #ensureLoaded() {
    if (!this.#loaded || this.#isStale()) await this.load();
  }

  /**
   * Escritura real del estado: poda + tmp + rename.
   * @returns {Promise<void>}
   */
  async #writeState() {
    const cutoff = Date.now() - ENTRY_TTL_MS;
    this.#entries = this.#entries.filter((e) => e.at > cutoff);

    const payload = {
      version: STATE_VERSION,
      config: this.#config,
      entries: this.#entries,
    };
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpPath = `${this.#statePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

    try {
      await mkdir(dirname(this.#statePath), { recursive: true });
      await writeFile(tmpPath, json, 'utf8');
      await rename(tmpPath, this.#statePath);
      this.#stampMtime();
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      const e = /** @type {NodeJS.ErrnoException} */ (err);
      throw new Error(
        `Budget: no se pudo guardar el estado en ${this.#statePath}: ${e?.message ?? String(err)}`,
        { cause: err },
      );
    }
  }
}

export default Budget;
