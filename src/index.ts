/** deAPI TypeScript SDK — official client for the deAPI distributed AI inference platform. */

// Client and configuration
export { DeapiClient } from './client.js';
export type { ClientRequestOptions } from './client.js';
export { ModelCardCache } from './cards.js';
export type { ModelCardCacheOptions } from './cards.js';
export type { ClientOptions, ClientConfig, FetchLike, Logger, ResponseHook, ResponseInfo } from './config.js';
export { HttpClient, UPLOAD_MIN_BYTES_PER_SEC, normalizeFilePart, parseRetryAfter } from './http.js';
export { DOWNLOAD_STREAM_HEADERS, checkDownloadUrl } from './download.js';
export type { DownloadResult, DownloadStreamOptions } from './download.js';
export type { RequestCallOptions, RequestOptions, RequestFiles, FilePart, FileTuple, FormValue, QueryValue } from './http.js';
export { API_PREFIX, API_VERSION, DEFAULT_BASE_URL, DEFAULT_OAI_BASE_URL, ENDPOINTS } from './constants.js';
export type { Operation } from './constants.js';
export { VERSION } from './version.js';

// Jobs
export { Job, Jobs } from './polling.js';
export type { WaitOptions } from './polling.js';

// Files
export { fileFromPath, normalizeFile, normalizeFiles, guessContentType } from './files.js';
export type { FileInput, FileData, BinaryData, NormalizedFile } from './files.js';
export { formBool, webhookFields } from './payload.js';
export type { WebhookParams } from './payload.js';

// Realtime (WebSocket)
export { Realtime } from './realtime/index.js';
export type {
  JobRef,
  ProgressCallback,
  RealtimeEventsOptions,
  RealtimeOptions,
  RealtimeState,
  RealtimeStateChange,
  RealtimeWaitOptions,
  StateChangeCallback,
  WebSocketConstructor,
  WebSocketLike,
} from './realtime/index.js';

// Webhooks
export {
  verifySignature,
  verifySignatureAsync,
  constructEvent,
  constructEventAsync,
  parseWebhookEvent,
  InvalidSignatureError,
} from './webhook.js';
export type { WebhookEvent, WebhookEventData, JobPrice, VerifySignatureOptions, WebhookPayload } from './webhook.js';

