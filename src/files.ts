/**
 * File inputs.
 *
 * A plain `string` is intentionally NOT accepted as a file: it must never be read as a filesystem
 * path implicitly, so untrusted input handed to a server cannot make it read and exfiltrate an
 * arbitrary local file. Read local files explicitly with {@link fileFromPath}, or pass a
 * `Blob` / `File`, a `Uint8Array` / Node `Buffer`, an `ArrayBuffer`, or a {@link FileData} object.
 */

import { getBuiltinModule } from './runtime.js';

/** Raw bytes accepted as file content. */
export type BinaryData = Blob | Uint8Array | ArrayBuffer;

/** Bytes with an explicit filename and/or content type. */
export interface FileData {
  data: BinaryData;
  filename?: string | undefined;
  contentType?: string | undefined;
}

/** Anything a file parameter accepts. */
export type FileInput = BinaryData | FileData;

/** A file ready for a multipart body. */
export interface NormalizedFile {
  filename: string;
  blob: Blob;
  contentType: string;
}

const MIME_TYPES: Record<string, string> = {
  // images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  // audio
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  weba: 'audio/webm',
  // video
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  // documents
  pdf: 'application/pdf',
  txt: 'text/plain',
  json: 'application/json',
};

const OCTET = 'application/octet-stream';
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Guess a MIME type from a filename's extension (`application/octet-stream` when unknown). */
export function guessContentType(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return OCTET;
  return MIME_TYPES[filename.slice(dot + 1).toLowerCase()] ?? OCTET;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function isFileData(value: unknown): value is FileData {
  return typeof value === 'object' && value !== null && 'data' in value && !(value instanceof Blob);
}

function toBlob(data: BinaryData, contentType: string): Blob {
  if (data instanceof Blob) return data;
  if (data instanceof ArrayBuffer) return new Blob([data], { type: contentType });
  if (data instanceof Uint8Array) {
    // Copy into a plain ArrayBuffer-backed view (Node Buffers may share a larger pool / SharedArrayBuffer).
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return new Blob([copy.buffer], { type: contentType });
  }
  throw new TypeError('Unsupported binary data');
}

function blobName(blob: Blob): string | undefined {
  const name = (blob as Blob & { name?: unknown }).name;
  return typeof name === 'string' && name ? basename(name) : undefined;
}

/**
 * Convert an accepted file input into `{ filename, blob, contentType }` for a multipart body.
 * Throws `TypeError` for a plain string or any unsupported value.
 */
export function normalizeFile(file: FileInput, paramName = 'file'): NormalizedFile {
  if (typeof file === 'string') {
    throw new TypeError(
      `${paramName}: a plain string is not accepted as a file. Read a local file explicitly with ` +
        'fileFromPath(path), or pass a Blob/File, Uint8Array/Buffer, ArrayBuffer or { data, filename }. ' +
        "(A bare string is refused so untrusted input can't make a server read an arbitrary local file.)",
    );
  }
  if (isFileData(file)) {
    const inner = file.data;
    if (typeof inner === 'string') {
      // Same rule as above: never treat a string as a path or as content implicitly.
      return normalizeFile(inner as unknown as FileInput, paramName);
    }
    if (file.contentType !== undefined && file.contentType !== null) {
      if (typeof file.contentType !== 'string') {
        throw new TypeError(`${paramName}: contentType must be a string.`);
      }
      // It becomes a header line of the multipart part: no line breaks or other control characters.
      if (CONTROL_CHARS.test(file.contentType)) {
        throw new Error(`${paramName}: contentType must not contain control characters.`);
      }
    }
    const filename =
      (file.filename ? basename(file.filename) : undefined) ??
      (inner instanceof Blob ? blobName(inner) : undefined) ??
      `${paramName}.bin`;
    const contentType =
      file.contentType ??
      (inner instanceof Blob && inner.type ? inner.type : undefined) ??
      (filename.endsWith('.bin') && !file.filename ? OCTET : guessContentType(filename));
    return { filename, blob: toBlob(inner, contentType), contentType };
  }
  if (file instanceof Blob) {
    const name = blobName(file);
    const filename = name ?? `${paramName}.bin`;
    const contentType = file.type || (name ? guessContentType(name) : OCTET);
    return { filename, blob: file, contentType };
  }
  if (file instanceof Uint8Array || file instanceof ArrayBuffer) {
    return { filename: `${paramName}.bin`, blob: toBlob(file, OCTET), contentType: OCTET };
  }
  throw new TypeError(
    `${paramName}: unsupported file input (${Object.prototype.toString.call(file)}). ` +
      'Pass a Blob/File, Uint8Array/Buffer, ArrayBuffer, { data, filename } or fileFromPath(path).',
  );
}

/** Normalize a single file or a list of files. */
export function normalizeFiles(files: FileInput | FileInput[], paramName = 'file'): NormalizedFile[] {
  return Array.isArray(files) ? files.map((f) => normalizeFile(f, paramName)) : [normalizeFile(files, paramName)];
}

/**
 * Read a local file into a {@link FileData} with its filename and guessed content type. This is the
 * explicit, opt-in way to upload a file from disk. Needs a server runtime with Node.js's fs module
 * (Node.js 20.16+, Bun, Deno); in a browser or edge worker it throws, pass a `File` / `Blob` there.
 *
 * @example
 * const job = await client.images.upscale({ image: await fileFromPath('photo.jpg'), model: 'RealESRGAN_x4' });
 */
export async function fileFromPath(
  path: string,
  options: { filename?: string; contentType?: string } = {},
): Promise<FileData> {
  // Loaded at run time (no static import), so the package bundles cleanly for browsers and workers.
  const fs = getBuiltinModule<{ readFile(path: string): Promise<Uint8Array> }>('fs/promises');
  if (!fs) {
    throw new Error(
      'fileFromPath() needs a filesystem (Node.js 20.16+, Bun or Deno) and is not available in this ' +
        'runtime. In a browser or edge worker pass a File / Blob (e.g. from an <input type="file">) instead.',
    );
  }
  const buf = await fs.readFile(path);
  const filename = options.filename ?? basename(path);
  return {
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    filename,
    contentType: options.contentType ?? guessContentType(filename),
  };
}
