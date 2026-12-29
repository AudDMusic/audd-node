# AGENTS.md

This repository is the official TypeScript / Node.js SDK for the AudD music recognition API, published on npm as `@audd/sdk`. It wraps the API (`https://api.audd.io/`, `https://enterprise.audd.io/`): recognition, enterprise recognition of long files, streams and longpoll, custom catalog uploads.

## Layout

- `src/index.ts`: the public exports; `src/longpoll.ts` backs the `@audd/sdk/longpoll` entry point
- `src/client.ts`: the `AudD` class and its options
- `src/models.ts`: response models and the lenient parsers (`parseRecognitionResult` and others)
- `src/errors.ts`: the `AudDError` hierarchy
- `src/streams.ts`, `streamHistory.ts`, `longpollCore.ts`, `callback.ts`: streams, stored plays and airplay reports, longpoll, callback parsing
- `src/customCatalog.ts`, `advanced.ts`: custom catalog uploads, the `advanced` namespace
- `src/http.ts`, `retry.ts`, `source.ts`, `events.ts`: transport, retries, source detection, `onEvent`
- `src/version.ts`: `VERSION`, which must equal `version` in `package.json` (`test/version.test.ts` checks)
- `test/*.test.ts`: offline Vitest tests (HTTP stubbed through the client's `fetch` option)
- `test/contract.test.ts`: response parsing checked against fixtures from AudDMusic/audd-openapi
- `test/integration.test.ts`: live API tests, excluded from `npm test`
- `examples/`: runnable scripts. Build output goes to `dist/` (tsup).

## Commands

What CI runs (`.github/workflows/ci.yml`, Node 20, 22 and 24):

```sh
npm ci
npm run lint
npm run typecheck
npm run test
npm run build
```

Contract tests (`.github/workflows/contract.yml`) need a checkout of https://github.com/AudDMusic/audd-openapi; without one they skip:

```sh
AUDD_OPENAPI_FIXTURES=../audd-openapi/fixtures npx vitest run test/contract.test.ts
```

## Tests and the live API

- Tests must not call the live API. Pass a stub `fetch` to the client, as the files in `test/` do.
- `npm run test:integration` sends real requests to `https://api.audd.io/`, with the public `test` token when `AUDD_API_TOKEN` is unset. Don't run it unless asked.
- Never put a real API token in code, tests, fixtures or docs. Use `your-api-token`.

## Conventions a change must keep

- Public methods never throw on a missing or wrong-typed response field: values degrade (a `null` field, a skipped entry) and parsing goes on. Errors come only from `status: error` responses, undecodable JSON, transport failures and invalid caller input. `test/lenientParsing.test.ts` covers this; extend it when you add a field.
- `recognize()` returns `null` when the request succeeded and no song matched. That is not an error.
- Public names use `AudD` casing (`AudD`, `AudDError`, `AudDAPIError`, `AudDEvent`), never `Audd`.
- Every model keeps an `extras` map for server fields outside the typed surface; requests take `extraParameters` for form fields the typed options don't cover.
- `customCatalog.add` sends the upload once and never retries it automatically.
- Longpoll requests carry no API token; the category authorizes them.
- README.md is the full reference. Update it when the public API changes.
- Pushing a `v*` tag runs `.github/workflows/release.yml`, which publishes to npm. Don't tag or publish unless asked.

## Using this SDK in another project

```sh
npm install @audd/sdk
```

From the README:

```ts
import { AudD } from "@audd/sdk";

const audd = new AudD("your-api-token");
const song = await audd.recognize("https://audd.tech/example.mp3");
if (song) {
  console.log(`${song.artist} — ${song.title}`);
}
```

- Without a token argument the client reads `AUDD_API_TOKEN`. Get a token at https://dashboard.audd.io.
- For long files (full songs, videos, broadcasts, DJ sets) use the enterprise endpoint. It counts one request per 12 seconds of audio, so always pass `limit` while developing:

  ```ts
  const matches = await audd.recognizeEnterprise("./show.mp3", { limit: 1 });
  ```

- Full docs: https://docs.audd.io/sdks/node (markdown: https://docs.audd.io/sdks/node.md). Guide for agents adding AudD to a project: https://docs.audd.io/AGENTS.md
