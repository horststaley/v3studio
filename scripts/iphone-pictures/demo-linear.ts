// A stand-in for Linear with made-up projects, for the page that brings tickets over. The demo
// server has looked at one, brought one over, and moved one more to its own tracker.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type { TicketImportAction } from "@t3tools/contracts/ticketImport";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes a node:http server.
import * as NodeHttp from "node:http";

import {
  linearIssue,
  linearStandIn,
  list,
  person,
  said,
} from "../../apps/server/testkit/LinearStandIn.ts";
import { run, ScenarioError } from "../scenarios/shell.ts";

const STATES = {
  Backlog: "backlog",
  Todo: "unstarted",
  "In Progress": "started",
  Done: "completed",
  Canceled: "canceled",
} as const;

type Ticket = readonly [title: string, state: keyof typeof STATES, extra?: "picture" | "lost file"];

/** Looked at, and not brought over yet. */
const SHED: ReadonlyArray<Ticket> = [
  ["Paint the shed's door", "Done"],
  ["Hang the ladder on the back wall", "Done"],
  ["A light that turns on with the door", "In Progress"],
  ["Mend the leak above the workbench", "Todo"],
  ["Sort the jars of screws by size", "Done"],
  ["A lock that two people can open", "Todo"],
  ["Shelves under the window", "Backlog"],
  ["Find who borrowed the spade", "Canceled"],
  ["Say when the shed was open all night", "In Progress"],
  ["A sign for the door", "In Progress", "picture"],
  ["Keep the mice out of the seed box", "Done"],
  ["A place for the wheelbarrow", "Backlog", "lost file"],
];
/** Brought over, and on no tracker of the server's yet. */
const LAKE: ReadonlyArray<Ticket> = [
  ["Count the fish in spring", "Done"],
  ["A net for the leaves", "In Progress"],
  ["Fix the small bridge", "Todo", "lost file"],
  ["Plant reeds by the north bank", "Backlog"],
  ["A map of the shallow end", "In Progress"],
];
/** Brought over, and moved. */
const BOAT: ReadonlyArray<Ticket> = [
  ["Paint the rowing boat", "Done"],
  ["Find the second oar", "Todo"],
  ["A name for the boat", "In Progress", "picture"],
  ["Dry the life jackets", "Done"],
  ["A hook for the lantern", "Backlog"],
];

const SIGN = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#2f6f4f"/><rect x="24" y="24" width="432" height="252" rx="18" fill="#f4ecd8"/><text x="240" y="172" font-family="sans-serif" font-size="64" text-anchor="middle" fill="#2f6f4f">Marigold</text></svg>`;

const day = (days: number) =>
  `2026-0${1 + Math.floor(days / 28)}-${String(1 + (days % 28)).padStart(2, "0")}T09:00:00.000Z`;

const issues = (origin: string, prefix: string, tickets: ReadonlyArray<Ticket>) =>
  tickets.map(([title, state, extra], index) => {
    const ended = state === "Done" || state === "Canceled";
    const at = day(index * 3 + 2);
    return linearIssue(`${prefix}-${index + 1}`, {
      title,
      state: { name: state, type: STATES[state] },
      createdAt: day(index * 3),
      updatedAt: at,
      completedAt: state === "Done" ? at : null,
      canceledAt: state === "Canceled" ? at : null,
      description: ended ? "It took an afternoon." : "Nobody has started on it.",
      labels: list(index % 3 === 0 ? [{ name: "wood", color: "#a0703c" }] : []),
      assignee: index % 4 === 0 ? person("Ada Example") : null,
      priority: index % 5 === 0 ? 2 : 0,
      ...(extra === "lost file"
        ? { description: `The old one was [measured here](${origin}/files/gone.pdf).` }
        : {}),
      ...(extra === "picture"
        ? {
            description: `It should look like this:\n\n![sign.svg](${origin}/files/sign.svg)`,
            comments: list([
              said(`${prefix}-said-1`, "Ada Example", "Green suits the garden.", at),
              said(`${prefix}-said-2`, "Ben Example", "Then the letters can be green too.", at),
            ]),
          }
        : {}),
    });
  });

