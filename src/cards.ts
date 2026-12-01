/**
 * Fill unset model parameters from the model card (`info.defaults`).
 *
 * The API still requires several card-driven parameters (width, height, seed, steps, ...), so when
 * the caller leaves one unset it is taken from the model's card. The whole catalogue is fetched
 * lazily (on the first call that needs it) and cached per HTTP client for {@link CARD_TTL_MS}, or in
 * a {@link ModelCardCache} shared by many clients (one catalogue per API key or `modelCacheKey`); a
 * lookup of a slug missing from the cache refreshes it (at most once per {@link MISS_COOLDOWN_MS}).
 * Defaulting never throws: if the catalogue cannot be fetched, or the model is not in it, no card
 * value is filled and the API answers with its normal validation error. A failed fetch is logged
 * and retried after {@link RETRY_COOLDOWN_MS}.
 *
 * When the card has no default for a key but its `limits` pin it (`min_X === max_X`), that value
 * is used; nothing is derived when min and max differ, except for `scale` (video upscale), which a
 * model with a range requires: it takes the low end of the range.
 *
 * Rules: a value the caller set always wins; a key the card does not default is left out;
 * free-text fields are never filled; `seed` falls back to `-1` (random) where the API requires it.
 */
import { DeapiError } from './errors.js';
import type { HttpClient } from './http.js';
import { parseModelInfo, type ModelInfo } from './types/common.js';
import { isPlainObject, untilAborted } from './utils.js';

export const PAGE_SIZE = 50; // the API caps `limit` at 50
export const MAX_PAGES = 50; // safety bound on pagination
export const RANDOM_SEED = -1;
export const RETRY_COOLDOWN_MS = 60_000;
export const CARD_TTL_MS = 300_000;
export const MISS_COOLDOWN_MS = 30_000;
/** Catalogues a shared {@link ModelCardCache} keeps by default (least recently used evicted first). */
export const MAX_ENTRIES = 1000;
/** Keys whose catalogue has not loaded yet that a shared cache keeps by default, apart from the above. */
export const MAX_UNCONFIRMED = 256;

/** Fillable keys per endpoint family (spec-required card-driven params; names match the card). */
export const IMAGE_KEYS = ['width', 'height', 'steps'] as const;
/**
 * Image edits: no `width` / `height`. Left unset, the output keeps the size of the (first) source
 * image; a card default would resize it.
 */
export const IMAGE_EDIT_KEYS = ['steps'] as const;
export const VIDEO_KEYS = ['width', 'height', 'frames', 'fps', 'steps'] as const;
export const TTS_KEYS = ['lang', 'speed', 'format', 'sample_rate'] as const;
export const MUSIC_KEYS = ['format', 'inference_steps', 'guidance_scale'] as const;
/** The music quote validates the same card-driven fields as the job, so it is filled the same way. */
export const MUSIC_PRICE_KEYS = MUSIC_KEYS;
/**
 * Video upscale: a model whose card has a `min_scale` / `max_scale` range requires `scale`; a model
 * without one has a fixed factor and refuses the field (so nothing is filled for it).
 */
export const UPSCALE_KEYS = ['scale'] as const;

/** Request field -> card limit name (`min_X` / `max_X`) where they differ. */
const LIMIT_NAMES: Record<string, string> = { inference_steps: 'steps', guidance_scale: 'guidance' };
/**
 * Keys that, with no card default, take the low end of the card's range (the cheapest value the API
 * accepts) rather than only a pinned one. Only for keys the API requires whenever a range exists.
 */
const RANGE_LOW_KEYS = new Set(['scale']);

type Card = Record<string, unknown>;
/** A TTS model's `languages` entry: `{ slug, voices: [{ slug }] }`. */
type Languages = unknown[];
type Payload = Record<string, unknown>;

const isUnset = (v: unknown): boolean => v === undefined || v === null;

/** Return `payload` with each unset key in `keys` taken from `defaults` (mutates). */
export function fillFromCard(payload: Payload, defaults: Record<string, unknown>, keys: readonly string[]): Payload {
  for (const key of keys) {
    if (isUnset(payload[key]) && !isUnset(defaults[key])) payload[key] = defaults[key];
  }
  return payload;
}

/** The timings of a catalogue cache (ms). */
interface CacheSettings {
  readonly ttl: number;
  readonly missCooldown: number;
  readonly retryCooldown: number;
}

