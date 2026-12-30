/**
 * Custom-catalog endpoints. NOT for music recognition — see method JSDoc.
 */
import {
  AudDInvalidAudioError,
  AudDSerializationError,
  AudDServerError,
  raiseFromErrorResponse,
} from "./errors.js";
import { emitAround, type OnEventHook } from "./events.js";
import type { FormFieldValue, HttpClient, HttpResponse } from "./http.js";
import { parseCatalog, type CatalogSong } from "./models.js";
import { runRetried, type RetryPolicy } from "./retry.js";
import { prepareSource, type Source } from "./source.js";

const UPLOAD_URL = "https://api.audd.io/upload/";
const LIST_URL = "https://api.audd.io/list/";
const DELETE_URL = "https://api.audd.io/delete/";

/** The API can take a minute to answer. */
const ANSWER_TIMEOUT_MS = 90_000;
/** For an upload, the time also includes sending the file. */
const UPLOAD_TIMEOUT_MS = 300_000;

const HTTP_TOO_LARGE = 413;
const HTTP_CLIENT_ERROR_FLOOR = 400;

export interface CustomCatalogAddOptions {
  /** The ID of the song: a whole number that you choose, from 1 to `Number.MAX_SAFE_INTEGER`. */
  audioId: number;
  source: Source;
}

function decodeSuccess(resp: HttpResponse): unknown {
  const { jsonBody: body, httpStatus, requestId, rawText } = resp;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    const failure = { errorCode: 0, httpStatus, requestId, rawResponse: rawText };
    if (httpStatus === HTTP_TOO_LARGE) {
      throw new AudDInvalidAudioError({
        ...failure,
        message:
          "HTTP 413: the file is too large to upload. Pass its URL instead, and our server downloads it",
      });
    }
    if (httpStatus >= HTTP_CLIENT_ERROR_FLOOR) {
      throw new AudDServerError({
        ...failure,
        message: `HTTP ${String(httpStatus)} with non-JSON response body`,
      });
    }
    throw new AudDSerializationError("Unparseable response", rawText);
  }
  const obj = body as Record<string, unknown> & { status?: unknown };
  if (obj.status === "error") {
    raiseFromErrorResponse(obj as Parameters<typeof raiseFromErrorResponse>[0], {
      httpStatus,
      requestId,
      customCatalogContext: true,
    });
  }
  if (obj.status !== "success") {
    throw new AudDServerError({
      errorCode: 0,
      message: `Unexpected status: ${JSON.stringify(obj.status)}`,
      httpStatus,
      requestId,
      rawResponse: obj,
    });
  }
  return obj.result;
}

export class CustomCatalog {
  constructor(
    private readonly http: HttpClient,
    private readonly noRetryPolicy: RetryPolicy,
    private readonly readPolicy: RetryPolicy,
    private readonly mutatingPolicy: RetryPolicy,
    private readonly onEvent?: OnEventHook,
  ) {}

  /**
   * **This is NOT how you submit audio for music recognition.** For
   * recognition, use `audd.recognize()` (or `audd.recognizeEnterprise()` to scan
   * beyond the first 12 seconds of a file). This method adds a song to your
   * **private fingerprint catalog** so AudD's recognition can later identify
   * *your own* tracks for *your account only*. Requires special access —
   * contact api@audd.io if you need it enabled. With this access,
   * `recognize()` searches your catalog instead of our music database.
   *
   * Calling this again with the same `audioId` replaces the song. Track
   * `audioId` ↔ song mappings on your side: `list()` returns the IDs that
   * are in the catalog, and `delete()` removes a song.
   *
   * **No automatic retry.** The upload is sent once. Any 5xx or connection
   * error surfaces as an exception: check it before sending the upload again
   * (an upload to an `audioId` that already holds a song replaces it).
   *
   * The formats and the limits: https://docs.audd.io/upload_audio_endpoint
   */
  async add(opts: CustomCatalogAddOptions): Promise<void> {
    const reopen = prepareSource(opts.source);
    const audioId = String(opts.audioId);

    const resp = await emitAround(this.onEvent, "customCatalogAdd", UPLOAD_URL, () =>
      runRetried(async () => {
        const prepared = await reopen();
        const fields: Record<string, FormFieldValue> = { ...prepared.fields, audio_id: audioId };
        return this.http.postForm(UPLOAD_URL, fields, { timeoutMs: UPLOAD_TIMEOUT_MS });
      }, this.noRetryPolicy),
    );

    decodeSuccess(resp);
  }

  /**
   * All the songs in your catalog, sorted by their `audioId`. A song that's
   * still being added isn't in the list yet.
   */
  async list(): Promise<CatalogSong[]> {
    return parseCatalog(await this.post("customCatalogList", LIST_URL, {}, this.readPolicy));
  }

  /**
   * Remove a song from your catalog. It isn't recognized anymore after that.
   * If there's no song with this `audioId`, that isn't an error.
   */
  async delete(audioId: number): Promise<void> {
    const fields = { audio_id: String(audioId) };
    await this.post("customCatalogDelete", DELETE_URL, fields, this.mutatingPolicy);
  }

  private async post(
    method: string,
    url: string,
    fields: Record<string, string>,
    policy: RetryPolicy,
  ): Promise<unknown> {
    const resp = await emitAround(this.onEvent, method, url, () =>
      runRetried(() => this.http.postForm(url, fields, { timeoutMs: ANSWER_TIMEOUT_MS }), policy),
    );
    return decodeSuccess(resp);
  }
}