/** The server's own API, signed in through its command line. */
export const connect = Effect.fn("demoLinear.connect")(function* (baseDir: string, port: number) {
  const { stdout } = yield* run("node", [
    "apps/server/src/bin.ts",
    "auth",
    "session",
    "issue",
    "--token-only",
    "--base-dir",
    baseDir,
  ]);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`http://127.0.0.1:${port}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(stdout.trim()),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    // The server's port opens a little before it takes requests: 503 until then.
    Effect.retry({ times: 60, schedule: Schedule.spaced("1 second") }),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  const query = `orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(`ws://127.0.0.1:${port}/ws?${query}`)),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

/** Listens until the scope closes, with a key that is nobody's for the server to send. */
export const startLinear = Effect.fn("startLinear")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* NodeHttpServer.make(() => NodeHttp.createServer(), {
    host: "127.0.0.1",
    port: 0,
  });
  const address = server.address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("The stand-in has no port.");
  const origin = `http://127.0.0.1:${address.port}`;
  const stand = linearStandIn({
    projects: [
      { id: "shed", name: "The old shed", issues: issues(origin, "OLD", SHED) },
      { id: "lake", name: "The small lake", issues: issues(origin, "LAKE", LAKE) },
      { id: "boat", name: "The rowing boat", issues: issues(origin, "BOAT", BOAT) },
    ],
    files: {
      "/files/sign.svg": () => new Response(SIGN, { headers: { "content-type": "image/svg+xml" } }),
    },
  });
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      return HttpServerResponse.fromWeb(yield* Effect.promise(() => stand.answer(request)));
    }),
  );
  const secrets = path.join(baseDir, "userdata", "secrets");
  yield* fs.makeDirectory(secrets, { recursive: true });
  const keyFile = `issue-tracker-${Buffer.from("linear").toString("base64url")}-token.bin`;
  yield* fs.writeFileString(path.join(secrets, keyFile), "made-up-key");

  /** Three projects here, one for each of Linear's, as far along as the walk finds them. */
  const bringOver = Effect.fn("demoLinear.bringOver")(function* (port: number) {
    const client = yield* connect(baseDir, port);
    const addProject = Effect.fn("demoLinear.addProject")(function* (id: string, title: string) {
      const workspaceRoot = path.join(baseDir, "workspace", id);
      yield* fs.makeDirectory(workspaceRoot);
      const projectId = ProjectId.make(id);
      yield* client["projects.mutate"]({
        type: "project.create",
        commandId: CommandId.make(`demo-${id}`),
        projectId,
        title,
        workspaceRoot,
      });
      return projectId;
    });
    const act = Effect.fn("demoLinear.act")(function* (
      projectId: ProjectId,
      action: TicketImportAction,
    ) {
      let at = yield* client["issueTrackers.importAct"]({ projectId, action });
      for (let tries = 0; at?.running === true && tries < 300; tries++) {
        yield* Effect.sleep("200 millis");
        at = yield* client["issueTrackers.import"]({ projectId });
      }
      if (at === null || at.running || at.problem !== null) {
        return yield* new ScenarioError({ message: `No tickets came over: ${at?.problem}` });
      }
    });
    const tools = yield* addProject("tool-house", "Tool house");
    const pond = yield* addProject("fish-pond", "Fish pond");
    const boats = yield* addProject("boat-house", "Boat house");
    yield* client["issueTrackers.bindProject"]({
      projectId: boats,
      binding: { tracker: IssueTrackerKind.make("linear"), scope: "BOAT" },
    });
    // The page opens on the one looked at last. Each step picks its own, so it doesn't matter which
    // ones were walked before it.
    yield* act(tools, { _tag: "look", sourceId: "shed" });
    yield* act(pond, { _tag: "look", sourceId: "lake" });
    yield* act(pond, { _tag: "bring" });
    yield* act(boats, { _tag: "look", sourceId: "boat" });
    yield* act(boats, { _tag: "bring" });
    yield* act(boats, { _tag: "move" });
  }, Effect.scoped);

  return { env: { T3CODE_LINEAR_API_URL: `${origin}/graphql` }, bringOver };
});
