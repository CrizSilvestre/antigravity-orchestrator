/**
 * Catálogo de modelos de Antigravity + lectura de cuota REAL.
 *
 * Descubierto y verificado en vivo (ver docs/ANTIGRAVITY_API.md §10):
 * el language server expone GetCascadeModelConfigData, que devuelve para cada
 * modelo su etiqueta legible, su identificador interno y —lo importante—
 * `quotaInfo.remainingFraction` (0..1) y `quotaInfo.resetTime`.
 *
 * Esa fracción es la señal AUTORIZADA de cuánta cuota del plan queda.
 * El presupuesto propio (budget.js) es el complemento granular.
 *
 * REGLA DE ORO: los identificadores `MODEL_PLACEHOLDER_M**` NO son estables
 * entre versiones de Antigravity. Nunca se hardcodean: se resuelven en tiempo
 * de ejecución por etiqueta contra esta llamada.
 */

import { rpc } from './ls-client.js';

/** Milisegundos que consideramos fresco el catálogo antes de re-pedirlo. */
const CACHE_TTL_MS = 60_000;

/** @type {{ at: number, models: ModelInfo[] } | null} */
let cache = null;

/**
 * @typedef {Object} ModelInfo
 * @property {string} label        Etiqueta legible, p.ej. "Gemini 3.6 Flash (Medium)"
 * @property {string} model        Identificador interno, p.ej. "MODEL_PLACEHOLDER_M72"
 * @property {number} remainingFraction  Cuota restante 0..1 (1 = intacta)
 * @property {string|null} resetTime     ISO-8601 de reposición de cuota
 * @property {boolean} recommended
 * @property {boolean} supportsImages
 * @property {string} family       'gemini' | 'claude' | 'gpt' | 'otro'
 * @property {string} strength     'cheap' | 'balanced' | 'strong'
 */

/**
 * Deduce la familia a partir de la etiqueta.
 * Se usa la ETIQUETA y no el id porque el id es opaco (un MODEL_PLACEHOLDER
 * puede ser Claude servido por Vertex; se comprobó con M26).
 * @param {string} label
 */
function familyOf(label) {
  const l = label.toLowerCase();
  if (l.includes('gemini')) return 'gemini';
  if (l.includes('claude')) return 'claude';
  if (l.includes('gpt')) return 'gpt';
  return 'otro';
}

/**
 * Clasifica el modelo por potencia/coste para el enrutado automático.
 * Flash = barato, Pro = equilibrado, Opus/Sonnet thinking = fuerte.
 * @param {string} label
 */
function strengthOf(label) {
  const l = label.toLowerCase();
  if (l.includes('flash')) return 'cheap';
  if (l.includes('opus')) return 'strong';
  if (l.includes('sonnet')) return 'strong';
  if (l.includes('pro') && l.includes('high')) return 'strong';
  if (l.includes('pro')) return 'balanced';
  return 'balanced';
}

/**
 * Descarga el catálogo de modelos con su cuota actual.
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<ModelInfo[]>}
 */
