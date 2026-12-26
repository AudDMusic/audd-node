import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AudDSerializationError, handleCallback } from "../src/index.js";

const PLAY = JSON.stringify({
  status: "success",
  result: { radio_id: 7, timestamp: "2026-12-26 10:00:00", results: [{ artist: "Björk", title: "Jóga" }] },
});
const MIB = 1024 * 1024;

/** A body that never ends, and counts how much of it was read. */
function endless(chunk: Uint8Array | string) {
  const seen = { chunks: 0 };
  const body = (async function* () {
    for (; seen.chunks < 10_000; seen.chunks++) yield chunk;
  })();
  return { body, seen };
}

describe("handleCallback", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A receiver as in the README, on node:http: what the handler got for each request. */
  async function receiver() {
    const got: unknown[] = [];
    server = createServer(async (req, res) => {
      try {
        const { match, notification } = await handleCallback(req);
        got.push(match?.song?.title ?? notification?.notificationMessage);
      } catch (err) {
        got.push(err);
      }
      res.end("ok");
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const post = (chunks: (string | Uint8Array)[]) =>
      new Promise<number>((done) => {
        const req = request({ port, host: "127.0.0.1", method: "POST" }, (res: IncomingMessage) => {
          res.resume();
          done(res.statusCode ?? 0);
        });
        req.on("error", () => done(-1));
        for (const c of chunks) req.write(c);
        req.end();
      });
    return { got, post };
  }

  it("reads a callback from a Node request, also if a letter is split between two chunks", async () => {
    const { got, post } = await receiver();
    const bytes = new TextEncoder().encode(PLAY);
    const middle = bytes.indexOf(0xc3) + 1; // inside the first "ö" or "ó"
    expect(await post([bytes.slice(0, middle), bytes.slice(middle)])).toBe(200);
    expect(got).toEqual(["Jóga"]);
  });

  it("doesn't read a body of any size: a larger one is an error, and the next callback still works", async () => {
    const { got, post } = await receiver();
    await post(Array.from({ length: 64 }, () => new Uint8Array(256 * 1024).fill(0x20)));
    expect(got).toHaveLength(1);
    expect(got[0]).toBeInstanceOf(AudDSerializationError);
    expect((got[0] as Error).message).toBe("callback body is larger than 1 MiB");
    expect(await post([PLAY])).toBe(200);
    expect(got[1]).toBe("Jóga");
  });

  it.each([
    ["bytes", new Uint8Array(64 * 1024).fill(0x20)],
    ["text", " ".repeat(64 * 1024)],
    ["text with letters of three bytes", "€".repeat(22 * 1024)],
  ])("stops reading after 1 MiB: %s", async (_name, chunk) => {
    for (const wrap of [(b: AsyncIterable<unknown>) => b, (b: AsyncIterable<unknown>) => ({ body: b })]) {
      const { body, seen } = endless(chunk);
      await expect(handleCallback(wrap(body))).rejects.toThrow("callback body is larger than 1 MiB");
      expect(seen.chunks).toBeLessThanOrEqual(17);
    }
  });

  it("still reads a body of exactly 1 MiB", async () => {
    const bytes = new TextEncoder().encode(PLAY.padEnd(MIB - 3, " "));
    expect(bytes.byteLength).toBeLessThanOrEqual(MIB);
    const padded = new Uint8Array(MIB).fill(0x20);
    padded.set(bytes);
    const { match } = await handleCallback((async function* () { yield padded; })());
    expect(match?.song?.title).toBe("Jóga");
  });

  it("reads chunks of text and bytes in their order", async () => {
    const bytes = new TextEncoder().encode(PLAY);
    const { match } = await handleCallback((async function* () {
      yield PLAY.slice(0, 30);
      yield bytes.slice(30);
    })());
    expect(match?.song?.title).toBe("Jóga");
  });

  describe("a Web request", () => {
    const web = (body: BodyInit | null) =>
      new Request("https://example.com/audd-callback", { method: "POST", body, duplex: "half" } as RequestInit);

    it("is read", async () => {
      expect((await handleCallback(web(PLAY))).match?.song?.title).toBe("Jóga");
    });

    it("isn't read further than 1 MiB", async () => {
      const { body, seen } = endless(new Uint8Array(64 * 1024).fill(0x20));
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await body.next();
          if (done) controller.close();
          else controller.enqueue(value as Uint8Array);
        },
      });
      await expect(handleCallback(web(stream))).rejects.toThrow("callback body is larger than 1 MiB");
      expect(seen.chunks).toBeLessThanOrEqual(20);
    });

    it("without a body, or with one that was read before, is an error that says so", async () => {
      await expect(handleCallback(web(null))).rejects.toThrow(AudDSerializationError);
      const used = web(PLAY);
      await used.text();
      await expect(handleCallback(used)).rejects.toThrow(/already|unusable|used/i);
    });

    it("that only has text() is read, too", async () => {
      expect((await handleCallback({ text: async () => PLAY })).match?.song?.title).toBe("Jóga");
    });
  });

  it("takes a body that a framework has read already, whatever its size", async () => {
    const large = { ...JSON.parse(PLAY), more: "x".repeat(2 * MIB) };
    for (const body of [large, JSON.stringify(large), Buffer.from(JSON.stringify(large))]) {
      expect((await handleCallback({ body })).match?.song?.title).toBe("Jóga");
    }
  });
});
