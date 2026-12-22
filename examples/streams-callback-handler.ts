/**
 * A minimal Express handler that parses AudD callbacks via `handleCallback`.
 *
 * Install your own express:
 *   npm install express
 *
 * Run: AUDD_API_TOKEN=... npx tsx examples/streams-callback-handler.ts
 *
 * This file prints the template — copy/paste into your own server. The
 * SDK doesn't ship an express dependency.
 */

const TEMPLATE = `\
import express from "express";
import { handleCallback } from "@audd/sdk";

const app = express();
// No express.json() on this route: with it, Express itself answers 400 to a body that isn't JSON.

app.post("/audd-callback", async (req, res) => {
  try {
    const { match, notification } = await handleCallback(req);
    if (match) {
      console.log(
        \`radio=\${match.radioId}  \${match.song?.artist ?? "?"} - \${match.song?.title ?? "?"}  score=\${match.song?.score ?? "?"}\`,
      );
      for (const alt of match.alternatives) {
        // Other candidates for the same play, sometimes with a different artist or title.
        console.log(\`  alt: \${alt.artist} - \${alt.title}\`);
      }
    } else if (notification) {
      console.log(
        \`radio=\${notification.radioId}  notification \${notification.notificationCode}: \${notification.notificationMessage}\`,
      );
    }
  } catch (err) {
    console.error("not a callback:", err);
  }
  // 200 OK in every case: a callback that gets another status is queued and sent again
  res.sendStatus(200);
});

app.listen(5000);

// Note: handleCallback is duck-typed — also works with native http.IncomingMessage,
// the Web Request, or anything with .body / .text() / async-iterable chunks.
`;

console.log(TEMPLATE);
