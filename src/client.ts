import { resolveConfig, type ClientConfig, type ClientOptions } from './config.js';
import { HttpClient, type RequestCallOptions, type RequestOptions } from './http.js';
import {
  downloadResult,
  downloadStream,
  downloadText,
  type DownloadResult,
  type DownloadStreamOptions,
} from './download.js';
import { ModelCardCache, cardCache } from './cards.js';
import { ENDPOINTS } from './constants.js';
import {
  InsufficientBalanceError,
  NotFoundError,
  ValidationError,
  markFeatureUnavailable,
} from './errors.js';
import { checkMethod, checkRelativePath } from './paths.js';
import { Jobs } from './polling.js';
import { Realtime, type RealtimeOptions } from './realtime/index.js';
import { discoveryCache, parseWebSocketConfig } from './realtime/discovery.js';
import { AccountResource } from './resources/account.js';
import { Audio } from './resources/audio.js';
import { Chat } from './resources/chat.js';
import { Embeddings } from './resources/embeddings.js';
import { Images } from './resources/images.js';
import { KeysResource } from './resources/keys.js';
import { Models } from './resources/models.js';
import { OCR } from './resources/ocr.js';
import { Prompts } from './resources/prompts.js';
import { Transcription } from './resources/transcription.js';
import { Video } from './resources/video.js';
import { Web } from './resources/web.js';
import { parseBalance, type Balance } from './types/common.js';
import type { WebSocketConfig } from './types/websocket.js';
import { asyncDisposeSymbol, unwrapData } from './utils.js';

/**
 * Options of {@link DeapiClient.request}: a JSON body (`json`), form fields (`data`, urlencoded on
 * their own, multipart with `files`), query parameters (`params`), and the per-call `timeout` /
 * `signal`.
 */
export type ClientRequestOptions = Pick<RequestOptions, 'json' | 'data' | 'files' | 'params' | 'timeout' | 'signal'>;

const SYNC_TRANSCRIPTION_PATHS: ReadonlySet<string> = new Set([ENDPOINTS.transcribe_sync, ENDPOINTS.transcribe_sync_price]);
const WEB_PATHS: ReadonlySet<string> = new Set([
  ENDPOINTS.web_search,
  ENDPOINTS.web_search_price,
  ENDPOINTS.web_contents,
  ENDPOINTS.web_contents_price,
]);

/**
 * Flag an error of a raw request to the synchronous transcription or web endpoints like the typed
 * methods do, so `isSyncTranscriptionUnavailable()` / `isWebUnavailable()` recognise it. The message
 * is left as the API sent it.
 */
function markRawError(err: unknown, path: string): void {
  const endpoint = path.replace(/\/+$/, '');
  if (SYNC_TRANSCRIPTION_PATHS.has(endpoint)) {
    const onModel =
      err instanceof ValidationError && !(err instanceof InsufficientBalanceError) && err.errors.model !== undefined;
    if (err instanceof NotFoundError || onModel) markFeatureUnavailable(err, 'sync_transcription');
  } else if (WEB_PATHS.has(endpoint) && err instanceof NotFoundError) {
    markFeatureUnavailable(err, 'web');
  }
}

/**
 * deAPI client.
 *
 * `fillModelDefaults` (default on; env `DEAPI_FILL_MODEL_DEFAULTS=0` disables): generation
 * parameters you leave unset (width, height, steps, frames, fps, lang, ...) are taken from the
 * model card's `info.defaults` (one catalogue request per client, cached), and `seed` defaults to
 * -1 (random) where the API requires it. Pass `false` to send exactly what you set.
 *
 * @example
 * const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
 * const job = await client.images.generate({ prompt: 'a cat in space', model: 'Flux1schnell' });
 * const result = await job.wait();
 * console.log(result.result_url);
 */
export class DeapiClient {
  /** Resolved configuration (the API key is included; never log this object). */
  readonly config: ClientConfig;
  /** Low-level HTTP client: auth, error mapping, retries. Use it to call endpoints the SDK does not wrap. */
  readonly http: HttpClient;

  readonly images: Images;
  readonly models: Models;
  readonly audio: Audio;
  readonly transcription: Transcription;
  readonly video: Video;
  readonly embeddings: Embeddings;
  readonly prompts: Prompts;
  readonly ocr: OCR;
  readonly jobs: Jobs;
  readonly account: AccountResource;
  readonly keys: KeysResource;
  /** LLM chat through deAPI's OpenAI-compatible API (`oaiBaseUrl`, same API key). */
  readonly chat: Chat;
  /** Web search and page contents (synchronous; limited availability). */
  readonly web: Web;