export async function listModels({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.models;

  const res = await rpc('GetCascadeModelConfigData', {});
  const raw = Array.isArray(res?.clientModelConfigs) ? res.clientModelConfigs : [];

  const models = raw
    .map((m) => {
      const label = String(m?.label ?? '').trim();
      const model = m?.modelOrAlias?.model ?? m?.modelOrAlias?.alias ?? null;
      if (!label || !model) return null;
      const q = m?.quotaInfo ?? {};
      return {
        label,
        model,
        // remainingFraction puede venir ausente: se interpreta como cuota intacta.
        remainingFraction: typeof q.remainingFraction === 'number' ? q.remainingFraction : 1,
        resetTime: q.resetTime ?? null,
        recommended: Boolean(m?.isRecommended),
        supportsImages: Boolean(m?.supportsImages),
        family: familyOf(label),
        strength: strengthOf(label),
      };
    })
    .filter(Boolean);

  cache = { at: Date.now(), models };
  return models;
}

/**
 * Resuelve lo que escriba el usuario (o Claude) a un identificador de modelo real.
 *
 * Acepta:
 *  - el identificador exacto ("MODEL_PLACEHOLDER_M72")
 *  - la etiqueta completa o parcial ("Gemini 3.6 Flash", "opus")
 *  - los alias de conveniencia: "cheap"/"barato", "balanced"/"medio", "strong"/"fuerte"
 *
 * @param {string} [nameOrLabel]
 * @returns {Promise<ModelInfo>}
 */
export async function resolveModel(nameOrLabel) {
  const models = await listModels();
  if (!models.length) {
    throw new Error(
      'Antigravity no devolvió ningún modelo. ¿Está la app abierta y con sesión iniciada?',
    );
  }

  const q = String(nameOrLabel ?? '').trim();
  if (!q) return pickModel({ tier: 'cheap', models });

  // 1) identificador exacto
  const exact = models.find((m) => m.model === q);
  if (exact) return exact;

  const lower = q.toLowerCase();

  // 2) alias de nivel
  const tierAlias = {
    cheap: 'cheap', barato: 'cheap', rapido: 'cheap', rápido: 'cheap',
    balanced: 'balanced', medio: 'balanced', equilibrado: 'balanced',
    strong: 'strong', fuerte: 'strong', potente: 'strong', mejor: 'strong',
  };
  if (tierAlias[lower]) return pickModel({ tier: tierAlias[lower], models });

  // 3) coincidencia por etiqueta: primero exacta, luego por subcadena
  const byLabel = models.find((m) => m.label.toLowerCase() === lower);
  if (byLabel) return byLabel;

  const candidates = models.filter((m) => m.label.toLowerCase().includes(lower));
  if (candidates.length) {
    // Ante varios, el que más cuota le quede: aprovecha el carril libre.
    return candidates.sort((a, b) => b.remainingFraction - a.remainingFraction)[0];
  }

  // Se marca con nombre propio: pedir un modelo que no existe es un error de
  // configuración, y el runner NO debe sustituirlo en silencio por otro.
  const err = new Error(
    `Modelo "${q}" no encontrado. Disponibles: ${models.map((m) => m.label).join(', ')}`,
  );
  err.name = 'AgyModelNotFound';
  throw err;
}

/**
 * Elige el mejor modelo de un nivel, priorizando el que tenga MÁS cuota libre.
 *
 * Ésta es la pieza que "no deja de usar los tokens": el trabajo rutinario va a
 * los Flash (que en el plan Pro se observaron al 100% y sin moverse tras una
 * tarea real), y así la cuota cara de Claude se reserva para lo difícil.
 *
 * @param {{ tier?: 'cheap'|'balanced'|'strong', models?: ModelInfo[], minFraction?: number }} [opts]
 * @returns {Promise<ModelInfo>}
 */
export async function pickModel({ tier = 'cheap', models = null, minFraction = 0 } = {}) {
  const all = models ?? (await listModels());
  const pool = all.filter((m) => m.strength === tier && m.remainingFraction > minFraction);

  // Si ese nivel está agotado, se degrada con elegancia hacia otro nivel con cuota.
  const fallbackOrder = { cheap: ['cheap', 'balanced', 'strong'], balanced: ['balanced', 'cheap', 'strong'], strong: ['strong', 'balanced', 'cheap'] };
  const chain = fallbackOrder[tier] ?? ['cheap', 'balanced', 'strong'];

  for (const t of chain) {
    const cands = (t === tier ? pool : all.filter((m) => m.strength === t && m.remainingFraction > minFraction));
    if (cands.length) {
      return cands.sort(
        (a, b) => b.remainingFraction - a.remainingFraction || Number(b.recommended) - Number(a.recommended),
      )[0];
    }
  }

  // Catálogo agotado: es agotamiento de CUOTA, no un fallo de lectura. Se marca
  // para que el runner lo propague y difiera la tarea, en vez de degradarse al
  // modelo de la app y saltarse el control de cuota justo cuando más importa.
  const proximo = all
    .map((m) => m.resetTime)
    .filter(Boolean)
    .sort()[0];
  const err = new Error(
    `No queda ningún modelo con cuota por encima de ${(minFraction * 100).toFixed(0)} %.` +
      (proximo ? ` La primera reposición es a las ${proximo}.` : ' Hay que esperar a la reposición.'),
  );
  err.name = 'AgyQuotaError';
  throw err;
}

/**
 * Cuota actual de un modelo concreto.
 * @param {string} model identificador interno
 * @returns {Promise<{ remainingFraction: number, resetTime: string|null, label: string }>}
 */
export async function quotaFor(model) {
  const models = await listModels({ force: true });
  const m = models.find((x) => x.model === model);
  if (!m) return { remainingFraction: 1, resetTime: null, label: model };
  return { remainingFraction: m.remainingFraction, resetTime: m.resetTime, label: m.label };
}

/**
 * Resumen de cuota agrupado por "bucket" de reposición.
 * Los modelos que comparten `resetTime` comparten depósito de cuota: los Gemini
 * van por un lado y Claude/GPT-OSS por otro (comprobado).
 * @returns {Promise<Array<{ resetTime: string|null, remainingFraction: number, labels: string[] }>>}
 */
export async function quotaBuckets() {
  const models = await listModels({ force: true });
  /** @type {Map<string, { resetTime: string|null, remainingFraction: number, labels: string[] }>} */
  const buckets = new Map();
  for (const m of models) {
    const key = m.resetTime ?? 'sin-reset';
    if (!buckets.has(key)) {
      buckets.set(key, { resetTime: m.resetTime, remainingFraction: m.remainingFraction, labels: [] });
    }
    const b = buckets.get(key);
    b.labels.push(m.label);
    // Dentro de un bucket la fracción debería ser la misma; nos quedamos con la
    // menor por prudencia.
    b.remainingFraction = Math.min(b.remainingFraction, m.remainingFraction);
  }
  return [...buckets.values()].sort((a, b) => a.remainingFraction - b.remainingFraction);
}

/** Invalida la caché del catálogo (tras un cambio de plan o de sesión). */
export function clearModelCache() {
  cache = null;
}
