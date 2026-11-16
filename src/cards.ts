/**
 * Fill unset model parameters from the model card (`info.defaults`).
 *
 * The API still requires several card-driven parameters (width, height, seed, steps, ...), so when
 * the caller leaves one unset it is taken from the model's card. The whole catalogue is fetched
 * lazily (on the first call that needs it) and cached per HTTP client for {@link CARD_TTL_MS}; a
 * lookup of a slug missing from the cache refreshes it (at most once per {@link MISS_COOLDOWN_MS}).
 * Defaulting never throws: if the catalogue cannot be fetched, or the model is not in it, no card
 * value is filled and the API answers with its normal validation error. A failed fetch is logged
 * and retried after {@link RETRY_COOLDOWN_MS}.
 *
 * When the card has no default for a key but its `limits` pin it (`min_X === max_X`), that value
 * is used; nothing is derived when min and max differ.
 *
 * Rules: a value the caller set always wins; a key the card does not default is left out;
 * free-text fields are never filled; `seed` falls back to `-1` (random) where the API requires it.
 */
import type { HttpClient } from './http.js';
import { abortError, isPlainObject } from './utils.js';

export const PAGE_SIZE = 50; // the API caps `limit` at 50
export const MAX_PAGES = 50; // safety bound on pagination
export const RANDOM_SEED = -1;
export const RETRY_COOLDOWN_MS = 60_000;
export const CARD_TTL_MS = 300_000;
export const MISS_COOLDOWN_MS = 30_000;

/** Fillable keys per endpoint family (spec-required card-driven params; names match the card). */
export const IMAGE_KEYS = ['width', 'height', 'steps'] as const;
export const VIDEO_KEYS = ['width', 'height', 'frames', 'fps', 'steps'] as const;
export const TTS_KEYS = ['lang', 'speed', 'format', 'sample_rate'] as const;
export const MUSIC_KEYS = ['format', 'inference_steps', 'guidance_scale'] as const;
export const MUSIC_PRICE_KEYS = ['inference_steps'] as const;

/** Request field -> card limit name (`min_X` / `max_X`) where they differ. */
const LIMIT_NAMES: Record<string, string> = { inference_steps: 'steps', guidance_scale: 'guidance' };

type Card = Record<string, unknown>;
type Payload = Record<string, unknown>;

const isUnset = (v: unknown): boolean => v === undefined || v === null;

/** Return `payload` with each unset key in `keys` taken from `defaults` (mutates). */
export function fillFromCard(payload: Payload, defaults: Record<string, unknown>, keys: readonly string[]): Payload {
  for (const key of keys) {
    if (isUnset(payload[key]) && !isUnset(defaults[key])) payload[key] = defaults[key];
  }
  return payload;
}

/** slug -> `info` object for one HTTP client, with a TTL and refresh on a slug miss. */
export class CardCache {
  cards: Map<string, Card> | undefined = undefined;
  fetchedAt = 0;
  retryAt = 0;
  inflight: Promise<void> | undefined = undefined;
  now: () => number = () => Date.now();

  needsFetch(model?: unknown): boolean {
    const now = this.now();
    if (now < this.retryAt) return false;
    if (this.cards === undefined || now - this.fetchedAt >= CARD_TTL_MS) return true;
    return (
      typeof model === 'string' && model !== '' && !this.cards.has(model) && now - this.fetchedAt >= MISS_COOLDOWN_MS
    );
  }

  recordSuccess(cards: Map<string, Card>): void {
    this.cards = cards;
    this.fetchedAt = this.now();
  }

  recordFailure(err: unknown, http: HttpClient): void {
    this.retryAt = this.now() + RETRY_COOLDOWN_MS;
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    http.logger.warn(
      `[deapi] Could not load the model catalogue (${name}: ${message}); model card defaults ${
        this.cards !== undefined
          ? 'may be stale'
          : 'were not applied, so unset parameters (width, height, steps, ...) will be sent empty'
      } (will retry in ${Math.round(RETRY_COOLDOWN_MS / 1000)} s).`,
    );
  }

  /**
   * Card values for `keys`: `info.defaults`, else a value pinned by `info.limits`.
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
        }
      }
    }
    return values;
  }
}

/** The card cache attached to an HTTP client (created on first use). */
export function cardCache(http: HttpClient): CardCache {
  if (!(http.cardCache instanceof CardCache)) http.cardCache = new CardCache();
  return http.cardCache as CardCache;
}

function ingest(models: unknown, store: Map<string, Card>): void {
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
      store.set(slug, isPlainObject(model.info) ? model.info : {});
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

async function fetchCatalogue(http: HttpClient): Promise<Map<string, Card>> {
  const store = new Map<string, Card>();
  for (let page = 1; ; page++) {
    const resp = await http.get<Record<string, unknown>>(http.resolveEndpoint('models'), {
      params: { limit: PAGE_SIZE, page },
    });
    ingest(resp.data, store);
    if (!hasNextPage(resp, page)) return store;
  }
}

async function ensure(http: HttpClient, model: unknown): Promise<CardCache> {
  const cache = cardCache(http);
  while (cache.needsFetch(model)) {
    if (cache.inflight) {
      await cache.inflight; // another call is already fetching: share its result
      continue;
    }
    cache.inflight = (async () => {
      try {
        cache.recordSuccess(await fetchCatalogue(http));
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
 * Fill `mode` / `voice` of a TTS request from the model card. The API treats a missing `mode` as
 * `custom_voice` (which then needs `voice`), so a voice-design or voice-clone only model fails
 * unless the mode is named, and a custom-voice model fails without a `voice`.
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
  if ((payload.mode ?? 'custom_voice') === 'custom_voice' && isUnset(payload.voice) && !isUnset(defaults.voice)) {
    payload.voice = defaults.voice;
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

/** `promise`, or a rejection with the signal's reason as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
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
    : cardCache(http);
  return apply(cache, payload, keys, opts) as T;
}