// Resources
export { Images } from './resources/images.js';
export type {
  LoraWeight,
  ImageGenerateParams,
  ImageGeneratePriceParams,
  ImageTransformParams,
  ImageTransformPriceParams,
  ImageUpscaleParams,
  ImageUpscalePriceParams,
  ImageRemoveBackgroundParams,
  ImageRemoveBackgroundPriceParams,
  ImageSizePriceParams,
} from './resources/images.js';
export { Video } from './resources/video.js';
export type {
  VideoGenerateParams,
  VideoGeneratePriceParams,
  VideoAnimateParams,
  VideoAnimatePriceParams,
  VideoFromAudioParams,
  VideoFromAudioPriceParams,
  VideoDescribeParams,
  VideoDescribePriceParams,
  VideoUpscaleParams,
  VideoUpscalePriceParams,
} from './resources/video.js';
export { Audio } from './resources/audio.js';
export type { SynthesizeParams, SynthesizePriceParams, ComposeParams, ComposePriceParams } from './resources/audio.js';
export { Transcription, SYNC_TRANSCRIPTION_MODEL } from './resources/transcription.js';
export type {
  TranscriptionParams,
  TranscriptionPriceParams,
  GetTranscriptOptions,
  TranscribeSyncParams,
  TranscribeSyncPriceParams,
} from './resources/transcription.js';
export { Chat, ChatCompletions, ChatCompletionStream, CHAT_MIN_TIMEOUT_MS, COST_HEADER } from './resources/chat.js';
export type {
  ReasoningEffort,
  ChatTextPart,
  ChatImagePart,
  ChatContentPart,
  ChatToolCall,
  ChatSystemMessage,
  ChatUserMessage,
  ChatAssistantMessage,
  ChatToolMessage,
  ChatMessageParam,
  ChatFunctionTool,
  ChatToolChoice,
  ChatResponseFormat,
  ChatCompletionCreateParams,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionUsage,
  ChatCompletionMessage,
  ChatCompletionChoice,
  ChatCompletion,
  ChatCompletionChunkToolCall,
  ChatCompletionChunkDelta,
  ChatCompletionChunkChoice,
  ChatCompletionChunk,
  ChatModelPricing,
  ChatModel,
} from './types/chat.js';
export { readSse } from './sse.js';
export type { SseEvent } from './sse.js';
export { Web } from './resources/web.js';
export type { WebSearchParams, WebContentsParams } from './resources/web.js';
export { parseWebResult } from './types/web.js';
export type {
  WebTextOption,
  WebQueryOption,
  WebContentOptions,
  WebPageStatus,
  WebPage,
  WebResult,
} from './types/web.js';
export { Embeddings } from './resources/embeddings.js';
export type { EmbeddingParams, EmbeddingPriceParams } from './resources/embeddings.js';
export { OCR } from './resources/ocr.js';
export type { OCRExtractParams, OCRExtractPriceParams } from './resources/ocr.js';
export {
  Prompts,
  PROMPT_BOOSTER_TYPES,
  PROMPT_BOOSTER_TYPES_REQUIRING_IMAGE,
  parseEnhancePromptResult,
} from './resources/prompts.js';
export type {
  PromptBoosterType,
  EnhancePromptParams,
  EnhancePromptPriceParams,
  EnhancePromptResult,
} from './resources/prompts.js';
export { Models, MAX_PAGE_SIZE } from './resources/models.js';
export type { ModelListParams, ModelFilterParams } from './resources/models.js';
export { AccountResource } from './resources/account.js';
export type { UsageParams, PageParams, DateInput } from './resources/account.js';
export { KeysResource } from './resources/keys.js';
export type { KeyCreateParams, KeyUpdateParams } from './resources/keys.js';

// Results and types
export { JobStatus, InferenceType } from './types/enums.js';
export {
  parseBalance,
  jobPrice,
  parseJobResult,
  parseJobStatusEvent,
  parseModelInfo,
  parseModelsResponse,
  parsePriceResult,
} from './types/common.js';
export type {
  Balance,
  JobCost,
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
export {
  parseTranscript,
  parseTranscriptSegment,
  parseTranscriptWord,
  transcriptOutputFormat,
} from './transcript.js';
export type { Transcript, TranscriptSegment, TranscriptWord, ParseTranscriptOptions } from './transcript.js';
export { parseVideoDescription } from './types/video.js';
export { parseWebSocketConfig } from './realtime/discovery.js';
export type { WebSocketConfig, WebSocketConnection } from './types/websocket.js';
export type {
  Text2VideoParams,
  Img2VideoParams,
  Aud2VideoParams,
  VideoEvent,
  VideoDescription,
} from './types/video.js';
export type { Text2AudioParams, Text2MusicParams, TtsMode } from './types/audio.js';
export { parseSyncTranscription } from './types/transcription.js';
export type {
  TranscribeParams,
  TimestampLevel,
  SyncTimestampLevel,
  SyncTranscription,
} from './types/transcription.js';
export { parseAccount, parseAutoTopUp, parsePayment, parsePaymentsPage, parseUsageReport } from './types/account.js';
export type {
  Account,
  AutoTopUp,
  Payment,
  PaymentsPage,
  UsageTotals,
  UsageGroup,
  UsageReport,
} from './types/account.js';
export { parseApiKey, parseApiKeyCreated, parseApiKeysPage } from './types/keys.js';
export type { ApiKey, ApiKeyCreated, ApiKeysPage } from './types/keys.js';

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
  ModelRetiredError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  RealtimeError,
  ServerError,
  ValidationError,
  MAX_MESSAGE_LENGTH,
  formatErrorDetail,
  isSyncTranscriptionUnavailable,
  isWebUnavailable,
} from './errors.js';
