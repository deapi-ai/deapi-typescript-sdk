import { resolveConfig, type ClientConfig, type ClientOptions } from './config.js';
import { HttpClient, type RequestCallOptions } from './http.js';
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
