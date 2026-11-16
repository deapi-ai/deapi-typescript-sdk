/** DeAPI TypeScript SDK — official client for the DeAPI distributed AI inference platform. */

export { DeapiClient } from './client.js';
export type { ClientOptions, ClientConfig, FetchLike, Logger } from './config.js';
export { HttpClient, parseRetryAfter } from './http.js';
export type { RequestOptions, RequestFiles, FilePart, FormValue, QueryValue } from './http.js';
export { API_PREFIX, API_VERSION, DEFAULT_BASE_URL, ENDPOINTS } from './constants.js';
export type { Operation } from './constants.js';
export { VERSION } from './version.js';

// Jobs
export { Job, Jobs } from './polling.js';
export type { WaitOptions } from './polling.js';

// Files
export { fileFromPath, normalizeFile, normalizeFiles, guessContentType } from './files.js';
export type { FileInput, FileData, BinaryData, NormalizedFile } from './files.js';
export type { WebhookParams } from './payload.js';

// Realtime
export { Realtime } from './realtime/index.js';
export type { RealtimeOptions } from './realtime/index.js';

// Resources
export { Embeddings } from './resources/embeddings.js';
export type { EmbeddingParams, EmbeddingPriceParams } from './resources/embeddings.js';
export { Images } from './resources/images.js';
export { Audio } from './resources/audio.js';
export { Video } from './resources/video.js';
export { Transcription } from './resources/transcription.js';
export { Models } from './resources/models.js';
export { Prompts } from './resources/prompts.js';
export { OCR } from './resources/ocr.js';
export { AccountResource } from './resources/account.js';
export { KeysResource } from './resources/keys.js';

// Types
export { JobStatus, InferenceType } from './types/enums.js';
export {
  parseBalance,
  parseJobResult,
  parseJobStatusEvent,
  parseModelInfo,
  parseModelsResponse,
  parsePriceResult,
} from './types/common.js';
export type {
  Balance,
  JobResult,
  JobStatusEvent,
  JobSubmission,
  ModelInfo,
  ModelsResponse,
  PaginationLinks,
  PaginationMeta,
  PriceResult,
  PromptBoost,
} from './types/common.js';

// Errors
export {
  AccountSuspendedError,
  ActiveKeyLimitReachedError,
  AuthenticationError,
  DeapiError,
  InsufficientBalanceError,
  InsufficientPermissionsError,
  IpNotAllowedError,
  JobTimeoutError,
  KeyLimitExceededError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  RealtimeError,
  ServerError,
  ValidationError,
} from './errors.js';