  private readonly realtimeSessions = new Set<Realtime>();
  /** The options this client was created with, minus `apiKey` (for {@link withOptions}). */
  private declare readonly options: Omit<ClientOptions, 'apiKey'>;

  constructor(options: ClientOptions = {}) {
    if (options.modelCache !== undefined && options.modelCache !== null && !(options.modelCache instanceof ModelCardCache)) {
      throw new TypeError('modelCache must be a ModelCardCache');
    }
    this.config = resolveConfig(options);
    const { apiKey: _apiKey, ...rest } = options;
    // Non-enumerable, so logging or serialising the client does not dump the options.
    Object.defineProperty(this, 'options', { value: Object.freeze(rest), enumerable: false });
    this.http = new HttpClient(this.config, {
      fetch: options.fetch,
      logger: options.logger,
      onResponse: options.onResponse,
      modelCache: options.modelCache ?? undefined,
      modelCacheKey: options.modelCacheKey,
    });
    this.images = new Images(this.http);
    this.models = new Models(this.http);
    this.audio = new Audio(this.http);
    this.transcription = new Transcription(this.http);
    this.video = new Video(this.http);
    this.embeddings = new Embeddings(this.http);
    this.prompts = new Prompts(this.http);
    this.ocr = new OCR(this.http);
    this.jobs = new Jobs(this.http);
    this.account = new AccountResource(this.http);
    this.keys = new KeysResource(this.http);
    this.chat = new Chat(this.http);
    this.web = new Web(this.http);
  }

