/** Building request paths from caller values (ids, raw request paths, methods). */

/** What the API's ids look like: job request ids are UUIDs, API key ids are integers. */
const ID = /^[A-Za-z0-9_-]+$/;

/** HTTP methods `client.request()` sends. */
export const ALLOWED_METHODS: readonly string[] = Object.freeze(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);

/**
 * `value` as one URL path segment, after checking it is a plain id.
 *
 * An id goes into the path as exactly one segment, so it can never name another endpoint or add a
 * query: only letters, digits, `-` and `_` are accepted (what the API's ids are made of: UUIDs and
 * integers). Anything else, an empty value included, throws `Error`. @internal
 */
export function pathSegment(value: unknown, name = 'id'): string {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
    throw new TypeError(`${name} must be a string or number id, not ${value === null ? 'null' : typeof value}`);
  }
  const text = String(value);
  if (!ID.test(text)) {
    throw new Error(`${name} must be an id made of letters, digits, '-' and '_', not ${JSON.stringify(text)}`);
  }
  return text;
}

/** `method` upper-cased; throws `Error` unless it is one of {@link ALLOWED_METHODS}. @internal */
export function checkMethod(method: unknown): string {
  const upper = typeof method === 'string' ? method.trim().toUpperCase() : '';
  if (!ALLOWED_METHODS.includes(upper)) {
    throw new Error(`method must be one of ${ALLOWED_METHODS.join(', ')}, not ${JSON.stringify(method)}`);
  }
  return upper;
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function decodeOnce(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // Malformed UTF-8: decode each escape as a single byte (enough for the ASCII checks below).
    return text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/** `path` percent-decoded until it no longer changes (bounded), for the safety checks only. */
function fullyDecoded(path: string): string {
  let current = path;
  for (let i = 0; i < 8; i++) {
    const decoded = decodeOnce(current);
    if (decoded === current) return current;
    current = decoded;
  }
  return current;
}

/**
 * Check a path for `client.request()` and return it without leading slashes (relative to the API
 * version prefix, e.g. `images/generations`).
 *
 * Only a relative path is accepted, so a request can never be pointed at another host (the API key
 * travels with it) or outside the API prefix: an absolute or scheme-relative URL, a `.` / `..`
 * segment (also as `..;x`), a backslash, a control character, a query or a fragment throws `Error`.
 * The checks run on the path as given and on its fully percent-decoded form, so `%2e%2e` or `%2f`
 * cannot stand in for them. Pass query parameters as `params`. @internal
 */
export function checkRelativePath(path: unknown): string {
  if (typeof path !== 'string') throw new TypeError(`path must be a string, not ${typeof path}`);
  const shown = JSON.stringify(path);
  if (path.trim().startsWith('//')) throw new Error(`path must be relative to the API prefix, not a URL: ${shown}`);
  const cleaned = path.trim().replace(/^\/+/, '');
  if (!cleaned) throw new Error('path is empty');
  for (const form of [cleaned, fullyDecoded(cleaned)]) {
    if (form.includes('?') || form.includes('#')) {
      throw new Error(`path must not contain a query or fragment (use params): ${shown}`);
    }
    if (form.includes('://') || form.startsWith('/') || form.includes('\\')) {
      throw new Error(`path must be relative to the API prefix, not a URL: ${shown}`);
    }
    if (CONTROL.test(form)) throw new Error(`path must not contain control characters: ${shown}`);
    if (form.split('/').some((segment) => ['.', '..'].includes(segment.split(';', 1)[0]!))) {
      throw new Error(`path must not contain '.' or '..' segments: ${shown}`);
    }
  }
  return cleaned;
}
