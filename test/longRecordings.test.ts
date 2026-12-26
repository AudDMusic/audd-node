/**
 * Long recordings are large files. They are sent from the disk in parts, so
 * the program doesn't need as much memory as the recording is large.
 */
import { appendFileSync, mkdtempSync, openAsBlob, rmSync, truncateSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AudD } from "../src/client.js";
import { AudDConnectionError } from "../src/errors.js";
import { prepareSource } from "../src/source.js";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

const SIZE = 300_000_000;
let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "audd-long-"));
  file = join(folder, "show.wav");
  writeFileSync(file, "RIFF");
  truncateSync(file, SIZE); // a sparse file: it takes almost no space on the disk
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(folder, { recursive: true, force: true });
});

/** Sends the source to a local server: the bytes that arrived in each request, and the most memory for buffers. */
async function send(source: string | Blob, failures = 0): Promise<{ arrived: number[]; most: number }> {
  const arrived: number[] = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on("data", (part: Buffer) => (bytes += part.length));
    req.on("end", () => {
      arrived.push(bytes);
      res.statusCode = arrived.length <= failures ? 503 : 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "success", result: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
    realFetch(`http://127.0.0.1:${String(port)}/`, init),
  );
  collectGarbage(); // what an earlier test left behind
  const before = process.memoryUsage().arrayBuffers;
  let most = 0;
  const timer = setInterval(() => {
    most = Math.max(most, process.memoryUsage().arrayBuffers - before);
  }, 5);
  try {
    const audd = new AudD({ apiToken: "t", backoffFactorMs: 1 });
    await audd.recognizeEnterprise(source, { limit: 1 });
  } finally {
    clearInterval(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  return { arrived, most };
}

describe("a long recording", () => {
  it("given as a path isn't kept in the memory", async () => {
    const { arrived, most } = await send(file);
    expect(arrived).toHaveLength(1);
    expect(arrived[0]).toBeGreaterThan(SIZE);
    expect(most).toBeLessThan(SIZE / 2);
  });

  it("given as a Blob of a file isn't kept in the memory", async () => {
    const { arrived, most } = await send(await openAsBlob(file));
    expect(arrived[0]).toBeGreaterThan(SIZE);
    expect(most).toBeLessThan(SIZE / 2);
  });

  it("is sent completely again after a 5xx", async () => {
    const { arrived } = await send(file, 1);
    expect(arrived).toHaveLength(2);
    expect(arrived[1]).toBe(arrived[0]);
  });

  it("that changes while it's sent is an error, and isn't sent again", async () => {
    let requests = 0;
    const server = http.createServer((req) => {
      requests++;
      req.once("data", () => appendFileSync(file, "more"));
      req.on("error", () => undefined); // the SDK ends the connection
      req.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
      realFetch(`http://127.0.0.1:${String(port)}/`, init),
    );
    try {
      const audd = new AudD({ apiToken: "t", backoffFactorMs: 1 });
      const error = await audd.recognizeEnterprise(file, { limit: 1 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AudDConnectionError);
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("isn't sent to another server after a redirect", async () => {
    const paths: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      paths.push(req.url);
      req.resume();
      req.on("end", () => {
        res.writeHead(307, { Location: "/another-server" });
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
      realFetch(`http://127.0.0.1:${String(port)}/first`, init),
    );
    try {
      const audd = new AudD({ apiToken: "t", backoffFactorMs: 1 });
      const error = await audd
        .recognizeEnterprise(new Uint8Array(1000), { limit: 1 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AudDConnectionError);
      expect(paths).toEqual(["/first"]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps its name", async () => {
    const { fields } = await prepareSource(file)();
    expect(fields["file"]).toBeInstanceOf(File);
    expect((fields["file"] as File).name).toBe("show.wav");
    expect((fields["file"] as File).size).toBe(SIZE);
  });
});
