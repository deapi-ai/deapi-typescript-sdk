/**
 * Minimal server-sent events (SSE) reader over a fetch `ReadableStream`, using only `TextDecoder`
 * and the stream reader, so it runs in Node.js, Deno, Bun, edge runtimes and browsers.
 */

/** One dispatched event: its `event` name (if any) and the `data` lines joined with `\n`. */
export interface SseEvent {
  event: string | undefined;
  data: string;
  id: string | undefined;
}

/** Find the next line break; `-1` when none, or when a trailing `\r` may still be followed by `\n`. */
function lineEnd(buffer: string, final: boolean): { at: number; width: number } {
  for (let i = 0; i < buffer.length; i++) {
    const c = buffer.charCodeAt(i);
    if (c === 10) return { at: i, width: 1 };
    if (c === 13) {
      if (i + 1 < buffer.length) return { at: i, width: buffer.charCodeAt(i + 1) === 10 ? 2 : 1 };
      return final ? { at: i, width: 1 } : { at: -1, width: 0 };
    }
  }
  return { at: -1, width: 0 };
}

/**
 * Yield the events of an SSE body. Comment lines (`:`) and `retry` are ignored. Stopping the
 * iteration early cancels the body.
 */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  let finished = false;

  const take = function* (final: boolean): Generator<SseEvent> {
    for (;;) {
      const { at, width } = lineEnd(buffer, final);
      if (at < 0) break;
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + width);
      if (line === '') {
        if (data.length > 0) yield { event, data: data.join('\n'), id };
        data = [];
        event = undefined;
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'event') event = value;
      else if (field === 'id') id = value;
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      yield* take(false);
    }
    buffer += decoder.decode();
    if (buffer !== '') buffer += '\n';
    yield* take(true);
    // A final event without the terminating blank line is still dispatched.
    if (data.length > 0) yield { event, data: data.join('\n'), id };
    finished = true;
  } finally {
    if (finished) reader.releaseLock();
    else await reader.cancel().catch(() => {});
  }
}
