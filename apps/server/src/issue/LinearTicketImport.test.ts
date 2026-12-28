import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { TicketImportAction } from "@t3tools/contracts/ticketImport";
import { parseLinearIssueUrl } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import {
  IssueTrackerAccount,
  IssueTrackerHost,
  IssueWriterRef,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import { ticketFilesIn, ticketFileUrl } from "@t3tools/shared/ticketFiles";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  linearIssue,
  linearStandIn,
  list,
  said,
  type LinearIssue,
  type LinearWorld,
} from "../../testkit/LinearStandIn.ts";
import { projectServiceLayer } from "../../testkit/ProjectServiceFixture.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as BuiltInIssueBackup from "./BuiltInIssueBackup.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import * as LinearTicketImport from "./LinearTicketImport.ts";
import { copyTicketFiles } from "./ticketFiles.ts";

const LINEAR = IssueTrackerKind.make("linear");
const V3 = BuiltInIssueTracker.KIND;
const GARDEN = ProjectId.make("garden");
const MEADOW = ProjectId.make("meadow");
const KEY = "lin_api_made_up";
const PLAN = "https://uploads.linear.app/w/f/plan";
const HOUR = 3_600_000;

const shell = (id: ProjectId): OrchestrationProjectShell => ({
  id,
  title: `The ${id}`,
  workspaceRoot: `/w/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/** Linear's own tracker, whose tickets read the same whatever their key. */
const linearTracker: StandaloneIssueTrackerApi = {
  kind: LINEAR,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: parseLinearIssueUrl,
  probeCredential: () => Effect.succeed({ account: "Ada Example", workspace: "demo", scopes: [] }),
  getViewer: () => Effect.succeed("ada"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  getIssue: ({ key }) =>
    Effect.succeed({
      key,
      displayKey: key,
      title: `${key} in Linear`,
      url: `https://linear.app/demo/issue/${key}`,
      author: null,
      state: { category: "open", name: "Todo" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
      body: "",
      viewer: "ada",
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      },
      states: [],
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    }),
};

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** A server on its own database, reading the stand-in. */
const serverLayer = (
  linear: Pick<ReturnType<typeof linearStandIn>, "answer">,
  keyOf: (account: IssueTrackerAccountId | null) => string | null = () => KEY,
  tracker = linearTracker,
) => {
  const http = HttpClient.make((request, url) =>
    Effect.promise(() =>
      linear.answer(
        new Request(url, {
          method: request.method,
          headers: request.headers,
          ...(request.body._tag === "Uint8Array"
            ? { body: new TextDecoder().decode(request.body.body) }
            : {}),
        }),
      ),
    ).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
  );
  const parts = Layer.mergeAll(
    IssueTrackerBindings.layer,
    projectServiceLayer([shell(GARDEN), shell(MEADOW)]),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(
      IssueTrackerHost,
      IssueTrackerHost.of({
        credentials: {
          get: () =>
            Effect.map(IssueTrackerAccount, (account) =>
              Option.map(Option.fromNullOr(keyOf(account)), (token) => ({ token, fields: {} })),
            ),
        },
      }),
    ),
    Layer.effect(
      IssueTrackerRegistry.IssueTrackerRegistry,
      Effect.map(BuiltInIssueTracker.make, (builtIn) =>
        IssueTrackerRegistry.fromTrackers([tracker, builtIn]),
      ),
    ),
    Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: () => Effect.succeed(null),
      }),
    ),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size)),
    ),
  );
  return LinearTicketImport.layer.pipe(
    Layer.provideMerge(Layer.merge(IssueService.layer, IssueTrackerConnections.layer)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(parts),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ticket-import-" })),
    Layer.provideMerge(node),
  );
};

/** The same on an empty database of its own. */
const freshServer = (...args: Parameters<typeof serverLayer>) =>
  serverLayer(...args).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const act = (action: TicketImportAction, projectId = GARDEN) =>
  Effect.flatMap(LinearTicketImport.LinearTicketImport, (service) =>
    service.act({ projectId, action }),
  );
const status = Effect.flatMap(LinearTicketImport.LinearTicketImport, (service) =>
  service.status(GARDEN),
);
const last = Effect.flatMap(LinearTicketImport.LinearTicketImport, (service) =>
  service.status(undefined),
);

/** Where it stands once the work in the background has ended, or rests. */
const settled = Effect.gen(function* () {
  yield* (yield* LinearTicketImport.LinearTicketImport).drain;
  return (yield* status)!;
});

const look = act({ _tag: "look", sourceId: "p-garden" }).pipe(Effect.andThen(settled));
const bring = act({ _tag: "bring" }).pipe(Effect.andThen(settled));
const lookAndBring = Effect.andThen(look, bring);

const ticket = (key: string, projectId = GARDEN) =>
  Effect.flatMap(IssueService.IssueService, (issues) =>
    issues.detail({
      projectId,
      tracker: V3,
      host: BuiltInIssueTracker.HOST,
      scope: key.split("-")[0]!,
      key,
      refresh: true,
    }),
  );
const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(IssueWriterRef, { kind: "owner", name: "Phone", ref: null }),
    Effect.provideService(IssueService.EveryProjectsTickets, true),
  );
const comment = (key: string, body: string) =>
  Effect.flatMap(IssueService.IssueService, (issues) =>
    asOwner(
      issues.comment({
        projectId: GARDEN,
        tracker: V3,
        scope: key.split("-")[0]!,
        key,
        body,
      }),
    ),
  );
const bind = (projectId: ProjectId, scope = "DEMO") =>
  Effect.flatMap(IssueTrackerConnections.IssueTrackerConnections, (connections) =>
    connections.bindProject({ projectId, binding: { tracker: LINEAR, scope } }),
  );

const world = (
  issues: ReadonlyArray<LinearIssue>,
  files: LinearWorld["files"] = {},
): LinearWorld => ({ projects: [{ id: "p-garden", name: "Garden", issues }], files });
const many = (count: number) =>
  Array.from({ length: count }, (_, index) => linearIssue(`DEMO-${index + 1}`));
const png = () =>
  new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });

