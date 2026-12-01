/** Helpers shared by resource payload builders (public for requests built by hand). */

/** Optional webhook fields accepted by every job-creating method. */
export interface WebhookParams {
  /** HTTPS URL that receives job events. */
  webhook_url?: string | undefined;
  /** Secret used to sign webhook deliveries (requires `webhook_url`; the API sets its length rules). */
  webhook_secret?: string | undefined;
}

/**
 * Return the webhook fields to add to a job payload, checked locally. Every job method of the SDK
 * uses it; it is public for requests built by hand (e.g. with `client.request()`).
 *
 * A secret needs a URL, and the URL must be https: failing here gives a clear message before any
 * file is uploaded. Length rules are the API's (a value it refuses is a `ValidationError`).
 * Returns `{}` when neither is set. Throws `Error` on a secret without a URL or a URL that is not https.
 */
export function webhookFields(
  webhookUrl: string | null | undefined,
  webhookSecret: string | null | undefined,
): { webhook_url?: string; webhook_secret?: string } {
  if (!webhookUrl && !webhookSecret) return {};
  if (!webhookUrl) throw new Error('webhook_secret requires webhook_url');
  if (!webhookUrl.toLowerCase().startsWith('https://')) throw new Error('webhook_url must use https');
  const fields: { webhook_url?: string; webhook_secret?: string } = { webhook_url: webhookUrl };
  if (webhookSecret) fields.webhook_secret = webhookSecret;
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

/**
 * Encode a boolean for a multipart form field: `"1"` or `"0"`. A multipart field is a string, and
 * the API's form validation accepts only `"1"` / `"0"` for a boolean (`"true"` / `"false"` are
 * refused). JSON bodies take real booleans.
 */
export function formBool(value: boolean): string {
  return value ? '1' : '0';
}