  /**
   * A new client with these options merged over this client's (not in the Python SDK).
   *
   * Options you leave out (or pass as `undefined`) are inherited; the resolved `apiKey` and
   * `baseUrl` are inherited as values, so an environment change does not affect the copy. When
   * `apiKey` and `baseUrl` stay the same, the new client **shares** this client's caches: the
   * model-card catalogue (no repeated `GET /models`) and the realtime settings discovery
   * (`GET /websocket`). With another key or base URL it starts with empty caches. Realtime sessions
   * are not shared: each client closes only its own. This client is not changed.
   *
   * @example
   * // Record the HTTP traffic of one request without refetching the model catalogue each time
   * // (works in browsers, where AsyncLocalStorage does not exist).
   * const recorder = new Recorder();
   * const job = await client.withOptions({ fetch: recorder.fetch }).images.generate(params);
   */
  withOptions(overrides: ClientOptions = {}): DeapiClient {
    const merged: ClientOptions = {
      ...this.options,
      apiKey: this.config.apiKey,
      baseUrl: this.config.baseUrl,
      oaiBaseUrl: this.config.oaiBaseUrl,
    };
    for (const [key, value] of Object.entries(overrides) as Array<[keyof ClientOptions, unknown]>) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
    }
    const child = new DeapiClient(merged);
    if (child.config.apiKey === this.config.apiKey && child.config.baseUrl === this.config.baseUrl) {
      child.http.cardCache = cardCache(this.http);
      child.http.websocketDiscovery = discoveryCache(this.http);
    }
    return child;
  }

  /**
   * Send a raw request to any deAPI endpoint and return the parsed JSON body, for endpoints the SDK
   * has no typed method for yet.
   *
   * `path` is relative to the API version prefix (`'images/generations'` is sent to
   * `{baseUrl}/api/v2/images/generations`). A full or scheme-relative URL, a `.` / `..` segment (also
   * percent-encoded), a backslash, a control character, a query or a fragment throws `Error` (pass
   * query parameters as `params`), so the API key is only ever sent to `baseUrl`. `method` is GET,
   * POST, PUT, PATCH, DELETE, HEAD or OPTIONS. `json` is a JSON body; `data` (form fields) with
   * `files` a multipart body (`files` is a mapping or a list of `[field, part]` pairs; repeat a field
   * for `name[]`).
   *
   * Auth, errors and retries are those of the typed methods: an error status throws the matching
   * {@link DeapiError} subclass, GET is retried on 429, 5xx and network errors, every other method
   * only on 429 or a connection that was never established. An empty 2xx body returns `{}`; nothing
   * is unwrapped (`data` stays in the result). Errors of the synchronous transcription and web
   * endpoints are recognised by `isSyncTranscriptionUnavailable()` / `isWebUnavailable()`.
   *
   * @example
   * const quote = await client.request('POST', 'images/generations/price', { json: { model, prompt, width, height } });
   */
  async request<T = any>(method: string, path: string, options: ClientRequestOptions = {}): Promise<T> {
    const verb = checkMethod(method);
    const relative = checkRelativePath(path);
    const { json, data, files, params, timeout, signal } = options;
    const opts: RequestOptions = {};
    if (json !== undefined) opts.json = json;
    if (data !== undefined) opts.data = data;
    if (files !== undefined) opts.files = files;
    if (params !== undefined) opts.params = params;
    if (timeout !== undefined) opts.timeout = timeout;
    if (signal !== undefined) opts.signal = signal;
    try {
      return await this.http.request<T>(verb, this.http.url(relative), opts);
    } catch (err) {
      markRawError(err, relative);
      throw err;
    }
  }

  /** Current account balance (ADMIN key only). */
  async balance(options: RequestCallOptions = {}): Promise<Balance> {
    const resp = await this.http.get(this.http.resolveEndpoint('balance'), options);
    return parseBalance(unwrapData(resp));
  }

  /**
   * Realtime WebSocket parameters of this account (`GET /websocket`, any API key).
   *
   * Contains the Client ID, channel, event name, authorization endpoint and the connection details
   * (host, port, TLS, public app key; `connection.url` is computed). No secrets. {@link realtime}
   * uses it automatically when settings are not supplied. Throws {@link RealtimeError} when the
   * response is unusable, and the usual API errors (e.g. `AuthenticationError`) when the request fails.
   */
  async websocketConfig(options: RequestCallOptions = {}): Promise<WebSocketConfig> {
    const resp = await this.http.get(this.http.resolveEndpoint('websocket'), options);
    return parseWebSocketConfig(resp);
  }

  /**
   * Download a job result (e.g. `result.result_url`) into memory.
   *
   * A plain GET through the client's `fetch`: the API key and `defaultHeaders` are never sent to
   * the storage host, redirects are followed, only http(s) URLs are accepted (`TypeError`
   * otherwise). HTTP >= 400 throws `DeapiError`; network failures and timeouts throw `NetworkError`.
   */
  download(url: string | URL, options: RequestCallOptions = {}): Promise<DownloadResult> {
    return downloadResult(this.http, url, options);
  }

  /** Download a job result as text (same rules as {@link download}). */
  downloadText(url: string | URL, options: RequestCallOptions = {}): Promise<string> {
    return downloadText(this.http, url, options);
  }

  /**
   * Start downloading a job result and return the storage `Response` with its body unread, to
   * stream large files (same rules as {@link download}). A status >= 400 throws `DeapiError`;
   * `206` / `304` are returned. `options.headers` may only carry `Range`, `If-Range`,
   * `If-None-Match` and `If-Modified-Since` (so a proxy can forward byte ranges); any other header
   * throws `TypeError`. The timeout covers the wait for the response headers only.
   */
  downloadStream(url: string | URL, options: DownloadStreamOptions = {}): Promise<Response> {
    return downloadStream(this.http, url, options);
  }

  /**
   * Real-time job status updates over WebSocket.
   *
   * Every setting is optional. `clientId`, `wsUrl` and `appKey` are each taken from the argument,
   * else from the environment (`DEAPI_CLIENT_ID`, `DEAPI_WS_URL`, `DEAPI_WS_APP_KEY`; never read in
   * browsers), else from `GET /websocket` ({@link websocketConfig}), which the SDK calls once at
   * `connect()` when something is still missing. With all three set, no extra request is made.
   * `clientId` is the Client ID shown in your deAPI dashboard; servers acting for many users should
   * pass it explicitly. Creating the session does no I/O; the connection opens on `connect()` and is
   * closed together with this client.
   *
   * @example
   * await using rt = await client.realtime().connect();
   * await using mine = await client.realtime('your-client-id', { connectTimeout: 10_000 }).connect();
   */
  realtime(options?: RealtimeOptions): Realtime;
  realtime(clientId?: string | number | null, options?: RealtimeOptions): Realtime;
  realtime(
    clientIdOrOptions?: string | number | null | RealtimeOptions,
    options: RealtimeOptions = {},
  ): Realtime {
    let clientId: string | number | null | undefined;
    if (typeof clientIdOrOptions === 'object' && clientIdOrOptions !== null) options = clientIdOrOptions;
    else clientId = clientIdOrOptions;
    const session = new Realtime(this.http, clientId, options);
    this.realtimeSessions.add(session);
    // A closed session is forgotten, so a long-lived client does not keep every session alive.
    session.onClose = () => this.realtimeSessions.delete(session);
    return session;
  }

  /** Close open realtime sessions. Safe to call more than once. */
  async close(): Promise<void> {
    const sessions = [...this.realtimeSessions];
    this.realtimeSessions.clear();
    await Promise.all(sessions.map((s) => s.close()));
  }

  /** `await using client = new DeapiClient()` support (TS 5.2+ / Node with explicit resource management). */
  async [asyncDisposeSymbol](): Promise<void> {
    await this.close();
  }
}