describe("LinearTicketImport", () => {
  it.effect("brings 500 tickets over many pages, through a stop and a restart in each half", () => {
    // Each server reads the database the one before it left, as after a restart.
    let stopAt: number | null = 12;
    const reached = Deferred.makeUnsafe<void>();
    const issues = many(500);
    issues[24] = linearIssue("DEMO-25", { description: `![The plan](${PLAN})` });
    const files: LinearWorld["files"] = {
      // A file that never ends, until the owner stops waiting for it.
      "/w/f/plan": () => {
        Deferred.doneUnsafe(reached, Effect.void);
        return new Promise(() => undefined);
      },
    };
    let pages = 0;
    const linear = linearStandIn(world(issues, files), ({ operation }) => {
      if (operation !== "query T3ImportIssues") return undefined;
      pages += 1;
      return pages === stopAt
        ? Response.json({ errors: [{ message: "Out for a moment." }] })
        : undefined;
    });
    const first = Effect.gen(function* () {
      yield* bind(GARDEN);
      const stopped = yield* look;
      expect(stopped).toMatchObject({ step: "looking", running: false, read: 110 });
      expect(stopped.problem).toContain("Out for a moment.");
    });
    const second = Effect.gen(function* () {
      const stopped = { step: "looking", running: false, read: 110 };
      expect(yield* status).toMatchObject(stopped);
      // The page opens on it before anyone picks a project.
      expect(yield* last).toMatchObject({ ...stopped, projectId: GARDEN, sourceId: "p-garden" });
      stopAt = null;
      yield* act({ _tag: "go-on" });
      const looked = yield* settled;
      expect(looked).toMatchObject({
        step: "looked",
        problem: null,
        read: 500,
        preview: {
          fresh: 500,
          changed: 0,
          states: [{ name: "Todo", count: 500 }],
          nextKeys: ["DEMO-1000"],
        },
      });
      // Nothing is here before the owner says so.
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT * FROM builtin_issues`).toHaveLength(0);
      yield* act({ _tag: "bring" });
      yield* Deferred.await(reached);
      files["/w/f/plan"] = png;
      const halfway = yield* act({ _tag: "stop" });
      expect(halfway).toMatchObject({
        step: "bringing",
        running: false,
        problem: null,
        handled: 24,
      });
    });
    const third = Effect.gen(function* () {
      yield* act({ _tag: "go-on" });
      const brought = yield* settled;
      expect(brought).toMatchObject({
        step: "brought",
        result: { fresh: 500, changed: 0, left: [], files: [], cutShort: [] },
      });
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ number: number; title: string }>`
        SELECT number, title FROM builtin_issues WHERE prefix = 'DEMO' ORDER BY number
      `;
      expect(rows.map((row) => row.number)).toEqual(many(500).map((_, index) => index + 1));
      expect(rows[499]).toMatchObject({ title: "Ticket DEMO-500" });
      // 50 pages, one of them asked for twice; none is read again after a stop.
      expect(pages).toBe(51);
      expect(linear.seen.every((one) => one.operation?.startsWith("query ") ?? true)).toBe(true);
    });
    const server = <A, E, R>(use: Effect.Effect<A, E, R>) =>
      use.pipe(Effect.provide(serverLayer(linear)), Effect.scoped);
    return server(first).pipe(
      Effect.andThen(server(second)),
      Effect.andThen(server(third)),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  });

  it.effect(
    "rests at half of Linear's hourly limit, says until when, and goes on by itself",
    () => {
      let left = 1_252;
      const linear = linearStandIn(world(many(60)));
      const limited = {
        ...linear,
        answer: async (request: Request) => {
          const response = await linear.answer(request);
          left -= 1;
          response.headers.set("x-ratelimit-requests-limit", "2500");
          response.headers.set("x-ratelimit-requests-remaining", String(left));
          response.headers.set("x-ratelimit-requests-reset", String(HOUR));
          return response;
        },
      };
      return Effect.gen(function* () {
        yield* act({ _tag: "look", sourceId: "p-garden" });
        const resting = yield* settled;
        expect(resting).toMatchObject({ running: true, restsUntil: "1970-01-01T01:00:00.000Z" });
        expect(resting.read).toBeLessThan(60);
        const asked = linear.seen.length;
        yield* TestClock.adjust("59 minutes");
        expect(linear.seen).toHaveLength(asked);
        left = 2_500;
        yield* TestClock.adjust("1 minute");
        expect(yield* settled).toMatchObject({ step: "looked", read: 60, restsUntil: null });
      }).pipe(Effect.provide(freshServer(limited)));
    },
  );

  it.effect("keeps each ticket's key, text, state, labels, dates, writers and links", () => {
    const linear = linearStandIn(
      world([
        linearIssue("DEMO-7", {
          previousIdentifiers: ["OLD-3"],
          title: "Water the beds",
          description:
            "See [DEMO-8](https://linear.app/demo/issue/DEMO-8/more), https://github.com/demo/garden/pull/45 and https://github.com/demo/garden/pull/6.",
          state: { name: "Shipped", type: "completed" },
          completedAt: "2026-02-01T00:00:00.000Z",
          labels: list([{ name: "beds", color: "#00aa00" }]),
          assignee: { id: "user-ada" },
          reactions: [{ id: "r1" }, { id: "r2" }],
          comments: list([
            said("c1", "Bo Example", "Looks right.", "2026-01-05T00:00:00.000Z"),
            {
              ...said("c2", "Ada Example", "Thanks.", "2026-01-06T00:00:00.000Z"),
              reactions: [{ id: "r3" }],
            },
          ]),
          attachments: list([
            { url: "https://github.com/demo/garden/pull/4", title: "Add [beds]" },
            { url: "https://github.com/demo/garden/pull/6", title: "Said above" },
          ]),
          inverseRelations: list([{ type: "blocks", issue: { identifier: "DEMO-12" } }]),
        }),
        linearIssue("DEMO-8", { state: { name: "Todo", type: "completed" }, trashed: null }),
        linearIssue("DEMO-9", { trashed: true }),
      ]),
    );
    return Effect.gen(function* () {
      const { preview } = yield* look;
      expect(preview).toMatchObject({
        fresh: 2,
        comments: 2,
        lost: { trash: 1, assignees: 1, priorities: 0, reactions: 3 },
      });
      expect(yield* bring).toMatchObject({ result: { fresh: 2, trash: 1, left: [] } });
      const seven = yield* ticket("DEMO-7");
      expect(seven).toMatchObject({
        title: "Water the beds",
        state: { name: "Shipped", category: "closed", closeReason: "completed" },
        author: { login: "Ada Example" },
        createdAt: "2026-01-01T00:00:00.000Z",
        closedAt: "2026-02-01T00:00:00.000Z",
        labels: [{ name: "beds" }],
        broughtOver: true,
        comments: [
          { author: { login: "Bo Example" }, createdAt: "2026-01-05T00:00:00.000Z" },
          { author: { login: "Ada Example" }, body: "Thanks." },
          {
            author: { login: "Linear" },
            body: "Linked in Linear:\n\n- [Add \\[beds\\]](https://github.com/demo/garden/pull/4)\n- Blocked by DEMO-12",
          },
        ],
      });
      expect(seven.linkedPullRequests.map(({ number }) => number).toSorted()).toEqual([4, 45, 6]);
      expect(seven.author).not.toHaveProperty("isBot");
      // Todo is open here, and closed there under the same name.
      expect((yield* ticket("DEMO-8")).state).toMatchObject({
        name: "Todo (Linear)",
        category: "closed",
      });
      const issues = yield* IssueService.IssueService;
      const found = yield* asOwner(
        issues.list({ projectId: GARDEN, state: "all", query: "old-3" }),
      );
      expect(found.entries.map((entry) => entry.key)).toEqual(["DEMO-7"]);
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("a second time takes what is new or changed, and leaves what was changed here", () => {
    const beds = (color: string) => ({ labels: list([{ name: "beds", color }]) });
    const garden = world([
      linearIssue("DEMO-1", beds("#ff0000")),
      ...[2, 3, 4].map((number) => linearIssue(`DEMO-${number}`)),
    ]);
    const linear = linearStandIn(garden);
    return Effect.gen(function* () {
      yield* lookAndBring;
      yield* comment("DEMO-3", "Changed here.");
      yield* comment("DEMO-4", "Changed here too.");
      garden.projects[0]!.issues = [
        linearIssue("DEMO-1", beds("#ff0000")),
        linearIssue("DEMO-2", { title: "Renamed in Linear" }),
        linearIssue("DEMO-3", { title: "Never seen here" }),
        linearIssue("DEMO-4"),
        linearIssue("DEMO-5"),
      ];
      expect((yield* look).preview).toMatchObject({
        fresh: 1,
        changed: 1,
        unchanged: 1,
        changedHere: 2,
      });
      // One more is touched between the preview and the word to go.
      yield* comment("DEMO-2", "Just now.");
      expect((yield* bring).result).toMatchObject({
        fresh: 1,
        changed: 0,
        unchanged: 1,
        left: [
          { key: "DEMO-2", reason: "changed-in-both" },
          { key: "DEMO-3", reason: "changed-in-both" },
          { key: "DEMO-4", reason: "changed-here" },
        ],
      });
      expect((yield* ticket("DEMO-3")).title).toBe("Ticket DEMO-3");
      expect((yield* ticket("DEMO-2")).title).toBe("Ticket DEMO-2");

      garden.projects[0]!.issues = [
        linearIssue("DEMO-1", {
          ...beds("#0000ff"),
          title: "Renamed since",
          comments: list([said("c9", "Bo Example", "New.", "2026-03-01T00:00:00.000Z")]),
        }),
      ];
      yield* look;
      expect((yield* bring).result).toMatchObject({ fresh: 0, changed: 1, left: [] });
      expect(yield* ticket("DEMO-1")).toMatchObject({
        title: "Renamed since",
        labels: [{ name: "beds", color: "#0000ff" }],
        comments: [{ body: "New." }],
      });
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("finds a ticket by the key it got in Linear since, also when left as it is", () => {
    const garden = world([linearIssue("DEMO-1"), linearIssue("DEMO-2")]);
    return Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      yield* bind(GARDEN);
      yield* lookAndBring;
      yield* act({ _tag: "move" });
      yield* comment("DEMO-1", "Changed here.");
      const moved = (from: string, key: string, more = {}) =>
        linearIssue(key, { id: linearIssue(from).id, previousIdentifiers: [from], ...more });
      garden.projects[0]!.issues = [
        moved("DEMO-1", "NEW-1"),
        moved("DEMO-2", "NEW-2", { trashed: true }),
      ];
      expect((yield* lookAndBring).result).toMatchObject({
        trash: 1,
        left: [{ key: "NEW-1", reason: "changed-in-both" }],
      });
      for (const [key, here] of [
        ["NEW-1", "DEMO-1"],
        ["DEMO-1", "DEMO-1"],
        ["NEW-2", "DEMO-2"],
      ]) {
        expect(
          yield* issues.resolveUrl(`https://linear.app/demo/issue/${key}`, GARDEN),
        ).toMatchObject({ tracker: V3, key: here });
      }
    }).pipe(Effect.provide(freshServer(linearStandIn(garden))));
  });

  it.effect("leaves a ticket in the project here it came over to, and names it", () => {
    const garden = world([linearIssue("DEMO-1")]);
    const inMeadow = Effect.gen(function* () {
      const service = yield* LinearTicketImport.LinearTicketImport;
      yield* service.drain;
      return (yield* service.status(MEADOW))!;
    });
    const placed = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql<{ readonly id: string }>`SELECT project_id AS id FROM builtin_issues`).map(
        ({ id }) => id,
      );
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* lookAndBring;
      garden.projects[0]!.issues = [linearIssue("DEMO-1", { title: "Renamed in Linear" })];
      yield* act({ _tag: "look", sourceId: "p-garden" }, MEADOW);
      expect((yield* inMeadow).preview).toMatchObject({ fresh: 0, changed: 0, elsewhere: 1 });
      yield* act({ _tag: "bring" }, MEADOW);
      expect((yield* inMeadow).result).toMatchObject({
        changed: 0,
        left: [{ key: "DEMO-1", reason: "in-another-project" }],
      });
      expect(yield* placed).toEqual([GARDEN]);

      // Nobody would find it in a project that is gone.
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-01-02' WHERE project_id = ${GARDEN}`;
      yield* act({ _tag: "look", sourceId: "p-garden" }, MEADOW);
      yield* inMeadow;
      yield* act({ _tag: "bring" }, MEADOW);
      expect((yield* inMeadow).result).toMatchObject({ changed: 1, left: [] });
      expect(yield* placed).toEqual([MEADOW]);
    }).pipe(Effect.provide(freshServer(linearStandIn(garden))));
  });

  it.effect("keeps a run on the tracker it began with, none too, through the move and back", () => {
    const linear = linearStandIn(world([linearIssue("DEMO-1")]));
    const at = (instant: string) =>
      Effect.flatMap(IssueTrackerBindings.IssueTrackerBindingsRepository, (bindings) =>
        bindings.list(GARDEN),
      ).pipe(
        Effect.provideService(IssueTrackerBindings.BindingsAsOf, Effect.succeed(instant)),
        Effect.map((bound) => bound.get(GARDEN)?.tracker ?? null),
      );
    return Effect.gen(function* () {
      yield* lookAndBring;
      yield* TestClock.setTime(Date.parse("2026-05-02T00:00:00.000Z"));
      yield* act({ _tag: "move" });
      expect(yield* at("2026-05-01T00:00:00.000Z")).toBeNull();
      yield* TestClock.setTime(Date.parse("2026-05-04T00:00:00.000Z"));
      yield* act({ _tag: "go-back" });
      expect(yield* at("2026-05-01T00:00:00.000Z")).toBeNull();
      expect(yield* at("2026-05-03T00:00:00.000Z")).toBe(V3);
      expect(yield* at("2026-05-05T00:00:00.000Z")).toBeNull();
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("never gives out a key of Linear's, and says which tickets had no free number", () => {
    const garden = world([
      linearIssue("GEN-12"),
      linearIssue("GEN-1000"),
      linearIssue("DEMO-1640"),
    ]);
    const linear = linearStandIn(garden);
    return Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      const create = (projectId: ProjectId, scope: string) =>
        asOwner(
          issues.create({
            projectId,
            tracker: V3,
            scope,
            title: "New",
            body: "",
            labels: [],
            assignees: [],
          }),
        );
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.bindProject({ projectId: MEADOW, binding: { tracker: V3, scope: "GEN" } });
      expect((yield* create(MEADOW, "GEN")).key).toBe("GEN-1000");
      yield* bind(GARDEN, "DEMO");
      expect((yield* look).preview?.nextKeys).toEqual(["DEMO-3000", "GEN-2000"]);
      expect((yield* bring).result?.left).toEqual([
        { key: "GEN-1000", title: "Ticket GEN-1000", reason: "number-taken" },
      ]);
      expect((yield* create(MEADOW, "GEN")).key).toBe("GEN-2000");
      // Linear goes on giving out numbers until the project moves, which asks it once more.
      garden.projects[0]!.issues = [...garden.projects[0]!.issues, linearIssue("DEMO-2990")];
      yield* act({ _tag: "move" });
      expect((yield* create(GARDEN, "DEMO")).key).toBe("DEMO-4000");
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("counts what Linear gave out in its other projects from the look on", () => {
    const linear: LinearWorld = {
      projects: [
        { id: "p-garden", name: "Garden", issues: [linearIssue("GEN-12")] },
        { id: "p-shed", name: "Shed", issues: [linearIssue("GEN-1000")] },
      ],
      files: {},
    };
    return Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.bindProject({ projectId: MEADOW, binding: { tracker: V3, scope: "GEN" } });
      expect((yield* look).preview?.nextKeys).toEqual(["GEN-2000"]);
      const made = yield* asOwner(
        issues.create({
          projectId: MEADOW,
          tracker: V3,
          scope: "GEN",
          title: "New",
          body: "",
          labels: [],
          assignees: [],
        }),
      );
      expect(made.key).toBe("GEN-2000");
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("keeps a counter that a restore brings past what Linear gave out", () => {
    const linear: LinearWorld = {
      projects: [
        {
          id: "p-garden",
          name: "Garden",
          issues: [linearIssue("DEMO-12", { previousIdentifiers: ["OLD-1600"] })],
        },
        { id: "p-shed", name: "Shed", issues: [linearIssue("DEMO-1000")] },
      ],
      files: {},
    };
    const scope = (prefix: string) => ({
      prefix,
      nextNumber: 1000,
      createdAt: "2026-01-01T00:00:00.000Z",
      states: [{ name: "Todo", category: "open" as const, closeReason: null }],
      labels: [],
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect((yield* look).preview?.nextKeys).toEqual(["DEMO-2000"]);
      yield* BuiltInIssueBackup.importTickets({
        format: "v3studio-tickets",
        version: 1,
        exportedAt: "2026-01-01T00:00:00.000Z",
        scopes: [scope("DEMO"), scope("OLD")],
        issues: [],
      });
      expect(
        yield* sql`SELECT prefix, next_number FROM builtin_issue_scopes ORDER BY prefix`,
      ).toEqual([
        { prefix: "DEMO", next_number: 2000 },
        { prefix: "GEN", next_number: 1000 },
        { prefix: "OLD", next_number: 3000 },
      ]);
      // A ticket that is skipped, its key being in use here, had its other keys in Linear too.
      yield* bring;
      const backup = yield* BuiltInIssueBackup.exportTickets;
      const { imported, skipped } = yield* BuiltInIssueBackup.importTickets({
        ...backup,
        scopes: backup.scopes.filter(({ prefix }) => prefix === "DEMO"),
        issues: backup.issues.map((issue) => ({
          ...issue,
          source: {
            id: "another",
            workspace: "demo",
            keys: ["DEMO-12", "OLD-3600"],
            content: "",
            unread: [],
          },
        })),
      });
      expect({ imported, skipped }).toEqual({ imported: [], skipped: ["DEMO-12"] });
      expect(yield* sql`SELECT next_number FROM builtin_issue_scopes WHERE prefix = 'OLD'`).toEqual(
        [{ next_number: 5000 }],
      );
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("asks again, at the move, about a prefix of which no ticket came over", () => {
    const linear: LinearWorld = {
      projects: [
        {
          id: "p-garden",
          name: "Garden",
          issues: [linearIssue("DEMO-1"), linearIssue("OLD-1", { trashed: true })],
        },
      ],
      files: {},
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* lookAndBring;
      linear.projects[0]!.issues = [...linear.projects[0]!.issues, linearIssue("OLD-1000")];
      yield* act({ _tag: "move" });
      expect(yield* sql`SELECT next_number FROM builtin_issue_scopes WHERE prefix = 'OLD'`).toEqual(
        [{ next_number: 2000 }],
      );
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("asks again, at the move, about the prefixes of an earlier look too", () => {
    const linear: LinearWorld = {
      projects: [
        { id: "p-garden", name: "Garden", issues: [linearIssue("GEN-12")] },
        { id: "p-shed", name: "Shed", issues: [linearIssue("SHED-3")] },
      ],
      files: {},
    };
    return Effect.gen(function* () {
      yield* lookAndBring;
      yield* act({ _tag: "look", sourceId: "p-shed" });
      expect((yield* settled).preview?.nextKeys).toEqual(["SHED-1000"]);
      yield* bring;
      linear.projects[0]!.issues = [linearIssue("GEN-12"), linearIssue("GEN-1007")];
      yield* act({ _tag: "move" });
      const issues = yield* IssueService.IssueService;
      const made = yield* asOwner(
        issues.create({
          projectId: GARDEN,
          tracker: V3,
          scope: "GEN",
          title: "New",
          body: "",
          labels: [],
          assignees: [],
        }),
      );
      expect(made.key).toBe("GEN-2000");
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("asks every workspace a prefix came from, and moves only once each can answer", () => {
    const second = IssueTrackerAccountId.make("second");
    const keys = new Map<string | null, string>([
      [null, KEY],
      [second, "lin_api_second"],
    ]);
    const ours: LinearWorld = {
      projects: [{ id: "p-garden", name: "Garden", issues: [linearIssue("GEN-12")] }],
      files: {},
    };
    const theirs: LinearWorld = {
      workspace: "other",
      projects: [
        { id: "p-other", name: "Other", issues: [linearIssue("GEN-20", { id: "other-20" })] },
      ],
      files: {},
    };
    const [first, other] = [linearStandIn(ours), linearStandIn(theirs)];
    const linear = {
      answer: (request: Request) =>
        (request.headers.get("authorization") === KEY ? first : other).answer(request),
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* lookAndBring;
      yield* act({ _tag: "look", sourceId: "p-other", accountId: second });
      yield* settled;
      yield* bring;
      ours.projects[0]!.issues = [linearIssue("GEN-12"), linearIssue("GEN-1007")];
      keys.delete(null);
      expect(yield* Effect.flip(act({ _tag: "move" }))).toMatchObject({
        detail: expect.stringContaining("The Linear workspace demo isn't connected"),
      });
      // The first account's key is another workspace's now, which knows nothing of these numbers.
      keys.set(null, "lin_api_second");
      expect(yield* Effect.flip(act({ _tag: "move" }))).toMatchObject({
        detail: expect.stringContaining("The Linear workspace demo isn't connected"),
      });
      expect((yield* status)?.moved).toBe(false);
      keys.set(null, KEY);
      expect((yield* act({ _tag: "move" }))?.moved).toBe(true);
      expect(yield* sql`SELECT next_number FROM builtin_issue_scopes`).toEqual([
        { next_number: 2000 },
      ]);
    }).pipe(Effect.provide(freshServer(linear, (account) => keys.get(account) ?? null)));
  });

  it.effect.each([
    { name: "on Linear with another account", bound: true, from: "demo", inSettings: false },
    { name: "moved in the tracker settings", bound: true, from: "demo", inSettings: true },
    { name: "on no tracker", bound: false, from: "other", inSettings: false },
  ])(
    "leaves a reference of before to the workspace it was read in: $name",
    ({ bound, from, inSettings }) => {
      const second = IssueTrackerAccountId.make("second");
      const ours = linearStandIn(world([linearIssue("DEMO-1")]));
      const theirs = linearStandIn({
        workspace: "other",
        projects: [
          { id: "p-other", name: "Other", issues: [linearIssue("DEMO-1", { id: "other-1" })] },
        ],
        files: {},
      });
      const linear = {
        answer: (request: Request) =>
          (request.headers.get("authorization") === KEY ? ours : theirs).answer(request),
      };
      return Effect.gen(function* () {
        const issues = yield* IssueService.IssueService;
        const { addAccount } = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        const { bindProject } = yield* IssueTrackerConnections.IssueTrackerConnections;
        const createdAt = "2026-01-01T00:00:00.000Z";
        yield* addAccount({ tracker: LINEAR, accountId: second, createdAt });
        if (bound) {
          yield* bindProject({
            projectId: GARDEN,
            binding: { tracker: LINEAR, scope: "DEMO", accountId: second },
          });
        }
        yield* from === "demo"
          ? look
          : act({ _tag: "look", sourceId: "p-other", accountId: second }).pipe(
              Effect.andThen(settled),
            );
        yield* bring;
        yield* inSettings
          ? bindProject({ projectId: GARDEN, binding: { tracker: V3, scope: "DEMO" } })
          : act({ _tag: "move" });
        const old = { projectId: GARDEN, tracker: LINEAR, scope: "DEMO", key: "DEMO-1" };
        expect((yield* issues.detail(old)).tracker).toBe(LINEAR);
        expect((yield* ticket("DEMO-1")).tracker).toBe(V3);
      }).pipe(
        Effect.provide(
          freshServer(linear, (account) => (account === second ? "lin_api_second" : KEY)),
        ),
      );
    },
  );

  it.effect("counts a run begun in the millisecond of the move as begun before it", () => {
    const started = "2026-05-01T00:00:00.000Z";
    return Effect.gen(function* () {
      const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
      yield* bindings.set({
        projectId: GARDEN,
        binding: { tracker: LINEAR, scope: "DEMO" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      yield* bindings.set({
        projectId: GARDEN,
        binding: { tracker: V3, scope: "DEMO" },
        updatedAt: started,
      });
      const atStart = yield* bindings
        .list(GARDEN)
        .pipe(Effect.provideService(IssueTrackerBindings.BindingsAsOf, Effect.succeed(started)));
      expect(atStart.get(GARDEN)?.tracker).toBe(LINEAR);
    }).pipe(Effect.provide(freshServer(linearStandIn(world([])))));
  });

  it.effect("asks the workspace of a look that stopped halfway too", () => {
    const second = IssueTrackerAccountId.make("second");
    const ours = world([linearIssue("GEN-1000"), ...many(14)]);
    let pages = 0;
    const first = linearStandIn(ours, ({ operation }) =>
      operation === "query T3ImportIssues" && ++pages > 1
        ? Response.json({ errors: [{ message: "Out for a moment." }] })
        : undefined,
    );
    const other = linearStandIn({
      workspace: "other",
      projects: [
        { id: "p-other", name: "Other", issues: [linearIssue("GEN-20", { id: "other-20" })] },
      ],
      files: {},
    });
    const linear = {
      answer: (request: Request) =>
        (request.headers.get("authorization") === KEY ? first : other).answer(request),
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* look).toMatchObject({ step: "looking", read: 10 });
      yield* act({ _tag: "look", sourceId: "p-other", accountId: second });
      yield* settled;
      yield* bring;
      ours.projects[0]!.issues = [...ours.projects[0]!.issues, linearIssue("GEN-2000")];
      yield* act({ _tag: "move" });
      expect(yield* sql`SELECT next_number FROM builtin_issue_scopes WHERE prefix = 'GEN'`).toEqual(
        [{ next_number: 3000 }],
      );
    }).pipe(
      Effect.provide(
        freshServer(linear, (account) => (account === second ? "lin_api_second" : KEY)),
      ),
    );
  });

  it.effect("asks Linear about a former prefix of a ticket in the trash, too", () => {
    const linear: LinearWorld = {
      projects: [
        {
          id: "p-garden",
          name: "Garden",
          issues: [
            linearIssue("DEMO-1"),
            linearIssue("DEMO-2", { trashed: true, previousIdentifiers: ["GEN-1000"] }),
          ],
        },
        { id: "p-shed", name: "Shed", issues: [linearIssue("GEN-4500")] },
      ],
      files: {},
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* look;
      expect(yield* sql`SELECT next_number FROM builtin_issue_scopes`).toEqual([
        { next_number: 5000 },
      ]);
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("goes on with a look only in the workspace it began in", () => {
    let key = KEY;
    let out = true;
    const ours = linearStandIn(world(many(15)), ({ operation }) =>
      out && operation === "query T3ImportIssues"
        ? Response.json({ errors: [{ message: "Out for a moment." }] })
        : undefined,
    );
    const theirs = linearStandIn({ ...world([]), workspace: "other" });
    const linear = {
      answer: (request: Request) =>
        (request.headers.get("authorization") === KEY ? ours : theirs).answer(request),
    };
    return Effect.gen(function* () {
      expect((yield* look).problem).toContain("Out for a moment.");
      out = false;
      key = "lin_api_other";
      yield* act({ _tag: "go-on" });
      const stopped = yield* settled;
      expect(stopped).toMatchObject({ step: "looking", read: 0 });
      expect(stopped.problem).toContain("The Linear workspace demo isn't connected any more.");
      key = KEY;
      yield* act({ _tag: "go-on" });
      expect(yield* settled).toMatchObject({ step: "looked", problem: null, read: 15 });
    }).pipe(Effect.provide(freshServer(linear, () => key)));
  });

  it.effect("stops a look when the key is replaced, and goes on with one for its workspace", () => {
    let key = KEY;
    let pages = 0;
    const ours = linearStandIn(world(many(25)), ({ operation }) => {
      if (operation === "query T3ImportIssues" && ++pages === 2) key = "lin_api_other";
      return undefined;
    });
    const theirs = linearStandIn({ ...world([]), workspace: "other" });
    const linear = {
      answer: (request: Request) =>
        (request.headers.get("authorization") === "lin_api_other" ? theirs : ours).answer(request),
    };
    return Effect.gen(function* () {
      const stopped = yield* look;
      expect(stopped).toMatchObject({ step: "looking", read: 20 });
      expect(stopped.problem).toContain("The Linear key was replaced meanwhile.");
      yield* act({ _tag: "go-on" });
      expect((yield* settled).problem).toContain("The Linear workspace demo isn't connected");
      key = "lin_api_new";
      yield* act({ _tag: "go-on" });
      expect(yield* settled).toMatchObject({ step: "looked", problem: null, read: 25 });
    }).pipe(Effect.provide(freshServer(linear, () => key)));
  });

  it.effect("keeps the workspace it asked when the key is replaced right after", () => {
    let key = KEY;
    let replaced = false;
    const ours = linearStandIn(world([linearIssue("DEMO-1")]), ({ operation }) => {
      if (replaced && operation === "query T3ImportNumbered") key = "lin_api_other";
      return undefined;
    });
    const theirs = linearStandIn({ ...world([]), workspace: "other" });
    const linear = {
      answer: (request: Request) =>
        (request.headers.get("authorization") === "lin_api_other" ? theirs : ours).answer(request),
    };
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const noted = sql`SELECT workspace FROM builtin_issue_workspaces`;
      yield* bind(GARDEN);
      replaced = true;
      expect(yield* look).toMatchObject({ step: "looked", problem: null });
      expect(key).toBe("lin_api_other");
      expect(yield* noted).toEqual([{ workspace: "demo" }]);

      key = KEY;
      yield* act({ _tag: "bring" });
      yield* settled;
      expect(yield* act({ _tag: "move" })).toMatchObject({ moved: true });
      expect(key).toBe("lin_api_other");
      expect(yield* noted).toEqual([{ workspace: "demo" }]);
      expect(yield* Effect.flip(act({ _tag: "go-back" }))).toMatchObject({
        detail: expect.stringContaining("reaches another workspace than demo now"),
      });
    }).pipe(Effect.provide(freshServer(linear, () => key)));
  });

  it.effect(
    "doesn't move a project whose own account reaches another workspace than at the look",
    () => {
      const second = IssueTrackerAccountId.make("second");
      let secondKey = "lin_api_second";
      const ours = linearStandIn(world([linearIssue("DEMO-1")]));
      const theirs = linearStandIn({ ...world([]), workspace: "other" });
      const linear = {
        answer: (request: Request) =>
          (request.headers.get("authorization") === "lin_api_other" ? theirs : ours).answer(
            request,
          ),
      };
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const noted = sql`SELECT workspace FROM builtin_issue_workspaces`;
        const { addAccount } = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        const { bindProject } = yield* IssueTrackerConnections.IssueTrackerConnections;
        const createdAt = "2026-01-01T00:00:00.000Z";
        yield* addAccount({ tracker: LINEAR, accountId: second, createdAt });
        yield* bindProject({
          projectId: GARDEN,
          binding: { tracker: LINEAR, scope: "DEMO", accountId: second },
        });
        // Both accounts list the project, and the first one reads it.
        yield* lookAndBring;
        expect(yield* noted).toEqual([{ workspace: "demo" }]);
        secondKey = "lin_api_other";
        expect(yield* Effect.flip(act({ _tag: "move" }))).toMatchObject({
          detail: expect.stringContaining("reaches the workspace other now, and reached demo"),
        });
        expect(yield* noted).toEqual([{ workspace: "demo" }]);
        // Looking again is the owner's word that it goes on with the other one.
        yield* lookAndBring;
        expect(yield* act({ _tag: "move" })).toMatchObject({ moved: true });
        expect(yield* noted).toEqual([{ workspace: "other" }]);
        expect(yield* act({ _tag: "go-back" })).toMatchObject({ moved: false });
      }).pipe(
        Effect.provide(freshServer(linear, (account) => (account === second ? secondKey : KEY))),
      );
    },
  );

  it.effect("links a pull request the text names in a way the tracker doesn't find", () => {
    const pull = "https://github.com/demo/garden/pull";
    const attached = (number: number) => list([{ url: `${pull}/${number}`, title: "Beds" }]);
    const linear = linearStandIn(
      world([
        linearIssue("DEMO-1", { description: `See ${pull}/45_`, attachments: attached(45) }),
        linearIssue("DEMO-2", { description: `[see ${pull}/46]`, attachments: attached(46) }),
        linearIssue("DEMO-3", {
          attachments: list([{ url: `${pull.replace("https", "HTTPS")}/47`, title: "Beds" }]),
        }),
      ]),
    );
    return Effect.gen(function* () {
      yield* lookAndBring;
      const linked = (key: string) =>
        Effect.map(ticket(key), (one) => one.linkedPullRequests.map(({ number }) => number));
      expect(yield* linked("DEMO-1")).toEqual([45]);
      expect(yield* linked("DEMO-2")).toEqual([46]);
      expect(yield* linked("DEMO-3")).toEqual([47]);
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("names a ticket Linear holds more of, also when nothing else is new", () => {
    let more = false;
    const garden = world([linearIssue("DEMO-1")]);
    const page = () => ({ nodes: [], pageInfo: { hasNextPage: more, endCursor: null } });
    const linear = linearStandIn(garden, ({ operation }) =>
      operation === "query T3ImportBeside"
        ? Response.json({
            data: {
              issue: {
                labels: page(),
                attachments: page(),
                relations: page(),
                inverseRelations: page(),
                children: page(),
              },
            },
          })
        : undefined,
    );
    return Effect.gen(function* () {
      expect((yield* lookAndBring).result?.cutShort).toEqual([]);
      more = true;
      garden.projects[0]!.issues = [linearIssue("DEMO-1", { attachments: page() })];
      expect((yield* lookAndBring).result).toMatchObject({
        unchanged: 1,
        cutShort: [{ key: "DEMO-1" }],
      });
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("finds a name for a state that is open here under every name tried before", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* look;
      yield* BuiltInIssueTracker.addScope("DEMO", 1000);
      yield* sql`
        INSERT INTO builtin_issue_states (prefix, name, category, close_reason, position)
        VALUES ('DEMO', 'Review', 'open', NULL, 8), ('DEMO', 'Review (Linear)', 'open', NULL, 9)
      `;
      expect((yield* bring).result).toMatchObject({ fresh: 1 });
      expect((yield* ticket("DEMO-1")).state).toMatchObject({
        name: "Review (Linear 2)",
        category: "closed",
      });
    }).pipe(
      Effect.provide(
        freshServer(
          linearStandIn(
            world([linearIssue("DEMO-1", { state: { name: "Review", type: "completed" } })]),
          ),
        ),
      ),
    ),
  );

  it.effect("keeps a canceled ticket from a completed one whose state has the same name", () =>
    Effect.gen(function* () {
      yield* lookAndBring;
      const stateOf = (key: string) => Effect.map(ticket(key), ({ state }) => state);
      expect(yield* stateOf("DEMO-1")).toMatchObject({ name: "Done", closeReason: "completed" });
      expect(yield* stateOf("DEMO-2")).toMatchObject({
        name: "Done (Linear)",
        closeReason: "canceled",
      });
      expect(yield* stateOf("DEMO-3")).toMatchObject({ name: "Canceled", closeReason: "canceled" });
      expect((yield* ticket("DEMO-2")).closedAt).toBe("2026-02-01T00:00:00.000Z");

      // Also when a backup calls canceled what is completed here.
      const backup = yield* BuiltInIssueBackup.exportTickets;
      yield* BuiltInIssueBackup.importTickets({
        ...backup,
        scopes: backup.scopes.map((scope) => ({
          ...scope,
          states: [{ name: "Done", category: "closed", closeReason: "canceled" }],
        })),
        issues: backup.issues.slice(0, 1).map((issue) => ({
          ...issue,
          number: 900,
          state: "Done",
          source: { id: "another", workspace: "demo", keys: ["DEMO-900"], content: "", unread: [] },
        })),
      });
      expect(yield* stateOf("DEMO-900")).toMatchObject({ closeReason: "canceled" });
    }).pipe(
      Effect.provide(
        freshServer(
          linearStandIn(
            world([
              linearIssue("DEMO-1", { state: { name: "Done", type: "completed" } }),
              linearIssue("DEMO-2", {
                state: { name: "Done", type: "canceled" },
                completedAt: "2026-01-20T00:00:00.000Z",
                canceledAt: "2026-02-01T00:00:00.000Z",
              }),
              linearIssue("DEMO-3", { state: { name: "Canceled", type: "canceled" } }),
            ]),
          ),
        ),
      ),
    ),
  );

  it.effect("counts a key a ticket had before it changed teams as given out", () => {
    const linear: LinearWorld = {
      projects: [
        {
          id: "p-garden",
          name: "Garden",
          issues: [linearIssue("MOB-7", { previousIdentifiers: ["GEN-1200", "OLD-1600"] })],
        },
        { id: "p-shed", name: "Shed", issues: [linearIssue("OLD-3")] },
      ],
      files: {},
    };
    return Effect.gen(function* () {
      // V3 Studio has GEN from the start. OLD it gets with a later project.
      expect((yield* look).preview?.nextKeys).toEqual(["MOB-1000", "GEN-2000"]);
      yield* bring;
      yield* act({ _tag: "look", sourceId: "p-shed" });
      expect((yield* settled).preview?.nextKeys).toEqual(["OLD-3000"]);
      yield* bring;
      // Linear goes on giving out numbers under the key of before, until the move and past it.
      linear.projects[1]!.issues = [linearIssue("OLD-3"), linearIssue("GEN-2100")];
      yield* act({ _tag: "move" });
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT prefix, next_number FROM builtin_issue_scopes ORDER BY prefix`,
      ).toEqual([
        { prefix: "GEN", next_number: 3000 },
        { prefix: "MOB", next_number: 1000 },
        { prefix: "OLD", next_number: 3000 },
      ]);
      // It has no ticket under GEN here, so it makes none there.
      const { bindings } = yield* (yield* IssueTrackerConnections.IssueTrackerConnections).list;
      expect(bindings[GARDEN]).toEqual({ tracker: V3, scope: "MOB", additionalScopes: ["OLD"] });
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("counts such a key too when its prefix came here after the look", () => {
    const linear: LinearWorld = {
      projects: [
        {
          id: "p-garden",
          name: "Garden",
          issues: [linearIssue("MOB-7", { previousIdentifiers: ["X-1600", "LATER-1600"] })],
        },
        { id: "p-shed", name: "Shed", issues: [linearIssue("X-3")] },
        { id: "p-barn", name: "Barn", issues: [linearIssue("LATER-3")] },
        // Nothing of a ticket in the trash comes over, but its numbers were given out.
        {
          id: "p-attic",
          name: "Attic",
          issues: [linearIssue("ATTIC-1", { trashed: true, previousIdentifiers: ["X-3600"] })],
        },
      ],
      files: {},
    };
    const over = (sourceId: string) =>
      act({ _tag: "look", sourceId }, MEADOW).pipe(
        Effect.andThen(settled),
        Effect.andThen(act({ _tag: "bring" }, MEADOW)),
        Effect.andThen(settled),
      );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const counters = sql`
        SELECT prefix, next_number FROM builtin_issue_scopes WHERE prefix <> 'GEN' ORDER BY prefix
      `;
      // Known from the look, before that ticket is here.
      yield* look;
      yield* over("p-shed");
      expect(yield* counters).toEqual([{ prefix: "X", next_number: 3000 }]);
      yield* bring;
      expect(yield* counters).toEqual([
        { prefix: "MOB", next_number: 1000 },
        { prefix: "X", next_number: 3000 },
      ]);
      yield* over("p-barn");
      expect(yield* counters).toContainEqual({ prefix: "LATER", next_number: 3000 });
      yield* act({ _tag: "look", sourceId: "p-attic" }, MEADOW);
      yield* settled;
      expect(yield* counters).toContainEqual({ prefix: "X", next_number: 5000 });
    }).pipe(Effect.provide(freshServer(linearStandIn(linear))));
  });

  it.effect("keeps asking Linear with the account the project used, once it has moved", () => {
    const second = IssueTrackerAccountId.make("second");
    const asked: Array<string | null> = [];
    const read = linearTracker.getIssue;
    const tracker: StandaloneIssueTrackerApi = {
      ...linearTracker,
      getIssue: (input) =>
        Effect.flatMap(IssueTrackerAccount, (account) => {
          asked.push(account);
          // The first account is another workspace's, with a ticket of the same key.
          return Effect.map(read(input), (issue) =>
            account === null ? { ...issue, url: issue.url.replace("/demo/", "/other/") } : issue,
          );
        }),
    };
    const linear = linearStandIn(world([linearIssue("DEMO-1")]));
    return Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
      const updatedAt = "2026-01-01T00:00:00.000Z";
      const stays = { projectId: GARDEN, tracker: LINEAR, scope: "DEMO", key: "DEMO-2" };
      yield* bindings.addAccount({ tracker: LINEAR, accountId: second, createdAt: updatedAt });
      const offered = yield* (yield* LinearTicketImport.LinearTicketImport).sources;
      expect(offered.sources.map(({ id }) => id)).toEqual(["p-garden"]);
      yield* bindings.set({
        projectId: GARDEN,
        binding: { tracker: LINEAR, scope: "DEMO", accountId: second },
        updatedAt,
      });
      yield* bindings.set({
        projectId: MEADOW,
        binding: { tracker: LINEAR, scope: "SHED" },
        updatedAt,
      });
      yield* act({ _tag: "look", sourceId: "p-garden", accountId: second });
      yield* settled;
      yield* bring;
      yield* act({ _tag: "move" });
      expect(yield* issues.detail(stays)).toMatchObject({ tracker: LINEAR });
      expect(asked).toEqual([second]);
      const pasted = yield* issues.resolveUrl("https://linear.app/demo/issue/DEMO-2", GARDEN);
      expect(pasted).toMatchObject({ projectId: GARDEN, tracker: LINEAR });
      expect(asked).toEqual([second, null, second]);

      // On Linear again, by hand and in another workspace, its links are read with that account.
      const bind = (binding: IssueTrackerProjectBinding) =>
        bindings.set({ projectId: GARDEN, binding, updatedAt });
      yield* bind({ tracker: LINEAR, scope: "DEMO" });
      asked.length = 0;
      expect(
        yield* Effect.flip(issues.resolveUrl("https://linear.app/demo/issue/DEMO-2", GARDEN)),
      ).toMatchObject({ reason: "not-found" });
      expect(asked).toEqual([null]);
      // From there back to V3 Studio, the way back still leads to the account it moved from.
      yield* bind({ tracker: V3, scope: "DEMO" });
      expect(yield* act({ _tag: "go-back" })).toMatchObject({ moved: false });
      expect((yield* bindings.list(GARDEN)).get(GARDEN)).toMatchObject({ accountId: second });

      // One whose account is gone falls back on the first.
      yield* bindings.removeAccount({
        tracker: LINEAR,
        accountId: second,
        removedAt: updatedAt,
      });
      yield* issues.detail({ ...stays, refresh: true });
      expect(asked.at(-1)).toBeNull();
    }).pipe(Effect.provide(freshServer(linear, () => KEY, tracker)));
  });

  it.effect("counts the runs still going with Linear, and what one of them invoked with it", () => {
    const about = (projectId: ProjectId) =>
      JSON.stringify({ address: { projectId, tracker: LINEAR, scope: "DEMO", key: "DEMO-1" } });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const run = (
        id: string,
        parent: string | null,
        subject: string | null,
        ended: string | null = null,
      ) => sql`
        INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title,
          status, started_at, updated_at, ended_at, parent_run_id, subject_kind, subject_json)
        VALUES (${id}, 'w', 1, 't', ${id}, ${id}, 'running', '2026-01-01', '2026-01-01', ${ended},
          ${parent}, ${subject === null ? null : "issue"}, ${subject})
      `;
      yield* lookAndBring;
      yield* run("dispatcher", null, null);
      yield* run("ticket", "dispatcher", about(GARDEN));
      yield* run("part", "ticket", about(GARDEN));
      yield* run("over", null, about(GARDEN), "2026-01-02");
      yield* run("its review", "over", null);
      yield* run("another project's", null, about(MEADOW));
      expect((yield* status)?.runsGoing).toBe(2);
    }).pipe(Effect.provide(freshServer(linearStandIn(world([linearIssue("DEMO-1")])))));
  });

  it.effect("copies files once, names the ones it can't read, and tries those again", () => {
    const files: LinearWorld["files"] = {
      "/w/f/plan": png,
      "/w/f/secret": () => new Response(null, { status: 403 }),
    };
    const linear = linearStandIn(
      world(
        [
          linearIssue("DEMO-1", {
            description: `![The plan](${PLAN}) and ![again](${PLAN}). See **${PLAN}**, or ${PLAN}.`,
            comments: list([
              said(
                "c1",
                "Bo Example",
                `[costs.pdf](https://uploads.linear.app/w/f/costs) [x](https://uploads.linear.app/w/f/secret) https://elsewhere.example/a.png`,
                "2026-01-05T00:00:00.000Z",
              ),
            ]),
          }),
        ],
        files,
      ),
    );
    return Effect.gen(function* () {
      expect((yield* look).preview).toMatchObject({ files: 3 });
      expect((yield* bring).result?.files).toEqual([
        { key: "DEMO-1", name: "costs.pdf", reason: "not-found" },
        { key: "DEMO-1", name: "x", reason: "refused" },
      ]);
      const first = yield* ticket("DEMO-1");
      const [plan, again] = ticketFilesIn(first.body);
      expect(plan).toMatchObject({ fileName: "The plan.png" });
      expect(again?.attachmentId).toBe(plan!.attachmentId);
      expect(first.body).not.toContain("uploads.linear.app");
      const address = ticketFileUrl(plan!);
      const link = `[The plan.png](${address})`;
      expect(first.body.endsWith(`). See **${link}**, or ${link}.`)).toBe(true);
      expect(first.comments[0]!.body).toContain("https://uploads.linear.app/w/f/costs");
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readDirectory(attachmentsDir)).toEqual([`${plan!.attachmentId}.png`]);

      files["/w/f/costs"] = () => new Response("%PDF", { headers: { "content-type": "" } });
      expect((yield* look).preview).toMatchObject({ changed: 1, unchanged: 0 });
      expect((yield* bring).result?.files).toMatchObject([{ name: "x" }]);
      expect(ticketFilesIn((yield* ticket("DEMO-1")).comments[0]!.body)).toMatchObject([
        { fileName: "costs.pdf" },
      ]);
      expect(linear.seen.filter((one) => one.url === PLAN)).toHaveLength(1);
      // The key goes to Linear's own hosts, and no other address in a ticket is read at all.
      for (const { url, authorization } of linear.seen) {
        expect(["api.linear.app", "uploads.linear.app"]).toContain(new URL(url).hostname);
        expect(authorization).toBe(KEY);
      }
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("goes on naming what a ticket came over without once it is changed here", () => {
    const files: LinearWorld["files"] = {
      "/w/f/plan": () => new Response(null, { status: 403 }),
    };
    const page = { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } };
    const holds = { description: `![Plan](${PLAN})`, attachments: page };
    const garden = world([linearIssue("DEMO-1", holds)], files);
    const linear = linearStandIn(garden, ({ operation }) =>
      operation === "query T3ImportBeside"
        ? Response.json({
            data: {
              issue: {
                labels: page,
                attachments: page,
                relations: page,
                inverseRelations: page,
                children: page,
              },
            },
          })
        : undefined,
    );
    const missing = {
      files: [{ key: "DEMO-1", name: "Plan", reason: "refused" }],
      cutShort: [{ key: "DEMO-1" }],
    };
    return Effect.gen(function* () {
      expect((yield* lookAndBring).result).toMatchObject({ fresh: 1, ...missing });
      // Another project here that leaves the ticket where it is lacks no file.
      const service = yield* LinearTicketImport.LinearTicketImport;
      yield* act({ _tag: "look", sourceId: "p-garden" }, MEADOW);
      yield* service.drain;
      yield* act({ _tag: "bring" }, MEADOW);
      yield* service.drain;
      expect((yield* service.status(MEADOW))?.result).toMatchObject({
        left: [{ key: "DEMO-1", reason: "in-another-project" }],
        files: [],
      });
      yield* comment("DEMO-1", "Changed here.");
      files["/w/f/plan"] = png;
      expect((yield* lookAndBring).result).toMatchObject({
        left: [{ key: "DEMO-1", reason: "changed-here" }],
        ...missing,
      });
      expect((yield* ticket("DEMO-1")).body).toContain(PLAN);
      garden.projects[0]!.issues = [linearIssue("DEMO-1", { ...holds, trashed: true })];
      expect((yield* lookAndBring).result).toMatchObject({ trash: 1, files: missing.files });
    }).pipe(Effect.provide(freshServer(linear)));
  });

  it.effect("moves the project on its own word, takes old links along, and can go back", () => {
    let workspace = "demo";
    let asked: string | null = null;
    const tracker: StandaloneIssueTrackerApi = {
      ...linearTracker,
      getIssue: (input) =>
        Effect.flatMap(IssueTrackerAccount, (account) => {
          asked = account;
          return linearTracker.getIssue(input);
        }),
    };
    const linear = linearStandIn({
      ...world([linearIssue("DEMO-1", { previousIdentifiers: ["OLD-3"] }), linearIssue("DEMO-2")]),
      get workspace() {
        return workspace;
      },
    });
    const oldLink = "https://linear.app/demo/issue/DEMO-1/some-title";
    return Effect.gen(function* () {
      const issues = yield* IssueService.IssueService;
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* bind(GARDEN);
      expect(yield* lookAndBring).toMatchObject({ moved: false, goBackTo: null });
      // Until it moves, its agents and workflows find these tickets in Linear alone.
      expect((yield* issues.list({ projectId: GARDEN, state: "all" })).entries).toEqual([]);
      expect(
        (yield* asOwner(issues.list({ projectId: GARDEN, state: "all" }))).entries,
      ).toHaveLength(2);
      expect(yield* issues.resolveUrl(oldLink, GARDEN)).toMatchObject({ tracker: LINEAR });
      expect(yield* connections.list).not.toHaveProperty("broughtOver");

      yield* TestClock.setTime(Date.parse("2026-05-01T00:00:00.000Z"));
      expect(yield* act({ _tag: "move" })).toMatchObject({ moved: true, goBackTo: "Linear" });
      expect((yield* connections.list).bindings).toEqual({
        [GARDEN]: { tracker: V3, scope: "DEMO" },
      });
      expect((yield* issues.list({ projectId: GARDEN, state: "all" })).entries).toHaveLength(2);
      expect((yield* connections.list).broughtOver).toEqual([
        {
          workspace: "demo",
          projectId: GARDEN,
          keys: { "DEMO-1": "DEMO-1", "OLD-3": "DEMO-1", "DEMO-2": "DEMO-2" },
        },
      ]);
      for (const url of [oldLink, "https://linear.app/demo/issue/OLD-3"]) {
        expect(yield* issues.resolveUrl(url, GARDEN)).toMatchObject({ tracker: V3, key: "DEMO-1" });
      }

      // A thread's link names the old ticket, not its address.
      const kept = { projectId: GARDEN, tracker: LINEAR, scope: "DEMO", key: "DEMO-1" };
      expect(yield* issues.detail(kept)).toMatchObject({ tracker: V3, title: "Ticket DEMO-1" });

      const link = {
        ...kept,
        host: "linear.app",
        url: oldLink,
        displayKey: "DEMO-1",
        title: "Ticket",
        source: "manual" as const,
        linkedAt: "2026-01-01T00:00:00.000Z",
      };
      expect(yield* issues.followed(link)).toMatchObject({ tracker: V3, key: "DEMO-1" });
      // The same key of a third tracker is another ticket.
      const third = { ...link, tracker: IssueTrackerKind.make("jira"), host: "demo.example" };
      expect(yield* issues.followed(third)).toEqual(third);
      // Of ours, a key from before it changed teams in Linear finds it too.
      const old = { ...kept, tracker: V3, host: BuiltInIssueTracker.HOST, key: "OLD-3" };
      expect(yield* issues.followed(old)).toMatchObject({ scope: "DEMO", key: "DEMO-1" });
      expect(yield* issues.detail(old)).toMatchObject({ key: "DEMO-1" });
      // Also when another project's ticket has that key now; the owner's apps mean that one.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO builtin_issues (prefix, number, title, body, state, actor_kind, actor_name,
          created_at, updated_at, project_id)
        SELECT 'OLD', 3, 'Another', body, state, actor_kind, actor_name, created_at, updated_at,
          ${MEADOW}
        FROM builtin_issues WHERE prefix = 'DEMO' AND number = 1
      `;
      expect(yield* issues.followed(old)).toMatchObject({ key: "DEMO-1" });
      const exact = { ...old, scope: "OLD" };
      expect(yield* issues.followed(exact)).toMatchObject({ key: "DEMO-1" });
      expect(yield* asOwner(issues.followed(exact))).toEqual(exact);
      yield* sql`DELETE FROM builtin_issues WHERE prefix = 'OLD'`;
      expect(yield* Effect.flip(issues.detail({ ...old, key: "OLD-4" }))).toMatchObject({
        reason: "not-found",
      });

      // Another project's agent still reads it in Linear, and the owner is led to it.
      const elsewhere = { ...kept, projectId: MEADOW };
      yield* connections.bindProject({
        projectId: MEADOW,
        binding: { tracker: V3, scope: "SHED" },
      });
      expect(yield* issues.detail(elsewhere)).toMatchObject({ tracker: LINEAR });
      expect(yield* asOwner(issues.detail(elsewhere))).toMatchObject({ tracker: V3 });
      yield* connections.bindProject({ projectId: MEADOW, binding: null });

      // What began before the move finishes with Linear.
      const before = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(
          effect,
          IssueTrackerBindings.BindingsAsOf,
          Effect.succeed("2026-04-30T00:00:00.000Z"),
        );
      expect(yield* before(issues.projectScope(GARDEN))).toMatchObject({ tracker: LINEAR });
      expect(yield* before(issues.resolveUrl(oldLink, GARDEN))).toMatchObject({ tracker: LINEAR });
      expect(yield* before(issues.detail(kept))).toMatchObject({ tracker: LINEAR });
      expect(yield* issues.projectScope(GARDEN)).toMatchObject({ tracker: V3 });

      yield* TestClock.adjust("1 hour");
      expect(yield* act({ _tag: "go-back" })).toMatchObject({ moved: false, goBackTo: null });
      expect((yield* connections.list).bindings).toEqual({
        [GARDEN]: { tracker: LINEAR, scope: "DEMO" },
      });
      expect(yield* issues.resolveUrl(oldLink, GARDEN)).toMatchObject({ tracker: LINEAR });
      expect(yield* Effect.flip(act({ _tag: "go-back" }))).toMatchObject({
        detail: "There is no other tracker to go back to.",
      });

      // The account's key may be another workspace's by then, or the account another one.
      yield* act({ _tag: "move" });
      workspace = "other";
      expect(yield* look).toMatchObject({ step: "looked", moved: true });
      expect(yield* Effect.flip(act({ _tag: "go-back" }))).toMatchObject({
        detail: expect.stringContaining("reaches another workspace than demo now"),
      });
      workspace = "demo";
      yield* connections.connect({ tracker: LINEAR, token: null });
      expect(yield* Effect.flip(act({ _tag: "go-back" }))).toMatchObject({
        detail: expect.stringContaining("The Linear account this project used was disconnected"),
      });
      // A run that began before stays with Linear, where that account has no key any more, also once
      // another is connected in its place.
      yield* connections.connect({ tracker: LINEAR, token: "another key" });
      expect(yield* before(issues.projectScope(GARDEN))).toMatchObject({ tracker: LINEAR });
      yield* before(issues.detail({ ...kept, refresh: true }));
      expect(asked).toBe("disconnected");
      expect((yield* connections.list).bindings).toMatchObject({ [GARDEN]: { tracker: V3 } });
    }).pipe(Effect.provide(freshServer(linear, () => KEY, tracker)));
  });

  it.effect(
    "a backup holds what came over, files too, and a restored ticket is still known",
    () => {
      const issue = linearIssue("DEMO-1", { description: `![The plan](${PLAN})` });
      const linear = linearStandIn(world([issue, linearIssue("DEMO-2")], { "/w/f/plan": png }));
      const server = <A, E, R>(use: Effect.Effect<A, E, R>) =>
        use.pipe(Effect.provide(freshServer(linear)), Effect.scoped);
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ticket-import-backup-" });
        const text = yield* server(
          Effect.gen(function* () {
            yield* lookAndBring;
            yield* comment("DEMO-2", "Changed here.");
            const file = yield* BuiltInIssueBackup.writeDailyBackup;
            const beside = path.join(path.dirname(file!), "ticket-files");
            for (const name of yield* fs.readDirectory(beside)) {
              yield* fs.copyFile(path.join(beside, name), path.join(folder, name));
            }
            return yield* fs.readFileString(file!);
          }),
        );
        yield* server(
          Effect.gen(function* () {
            const backup = yield* BuiltInIssueBackup.parseTicketBackup(text);
            yield* BuiltInIssueBackup.importTickets(backup);
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const texts = BuiltInIssueBackup.ticketTexts(backup.issues);
            expect(yield* copyTicketFiles(texts, folder, attachmentsDir)).toEqual({
              copied: 1,
              missing: [],
            });
            expect((yield* look).preview).toMatchObject({ fresh: 0, unchanged: 1, changedHere: 1 });
            // The same ticket is left as it is, also under a key it got since.
            const moved = backup.issues.map((one) => ({ ...one, number: one.number + 500 }));
            expect(
              yield* BuiltInIssueBackup.importTickets({ ...backup, issues: moved }),
            ).toMatchObject({ imported: [], skipped: ["DEMO-501", "DEMO-502"] });
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    },
  );
});
