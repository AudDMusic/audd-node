# audd-node

[![Powered by AudD](https://img.shields.io/badge/Music_Recognition-AudD_API-2a4eef)](https://audd.io)
[![CI](https://github.com/AudDMusic/audd-node/actions/workflows/ci.yml/badge.svg)](https://github.com/AudDMusic/audd-node/actions/workflows/ci.yml)
[![Contract](https://github.com/AudDMusic/audd-node/actions/workflows/contract.yml/badge.svg)](https://github.com/AudDMusic/audd-node/actions/workflows/contract.yml)
[![npm](https://img.shields.io/npm/v/@audd/sdk.svg)](https://www.npmjs.com/package/@audd/sdk)

Official TypeScript / Node.js SDK for [music recognition API](https://audd.io): identify music from a short audio clip, a long audio file, or a live stream.

The API itself is so simple that it can easily be used even without an SDK: [docs.audd.io](https://docs.audd.io).

## Quickstart

```bash
npm install @audd/sdk
```

Get your API token at [dashboard.audd.io](https://dashboard.audd.io). The first 300 requests are free.

Recognize from a URL:

```ts
import { AudD } from "@audd/sdk";

const audd = new AudD("your-api-token");
const song = await audd.recognize("https://audd.tech/example.mp3");
if (song) {
  console.log(`${song.artist} — ${song.title}`);
}
```

Recognize a local file (Node):

```ts
import { AudD } from "@audd/sdk";
import { readFile } from "node:fs/promises";

const audd = new AudD("your-api-token");

// Pass a path…
const song = await audd.recognize("./clip.mp3");

// …or pass bytes directly.
const bytes = await readFile("./clip.mp3");
const song2 = await audd.recognize(bytes);
```

A `null` return means the server completed the request successfully but
found no match — distinct from an error, which throws.

## Authentication

Pass the token literally:

```ts
const audd = new AudD("your-api-token");
```

Or set `AUDD_API_TOKEN` in the environment and construct without
arguments:

```ts
const audd = new AudD();
```

For long-running services that rotate credentials, swap the token at
runtime without aborting in-flight requests:

```ts
audd.setApiToken(nextToken);
```

## What you get back

By default, `recognize` resolves to a typed `RecognitionResult` with core
tags plus AudD's universal song link — no metadata-block opt-in needed:

```ts
const song = await audd.recognize("https://audd.tech/example.mp3");
if (!song) return;

// Core fields
console.log(song.artist, song.title, song.album);
console.log(song.releaseDate, song.label, song.timecode);

// AudD's universal song page — links into every provider
console.log(song.songLink);

// Helpers — driven off songLink, work without any `returnMetadata` opt-in
console.log(song.thumbnailUrl);             // cover-art image, or null
console.log(song.streamingUrl("spotify"));  // direct or lis.tn redirect
console.log(song.streamingUrls());          // map of provider -> URL
```

If you need provider-specific metadata blocks, opt in per call. Request
only what you need — each provider you ask for adds latency:

```ts
const song = await audd.recognize("https://audd.tech/example.mp3", {
  returnMetadata: ["apple_music", "spotify"],
});
console.log(song?.appleMusic?.url);   // direct Apple Music link
console.log(song?.spotify?.uri);      // spotify:track:...
console.log(song?.previewUrl());      // first preview across requested providers, or null
```

Valid `returnMetadata` values: `apple_music`, `spotify`, `deezer`,
`musicbrainz`. Blocks are `undefined` when not requested.

`streamingUrl(provider)` prefers the direct provider URL when you
requested that block via `returnMetadata`, then falls back to the lis.tn redirect
when `songLink` is on `lis.tn`. YouTube has only the redirect path.

## Reading additional metadata

Every model carries an `extras` map with any server-side fields outside
the typed surface, plus a `rawResponse` of the full unparsed JSON. Use
`extras` to read fields outside the typed surface:

```ts
console.log(song.extras);       // any non-typed top-level fields
console.log(song.rawResponse);  // the whole result object as the server returned it
```

For the **request** side, every call accepts an `extraParameters` map for additional form fields the typed options don't cover:

```ts
await audd.recognize(url, {
  returnMetadata: "apple_music",
  extraParameters: { some_beta_flag: "true" },
});
```

The same `extraParameters` field is on `RecognizeEnterpriseOptions`, `SetCallbackUrlOptions`, `AddStreamOptions`, and the options for [past plays and airplay reports](#past-plays-and-airplay-reports). Typed options win on collision.

## Long files (enterprise)

`recognizeEnterprise` scans the whole file and returns a flat array of
matches:

```ts
const matches = await audd.recognizeEnterprise("./show.mp3", { limit: 20 });

for (const m of matches) {
  // startSeconds: where the song starts in your file, in seconds
  console.log(m.startSeconds, m.artist, m.title);
}
```

`EnterpriseMatch` carries the same core tags plus `score`, `startSeconds`,
`endSeconds`, `startOffset`, `endOffset`, `isrc`, `upc`, and `audioId` for
custom-catalog matches. `startSeconds` and
`endSeconds` are where this song plays in your file, in seconds (e.g. 64.2 to
71.8) — feed straight to a player or ffmpeg; computed while parsing the chunked
response, and `recognizeEnterprise` requests accurate offsets by default so
they're precise. If the response doesn't say where the song ends, `endSeconds`
is `undefined`. `startOffset`/`endOffset` are the raw millisecond positions
within AudD's internal 12-second scan fragment behind them. Access to `isrc`,
`upc`, and `score` requires a Startup plan or higher — [contact
us](mailto:api@audd.io) for enterprise features.

The default per-call timeout is **1 hour** for this endpoint (60s for
standard recognition); override with `timeoutMs`.

## Errors

Every server error is a typed exception. Use `instanceof` to branch:

```ts
import {
  AudD,
  AudDAPIError,
  AudDAuthenticationError,
  AudDQuotaError,
  AudDSubscriptionError,
  AudDInvalidAudioError,
  AudDRateLimitError,
  AudDConnectionError,
} from "@audd/sdk";

try {
  await audd.recognize("./clip.mp3");
} catch (err) {
  if (err instanceof AudDAuthenticationError) {
    // 900 / 901 / 903 — token rejected
  } else if (err instanceof AudDQuotaError) {
    // 902 — out of credits
  } else if (err instanceof AudDSubscriptionError) {
    // 904 / 905 — endpoint not enabled on this token
  } else if (err instanceof AudDInvalidAudioError) {
    // 300 / 400 / 500 — file unreadable / too short / unsupported
  } else if (err instanceof AudDRateLimitError) {
    // 611 / 613 / 614 — too many requests, slow down
  } else if (err instanceof AudDConnectionError) {
    // network failure or aborted request
  } else if (err instanceof AudDAPIError) {
    console.error(err.errorCode, err.serverMessage, err.requestId);
  } else {
    throw err;
  }
}
```

Every `AudDAPIError` exposes `errorCode`, `serverMessage`, `httpStatus`,
`requestId`, `requestedParams`, `requestMethod`, `brandedMessage`, and
`rawResponse`. The full hierarchy lives in
[`src/errors.ts`](src/errors.ts).

## Configuration

```ts
import { AudD } from "@audd/sdk";

const audd = new AudD("...token...", {
  maxRetries: 3,        // attempts per call, the first one included
  backoffFactorMs: 500, // initial backoff (ms), jittered, exponential
  fetch: customFetch,   // bring your own fetch (proxy, mTLS, observability)
  onEvent: (e) => {     // request/response/exception inspection hook
    console.log(e.method, e.httpStatus, e.elapsedMs, e.requestId);
  },
});
```

A call is tried again when no connection could be made. A recognition is
also tried again after an HTTP 5xx answer, and each retry sends the audio
again: with `maxRetries: 1`, every call is sent once. After a timeout, or
when the connection breaks after the audio was sent, a recognition isn't
sent again, because the server may already have it.

A custom `fetch` replaces the SDK's transport. On Node, the built-in
`fetch` stops waiting for a response after 5 minutes unless its undici
dispatcher allows longer. The SDK's default transport gives enterprise
calls their full timeout; a custom `fetch` that makes enterprise calls
needs a dispatcher created with `headersTimeout: 0` and `bodyTimeout: 0`.

Per-call cancellation via `AbortSignal`, including for multi-hour
enterprise calls:

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 30_000);

const matches = await audd.recognizeEnterprise("./show.mp3", {
  signal: controller.signal,
  limit: 50,
});
```

The constructor also accepts an options-only form
(`new AudD({ apiToken, ... })`) if you'd rather pass everything as one
object — equivalent to the two-argument form above.

A single client instance handles concurrent requests fine; spin up one
per process, not one per call.

## Streams

Real-time recognition over a live audio stream. Once a stream is
registered, AudD POSTs each match to your callback URL — or if you
can't host one, drains events to a longpoll endpoint instead. You can
also [read the plays later](#past-plays-and-airplay-reports).

```ts
await audd.streams.setCallbackUrl("https://your.app/audd-callback", {
  returnMetadata: ["apple_music", "musicbrainz"],
});

await audd.streams.add({
  url: "https://stream.example/live.m3u8",
  radioId: 12345,
});

const streams = await audd.streams.list();
```

### Handling callback POSTs

Drop `handleCallback` into any HTTP handler — Express, Fastify, Hono,
or the bare `node:http` module. It duck-types the request: a Web
`Request`, a Node `IncomingMessage`, or a framework request whose body
has already been parsed all work without configuration. It reads at most
1 MiB of a body, and it throws an `AudDSerializationError` for a larger one.

```ts
import express from "express";
import { handleCallback } from "@audd/sdk";

const app = express();

app.post("/audd-callback", async (req, res) => {
  try {
    const { match, notification } = await handleCallback(req);
    if (match) {
      console.log(`${match.song?.artist ?? "?"} — ${match.song?.title ?? "?"}`);
    } else if (notification) {
      console.log(`#${notification.notificationCode} ${notification.notificationMessage}`);
    }
  } catch (err) {
    console.error("not a callback:", err);
  }
  // 200 OK in every case: a callback that gets another status is queued and sent again
  res.sendStatus(200);
});

app.listen(8080);
```

Answer `200 OK` to every POST on the callback path, and log a body you
can't read: a callback that gets another status is [put in a queue and
sent again](https://docs.audd.io/streams#using-callbacks). That's why the
route has no `express.json()`: with it, Express itself answers `400` to a
body that isn't JSON, before your handler runs.

A callback with a match is one play of a song. `match.song` is the top
match; `match.alternatives` can have other candidates for the same play,
sometimes with a different artist or title.

If you already have the body bytes (queue consumer, replay tool), call
`parseCallback(body)` directly — it accepts a parsed JSON object or a
JSON string and returns the same `{ match, notification }` shape.

#### Per-framework wiring

The same `handleCallback(req)` works across Node web frameworks: register
a POST route and pass the request object in. The examples keep the
framework's own JSON parser away from the route, because it would answer
`400` to a body that isn't JSON.

`Fastify`:

```ts
import Fastify from "fastify";
import { handleCallback } from "@audd/sdk";

const app = Fastify();

app.register(async (route) => {
  // on this route only, take every body as text
  route.removeAllContentTypeParsers();
  route.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));

  route.post("/audd-callback", async (req) => {
    try {
      const { match } = await handleCallback(req);
      if (match) console.log(`${match.song?.artist ?? "?"} — ${match.song?.title ?? "?"}`);
    } catch (err) {
      console.error("not a callback:", err);
    }
    return { ok: true };
  });
});

await app.listen({ port: 8080 });
```

`Koa`:

```ts
import Koa from "koa";
import Router from "@koa/router";
import { handleCallback } from "@audd/sdk";

const app = new Koa();
const router = new Router();

router.post("/audd-callback", async (ctx) => {
  try {
    const { match } = await handleCallback(ctx.req);
    if (match) console.log(`${match.song?.artist ?? "?"} — ${match.song?.title ?? "?"}`);
  } catch (err) {
    console.error("not a callback:", err);
  }
  ctx.body = { ok: true };
});
app.use(router.routes()); // if your app has a body parser, add it after this line

app.listen(8080);
```

`Next.js` (App Router, `app/api/audd-callback/route.ts`):

```ts
import { NextRequest, NextResponse } from "next/server";
import { handleCallback } from "@audd/sdk";

export async function POST(req: NextRequest) {
  try {
    const { match } = await handleCallback(req);
    if (match) console.log(`${match.song?.artist ?? "?"} — ${match.song?.title ?? "?"}`);
  } catch (err) {
    console.error("not a callback:", err);
  }
  return NextResponse.json({ ok: true });
}
```

### Receiving events without a callback URL (longpoll)

Useful when you can't expose a public HTTPS receiver. The poll handle
exposes three async-iterables — `matches`, `notifications`, `errors` —
filled by a background loop. Iterate them independently, or in parallel
via `Promise.all`.

Before the first request the SDK runs a one-time `getCallbackUrl`
preflight: AudD silently discards events for accounts without any
callback URL set, and the preflight surfaces that as an actionable
error. Pass `skipCallbackCheck: true` to bypass.

```ts
const radioId = 1; // any integer you choose — your handle for this stream

const poll = await audd.streams.longpoll({ radioId, timeout: 30 });
for await (const m of poll.matches) {
  console.log(m.song?.artist ?? "?", m.song?.title ?? "?");
}
// `matches` ends when the poll stops; if an error stopped it, `errors` has it.
for await (const err of poll.errors) throw err;
```

`timeout` is how long the server holds each request open waiting for
events: 1 to 120 seconds, 50 by default. Each request picks up after the
newest event already delivered, so every event arrives once. Network
failures and HTTP 5xx are retried with backoff, up to `maxRetries`. An
HTTP 4xx, a failure that outlasts the retries, or a request the server
rejects (such as an out-of-range `timeout`, which arrives as
`AudDInvalidRequestError`) stops the poll and lands on `errors`.
Longpoll requests carry no API token: the category authorizes them.

Consume matches and notifications concurrently:

```ts
await Promise.all([
  (async () => {
    for await (const m of poll.matches) {
      console.log("match:", m.song?.artist ?? "?", m.song?.title ?? "?");
    }
  })(),
  (async () => {
    for await (const n of poll.notifications) {
      console.log("notification:", n.notificationMessage);
    }
  })(),
  (async () => {
    for await (const err of poll.errors) {
      console.error(err);
      poll.close();
    }
  })(),
]);
```

`poll.close()` (or the `await using` resource-management form) tears
down the background loop and completes all three iterables.

### Browser / widget consumers

The `@audd/sdk/longpoll` sub-entry exports a tokenless `LongpollConsumer` for
front-end use. It carries no api_token — your server derives the
category and ships it to the browser. Bundlers tree-shake the auth
client out of the resulting bundle.

```ts
import { LongpollConsumer } from "@audd/sdk/longpoll";

const consumer = new LongpollConsumer("abc123def");
const poll = consumer.iterate({ timeout: 30 });
for await (const m of poll.matches) {
  console.log(m.song?.artist ?? "?", m.song?.title ?? "?");
}
for await (const err of poll.errors) throw err;
```

The sub-entry also exports the error classes (`AudDInvalidRequestError`,
`AudDConnectionError`, and the rest of the hierarchy under
[Errors](#errors)), so the page can tell them apart with `instanceof`
without loading the main module.

### Past plays and airplay reports

AudD stores the plays of your streams for 13 months, so you can also read
them later, without a server of your own. `streams.plays()` goes through
all the plays in a time range:

```ts
const fromTime = new Date("2026-12-20"); // 00:00 UTC
const toTime = new Date("2026-12-27");

for await (const play of audd.streams.plays({ radioId: 42, fromTime, toTime })) {
  console.log(play.timestamp, play.song.artist, "—", play.song.title);
}
```

A play has everything that a match from a callback has, and also a
`playId` and a `startTime`. Leave out the `radioId` to get the plays of
all your streams, or pass an array of IDs. Without times, you get the last
24 hours. `playsPage()` returns a single page with a `nextCursor`, for
example for a web page with a "Next" button.

`streams.report()` counts the plays of each song:

```ts
const rows = await audd.streams.report({ fromTime, toTime, groupBy: "song" });
for (const row of rows) {
  console.log(row.plays, row.artist, "—", row.title);
}
```

Without `groupBy`, there's a row for each stream, song and day. The days are
in UTC, or in the time zone that you set as `timezone`, for example
`Europe/Berlin`. If you set one, let the report begin and end at midnight
there, too: otherwise, the first and the last day aren't complete.

`reportFile()` gets the report as a CSV or Excel file:

```ts
import { writeFile } from "node:fs/promises";

const file = await audd.streams.reportFile({ fromTime, toTime, format: "xlsx" });
await writeFile(file.filename, file.content);
```

A report can cover up to 93 days, and `plays()` any number of days. The
first stored plays are from December 19, 2026, and plays are stored only
while your account has a callback URL (`https://audd.tech/empty/` is
enough). The [docs](https://docs.audd.io/streams#past-plays-and-airplay-reports)
have all the fields.

## Custom catalog (advanced — not for music recognition)

> The custom-catalog endpoint is **not** how you submit audio for
> recognition. For recognition, use `recognize()` or
> `recognizeEnterprise()`. This endpoint adds songs to your private
> fingerprint database. Requires special access — contact api@audd.io.
> With this access, `recognize()` searches your songs instead of our music
> database.

```ts
await audd.customCatalog.add({
  audioId: 42,
  source: "https://example.com/my-track.mp3",
});

for (const song of await audd.customCatalog.list()) {
  console.log(song.audioId, song.durationMs);
}

await audd.customCatalog.delete(42);
```

The formats and the limits are in the [documentation](https://docs.audd.io/upload_audio_endpoint).

When a later `recognize()` or `recognizeEnterprise()` call matches one of
your songs, the match carries the same `audioId` and `isCustomMatch` is
`true`:

```ts
const result = await audd.recognize("https://example.com/recording.mp3");
if (result?.isCustomMatch) {
  console.log(result.audioId); // 42
}
```

A raw-request escape hatch is available under `audd.advanced.rawRequest`
for endpoints not yet wrapped on this SDK.

## Resource cleanup

Both `AudD` and `LongpollConsumer` implement `Symbol.asyncDispose` for
[explicit resource management](https://github.com/tc39/proposal-explicit-resource-management):

```ts
{
  await using audd = new AudD("...");
  await audd.recognize("...");
} // close() called automatically here
```

Older runtimes can call `close()` manually.

## License

MIT — see [LICENSE](./LICENSE).

## Support

- Documentation: https://docs.audd.io
- Tokens: https://dashboard.audd.io
- Email: api@audd.io
