/**
 * A real server saves a login through a paired app, and the password and the 2-factor key are then
 * looked for in everything it wrote: its database, logs and traces, and what it printed.
 */
// oxlint-disable effecttsgo/node-builtin-import -- Reads every file of the server's folder as bytes.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { startTestStore } from "./testStore.ts";

const bin = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
const PASSWORD = "Winter-Kettle-41-Lantern";
const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const SETUP_KEY = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

const freePort = Effect.callback<number>((resume) => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close(() => resume(Effect.succeed(port)));
  });
});

const filesUnder = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.join(entry.parentPath, entry.name));

it.live("a server keeps no value of a login it passed on", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "logins-server-",
    });
    // Refuses the third and garbles the fourth, so the server has something to say of a save.
    const replies = ['{"ok":true,"id":1}', '{"ok":true}', '{"ok":false,"code":"full"}', PASSWORD];
    // The server also looks for Yeses on its own as it starts.
    const store = yield* startTestStore((line) =>
      line.includes('"op":"list"') ? '{"ok":true,"logins":[]}\n' : `${replies.shift() ?? ""}\n`,
    );
    const port = yield* freePort;
    const printed: Array<string> = [];
    const server = yield* spawner.spawn(
      ChildProcess.make(
        "node",
        [bin, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", baseDir].concat(
          ["--no-browser", "--log-level", "trace"],
        ),
        { stdin: "ignore", env: { T3CODE_LOGIN_STORE: store.path }, extendEnv: true },
      ),
    );
    yield* server.all.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) => Effect.sync(() => void printed.push(text))),
      Effect.forkScoped,
    );
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl(`http://127.0.0.1:${port}`)),
    );
    // It refuses connections until it listens, and answers 503 until it has started.
    yield* http.get("/api/auth/session").pipe(
      Effect.filterOrFail(({ status }) => status !== 503),
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- another process starts, which tells by its answers alone
      Effect.retry({ times: 60, schedule: Schedule.spaced("500 millis") }),
    );
    const credential = yield* spawner
      .string(
        ChildProcess.make("node", [
          bin,
          "auth",
          "pairing",
          "create",
          "--base-dir",
          baseDir,
          "--json",
        ]),
      )
      .pipe(
        Effect.map((text) => text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)),
        Effect.flatMap(decodePairing),
      );
    // As the phone does: a session of a signed-in app, not a command line's token.
    const { access_token } = yield* HttpClientRequest.post("/oauth/token").pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        client_label: "Test phone",
        client_device_type: "mobile",
      }),
      http.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Struct({ access_token: Schema.String })),
      ),
    );
    const { ticket } = yield* HttpClientRequest.post("/api/auth/websocket-ticket").pipe(
      HttpClientRequest.bearerToken(access_token),
      http.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    );
    const query = `orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Socket.layerWebSocket(`ws://127.0.0.1:${port}/ws?${query}`)),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    const login = {
      name: "Shop",
      sites: ["shop.example.com"],
      userName: "ana@example.com",
      password: Redacted.make(PASSWORD),
      setupKey: Redacted.make(SETUP_KEY),
    };
    yield* client["logins.save"](login);
    yield* client["logins.save"]({ ...login, id: 1 });
    for (let failing = 0; failing < 2; failing++) {
      yield* Effect.flip(client["logins.save"](login));
    }
    expect(store.lines.filter((line) => line.includes(PASSWORD))).toHaveLength(4);
    // Traces and logs are written in batches; a stop writes what is left.
    yield* server.kill({ forceKillAfter: "10 seconds" });

    const files = filesUnder(baseDir);
    expect(files.some((file) => file.endsWith(".sqlite"))).toBe(true);
    // The server did write about these calls, so an empty search below isn't an empty log.
    const calls = files.filter((file) => NodeFS.readFileSync(file).includes("logins.save"));
    expect(calls.map((file) => NodePath.basename(file))).toContain("server.trace.ndjson");
    for (const value of [PASSWORD, SETUP_KEY]) {
      for (const form of [value, Buffer.from(value).toString("base64").slice(0, -4)]) {
        expect(files.filter((file) => NodeFS.readFileSync(file).includes(form))).toEqual([]);
        expect(printed.join("").includes(form)).toBe(false);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
);