const DEFAULT_SETTINGS: CacheSettings = {
  ttl: CARD_TTL_MS,
  missCooldown: MISS_COOLDOWN_MS,
  retryCooldown: RETRY_COOLDOWN_MS,
};

/**
 * One catalogue (slug -> `info` object) with a TTL and refresh on a slug miss: a client's own, or
 * one entry of a shared {@link ModelCardCache}. @internal
 */
export class CardCache {
  cards: Map<string, Card> | undefined = undefined;
  /** slug -> the model's `languages` list (TTS models; top-level on the model, not in `info`). */
  languages: Map<string, Languages> = new Map();
  /** slug -> the model as the API listed it (for `models.cachedList()`). */
  models: Map<string, Record<string, unknown>> | undefined = undefined;
  /** slug -> parsed {@link ModelInfo}, built on first use per fetch. */
  parsed: Map<string, ModelInfo> | undefined = undefined;
  /** Why the last fetch failed (cleared by a success); kept without its cause or stack. */
  lastError: Error | undefined = undefined;
  fetchedAt = 0;
  retryAt = 0;
  inflight: Promise<void> | undefined = undefined;
  now: () => number = () => Date.now();

  constructor(
    readonly owner: ModelCardCache | undefined = undefined,
    readonly key: string | undefined = undefined,
  ) {}

  get settings(): CacheSettings {
    return this.owner ?? DEFAULT_SETTINGS;
  }

  needsFetch(model?: unknown): boolean {
    const now = this.now();
    const { ttl, missCooldown } = this.settings;
    if (now < this.retryAt) return false;
    if (this.cards === undefined || now - this.fetchedAt >= ttl) return true;
    return typeof model === 'string' && model !== '' && !this.cards.has(model) && now - this.fetchedAt >= missCooldown;
  }

  recordSuccess(
    cards: Map<string, Card>,
    languages: Map<string, Languages> = new Map(),
    models: Map<string, Record<string, unknown>> = new Map(),
  ): void {
    this.cards = cards;
    this.languages = languages;
    this.models = models;
    this.parsed = undefined;
    this.fetchedAt = this.now();
    this.retryAt = 0;
    this.lastError = undefined;
    this.owner?.confirm(this);
  }

  recordFailure(err: unknown, http: HttpClient): void {
    const cooldown = this.settings.retryCooldown;
    this.retryAt = this.now() + cooldown;
    // Kept without its cause or stack: nothing of the failed fetch reaches another client of the key.
    this.lastError = detachedError(err);
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    http.logger.warn(
      `[deapi] Could not load the model catalogue (${name}: ${message}); model card defaults ${
        this.cards !== undefined
          ? 'may be stale'
          : 'were not applied, so unset parameters (width, height, steps, ...) will be sent empty'
      } (will retry in ${Math.round(cooldown / 1000)} s).`,
    );
  }

  /** The catalogue as {@link ModelInfo} objects (built once per fetch); unreadable entries are skipped. */
  modelInfos(http: HttpClient): Map<string, ModelInfo> {
    if (this.parsed === undefined) {
      const parsed = new Map<string, ModelInfo>();
      for (const [slug, model] of this.models ?? []) {
        try {
          parsed.set(slug, parseModelInfo(model));
        } catch {
          http.logger.warn(`[deapi] Skipping model ${JSON.stringify(slug)}: unexpected entry in the model catalogue.`);
        }
      }
      this.parsed = parsed;
    }
    return this.parsed;
  }

  /**
   * Card values for `keys`: `info.defaults`, else a value pinned by `info.limits` (a key in
   * `RANGE_LOW_KEYS` takes the low end of its range: `min_X`, else `max_X`).
   * Returns `undefined` when the model / catalogue is unknown.
   */
  values(model: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
    if (this.cards === undefined || typeof model !== 'string' || !this.cards.has(model)) return undefined;
    const info = this.cards.get(model) ?? {};
    const defaults = info.defaults;
    const limits = info.limits;
    const values: Record<string, unknown> = isPlainObject(defaults) ? { ...defaults } : {};
    if (isPlainObject(limits)) {
      for (const key of keys) {
        if (isUnset(values[key])) {
          const name = LIMIT_NAMES[key] ?? key;
          const lo = limits[`min_${name}`];
          const hi = limits[`max_${name}`];
          if (!isUnset(lo) && lo === hi) values[key] = lo;
          else if (RANGE_LOW_KEYS.has(key) && (!isUnset(lo) || !isUnset(hi))) values[key] = isUnset(lo) ? hi : lo;
        }
      }
    }
    return values;
  }
}

