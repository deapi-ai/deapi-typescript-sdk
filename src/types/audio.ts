import type { WebhookParams } from '../payload.js';

/**
 * TTS mode. The API treats a missing `mode` as `custom_voice` (a preset `voice`); `voice_clone`
 * needs `ref_audio`, `voice_design` describes the voice with `instruct`.
 */
export type TtsMode = 'custom_voice' | 'voice_clone' | 'voice_design';

/** Wire parameters of a text-to-speech job (`POST /audio/speech`), without the file field. */
export interface Text2AudioParams extends WebhookParams {
  text: string;
  model: string;
  lang?: string | undefined;
  format?: string | undefined;
  speed?: number | undefined;
  sample_rate?: number | undefined;
  mode?: TtsMode | (string & {}) | undefined;
  voice?: string | undefined;
  ref_text?: string | undefined;
  instruct?: string | undefined;
}

/** Wire parameters of a text-to-music job (`POST /audio/music`), without the file field. */
export interface Text2MusicParams extends WebhookParams {
  caption: string;
  model: string;
  /** Length in seconds (wire format). */
  duration: number;
  inference_steps?: number | undefined;
  guidance_scale?: number | undefined;
  seed?: number | undefined;
  format?: string | undefined;
  lyrics?: string | undefined;
  bpm?: number | undefined;
  keyscale?: string | undefined;
  timesignature?: number | undefined;
  vocal_language?: string | undefined;
}
