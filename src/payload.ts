/** Helpers shared by resource payload builders. */

// Mirrors the API's webhook rules:
//   webhook_url    nullable|url:https|max:2048|required_with:webhook_secret
//   webhook_secret nullable|string|min:32|max:255
export const WEBHOOK_URL_MAX_LENGTH = 2048;
export const WEBHOOK_SECRET_MIN_LENGTH = 32;
export const WEBHOOK_SECRET_MAX_LENGTH = 255;

/** Optional webhook fields accepted by every job-creating method. */
export interface WebhookParams {
  /** HTTPS URL that receives job events. */
  webhook_url?: string | undefined;
  /** 32–255 character secret used to sign webhook deliveries (requires `webhook_url`). */
  webhook_secret?: string | undefined;
}

/**
 * Return the webhook fields to add to a job payload, validated locally (the API checks the same
 * rules, but failing here gives a clear message before any file is uploaded).
 * Returns `{}` when neither is set. Throws `Error` on invalid input.
 */
export function webhookFields(
  webhookUrl: string | null | undefined,
  webhookSecret: string | null | undefined,
): { webhook_url?: string; webhook_secret?: string } {
  if (!webhookUrl && !webhookSecret) return {};
  if (!webhookUrl) throw new Error('webhook_secret requires webhook_url');
  if (!webhookUrl.toLowerCase().startsWith('https://')) throw new Error('webhook_url must use https');
  if (webhookUrl.length > WEBHOOK_URL_MAX_LENGTH) {
    throw new Error(`webhook_url must be at most ${WEBHOOK_URL_MAX_LENGTH} characters`);
  }
  const fields: { webhook_url?: string; webhook_secret?: string } = { webhook_url: webhookUrl };
  if (webhookSecret) {
    if (webhookSecret.length < WEBHOOK_SECRET_MIN_LENGTH || webhookSecret.length > WEBHOOK_SECRET_MAX_LENGTH) {
      throw new Error(
        `webhook_secret must be ${WEBHOOK_SECRET_MIN_LENGTH}-${WEBHOOK_SECRET_MAX_LENGTH} characters`,
      );
    }
    fields.webhook_secret = webhookSecret;
  }
  return fields;
}

/** Return a copy of `payload` without `undefined` / `null` values (unset optional fields). */
export function dropNone<T extends Record<string, unknown>>(payload: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out as Partial<T>;
}

/** Encode a boolean for a multipart form field the way Laravel accepts it. */
export function formBool(value: boolean): string {
  return value ? '1' : '0';
}
