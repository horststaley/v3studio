// Stand-ins for GitHub and for Aristotle's command, with a made-up repository and made-up
// projects: enough for the page that picks an Aristotle project for each code folder, and the label
// and the check of a project's last checks.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- effect/Crypto makes no RSA key.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes a node:http server.
import * as NodeHttp from "node:http";

const HEAD = "1".repeat(40);
const FILES = [
  "README.md",
  "firmware/pump/pump.c",
  "firmware/pump/pump.h",
  "firmware/valve/valve.c",
  "planner/src/lib.rs",
  "planner/src/season.rs",
  "web/index.ts",
];

const LABELS = ["beds", "last-checks", "loop", "watering"];
const CHECKS = ["Build", "Last checks", "Lint", "Test"];
const named = (names: ReadonlyArray<string>) => names.map((name) => ({ name }));

const project = (digit: string, name: string, day: string) => ({
  project_id: `${digit.repeat(8)}-0000-4000-8000-${digit.repeat(12)}`,
  name,
  last_updated: `2026-${day}T09:00:00.000000Z`,
  read_only: false,
});
const PUMP = project("1", "Pump timing", "03-02");
const PROJECTS = [PUMP, project("2", "Season planner", "02-20"), project("3", "Valves", "01-11")];

/** Lists those projects, and does nothing else. */
const COMMAND = `#!/bin/sh
[ "$1" = list ] || exit 1
cat <<'END'
${JSON.stringify(PROJECTS)}
END
`;

/** The folder that already has its project, as the server's settings file has it. */
export const PROVED = {
  wait: "6 hours",
  folders: [{ folder: "firmware/pump", id: PUMP.project_id, name: PUMP.name }],
};

const answer = (url: string): readonly [status: number, body: object] => {
  if (url.endsWith("/access_tokens")) return [201, { token: "made-up" }];
  if (url.includes("/git/ref/heads/")) return [200, { object: { sha: HEAD } }];
  if (url.includes("/labels?")) return [200, named(LABELS)];
  if (url.includes("/pulls?")) return [200, [{ head: { sha: HEAD } }]];
  if (url.includes("/check-runs?")) return [200, { check_runs: named(CHECKS) }];
  if (url.includes("/status?")) return [200, { statuses: [] }];
  if (!url.includes("/git/trees/")) return [404, { message: "Not Found" }];
  const tree = FILES.map((path) => ({ path, mode: "100644", type: "blob", sha: HEAD }));
  return [200, { truncated: false, tree }];
};

/** Puts both in `folder` and gives what the loop's settings file says of them. */
export const startProofs = Effect.fn("startProofs")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* NodeHttpServer.make(() => NodeHttp.createServer(), {
    host: "127.0.0.1",
    port: 0,
  });
  const address = server.address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("The stand-in has no port.");
  yield* server.serve(
    Effect.gen(function* () {
      const [status, body] = answer((yield* HttpServerRequest.HttpServerRequest).url);
      return yield* HttpServerResponse.json(body, { status });
    }),
  );
  // Made for this run alone: the loop signs its requests, and the stand-in reads no signature.
  const { privateKey } = NodeCrypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const key = path.join(folder, "app.pem");
  yield* fs.writeFileString(key, privateKey, { mode: 0o600 });
  const config = path.join(folder, "aristotle.d");
  yield* fs.makeDirectory(config);
  const cli = path.join(folder, "aristotle");
  yield* fs.writeFileString(cli, COMMAND, { mode: 0o700 });
  return { api: `http://127.0.0.1:${address.port}`, key, aristotle: { cli, config } };
});
