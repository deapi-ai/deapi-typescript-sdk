import { resolveConfig, type ClientConfig, type ClientOptions } from './config.js';
import { HttpClient, type RequestCallOptions } from './http.js';
import {
  downloadResult,
  downloadStream,
  downloadText,
  type DownloadResult,
  type DownloadStreamOptions,
} from './download.js';
import { Jobs } from './polling.js';
import { Realtime, type RealtimeOptions } from './realtime/index.js';
import { AccountResource } from './resources/account.js';
import { Audio } from './resources/audio.js';
import { Embeddings } from './resources/embeddings.js';
import { Images } from './resources/images.js';
import { KeysResource } from './resources/keys.js';
import { Models } from './resources/models.js';
import { OCR } from './resources/ocr.js';
import { Prompts } from './resources/prompts.js';
import { Transcription } from './resources/transcription.js';
import { Video } from './resources/video.js';
import { parseBalance, type Balance } from './types/common.js';
import { asyncDisposeSymbol, unwrapData } from './utils.js';

/**
 * DeAPI client.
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

  private readonly realtimeSessions = new Set<Realtime>();

  constructor(options: ClientOptions = {}) {
    this.config = resolveConfig(options);
    this.http = new HttpClient(this.config, {
      fetch: options.fetch,
      logger: options.logger,
      onResponse: options.onResponse,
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
  }

  /** Current account balance (ADMIN key only). */
  async balance(options: RequestCallOptions = {}): Promise<Balance> {
    const resp = await this.http.get(this.http.resolveEndpoint('balance'), options);
    return parseBalance(unwrapData(resp));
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
   * `clientId` is the Client ID shown in your deAPI dashboard; when omitted, `DEAPI_CLIENT_ID`
   * is used. Servers acting for many users should always pass it explicitly. The connection opens
   * on `connect()` and is closed together with this client.
   */
  realtime(clientId?: string | number, options: RealtimeOptions = {}): Realtime {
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
