/**
 * Auto-detect what kind of audio source the caller passed and convert to
 * the right multipart fields.
 *
 * Returns a *re-opener* — a 0-arg callable that yields fresh form fields
 * on each call. The HTTP layer invokes it inside the retry-wrapped request
 * closure, so retried attempts get fresh body content rather than an
 * exhausted stream / spent buffer.
 *
 * Specifically: `fetch()` does NOT auto-rewind a `Blob` constructed over a
 * stream once the body is consumed, so each attempt needs a fresh one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { FormFieldValue } from "./http.js";

/** A larger file isn't read into memory: it's sent from the disk in parts. */
const READ_AT_ONCE_BYTES = 20_000_000;
const PART_BYTES = 250_000;

const FILE_TYPE = { type: "application/octet-stream" };

/**
 * Audio source the caller passes to `recognize` / `recognizeEnterprise` /
 * `customCatalog.add`. Auto-detected:
 *
 * - `string` starting with `http://` or `https://` → URL parameter
 * - `string` other → resolved as a filesystem path on Node (TypeError in browsers)
 * - `URL` → URL parameter
 * - `Blob` / `File` → multipart upload
 * - `Uint8Array` / `Buffer` → multipart upload
 */
export type Source = string | URL | Blob | Uint8Array;

export interface PreparedRequest {
  fields: Record<string, FormFieldValue>;
  /** True for multipart uploads (file body sent), false when only URL passed. */
  isMultipart: boolean;
}

export type SourceReopener = () => Promise<PreparedRequest>;

function looksLikeUrl(s: string): boolean {
  return s.startsWith("http://") || s.startsWith("https://");
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    process.versions !== undefined &&
    typeof process.versions.node === "string"
  );
}

async function openFile(filePath: string): Promise<File> {
  const name = path.basename(filePath);
  const { size } = await fs.promises.stat(filePath);
  if (size > READ_AT_ONCE_BYTES) {
    if (await streamsAreSent()) return streamedFile(name, size, () => readInParts(filePath, size));
    // Some runtimes with Node's file system functions don't have openAsBlob.
    const openAsBlob = fs.openAsBlob as typeof fs.openAsBlob | undefined;
    if (openAsBlob !== undefined) return new File([await openAsBlob(filePath)], name, FILE_TYPE);
  }
  return new File([new Uint8Array(await fs.promises.readFile(filePath))], name, FILE_TYPE);
}

/**
 * A File with the content of a stream. `fs.openAsBlob` isn't enough: with
 * some versions of Node.js, its Blob has the wrong size for a file of 4 GiB or
 * more, and an upload hangs if the file changes in the meantime.
 */
function streamedFile(name: string, size: number, open: () => ReadableStream<Uint8Array>): File {
  return Object.defineProperties(new File([], name, FILE_TYPE), {
    size: { value: size },
    stream: { value: open },
  });
}

/** The first `size` bytes of a file. */
function readInParts(filePath: string, size: number): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream({
    async pull(controller) {
      // With some versions of Node.js, an error of this stream would end the
      // program. If bytes are missing, the request fails anyway.
      const part = await readPart(filePath, position, Math.min(size - position, PART_BYTES)).catch(
        () => new Uint8Array(0),
      );
      position += part.length;
      if (part.length > 0) controller.enqueue(part);
      if (part.length === 0 || position === size) controller.close();
    },
  });
}

/**
 * Opens the file only for this part: `fetch` doesn't tell a stream when the
 * upload is cancelled or breaks off, so a file that's kept open would stay open.
 */
async function readPart(filePath: string, position: number, length: number): Promise<Uint8Array> {
  const file = await fs.promises.open(filePath);
  try {
    const { buffer, bytesRead } = await file.read(new Uint8Array(length), 0, length, position);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

let streamsAreSentHere: Promise<boolean> | undefined;

/** Whether FormData sends what the `stream` of a File gives. Otherwise, the file would arrive empty. */
function streamsAreSent(): Promise<boolean> {
  streamsAreSentHere ??= (async () => {
    const form = new FormData();
    form.set("file", streamedFile("a", 1, () => new Blob(["b"]).stream()));
    return (await new Response(form).text()).includes("\r\n\r\nb\r\n");
  })().catch(() => false);
  return streamsAreSentHere;
}

/**
 * Inspect a source and return a re-opener.
 *
 * URLs go via `data.url`; bytes/blobs/paths go via `data.file` (multipart).
 * Each call to the returned re-opener yields a fresh body so retry doesn't
 * see an empty/exhausted buffer.
 */
export function prepareSource(source: Source): SourceReopener {
  if (typeof source === "string") {
    if (looksLikeUrl(source)) {
      const url = source;
      return () => Promise.resolve({ fields: { url }, isMultipart: false });
    }
    if (!isNodeRuntime()) {
      throw new TypeError(
        `Source string ${JSON.stringify(source)} is not an HTTP URL (must start with ` +
          `http:// or https://). Filesystem paths are only supported on Node. In a ` +
          `browser, pass a Blob/File or Uint8Array instead.`,
      );
    }
    // Filesystem path. Verify existence eagerly so a typo'd URL doesn't get
    // treated as a path that fails much later with a less-actionable error.
    let exists = false;
    try {
      exists = fs.statSync(source).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      throw new TypeError(
        `${JSON.stringify(source)} is not an HTTP URL (must start with http:// or ` +
          `https://) and is not an existing file path. Pass a URL, a path, a Blob, or ` +
          `bytes.`,
      );
    }
    const filePath = source;
    return async () => ({ fields: { file: await openFile(filePath) }, isMultipart: true });
  }

  if (source instanceof URL) {
    const url = source.toString();
    return () => Promise.resolve({ fields: { url }, isMultipart: false });
  }

  if (typeof Blob !== "undefined" && source instanceof Blob) {
    // Blob is fundamentally re-readable — fetch will re-stream it.
    const blob = source;
    const filename = "name" in blob && typeof blob.name === "string" ? blob.name : "upload.bin";
    return () => {
      const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
      return Promise.resolve({ fields: { file }, isMultipart: true });
    };
  }

  if (source instanceof Uint8Array) {
    // Snapshot the bytes once (defensive copy) and produce a fresh Blob each
    // attempt so concurrent retries can't trample each other's bodies.
    const buf = new Uint8Array(source);
    return () => {
      const blob = new Blob([buf], { type: "application/octet-stream" });
      const file = new File([blob], "upload.bin", { type: "application/octet-stream" });
      return Promise.resolve({ fields: { file }, isMultipart: true });
    };
  }

  throw new TypeError(
    `Unsupported source type ${typeof source}; pass a URL string, URL, Blob/File, ` +
      `Uint8Array, or Buffer.`,
  );
}