/** The card cache attached to an HTTP client (created on first use). @internal */
export function cardCache(http: HttpClient): CardCache {
  if (!(http.cardCache instanceof CardCache)) http.cardCache = new CardCache();
  return http.cardCache as CardCache;
}

/** Options of {@link ModelCardCache}; durations in **milliseconds**. */
export interface ModelCardCacheOptions {
  /** How long a catalogue is used before it is fetched again. Default 300 000 (5 min). */
  ttl?: number | undefined;
  /**
   * A lookup of a model missing from a catalogue at least this old fetches it again (a model the
   * account just gained). Default 30 000.
   */
  missCooldown?: number | undefined;
  /** How long a failed fetch is not retried; a stale catalogue keeps being used meanwhile. Default 60 000. */
  retryCooldown?: number | undefined;
  /** Catalogues kept (least recently used evicted first). Default 1000. */
  maxEntries?: number | undefined;
  /**
   * Keys whose catalogue has not loaded yet, kept apart (so many unknown or wrong keys cannot evict
   * loaded catalogues). Default 256.
   */
  maxUnconfirmed?: number | undefined;
}

type Subtle = Pick<SubtleCrypto, 'generateKey' | 'sign'>;

function subtleCrypto(): Subtle | undefined {
  return (globalThis as { crypto?: { subtle?: Subtle } }).crypto?.subtle;
}

function setBounded(pool: Map<string, CardCache>, key: string, entry: CardCache, limit: number): void {
  pool.delete(key);
  pool.set(key, entry);
  while (pool.size > limit) {
    const oldest = pool.keys().next().value as string;
    pool.delete(oldest);
  }
}

/**
 * Model catalogue cache that many clients can share (`modelCache` client option).
 *
 * By default every client keeps its own catalogue (the one used to fill model-card defaults and by
 * `models.cachedList()`), fetched once and refreshed after five minutes. A server that builds a
 * client per request (one per user) passes one `ModelCardCache` to all of them, so each account's
 * catalogue is fetched once and reused instead of once per client:
 *
 * ```ts
 * const cards = new ModelCardCache();
 * const client = new DeapiClient({ apiKey: userKey, modelCache: cards });
 * ```
 *
 * Accounts can see different models, so the cache holds one catalogue per key: by default the API
 * key (with `baseUrl`), or the client's `modelCacheKey` (e.g. an account id, to share one catalogue
 * between that account's keys). A `modelCacheKey` must come from an authenticated identity (the
 * account the key was verified to belong to), never from a value a caller chooses: clients with the
 * same one share a catalogue and its fetch-failure state. Keys are stored only as an HMAC under a
 * random secret of this cache, never as given, so the cache needs WebCrypto
 * (`globalThis.crypto.subtle`). At most `maxEntries` catalogues are kept, least recently used
 * evicted first; keys whose catalogue has not loaded yet are held apart (at most `maxUnconfirmed`),
 * so many unknown or wrong keys cannot evict loaded catalogues. Only one fetch per key runs at a time.
 */
export class ModelCardCache {
  readonly ttl: number;
  readonly missCooldown: number;
  readonly retryCooldown: number;
  readonly maxEntries: number;
  readonly maxUnconfirmed: number;
  private secret: Promise<CryptoKey> | undefined = undefined;
  private readonly entries = new Map<string, CardCache>();
  private readonly unconfirmed = new Map<string, CardCache>();

