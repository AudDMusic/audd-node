/**
 * Long recordings are large files. They are sent from the disk in parts, so
 * the program doesn't need as much memory as the recording is large.
 */
import {
  appendFileSync,
  mkdtempSync,
  openAsBlob,
  readdirSync,
  readlinkSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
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

/** How often this program has the file open. */
function timesOpen(): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === file;
    } catch {
      return false;
    }
  }).length;
}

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

  /** Changes the file as soon as the first bytes of it have arrived. */
  async function sendWhile(change: () => void): Promise<{ result: unknown; announced: number; arrived: number; requests: number }> {
    let requests = 0;
    let announced = 0;
    let arrived = 0;
    const server = http.createServer((req, res) => {
      requests++;
      announced = Number(req.headers["content-length"]);
      req.once("data", change);
      req.on("data", (part: Buffer) => (arrived += part.length));
      req.on("error", () => undefined); // the SDK ends the connection
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "success", result: [] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const realFetch = globalThis.fetch;
    const audd = new AudD({
      apiToken: "t",
      backoffFactorMs: 1,
      fetch: (_input, init) => realFetch(`http://127.0.0.1:${String(port)}/`, init),
    });
    const result = await audd.recognizeEnterprise(file, { limit: 1 }).catch((e: unknown) => e);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    return { result, announced, arrived, requests };
  }

  it("that grows while it's sent is sent as it was", async () => {
    const { result, announced, arrived } = await sendWhile(() => {
      appendFileSync(file, "more");
    });
    expect(result).toEqual([]);
    expect(announced).toBeGreaterThan(SIZE);
    expect(arrived).toBe(announced);
  });

  it.each([
    ["gets shorter", (): void => { truncateSync(file, 1000); }],
    ["is deleted", (): void => { rmSync(file); }],
  ])("that %s while it's sent is an error, and isn't sent again", async (_name, change) => {
    const { result, requests } = await sendWhile(change);
    expect(result).toBeInstanceOf(AudDConnectionError);
    expect(requests).toBe(1);
  });

  it("is sent as a Blob of the file where FormData doesn't use the stream of a File", async () => {
    vi.resetModules();
    vi.stubGlobal("Response", class {
      text = (): Promise<string> => Promise.resolve("an empty file");
    });
    const other = await import("../src/source.js");
    const sent = (await other.prepareSource(file)()).fields["file"] as File;
    expect(Object.keys(Object.getOwnPropertyDescriptors(sent))).not.toContain("stream");
    expect(sent.size).toBe(SIZE);
    expect(sent.name).toBe("show.wav");
    expect(await sent.slice(0, 4).text()).toBe("RIFF");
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

  it.runIf(process.platform === "linux").each([SIZE, 5_000_000_000])(
    "of %i bytes doesn't stay open after a cancelled upload",
    async (size) => {
      truncateSync(file, size);
      const cancel = new AbortController();
      const server = http.createServer((req) => {
        req.once("data", () => {
          req.pause();
          setTimeout(() => {
            cancel.abort();
          }, 100);
        });
        req.on("error", () => undefined);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const realFetch = globalThis.fetch;
      const audd = new AudD({
        apiToken: "t",
        fetch: (_input, init) => realFetch(`http://127.0.0.1:${String(port)}/`, init),
      });
      await expect(audd.recognizeEnterprise(file, { signal: cancel.signal })).rejects.toThrow("cancelled");
      collectGarbage();
      await vi.waitFor(() => {
        expect(timesOpen()).toBe(0);
      });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  );

  it("of 4 GiB is sent completely, without keeping it in the memory", { timeout: 90_000 }, async () => {
    const size = 2 ** 32; // with some versions of Node.js, a Blob of such a file has the size 0
    truncateSync(file, size);
    const { arrived, most } = await send(file);
    const around = (arrived[0] ?? 0) - size; // the other fields and the headers of the parts
    expect(around).toBeGreaterThan(0);
    expect(around).toBeLessThan(2000);
    expect(most).toBeLessThan(SIZE);
  });

  it("keeps its name", async () => {
    const { fields } = await prepareSource(file)();
    expect(fields["file"]).toBeInstanceOf(File);
    expect((fields["file"] as File).name).toBe("show.wav");
    expect((fields["file"] as File).size).toBe(SIZE);
  });
});
