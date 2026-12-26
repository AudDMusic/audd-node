import { createHash } from "node:crypto";
import { parseCallback, type ParsedCallback } from "./callback.js";
import { AudDInvalidRequestError, AudDSerializationError } from "./errors.js";

export { parseCallback, type ParsedCallback } from "./callback.js";

/**
 * Raised by `addReturnToUrl` (and therefore by `streams.setCallbackUrl`)
 * when the URL already contains a `return` query parameter and a
 * `returnMetadata` argument is also passed — conflicting intent.
 */
export class DuplicateReturnParameterError extends AudDInvalidRequestError {
  override name = "DuplicateReturnParameterError";
  constructor() {
    super({
      errorCode: 0,
      message:
        "URL already contains a `return` query parameter; pass returnMetadata: undefined " +
        "or remove the parameter from the URL — refusing to silently overwrite.",
      httpStatus: 0,
      requestId: null,
      requestedParams: {},
      requestMethod: null,
      brandedMessage: null,
      rawResponse: null,
    });
  }
}

/**
 * Compute the 9-char longpoll category locally from the API token + radio_id.
 *
 * Formula (per docs.audd.io/streams.md): hex-MD5 of (hex-MD5 of api_token,
 * concatenated with the radio_id rendered as a decimal string), truncated
 * to the first 9 hex chars.
 *
 * Pure function — no network call. Lets servers share a longpoll category
 * with browser/mobile clients without leaking the api_token.
 */
export function deriveLongpollCategory(apiToken: string, radioId: number): string {
  const inner = createHash("md5").update(apiToken, "utf8").digest("hex");
  const full = createHash("md5").update(inner + String(radioId), "utf8").digest("hex");
  return full.slice(0, 9);
}

/**
 * Append `?return=<metadata>` (or merge as `&return=`) to the callback URL.
 *
 * - If `returnMetadata` is `undefined`, returns the URL unchanged.
 * - If the URL already has a `return` query parameter, raises rather than
 *   silently overwriting.
 */
export function addReturnToUrl(
  url: string,
  returnMetadata: string | string[] | undefined,
): string {
  if (returnMetadata === undefined) return url;
  const value = Array.isArray(returnMetadata) ? returnMetadata.join(",") : returnMetadata;
  const u = new URL(url);
  if (u.searchParams.has("return")) {
    throw new DuplicateReturnParameterError();
  }
  u.searchParams.set("return", value);
  return u.toString();
}

/** The most that {@link handleCallback} reads of a body, in bytes. A callback is much smaller. */
const MAX_CALLBACK_BODY_BYTES = 1024 * 1024;

/**
 * Minimum shape we accept from a "request-like" object: anything that exposes
 * a `body` (already-parsed-or-stringified JSON), or that is itself a stream we
 * can drain.
 *
 * Concretely supports:
 * - Node `http.IncomingMessage` (async-iterable of `Buffer | string`)
 * - Web `Request` / `fetch` `Body` (has `.text()`)
 * - Express/Fastify/Hono request (has a `.body` already populated by a JSON parser)
 * - Plain `{ body: <parsed-json | string> }` shapes
 */
type CallbackRequestLike =
  | { text(): Promise<string> }
  | { body?: unknown; [k: string]: unknown }
  | { body?: unknown }
  | AsyncIterable<unknown>;

/**
 * Read and parse a callback POST body off a Node, Web, or framework-style
 * request. Picks the right strategy by duck-typing:
 *
 * 1. If the request exposes a `text()` method (Web `Request`, `fetch` body),
 *    reads its text and parses the resulting string.
 * 2. Otherwise, if the request has a `body` property that's already an object
 *    (Express/Fastify/Hono with a JSON middleware) or string, parses that
 *    directly without touching the underlying stream.
 * 3. Otherwise, treats the request as an async-iterable of chunks
 *    (`http.IncomingMessage`) and concatenates the body before parsing.
 *
 * It reads at most 1 MiB of the body. Throws {@link AudDSerializationError} on
 * any parse failure, and for a larger body, without reading it further.
 */
export async function handleCallback(req: CallbackRequestLike): Promise<ParsedCallback> {
  // 1. Web Request / Response-like — has a text() method.
  if (typeof (req as { text?: unknown }).text === "function") {
    const { body, bodyUsed } = req as { body?: unknown; bodyUsed?: unknown };
    if (bodyUsed === false && isAsyncIterable(body)) {
      return parseCallback(await drainAsyncIterable(body));
    }
    const text = await (req as { text: () => Promise<string> }).text();
    return parseCallback(text);
  }

  // 2. Framework request — body already populated.
  const reqRecord = req as { body?: unknown };
  if ("body" in reqRecord && reqRecord.body !== undefined && reqRecord.body !== null) {
    const body = reqRecord.body;
    // If body is itself a readable stream (e.g. raw express without
    // express.json()), fall through to the streaming path below.
    if (isAsyncIterable(body)) {
      return parseCallback(await drainAsyncIterable(body));
    }
    if (body instanceof Uint8Array) {
      return parseCallback(new TextDecoder().decode(body));
    }
    return parseCallback(body);
  }

  // 3. The request is itself an async-iterable (http.IncomingMessage).
  if (isAsyncIterable(req)) {
    return parseCallback(await drainAsyncIterable(req));
  }

  throw new AudDSerializationError(
    "handleCallback: request has no body, no text() method, and is not async-iterable",
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

async function drainAsyncIterable(it: AsyncIterable<unknown>): Promise<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of it) {
    if (chunk === null || chunk === undefined) continue;
    const bytes = chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk));
    size += bytes.byteLength;
    if (size > MAX_CALLBACK_BODY_BYTES) {
      throw new AudDSerializationError("callback body is larger than 1 MiB");
    }
    text += decoder.decode(bytes, { stream: true }); // a letter can be split between two chunks
  }
  return text + decoder.decode();
}