  constructor(options: ModelCardCacheOptions = {}) {
    const durations = { ttl: CARD_TTL_MS, missCooldown: MISS_COOLDOWN_MS, retryCooldown: RETRY_COOLDOWN_MS };
    for (const name of ['ttl', 'missCooldown', 'retryCooldown'] as const) {
      const value = options[name] ?? durations[name];
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${name} must be a non-negative finite number (got ${value})`);
      }
      durations[name] = value;
    }
    const maxEntries = options.maxEntries ?? MAX_ENTRIES;
    const maxUnconfirmed = options.maxUnconfirmed ?? MAX_UNCONFIRMED;
    if (!Number.isInteger(maxEntries) || !Number.isInteger(maxUnconfirmed) || maxEntries < 1 || maxUnconfirmed < 1) {
      throw new Error('maxEntries and maxUnconfirmed must be integers of at least 1');
    }
    if (!subtleCrypto()) {
      throw new Error('ModelCardCache needs WebCrypto (globalThis.crypto.subtle) to store its keys as HMACs');
    }
    this.ttl = durations.ttl;
    this.missCooldown = durations.missCooldown;
    this.retryCooldown = durations.retryCooldown;
    this.maxEntries = maxEntries;
    this.maxUnconfirmed = maxUnconfirmed;
  }

  /** Number of catalogues loaded (keys still waiting for a first successful fetch excluded). */
  get size(): number {
    return this.entries.size;
  }

  /** Forget every catalogue; the next lookup of each key fetches again. */
  clear(): void {
    this.entries.clear();
    this.unconfirmed.clear();
  }

  toString(): string {
    return `ModelCardCache(ttl=${this.ttl}, catalogues=${this.size})`;
  }

  /** The entry key of a client: an HMAC of its base URL and API key (or `modelCacheKey`). @internal */
  async keyFor(apiKey: string, baseUrl: string, cacheKey: string | undefined): Promise<string> {
    const subtle = subtleCrypto();
    if (!subtle) throw new Error('WebCrypto (globalThis.crypto.subtle) is not available');
    this.secret ??= subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) as Promise<CryptoKey>;
    const [kind, ident] = cacheKey !== undefined ? ['key', cacheKey] : ['token', apiKey];
    const message = new TextEncoder().encode([baseUrl.replace(/\/+$/, ''), kind, ident].join('\u0000'));
    const mac = new Uint8Array(await subtle.sign('HMAC', await this.secret, message));
    return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** The catalogue of `key` (created, unconfirmed, on first use). @internal */
  entry(key: string): CardCache {
    for (const pool of [this.entries, this.unconfirmed]) {
      const found = pool.get(key);
      if (found !== undefined) {
        pool.delete(key);
        pool.set(key, found); // most recently used last
        return found;
      }
    }
    const entry = new CardCache(this, key);
    setBounded(this.unconfirmed, key, entry, this.maxUnconfirmed);
    return entry;
  }

  /** Move a catalogue that loaded into the main pool. @internal */
  confirm(entry: CardCache): void {
    if (entry.key === undefined) return;
    if (this.unconfirmed.get(entry.key) === entry) this.unconfirmed.delete(entry.key);
    if (!this.entries.has(entry.key)) setBounded(this.entries, entry.key, entry, this.maxEntries);
  }
}

const BUILTIN_ERRORS: ReadonlyArray<new (message?: string) => Error> = [
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  EvalError,
  URIError,
];

function cloneValue(value: unknown): unknown {
  if (typeof Headers !== 'undefined' && value instanceof Headers) return new Headers(value);
  if (!isPlainObject(value) && !Array.isArray(value)) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as unknown;
  }
}

/**
 * A copy of `err` that holds nothing of where it was thrown: same class and message, no `cause` and
 * no stack frames, its own copies of `body` / `errors` / `headers`. A {@link DeapiError} keeps its
 * fields (status code, code, ...); a built-in error is rebuilt from its message; anything else
 * becomes a `DeapiError` with the same text. @internal
 */
export function detachedError(err: unknown): Error {
  let fresh: Error;
  if (err instanceof DeapiError) {
    fresh = Object.create(Object.getPrototypeOf(err) as object) as Error;
    const target = fresh as unknown as Record<string, unknown>;
    const source = err as unknown as Record<string, unknown>;
    for (const key of Object.keys(err)) target[key] = cloneValue(source[key]);
    Object.defineProperty(fresh, 'message', { value: err.message, writable: true, configurable: true });
  } else if (err instanceof Error && BUILTIN_ERRORS.includes(err.constructor as new () => Error)) {
    fresh = new (err.constructor as new (message?: string) => Error)(err.message);
  } else {
    fresh = new DeapiError(err instanceof Error ? err.message : String(err));
  }
  Object.defineProperty(fresh, 'stack', { value: `${fresh.name}: ${fresh.message}`, writable: true, configurable: true });
  return fresh;
}

/**
 * The catalogue of `http`'s key: in its shared {@link ModelCardCache} when it has one (the entry key
 * is computed once per client), else the client's own. @internal
 */
export async function entryOf(http: HttpClient): Promise<CardCache> {
  const shared = http.modelCache;
  if (shared instanceof ModelCardCache) {
    http.modelCacheEntryKey ??= shared.keyFor(http.config.apiKey, http.config.baseUrl, http.modelCacheKey);
    try {
      return shared.entry(await http.modelCacheEntryKey);
    } catch (err) {
      http.modelCacheEntryKey = undefined;
      http.logger.warn(
        `[deapi] Could not use the shared model cache (${err instanceof Error ? err.message : String(err)}); ` +
          "using this client's own catalogue.",
      );
    }
  }
  return cardCache(http);
}

interface Catalogue {
  cards: Map<string, Card>;
  languages: Map<string, Languages>;
  models: Map<string, Record<string, unknown>>;
}

function ingest(models: unknown, store: Catalogue): void {
  if (!Array.isArray(models)) {
    // An unexpected shape is a failed fetch (logged, retried after the cooldown), not an empty catalogue.
    throw new TypeError('Unexpected model catalogue response: missing data list');
  }
  for (const model of models) {
    if (!isPlainObject(model)) {
      // Like Python (`model.get` on a non-dict raises): the whole fetch fails, it is not half-cached.
      throw new TypeError('Unexpected model catalogue response: a model entry is not an object');
    }
    const slug = model.slug;
    if (typeof slug === 'string') {
      store.models.set(slug, model);
      store.cards.set(slug, isPlainObject(model.info) ? model.info : {});
      if (Array.isArray(model.languages)) store.languages.set(slug, model.languages);
    }
  }
}

/**
 * Whether another page follows `page`. `meta.last_page` is authoritative when present; without it
 * only a full page (PAGE_SIZE items) means more may follow.
 */
export function hasNextPage(resp: Record<string, unknown>, page: number, pageSize = PAGE_SIZE): boolean {
  const data = resp.data;
  if (!Array.isArray(data) || data.length === 0 || page >= MAX_PAGES) return false;
  const meta = resp.meta;
  if (isPlainObject(meta) && Number.isInteger(meta.last_page) && (meta.last_page as number) > 0) {
    return page < (meta.last_page as number);
  }
  return data.length >= pageSize;
}

async function fetchCatalogue(http: HttpClient): Promise<Catalogue> {
  const store: Catalogue = { cards: new Map(), languages: new Map(), models: new Map() };
  for (let page = 1; ; page++) {
    const resp = await http.get<Record<string, unknown>>(http.resolveEndpoint('models'), {
      params: { limit: PAGE_SIZE, page },
    });
    ingest(resp.data, store);
    if (!hasNextPage(resp, page)) return store;
  }
}

async function ensure(http: HttpClient, model: unknown): Promise<CardCache> {
  const cache = await entryOf(http);
  while (cache.needsFetch(model)) {
    if (cache.inflight) {
      await cache.inflight; // another call is already fetching: share its result
      continue;
    }
    cache.inflight = (async () => {
      try {
        const { cards, languages, models } = await fetchCatalogue(http);
        cache.recordSuccess(cards, languages, models);
      } catch (err) {
        cache.recordFailure(err, http);
      }
    })();
    try {
      await cache.inflight;
    } finally {
      cache.inflight = undefined;
    }
    break;
  }
  return cache;
}

/**
 * The model's card (`info` object) from the cached catalogue, or `undefined` if unknown.
 * Loads the catalogue on first use, refreshes it after the TTL and when `slug` is missing.
 */
export async function getCard(http: HttpClient, slug: string): Promise<Record<string, unknown> | undefined> {
  const cache = await ensure(http, slug);
  return cache.cards?.get(slug);
}

/**
 * The loaded catalogue of `http`'s key, fetching it when absent, stale or missing `slug`. Unlike
 * card defaulting this throws when there is no catalogue at all: a fresh copy of the failed fetch's
 * error (thrown again for every call inside the retry cooldown). A stale catalogue is returned when
 * a refresh fails. @internal
 */
export async function catalogue(http: HttpClient, slug?: string, signal?: AbortSignal): Promise<CardCache> {
  const cache = await untilAborted(ensure(http, slug), signal);
  if (cache.cards === undefined) {
    throw detachedError(cache.lastError ?? new DeapiError('The model catalogue is not loaded'));
  }
  return cache;
}

/**
 * Voice slugs the model offers for `lang`, or `undefined` when the model lists no languages or the
 * request has no `lang` (then the card's default voice is kept).
 */
function voicesFor(languages: Languages | undefined, lang: unknown): string[] | undefined {
  if (languages === undefined || languages.length === 0 || isUnset(lang)) return undefined;
  const entry = languages.find((l) => isPlainObject(l) && l.slug === lang);
  if (!isPlainObject(entry) || !Array.isArray(entry.voices)) return [];
  return entry.voices.flatMap((v) => (isPlainObject(v) && typeof v.slug === 'string' ? [v.slug] : []));
}

/**
 * Fill `mode` / `voice` of a TTS request from the model card. The API treats a missing `mode` as
 * `custom_voice` (which then needs `voice`), so a voice-design or voice-clone only model fails
 * unless the mode is named, and a custom-voice model fails without a `voice`.
 *
 * The voice must belong to the request's language (the API checks it against that language's
 * voice list). When the model lists its languages, the card's default voice is used only if the
 * language offers it, otherwise that language's first voice; a language with no voices (or one the
 * model does not list) leaves `voice` unset, so the API answers with its own error.
 */
function fillTtsMode(cache: CardCache, payload: Payload): void {
  const model = payload.model;
  if (cache.cards === undefined || typeof model !== 'string' || !cache.cards.has(model)) return;
  const info = cache.cards.get(model) ?? {};
  const features = isPlainObject(info.features) ? info.features : {};
  const defaults = isPlainObject(info.defaults) ? info.defaults : {};
  if (isUnset(payload.mode) && features.supports_custom_voice === false) {
    if (features.supports_voice_design && !features.supports_voice_clone) payload.mode = 'voice_design';
    else if (features.supports_voice_clone && !features.supports_voice_design) payload.mode = 'voice_clone';
  }
  if ((payload.mode ?? 'custom_voice') !== 'custom_voice' || !isUnset(payload.voice)) return;
  const voices = voicesFor(cache.languages.get(model), payload.lang);
  if (voices === undefined) {
    if (!isUnset(defaults.voice)) payload.voice = defaults.voice;
  } else if (voices.length > 0) {
    payload.voice = typeof defaults.voice === 'string' && voices.includes(defaults.voice) ? defaults.voice : voices[0];
  }
}

export interface FillOptions {
  /** Default an unset `seed` to -1 (random). */
  seed?: boolean;
  /** Stringify filled values for multipart bodies. */
  form?: boolean;
  /** Also fill TTS `mode` / `voice`. */
  tts?: boolean;
  /**
   * Stop waiting for the catalogue when this aborts (rejects with its reason). The shared fetch
   * itself keeps running for the other callers, so one caller's abort never poisons the cache.
   */
  signal?: AbortSignal | undefined;
}

function apply(cache: CardCache, payload: Payload, keys: readonly string[], opts: FillOptions): Payload {
  const unset = [...keys, 'seed'].filter((k) => isUnset(payload[k]));
  const values = cache.values(payload.model, keys);
  if (values !== undefined) fillFromCard(payload, values, keys);
  if (opts.tts) fillTtsMode(cache, payload);
  if (opts.seed && isUnset(payload.seed)) payload.seed = RANDOM_SEED; // needs no catalogue
  if (opts.form) {
    for (const key of unset) {
      if (!isUnset(payload[key])) payload[key] = String(payload[key]);
    }
  }
  return payload;
}

function needsCard(payload: Payload, keys: readonly string[], tts: boolean): boolean {
  if (keys.some((k) => isUnset(payload[k]))) return true;
  return tts && (isUnset(payload.mode) || isUnset(payload.voice));
}

/**
 * Fill unset `keys` of a request payload from the model card. Mutates and returns `payload`.
 * Never throws because of the catalogue.
 */
export async function fillPayload<T extends Payload>(
  http: HttpClient,
  payload: T,
  keys: readonly string[],
  opts: FillOptions = {},
): Promise<T> {
  if (!http.config.fillModelDefaults || !payload.model) return payload;
  const cache = needsCard(payload, keys, opts.tts ?? false)
    ? await untilAborted(ensure(http, payload.model), opts.signal)
    : await entryOf(http);
  return apply(cache, payload, keys, opts) as T;
}
