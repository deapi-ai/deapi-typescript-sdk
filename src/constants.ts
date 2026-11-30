/** The SDK targets deAPI API v2. Every endpoint lives under this prefix. */
export const API_VERSION = 'v2';
export const API_PREFIX = '/api/v2';
export const DEFAULT_BASE_URL = 'https://api.deapi.ai';
/** Base URL of deAPI's OpenAI-compatible API (chat completions and the model list used by `client.chat`). */
export const DEFAULT_OAI_BASE_URL = 'https://oai.deapi.ai/v1';

/** Endpoint paths relative to {@link API_PREFIX}, keyed by a stable operation name. */
export const ENDPOINTS = {
  // Images
  txt2img: 'images/generations',
  txt2img_price: 'images/generations/price',
  img2img: 'images/edits',
  img2img_price: 'images/edits/price',
  img_upscale: 'images/upscales',
  img_upscale_price: 'images/upscales/price',
  img_rmbg: 'images/background-removals',
  img_rmbg_price: 'images/background-removals/price',
  // Audio
  txt2audio: 'audio/speech',
  txt2audio_price: 'audio/speech/price',
  txt2music: 'audio/music',
  txt2music_price: 'audio/music/price',
  // Video
  txt2video: 'videos/generations',
  txt2video_price: 'videos/generations/price',
  img2video: 'videos/animations',
  img2video_price: 'videos/animations/price',
  vid_upscale: 'videos/upscales',
  vid_upscale_price: 'videos/upscales/price',
  aud2video: 'videos/audio-syncs',
  aud2video_price: 'videos/audio-syncs/price',
  vid_description: 'videos/descriptions',
  vid_description_price: 'videos/descriptions/price',
  // Transcription (one endpoint for audio and video, URL or file)
  transcribe: 'audio/transcriptions',
  transcribe_price: 'audio/transcriptions/price',
  // Synchronous transcription (short audio file, transcript in the response; limited availability)
  transcribe_sync: 'audio/transcriptions/sync',
  transcribe_sync_price: 'audio/transcriptions/sync/price',
  // Web search and page contents (synchronous; limited availability)
  web_search: 'web/search',
  web_search_price: 'web/search/price',
  web_contents: 'web/contents',
  web_contents_price: 'web/contents/price',
  // Embeddings
  txt2embedding: 'embeddings',
  txt2embedding_price: 'embeddings/price',
  // Image-to-text (OCR)
  img2txt: 'images/ocr',
  img2txt_price: 'images/ocr/price',
  // Prompts (one prompt booster endpoint, selected by `type`)
  prompts_enhance: 'prompts/enhancements',
  prompts_enhance_price: 'prompts/enhancements/price',
  // Account (ADMIN key only — an API-role key gets 403 insufficient_permissions)
  balance: 'account/balance',
  account: 'account',
  account_usage: 'account/usage',
  account_payments: 'account/payments',
  // Keys — the calling key (any role)
  key: 'key',
  key_usage: 'key/usage',
  // Keys — account key management (ADMIN key only); per-key paths are keys/{id}
  keys: 'keys',
  // Catalogue and jobs
  models: 'models',
  request_status: 'jobs',
  // Realtime WebSocket parameters of the calling key's account (any role)
  websocket: 'websocket',
} as const;

export type Operation = keyof typeof ENDPOINTS;
