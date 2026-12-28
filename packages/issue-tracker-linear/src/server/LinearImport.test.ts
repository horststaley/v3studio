import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as LinearImport from "./LinearImport.ts";
import { LinearImportGraphQLGroup } from "./LinearImport.graphql.ts";

const KEY = "lin_api_made_up";
const HOUR = 3_600_000;
const done = { hasNextPage: false, endCursor: null };
const none = { nodes: [], pageInfo: done };
const ADA = { id: "u1", name: "Ada Example", displayName: "ada" };

const node = (number: number, overrides: Record<string, unknown> = {}) => ({
  id: `issue-${number}`,
  identifier: `DEMO-${number}`,
  previousIdentifiers: [],
  title: `Ticket ${number}`,
  description: `Text of ${number}`,
  url: `https://linear.app/demo/issue/DEMO-${number}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  trashed: null,
  priority: 0,
  estimate: null,
  dueDate: null,
  state: { name: "Todo", type: "unstarted" },
  creator: ADA,
  externalUserCreator: null,
  botActor: null,
  assignee: null,
  cycle: null,
  parent: null,
  reactions: [],
  labels: none,
  comments: none,
  history: none,
  attachments: none,
  relations: none,
  inverseRelations: none,
  children: none,
  ...overrides,
});

const comment = (id: string, createdAt: string, overrides: Record<string, unknown> = {}) => ({
  id,
  body: `Said in ${id}`,
  createdAt,
  user: ADA,
  externalUser: null,
  botActor: null,
  reactions: [],
  ...overrides,
});

interface Seen {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly operation: string | null;
}

/** Linear as the reader meets it: GraphQL by operation, and every other address as a file. */
function standIn(
  answers: Record<string, (variables: Record<string, any>) => unknown>,
  files: Record<string, () => Response> = {},
) {
  const seen: Seen[] = [];
  const rests: Array<number | null> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const authorization = request.headers["authorization"];
      if (request.body._tag !== "Uint8Array") {
        seen.push({ url: request.url, authorization, operation: null });
        const answer = files[request.url]?.() ?? new Response(null, { status: 404 });
        return HttpClientResponse.fromWeb(request, answer);
      }
      const { query, variables } = JSON.parse(new TextDecoder().decode(request.body.body));
      const operation = /^(\w+ \w+)/.exec(query)?.[1] ?? "?";
      seen.push({ url: request.url, authorization, operation });
      const answered = answers[operation.split(" ")[1]!]?.(variables);
      return HttpClientResponse.fromWeb(
        request,
        answered instanceof Response ? answered : Response.json({ data: answered }),
      );
    }),
  );
  const reader = LinearImport.make({
    onRest: (until) => Effect.sync(() => rests.push(until)),
  }).pipe(
    Effect.provide(
      Layer.merge(
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(
          IssueTrackerHost.IssueTrackerHost,
          IssueTrackerHost.IssueTrackerHost.of({
            credentials: { get: () => Effect.succeedSome({ token: KEY, fields: {} }) },
          }),
        ),
      ),
    ),
  );
  return { reader, seen, rests };
}

const pageOf = (total: number) => (variables: Record<string, any>) => {
  const start = Number(variables.after ?? 0);
  const end = Math.min(start + variables.first, total);
  return {
    issues: {
      nodes: Array.from({ length: end - start }, (_, index) => node(start + index + 1)),
      pageInfo: { hasNextPage: end < total, endCursor: String(end) },
    },
  };
};

const readAll = Effect.fnUntraced(function* (reader: LinearImport.LinearImport) {
  const tickets: LinearImport.LinearTicket[] = [];
  let after: string | null = null;
  do {
    const page: Effect.Success<ReturnType<typeof reader.page>> = yield* reader.page("p1", after);
    tickets.push(...page.tickets);
    after = page.next;
  } while (after !== null);
  return tickets;
});

describe("LinearImport", () => {
  it("holds no operation that writes", () => {
    const kinds = [...LinearImportGraphQLGroup.operations.values()].map((one) => one.kind);
    expect(kinds.length).toBeGreaterThan(0);
    expect(new Set(kinds)).toEqual(new Set(["query"]));
  });

  it.effect("reads 500 tickets over many pages, each once, with queries alone", () =>
    Effect.gen(function* () {
      const linear = standIn({ T3ImportIssues: pageOf(500) });
      const tickets = yield* readAll(yield* linear.reader);
      expect(new Set(tickets.map((ticket) => ticket.key)).size).toBe(500);
      expect(linear.seen).toHaveLength(50);
      expect(linear.seen.every((one) => one.operation?.startsWith("query "))).toBe(true);
      expect(linear.rests).toEqual([]);
    }),
  );

  it.effect("keeps writers, dates, changes, links and the rest of a long conversation", () =>
    Effect.gen(function* () {
      const linear = standIn({
        T3ImportIssues: () => ({
          issues: {
            nodes: [
              node(7, {
                previousIdentifiers: ["OLD-3"],
                state: { name: "Shipped", type: "completed" },
                completedAt: "2026-02-01T00:00:00.000Z",
                creator: null,
                botActor: { name: "GitHub", userDisplayName: null },
                assignee: { id: "u1" },
                reactions: [{ id: "r1" }, { id: "r2" }],
                parent: { identifier: "DEMO-1" },
                attachments: {
                  nodes: [{ url: "https://github.com/demo/garden/pull/4", title: "Add beds" }],
                  pageInfo: done,
                },
                relations: {
                  nodes: [
                    { type: "blocks", relatedIssue: { identifier: "DEMO-9" } },
                    { type: "similar", relatedIssue: { identifier: "DEMO-11" } },
                  ],
                  pageInfo: done,
                },
                inverseRelations: {
                  nodes: [{ type: "blocks", issue: { identifier: "DEMO-12" } }],
                  pageInfo: done,
                },
                history: {
                  nodes: [
                    {
                      id: "h1",
                      createdAt: "2026-02-01T00:00:00.000Z",
                      actor: ADA,
                      botActor: null,
                      fromState: { name: "Todo", type: "unstarted" },
                      toState: { name: "Shipped", type: "completed" },
                      addedLabels: [{ name: "beds" }],
                      removedLabels: null,
                      fromTitle: null,
                      toTitle: null,
                    },
                  ],
                  pageInfo: done,
                },
                // Linear gives the newest first.
                comments: {
                  nodes: [comment("c3", "2026-01-05T00:00:00.000Z")],
                  pageInfo: { hasNextPage: true, endCursor: "c3" },
                },
              }),
            ],
            pageInfo: done,
          },
        }),
        T3ImportComments: ({ after }) => {
          expect(after).toBe("c3");
          return {
            issue: {
              comments: {
                nodes: [
                  comment("c2", "2026-01-04T00:00:00.000Z", {
                    user: null,
                    externalUser: { id: "x1", name: "Bo Outside", displayName: "bo" },
                  }),
                  comment("c1", "2026-01-03T00:00:00.000Z", { reactions: [{ id: "r3" }] }),
                ],
                pageInfo: done,
              },
            },
          };
        },
      });
      const { tickets } = yield* (yield* linear.reader).page("p1", null);
      expect(tickets[0]).toMatchObject({
        key: "DEMO-7",
        formerKeys: ["OLD-3"],
        state: { name: "Shipped", category: "closed", closeReason: "completed" },
        by: { kind: "linear-app", name: "GitHub" },
        closedAt: "2026-02-01T00:00:00.000Z",
        comments: [
          {
            body: "Said in c1",
            by: { name: "Ada Example" },
            createdAt: "2026-01-03T00:00:00.000Z",
          },
          { body: "Said in c2", by: { name: "Bo Outside" } },
          { body: "Said in c3" },
        ],
        history: [
          { kind: "state-changed", detail: "Shipped" },
          { kind: "labeled", detail: "beds" },
        ],
        links: [{ url: "https://github.com/demo/garden/pull/4", title: "Add beds" }],
        relations: [
          { kind: "blockedBy", key: "DEMO-12" },
          { kind: "blocks", key: "DEMO-9" },
          { kind: "partOf", key: "DEMO-1" },
          { kind: "related", key: "DEMO-11" },
        ],
        lost: { assignee: true, dueDate: false, reactions: 3 },
        cutShort: false,
      });
    }),
  );

  it.effect("rests once half of the hour's allowance is gone, and goes on when it is whole", () =>
    Effect.gen(function* () {
      let left = 1252;
      const linear = standIn({
        T3ImportIssues: (variables) => {
          left -= 1;
          return Response.json(
            { data: pageOf(40)(variables) },
            {
              headers: {
                "x-ratelimit-requests-limit": "2500",
                "x-ratelimit-requests-remaining": String(left),
                "x-ratelimit-requests-reset": String(HOUR),
              },
            },
          );
        },
      });
      const reading = yield* Effect.forkChild(readAll(yield* linear.reader));
      yield* TestClock.adjust("59 minutes");
      expect(linear.seen).toHaveLength(3);
      expect(linear.rests).toEqual([HOUR]);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(reading)).toHaveLength(40);
      expect(linear.rests).toEqual([HOUR, null]);
    }),
  );

  it.effect("waits out a refusal and reads the same page again", () =>
    Effect.gen(function* () {
      let refused = false;
      const linear = standIn({
        T3ImportIssues: (variables) => {
          if (variables.after !== "10" || refused) return pageOf(20)(variables);
          refused = true;
          return Response.json(
            { errors: [{ message: "Slow down", extensions: { code: "RATELIMITED" } }] },
            { status: 429, headers: { "x-ratelimit-requests-reset": String(HOUR) } },
          );
        },
      });
      const reading = yield* Effect.forkChild(readAll(yield* linear.reader));
      yield* TestClock.adjust("1 hour");
      const tickets = yield* Fiber.join(reading);
      expect(new Set(tickets.map((ticket) => ticket.key)).size).toBe(20);
      expect(linear.rests).toEqual([HOUR, null]);
    }),
  );

  it.effect.each<readonly [number, number]>([
    [0, 1000],
    [250, 1000],
    [500, 1000],
    [501, 2000],
    [1000, 2000],
    [7600, 9000],
  ])("after Linear's number %i, new keys start at %i", ([highest, start]) =>
    Effect.gen(function* () {
      const linear = standIn({
        T3ImportNumbered: ({ filter }) => {
          expect(filter.team.key.eq).toBe("DEMO");
          return { issues: { nodes: highest >= filter.number.gte ? [{ number: highest }] : [] } };
        },
      });
      expect(yield* (yield* linear.reader).firstFreeNumber("DEMO")).toBe(start);
    }),
  );

  describe("files", () => {
    const FILE = "https://uploads.linear.app/a/b/plan.png";
    const to = (location: string) => () =>
      new Response(null, { status: 302, headers: { location } });

    it.effect("sends the key to Linear's file host, and never past a redirect", () =>
      Effect.gen(function* () {
        const elsewhere = "https://files.example/plan.png?signed=1";
        const linear = standIn({}, { [FILE]: to(elsewhere), [elsewhere]: () => new Response("x") });
        const response = yield* (yield* linear.reader).file(FILE);
        expect(yield* response.text).toBe("x");
        expect(linear.seen.map(({ url, authorization }) => [url, authorization])).toEqual([
          [FILE, KEY],
          [elsewhere, undefined],
        ]);
      }),
    );

    it.effect.each([
      "http://uploads.linear.app/a.png",
      "https://uploads.linear.app.files.example/a.png",
      "https://uploads.linear.app@files.example/a.png",
      "https://ada:x@uploads.linear.app/a.png",
      "https://uploads.linear.app:8443/a.png",
      "https://files.example/uploads.linear.app/a.png",
      "not an address",
    ])("asks nothing of %s", (address) =>
      Effect.gen(function* () {
        const linear = standIn({});
        const reader = yield* linear.reader;
        expect(reader.isLinearFile(address)).toBe(false);
        expect((yield* Effect.flip(reader.file(address))).reason).toBe("refused");
        expect(linear.seen).toEqual([]);
      }),
    );

    it.effect("follows no redirect off https, nor one without an end", () =>
      Effect.gen(function* () {
        const plain = standIn({}, { [FILE]: to("http://files.example/plan.png") });
        expect((yield* Effect.flip((yield* plain.reader).file(FILE))).reason).toBe("refused");
        expect(plain.seen).toHaveLength(1);
        const round = standIn({}, { [FILE]: to(FILE) });
        expect((yield* Effect.flip((yield* round.reader).file(FILE))).reason).toBe("unreachable");
        expect(round.seen.map((one) => one.authorization)).toEqual([
          KEY,
          undefined,
          undefined,
          undefined,
        ]);
      }),
    );

    it.effect("says when Linear has the file no more", () =>
      Effect.gen(function* () {
        const linear = standIn({});
        expect((yield* Effect.flip((yield* linear.reader).file(FILE))).reason).toBe("not-found");
      }),
    );
  });
});
