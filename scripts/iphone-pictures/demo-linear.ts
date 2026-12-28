// A stand-in for Linear with one made-up project, for the page that brings tickets over.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes a node:http server.
import * as NodeHttp from "node:http";

import {
  linearIssue,
  linearStandIn,
  list,
  person,
  said,
} from "../../apps/server/testkit/LinearStandIn.ts";

/** The file the server keeps Linear's key in, and a key that is nobody's. */
export const LINEAR_KEY_FILE = `issue-tracker-${Buffer.from("linear").toString("base64url")}-token.bin`;
export const LINEAR_KEY = "made-up-key";

const STATES = {
  Backlog: "backlog",
  Todo: "unstarted",
  "In Progress": "started",
  Done: "completed",
  Canceled: "canceled",
} as const;

const TICKETS: ReadonlyArray<readonly [title: string, state: keyof typeof STATES]> = [
  ["Paint the shed's door", "Done"],
  ["Hang the ladder on the back wall", "Done"],
  ["A light that turns on with the door", "In Progress"],
  ["Mend the leak above the workbench", "Todo"],
  ["Sort the jars of screws by size", "Done"],
  ["A lock that two people can open", "Todo"],
  ["Shelves under the window", "Backlog"],
  ["Find who borrowed the spade", "Canceled"],
  ["Say when the shed was open all night", "In Progress"],
  ["A sign for the door", "In Progress"],
  ["Keep the mice out of the seed box", "Done"],
  ["A place for the wheelbarrow", "Backlog"],
];

/** The picture in one ticket's text. */
const SIGN = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#2f6f4f"/><rect x="24" y="24" width="432" height="252" rx="18" fill="#f4ecd8"/><text x="240" y="172" font-family="sans-serif" font-size="64" text-anchor="middle" fill="#2f6f4f">The shed</text></svg>`;

const day = (days: number) =>
  `2026-0${1 + Math.floor(days / 28)}-${String(1 + (days % 28)).padStart(2, "0")}T09:00:00.000Z`;

const issues = (origin: string) =>
  TICKETS.map(([title, state], index) => {
    const ended = state === "Done" || state === "Canceled";
    const at = day(index * 3 + 2);
    return linearIssue(`OLD-${index + 1}`, {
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
      ...(title === "A sign for the door"
        ? {
            description: `It should look like this:\n\n![sign.svg](${origin}/files/sign.svg)\n\nThe old one was [measured here](${origin}/files/gone.pdf).`,
            comments: list([
              said("sign-1", "Ada Example", "Green suits the garden.", at),
              said("sign-2", "Ben Example", "Then the letters can be green too.", at),
            ]),
          }
        : {}),
    });
  });

/** Listens until the scope closes, and answers with the address the server asks instead of Linear's. */
export const startLinear = Effect.gen(function* () {
  const server = yield* NodeHttpServer.make(() => NodeHttp.createServer(), {
    host: "127.0.0.1",
    port: 0,
  });
  const address = server.address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("The stand-in has no port.");
  const origin = `http://127.0.0.1:${address.port}`;
  const stand = linearStandIn({
    projects: [{ id: "shed", name: "The old shed", issues: issues(origin) }],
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
  return `${origin}/graphql`;
});
