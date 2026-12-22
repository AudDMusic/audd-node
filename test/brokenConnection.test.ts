import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type LookupFunction } from "node:net";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { AudD } from "../src/client.js";
import { AudDConnectionError } from "../src/errors.js";
import { retry, type RetryClass } from "../src/retry.js";

// The connections here are real, to a server on this machine, so the errors
// are the ones Node's own `fetch` throws.

const CLIP = new Uint8Array(200_000).fill(7);

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function portOf(server: { listen: Server["listen"]; address: Server["address"] }): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A server that reads every request to its end, counts it, and then calls `answer`. */
async function startServer(
  answer: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; received: () => number }> {
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      requests++;
      answer(req, res);
    });
  });
  servers.push({
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
  const port = await portOf(server);
  return { url: `http://127.0.0.1:${port}/`, received: () => requests };
}

/** A client whose requests all go to `url`. */
function clientFor(url: string): { audd: AudD; attempts: () => number } {
  let attempts = 0;
  const toServer = ((_url: string, init?: RequestInit) => {
    attempts++;
    return globalThis.fetch(url, init);
  }) as typeof globalThis.fetch;
  return {
    audd: new AudD({ apiToken: "t", fetch: toServer, maxRetries: 3, backoffFactorMs: 1 }),
    attempts: () => attempts,
  };
}

const hangUp = (req: IncomingMessage): void => {
  req.socket.end();
};

describe("a connection that breaks after the request was received", () => {
  it("recognize sends the file once", async () => {
    const server = await startServer(hangUp);
    const { audd } = clientFor(server.url);
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(1);
  });

  it("recognize sends the file once when the connection is reset", async () => {
    const server = await startServer((req) => req.socket.resetAndDestroy());
    const { audd } = clientFor(server.url);
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(1);
  });

  it("recognize sends the file once when the answer breaks off", async () => {
    const server = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('{"status":', () => req.socket.end());
    });
    const { audd } = clientFor(server.url);
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(1);
  });

  it("recognize sends each file once when the connection was kept open", async () => {
    const sockets = new Set();
    const server = await startServer((req, res) => {
      if (sockets.has(req.socket)) return hangUp(req);
      sockets.add(req.socket);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"success","result":null}');
    });
    const { audd } = clientFor(server.url);
    await audd.recognize(CLIP);
    await setTimeout(20); // fetch frees the connection a moment after the answer
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(2);
  });

  it("recognizeEnterprise sends the file once", async () => {
    const server = await startServer(hangUp);
    const { audd } = clientFor(server.url);
    await expect(audd.recognizeEnterprise(CLIP, { limit: 1 })).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(1);
  });

  it("streams.add is sent once", async () => {
    const server = await startServer(hangUp);
    const { audd } = clientFor(server.url);
    await expect(
      audd.streams.add({ url: "https://example.com/radio", radioId: 1 }),
    ).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(1);
  });

  it("streams.list, which only reads, is sent again", async () => {
    const server = await startServer(hangUp);
    const { audd } = clientFor(server.url);
    await expect(audd.streams.list()).rejects.toThrow(AudDConnectionError);
    expect(server.received()).toBe(3);
  });
});

describe("a connection that can't be made", () => {
  it("recognize tries again when nothing listens", async () => {
    const unused = createTcpServer();
    const port = await portOf(unused);
    await new Promise((resolve) => unused.close(resolve));
    const { audd, attempts } = clientFor(`http://127.0.0.1:${port}/`);
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(attempts()).toBe(3);
  });

  it("recognize tries again when the server hangs up during the TLS handshake", async () => {
    const server = createTcpServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.destroy());
    });
    servers.push(server);
    const { audd, attempts } = clientFor(`https://127.0.0.1:${await portOf(server)}/`);
    await expect(audd.recognize(CLIP)).rejects.toThrow(AudDConnectionError);
    expect(attempts()).toBe(3);
  });

  it("tries again when none of a host's addresses answers", async () => {
    const unused = createTcpServer();
    const port = await portOf(unused);
    await new Promise((resolve) => unused.close(resolve));
    const lookup = ((_host, _options, callback) => {
      callback(null, [
        { address: "127.0.0.1", family: 4 },
        { address: "127.0.0.2", family: 4 },
      ]);
    }) as LookupFunction;
    const cause = await new Promise<Error>((resolve) => {
      connect({ host: "two-addresses.test", port, lookup, autoSelectFamily: true }).on("error", resolve);
    });
    expect(cause).toBeInstanceOf(AggregateError);
    expect(await attemptsAfter(new TypeError("fetch failed", { cause }), "recognition")).toBe(3);
  });
});

describe("a network error that doesn't say what happened, as in browsers", () => {
  const failure = new TypeError("Failed to fetch");

  it("recognition is not sent again", async () => {
    expect(await attemptsAfter(failure, "recognition")).toBe(1);
  });

  it("a call that changes something is not sent again", async () => {
    expect(await attemptsAfter(failure, "mutating")).toBe(1);
  });

  it("a call that only reads is sent again", async () => {
    expect(await attemptsAfter(failure, "read")).toBe(3);
  });
});

async function attemptsAfter(failure: Error, retryClass: RetryClass): Promise<number> {
  let attempts = 0;
  const call = (): Promise<never> => {
    attempts++;
    return Promise.reject(failure);
  };
  const policy = { retryClass, maxAttempts: 3, backoffFactorMs: 0, backoffMaxMs: 0 };
  await expect(retry(call, policy)).rejects.toBe(failure);
  return attempts;
}
