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
import { isPlainObject, untilAborted } from './utils.js';

export const PAGE_SIZE = 50; // the API caps `limit` at 50
export const MAX_PAGES = 50; // safety bound on pagination
export const RANDOM_SEED = -1;
export const RETRY_COOLDOWN_MS = 60_000;
export const CARD_TTL_MS = 300_000;
export const MISS_COOLDOWN_MS = 30_000;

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

/** Request field -> card limit name (`min_X` / `max_X`) where they differ. */
const LIMIT_NAMES: Record<string, string> = { inference_steps: 'steps', guidance_scale: 'guidance' };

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

/** slug -> `info` object for one HTTP client, with a TTL and refresh on a slug miss. */
export class CardCache {
  cards: Map<string, Card> | undefined = undefined;
  /** slug -> the model's `languages` list (TTS models; top-level on the model, not in `info`). */
  languages: Map<string, Languages> = new Map();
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

  recordSuccess(cards: Map<string, Card>, languages: Map<string, Languages> = new Map()): void {
    this.cards = cards;
    this.languages = languages;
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

interface Catalogue {
  cards: Map<string, Card>;
  languages: Map<string, Languages>;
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
  const store: Catalogue = { cards: new Map(), languages: new Map() };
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
        const { cards, languages } = await fetchCatalogue(http);
        cache.recordSuccess(cards, languages);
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

/** Voice slugs the model offers for `lang`, or `undefined` when the model lists no languages. */
function voicesFor(languages: Languages | undefined, lang: unknown): string[] | undefined {
  if (languages === undefined || languages.length === 0) return undefined;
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
    : cardCache(http);
  return apply(cache, payload, keys, opts) as T;
}
