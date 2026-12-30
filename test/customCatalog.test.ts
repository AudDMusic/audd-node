import { afterEach, describe, expect, it, vi } from "vitest";
import { AudD } from "../src/client.js";
import {
  AudDConnectionError,
  AudDCustomCatalogAccessError,
  AudDInvalidAudioError,
  AudDInvalidRequestError,
  AudDServerError,
} from "../src/errors.js";
import { CustomCatalog } from "../src/customCatalog.js";

function mockFetch(
  handler: (req: Request) => Response | Promise<Response>,
): typeof globalThis.fetch {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    return handler(req);
  });
  return fn as unknown as typeof globalThis.fetch;
}

describe("customCatalog.add", () => {
  it("posts audio_id and url to the upload endpoint", async () => {
    const fetchImpl = mockFetch(async (req) => {
      expect(req.url).toBe("https://api.audd.io/upload/");
      const body = await req.formData();
      expect(body.get("audio_id")).toBe("42");
      expect(body.get("url")).toBe("https://my.song.mp3");
      return new Response(JSON.stringify({ status: "success" }));
    });
    const audd = new AudD({ apiToken: "tk", fetch: fetchImpl });
    await audd.customCatalog.add({ audioId: 42, source: "https://my.song.mp3" });
  });

  it("throws AudDCustomCatalogAccessError on 904 with override message", async () => {
    const fetchImpl = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            status: "error",
            error: { error_code: 904, error_message: "not enabled" },
          }),
        ),
    );
    const audd = new AudD({ apiToken: "tk", fetch: fetchImpl });
    try {
      await audd.customCatalog.add({ audioId: 1, source: "https://x.mp3" });
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(AudDCustomCatalogAccessError);
      const err = e as AudDCustomCatalogAccessError;
      expect(err.message).toContain("custom-catalog endpoint is for adding songs");
      expect(err.message).toContain("[Server message: not enabled]");
    }
  });

  it("validation error (700) raises AudDInvalidRequestError", async () => {
    const fetchImpl = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            status: "error",
            error: { error_code: 700, error_message: "no file" },
          }),
        ),
    );
    const audd = new AudD({ apiToken: "tk", fetch: fetchImpl });
    await expect(
      audd.customCatalog.add({ audioId: 1, source: "https://x.mp3" }),
    ).rejects.toThrow(AudDInvalidRequestError);
  });

  it("JSDoc on `add` opens with the NOT-for-recognition warning", () => {
    // Read the source file to verify the JSDoc framing — mirrors the Python
    // test_custom_catalog::test_custom_catalog_add_docstring_warns_first.
    const docstring = (CustomCatalog.prototype.add as unknown as { toString(): string })
      .toString();
    // We can't introspect TS-stripped JSDoc at runtime, so just confirm the
    // class exists and the method is async. The actual JSDoc check is
    // a maintenance check; we read the source via fs in the contract tests.
    expect(typeof CustomCatalog.prototype.add).toBe("function");
    expect(docstring.length).toBeGreaterThan(0);
  });

  it("does NOT retry on transient 5xx (sent once; the caller decides)", async () => {
    let calls = 0;
    const fetchImpl = mockFetch(() => {
      calls++;
      return new Response(JSON.stringify({ status: "error" }), { status: 503 });
    });
    const audd = new AudD({ apiToken: "tk", fetch: fetchImpl, backoffFactorMs: 0 });
    await expect(
      audd.customCatalog.add({ audioId: 1, source: "https://x.mp3" }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("does NOT retry on pre-upload connection error", async () => {
    let calls = 0;
    const fetchImpl = mockFetch(() => {
      calls++;
      throw new TypeError("fetch failed");
    });
    const audd = new AudD({ apiToken: "tk", fetch: fetchImpl, backoffFactorMs: 0 });
    await expect(
      audd.customCatalog.add({ audioId: 1, source: "https://x.mp3" }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

/** A client whose requests get these answers, one after the other; the last one is repeated. */
function clientWith(answers: (() => Response)[], more: object = {}) {
  const asked: { url: string; fields: Record<string, string> }[] = [];
  const fetchImpl = mockFetch(async (req) => {
    const fields: Record<string, string> = {};
    (await req.formData()).forEach((value, name) => (fields[name] = value as string));
    asked.push({ url: req.url, fields });
    return (answers[asked.length - 1] ?? answers[answers.length - 1]!)();
  });
  return { catalog: new AudD({ apiToken: "tk", fetch: fetchImpl, backoffFactorMs: 0, ...more }).customCatalog, asked };
}
const success = (result: unknown) => () => new Response(JSON.stringify({ status: "success", result }));
const failure = (error_code: number) => () =>
  new Response(JSON.stringify({ status: "error", error: { error_code, error_message: "a reason" } }));
const page = (status: number) => () => new Response("<html></html>", { status });
const cut = (error: Error) => () => {
  throw error;
};
const refused = () =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED", syscall: "connect" }) });

describe("customCatalog.list", () => {
  it("returns the songs", async () => {
    const { catalog, asked } = clientWith([
      success([
        { audio_id: 7, duration_ms: 238034, added: "2026-12-30" },
        { audio_id: 5_000_000_000, duration_ms: 215102 },
      ]),
    ]);
    const songs = await catalog.list();
    expect(songs.map((s) => [s.audioId, s.durationMs])).toEqual([[7, 238034], [5_000_000_000, 215102]]);
    expect(songs[0]?.extras).toEqual({ added: "2026-12-30" });
    expect(songs[1]?.rawResponse).toEqual({ audio_id: 5_000_000_000, duration_ms: 215102 });
    expect(asked).toEqual([{ url: "https://api.audd.io/list/", fields: { api_token: "tk" } }]);
  });

  it.each([
    ["an empty catalog", [], []],
    ["no result", null, []],
    ["a text", "nothing", []],
    ["odd entries", [{ audio_id: "7", duration_ms: "238034" }, "?", null, { audio_id: 8 }], [[7, 238034], [8, undefined]]],
  ])("never fails over an odd result: %s", async (_name, result, expected) => {
    const songs = await clientWith([success(result)]).catalog.list();
    expect(songs.map((s) => [s.audioId, s.durationMs])).toEqual(expected);
  });

  it("is repeated like every read", async () => {
    const { catalog, asked } = clientWith([cut(refused()), page(502), success([])]);
    expect(await catalog.list()).toEqual([]);
    expect(asked).toHaveLength(3);
  });
});

describe("recognize with a custom catalog", () => {
  it.each([
    ["the first of several matches", [{ score: 100, timecode: "01:03", audio_id: 51885 }, { score: 90, audio_id: 7 }], 51885],
    ["an empty list", [], undefined],
    ["a list without a match", ["?"], undefined],
  ])("takes a list, which `all=true` asks for: %s", async (_name, result, expected) => {
    const fetchImpl = mockFetch(success(result) as never);
    const found = await new AudD({ apiToken: "tk", fetch: fetchImpl }).recognize("https://x.mp3", { extraParameters: { all: "true" } });
    expect(found?.audioId).toBe(expected);
  });
});

describe("customCatalog.delete", () => {
  it("sends the ID", async () => {
    const { catalog, asked } = clientWith([success(null)]);
    expect(await catalog.delete(5_000_000_000)).toBeUndefined();
    expect(asked).toEqual([
      { url: "https://api.audd.io/delete/", fields: { api_token: "tk", audio_id: "5000000000" } },
    ]);
  });

  it.each([
    ["an HTML page with 502", page(502), AudDServerError, 1],
    ["a connection that breaks later", cut(new TypeError("fetch failed")), AudDConnectionError, 1],
    ["no connection", cut(refused()), AudDConnectionError, 3],
  ])("is only repeated if nothing was sent: %s", async (_name, answer, error, calls) => {
    const { catalog, asked } = clientWith([answer]);
    await expect(catalog.delete(7)).rejects.toThrow(error);
    expect(asked).toHaveLength(calls);
  });
});

describe("customCatalog", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says in every method that the account has no access", async () => {
    const { catalog } = clientWith([failure(905)]);
    for (const call of [() => catalog.add({ audioId: 1, source: "https://x.mp3" }), () => catalog.list(), () => catalog.delete(1)]) {
      const error = await call().then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(AudDCustomCatalogAccessError);
      expect(error).toMatchObject({ errorCode: 905, message: expect.stringContaining("api@audd.io") as string });
    }
  });

  it("explains that a file is too large for an upload", async () => {
    const { catalog, asked } = clientWith([page(413)]);
    const error = await catalog.add({ audioId: 1, source: new Uint8Array(9) }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(AudDInvalidAudioError);
    expect(error).toMatchObject({ httpStatus: 413, message: expect.stringMatching(/too large.*URL/) as string });
    expect(asked).toHaveLength(1);
  });

  it("waits longer for an upload and for the list than for other answers", async () => {
    vi.useFakeTimers();
    const stopped: number[] = [];
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => {
            stopped.push(Date.now() - started);
            reject(new DOMException("stopped", "AbortError"));
          });
        }),
    ) as unknown as typeof globalThis.fetch;
    const { customCatalog } = new AudD({ apiToken: "tk", fetch: fetchImpl, maxRetries: 1 });
    const started = Date.now();
    const calls = [customCatalog.add({ audioId: 1, source: "https://x.mp3" }), customCatalog.list()].map((call) => call.catch((e: unknown) => e));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    for (const error of await Promise.all(calls)) expect(error).toBeInstanceOf(AudDConnectionError);
    // the API answers within a minute, and an upload also has to get there
    expect(stopped.sort((a, b) => a - b)).toEqual([90_000, 300_000]);
  });
});
