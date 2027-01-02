// oxlint-disable effecttsgo/node-builtin-import -- An https site with a certificate of its own.
import * as NodeCrypto from "node:crypto";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { run, ScenarioError } from "../scenarios/shell.ts";
import { encodeJson } from "./demo-loop.ts";

/** The chat with a page open in its browser. A walk whose steps press it gets it; no other does. */
export const BROWSER_CHAT = "Which Node.js to use";
/** One of the sites that every dispatcher may open. */
const SITE = "nodejs.org";
const PAGE = `<!doctype html>
<meta name="viewport" content="width=device-width">
<title>Node.js releases</title>
<body style="font: 20px sans-serif; margin: 2em">
<h1>Node.js releases</h1>
<table border="1" cellpadding="10">
<tr><th>Release<th>State
<tr><td>26<td>Long-term support
<tr><td>24<td>Maintenance
</table>
<p>A made-up page for the demo.`;

/**
 * Keeps the server's browser from one walk to the next, so that it is downloaded once for each
 * phone. The phones' demo servers start together, and two servers can't install into one folder.
 */
export const keepBrowser = Effect.fn("keepBrowser")(function* (baseDir: string, port: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = path.join(NodeOS.homedir(), ".cache", "iphone-pictures", `browser-${port}`);
  yield* fs.makeDirectory(kept, { recursive: true });
  yield* fs.makeDirectory(path.join(baseDir, "tools"), { recursive: true });
  yield* fs.symlink(kept, path.join(baseDir, "tools", "chrome-headless-shell"));
});

/** Serves the page that the demo's agent opens, and says what the demo server needs for it. */
export const serveSite = Effect.fn("serveSite")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [key, cert] = [path.join(folder, "site-key.pem"), path.join(folder, "site-cert.pem")];
  const curve = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];
  yield* run(
    "openssl",
    ["req", "-x509", ...curve, "-nodes", "-days", "2"].concat([
      "-subj",
      `/CN=${SITE}`,
      "-keyout",
      key,
      "-out",
      cert,
    ]),
  );
  const options = { key: yield* fs.readFileString(key), cert: yield* fs.readFileString(cert) };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttps.Server>((resume) => {
      const server = NodeHttps.createServer(options, (_request, response) => {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(PAGE);
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  const own = new NodeCrypto.X509Certificate(options.cert).publicKey;
  const spki = own.export({ type: "spki", format: "der" });
  const site = {
    site: SITE,
    port: (server.address() as NodeNet.AddressInfo).port,
    key: NodeCrypto.createHash("sha256").update(spki).digest("base64"),
  };
  return {
    node: ["--require", path.join(import.meta.dirname, "demo-net.cjs")],
    // The container's user can't start Chrome's own sandbox.
    env: { DEMO_SITE: yield* encodeJson(site), T3CODE_SERVER_BROWSER_SANDBOX: "0" },
  };
});

/**
 * Has garden's dispatcher open that page in its chat's browser, and marks the dispatcher as looked
 * after for as long as the scope is open, as the loop's watcher does.
 */
export const startBrowser = Effect.fn("startBrowser")(function* (
  dbPath: string,
  start: (
    workflow: string,
    input: unknown,
    key: string,
  ) => Effect.Effect<unknown, ScenarioError, ChildProcessSpawner.ChildProcessSpawner>,
  garden: string,
) {
  const look = Effect.flatMap(Clock.currentTimeMillis, (looked) =>
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { timeout: 30_000 });
        try {
          db.prepare(
            `INSERT OR REPLACE INTO workflow_store (key, value_json, updated_at)
             VALUES ('loop/dispatcher/garden/watched/', json_object('project', ?, 'looked', ?), ?)`,
          ).run(garden, looked, "2026-01-01T00:00:00.000Z");
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new ScenarioError({ message: `Nobody looks after the dispatcher: ${String(cause)}` }),
    }),
  );
  yield* look;
  yield* look.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  const page = `https://${SITE}/en/about/previous-releases`;
  yield* start("demo-browser", { project: garden, chat: BROWSER_CHAT, page }, "browser");
});
