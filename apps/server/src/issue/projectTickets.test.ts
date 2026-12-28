import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, NO_PROJECT_ID, type IssueState } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { ProjectTicketsResult } from "@t3tools/contracts/projectTickets";
import type {
  IssueTrackerApi,
  StandaloneIssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  IssueWriterRef,
  type IssueWriter,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { projectServiceLayer } from "../../testkit/ProjectServiceFixture.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import { readProjectTickets } from "./projectTickets.ts";

const V3 = BuiltInIssueTracker.KIND;
const LINEAR = IssueTrackerKind.make("linear");
const ORCHARD = ProjectId.make("orchard");
const MEADOW = ProjectId.make("meadow");
const OWNER: IssueWriter = { kind: "owner", name: "Owner", ref: null };

const shell = (id: ProjectId): OrchestrationProjectShell => ({
  id,
  title: `The ${id}`,
  workspaceRoot: `/w/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
});

const TODO: IssueState = { category: "open", name: "Todo" };
const DOING: IssueState = { category: "open", name: "Doing" };
const SHIPPED: IssueState = { category: "closed", name: "Shipped" };

const linearIssue = (key: string, state: IssueState): TrackerIssueDetail => ({
  key,
  displayKey: key,
  title: `Issue ${key}`,
  url: `https://linear.app/acme/issue/${key}`,
  author: null,
  state,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "owner",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [TODO, DOING, { category: "open", name: "Checking" }, SHIPPED],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

/** Linear's shape, with two pages of open issues and one of closed ones. */
const linear: StandaloneIssueTrackerApi = {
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
  parseIssueUrl: () => null,
  probeCredential: () => Effect.succeed({ account: "owner", scopes: [] }),
  getViewer: () => Effect.succeed("owner"),
  listIssues: ({ state, cursor }) =>
    Effect.succeed(
      state === "closed"
        ? { items: [linearIssue("ENG-3", SHIPPED)], nextCursor: null }
        : cursor === undefined
          ? {
              items: [linearIssue("ENG-1", DOING), linearIssue("ENG-2", TODO)],
              nextCursor: "page-2",
            }
          : { items: [linearIssue("ENG-4", TODO)], nextCursor: null },
    ),
  getIssue: ({ key }) => Effect.succeed(linearIssue(key, DOING)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
};

/** A server's database with two projects, whose bindings each test names. */
const server = Effect.fn("server")(function* (bindings: Record<string, readonly [string, string]>) {
  const sql = yield* SqlClient.SqlClient;
  const layers = Layer.mergeAll(
    IssueTrackerBindings.layer,
    projectServiceLayer([shell(ORCHARD), shell(MEADOW)]),
    Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: () => Effect.succeed(null),
      }),
    ),
  );
  const context = yield* Layer.build(layers);
  const repository = Context.get(context, IssueTrackerBindings.IssueTrackerBindingsRepository);
  const bind = (projectId: string, tracker: string, scope: string) =>
    repository.set({
      projectId: ProjectId.make(projectId),
      binding: { tracker: IssueTrackerKind.make(tracker), scope },
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
  for (const [projectId, [tracker, scope]] of Object.entries(bindings)) {
    yield* bind(projectId, tracker, scope);
  }
  const tracker = yield* BuiltInIssueTracker.make;
  // Prefixes besides the first come with an import, with states of their own.
  for (const prefix of ["OPS", "XYZ"]) {
    yield* sql`
      INSERT INTO builtin_issue_scopes (prefix, next_number, created_at)
      VALUES (${prefix}, 1, '2026-07-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO builtin_issue_states (prefix, name, category, close_reason, position)
      SELECT ${prefix}, name, category, close_reason, position
      FROM builtin_issue_states WHERE prefix = 'GEN'
    `;
  }
  const trackers: ReadonlyArray<IssueTrackerApi> = [tracker, linear];
  const issues = Context.get(
    yield* Layer.build(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers(trackers),
          ),
        ),
        Layer.provide(Layer.succeedContext(context)),
      ),
    ),
    IssueService.IssueService,
  );
  /** As the owner's apps call: they reach every project's tickets. */
  const asApp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(IssueService.EveryProjectsTickets, true),
      Effect.provideService(IssueWriterRef, OWNER),
    );
  return {
    sql,
    tracker,
    issues,
    bind,
    asApp,
    board: (
      projectId: ProjectId,
      more: { query?: string; labels?: string[]; cursor?: string } = {},
    ) => asApp(readProjectTickets(issues, { projectId, ...more })),
    file: (projectId: ProjectId, title: string, scope = "GEN", body = "") =>
      asApp(
        issues.create({ projectId, tracker: V3, scope, title, body, labels: [], assignees: [] }),
      ),
    forget: (projectId: ProjectId) =>
      sql`UPDATE projection_projects SET deleted_at = 'then' WHERE project_id = ${projectId}`,
  };
});

const refOf = (projectId: ProjectId, key: string) => ({
  projectId,
  tracker: V3,
  scope: key.split("-")[0]!,
  key,
});

const counts = (board: ProjectTicketsResult) =>
  Object.fromEntries(
    board.groups
      .filter((group) => group.count !== 0)
      .map(({ state, count }) => [state.name, count]),
  );
const keys = (board: ProjectTicketsResult) =>
  board.groups.flatMap((group) => group.tickets.map((ticket) => ticket.key));

const test = <A, E>(name: string, body: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
  it.effect(name, () => body.pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)));

describe("a project's tickets", () => {
  test(
    "two projects on one prefix keep their tickets apart",
    Effect.gen(function* () {
      const { file, board, issues, asApp } = yield* server({
        orchard: [V3, "GEN"],
        meadow: [V3, "GEN"],
      });
      const apple = yield* file(ORCHARD, "Pick apples");
      const clover = yield* file(MEADOW, "Sow clover");
      expect([apple.key, clover.key]).toEqual(["GEN-1000", "GEN-1001"]);

      expect(keys(yield* board(ORCHARD))).toEqual([apple.key]);
      expect(keys(yield* board(MEADOW))).toEqual([clover.key]);

      // The loop, a dispatcher and agents: the project they name, and nothing of another's.
      const listed = yield* issues.list({ projectId: ORCHARD, state: "all" });
      expect(listed.entries.map((entry) => entry.key)).toEqual([apple.key]);
      const strangers = refOf(ORCHARD, clover.key);
      const summaries = yield* issues.summaries({
        projectId: ORCHARD,
        tracker: V3,
        scope: "GEN",
        keys: [apple.key, clover.key],
      });
      expect(summaries.map((summary) => summary.key)).toEqual([apple.key]);
      for (const refused of [
        issues.detail(strangers),
        issues.comments({ ...strangers, cursor: "1" }),
        issues.comment({ ...strangers, body: "Hello" }),
        issues.update({ ...strangers, title: "Mine now" }),
        issues.setState({ ...strangers, state: "Done" }),
      ]) {
        expect(yield* Effect.flip(Effect.asVoid(refused))).toMatchObject({
          reason: "not-found",
        });
      }
      expect((yield* issues.detail(refOf(MEADOW, clover.key))).title).toBe("Sow clover");
      // Nobody but the owner's apps lists every project's.
      expect((yield* issues.list({ state: "all" })).entries).toEqual([]);
      const every = yield* asApp(issues.list({ state: "all" }));
      expect(every.entries.map((entry) => [entry.key, entry.projectTitle]).toSorted()).toEqual([
        [apple.key, "The orchard"],
        [clover.key, "The meadow"],
      ]);
      expect(every.scopes?.map((scope) => scope.projectId).toSorted()).toEqual([MEADOW, ORCHARD]);
      const others = yield* asApp(issues.list({ state: "all", excludeProjectIds: [ORCHARD] }));
      expect(others.entries.map((entry) => entry.key)).toEqual([clover.key]);
    }),
  );

  test(
    "a moved ticket keeps its key, and shows only in its new project whatever that one tracks",
    Effect.gen(function* () {
      const { file, board, issues, asApp } = yield* server({
        orchard: [V3, "GEN"],
        meadow: [LINEAR, "ENG"],
      });
      const { key, url } = yield* file(ORCHARD, "Mow");
      const move = { ...refOf(ORCHARD, key), moveTo: MEADOW };
      // Moving takes a ticket out of the mover's sight, so agents do not.
      expect(yield* Effect.flip(issues.update(move))).toMatchObject({
        _tag: "IssueOperationError",
      });
      yield* asApp(issues.update(move));

      expect(keys(yield* board(ORCHARD))).toEqual([]);
      const meadow = yield* board(MEADOW);
      expect(meadow.trackers.map((tracker) => tracker.host)).toEqual(["linear.app", "v3studio"]);
      const own = yield* asApp(readProjectTickets(issues, { projectId: MEADOW, host: "v3studio" }));
      expect(keys(own)).toEqual([key]);
      // An agent in the new project finds it by key; a link made before the move still opens.
      const scope = yield* issues.projectScope(MEADOW, { key });
      expect((yield* issues.detail({ ...scope, key })).title).toBe("Mow");
      const opened = yield* asApp(issues.detail(refOf(ORCHARD, key)));
      expect(opened).toMatchObject({ projectId: MEADOW, projectTitle: "The meadow" });
      expect(yield* issues.resolveUrl(url, ORCHARD)).toMatchObject({ projectId: MEADOW });
    }),
  );

  test(
    "a deleted project's tickets, and those nobody can place, show under No project",
    Effect.gen(function* () {
      const { file, board, issues, asApp, forget, sql } = yield* server({
        orchard: [V3, "GEN"],
        meadow: [V3, "OPS"],
      });
      const orphan = yield* file(ORCHARD, "Prune");
      const stray = yield* file(MEADOW, "Drain", "OPS");
      yield* sql`UPDATE builtin_issues SET project_id = NULL WHERE prefix = 'OPS'`;
      expect((yield* board(ORCHARD)).withoutProject).toBe(1);
      yield* forget(ORCHARD);

      const none = yield* board(NO_PROJECT_ID);
      expect(none).toMatchObject({ projectTitle: "No project", withoutProject: 2, scopes: [] });
      expect(keys(none).toSorted()).toEqual([orphan.key, stray.key]);
      const every = yield* asApp(issues.list({ state: "all" }));
      expect(every.entries.map((entry) => entry.projectTitle)).toEqual([
        "No project",
        "No project",
      ]);
      // It opens, and can be given a project; only the owner's apps reach it.
      expect((yield* asApp(issues.detail(refOf(NO_PROJECT_ID, stray.key)))).title).toBe("Drain");
      yield* Effect.flip(issues.detail(refOf(NO_PROJECT_ID, stray.key)));
      yield* Effect.flip(issues.resolveUrl(stray.url));
      yield* Effect.flip(readProjectTickets(issues, { projectId: NO_PROJECT_ID }));
      yield* Effect.flip(file(NO_PROJECT_ID, "Nobody's"));
      yield* asApp(issues.update({ ...refOf(NO_PROJECT_ID, stray.key), moveTo: MEADOW }));
      expect(keys(yield* board(MEADOW))).toEqual([stray.key]);
    }),
  );

  test(
    "counts every state, folds the closed ones, and pages a long one without a gap",
    Effect.gen(function* () {
      const { file, board, sql, bind } = yield* server({ orchard: [V3, "GEN"] });
      // Another project's prefix has a state of its own, which stays out of this one's.
      yield* sql`
        INSERT INTO builtin_issue_states (prefix, name, category, close_reason, position)
        VALUES ('XYZ', 'Triage', 'open', NULL, 0)
      `;
      expect((yield* board(ORCHARD)).groups).toHaveLength(6);
      yield* file(ORCHARD, "The first");
      yield* bind("meadow", V3, "GEN");
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        INSERT INTO builtin_issues (prefix, number, project_id, title, body, state, actor_kind,
          actor_name, actor_ref, created_at, updated_at, closed_at)
        SELECT 'GEN', 2000 + i, CASE WHEN i <= 1000 THEN 'orchard' ELSE 'meadow' END, 'Row ' || i,
          '', CASE i % 3 WHEN 0 THEN 'Todo' WHEN 1 THEN 'In Review' ELSE 'Done' END, 'owner',
          'Owner', NULL, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', NULL
        FROM n
      `;
      const first = yield* board(ORCHARD);
      expect(counts(first)).toEqual({ Backlog: 1, Todo: 333, "In Review": 334, Done: 333 });
      expect(first.groups.map((group) => group.state.name)).toEqual([
        "Backlog",
        "Todo",
        "In Progress",
        "In Review",
        "Done",
        "Canceled",
      ]);
      const done = first.groups.find((group) => group.state.name === "Done")!;
      expect(done.tickets).toEqual([]);

      for (const state of ["Todo", "Done"]) {
        const group = first.groups.find((candidate) => candidate.state.name === state)!;
        const seen = group.tickets.map((ticket) => ticket.key);
        let cursor = group.cursor;
        while (cursor !== null) {
          const [page, ...others] = (yield* board(ORCHARD, { cursor })).groups;
          expect(others).toEqual([]);
          seen.push(...page!.tickets.map((ticket) => ticket.key));
          cursor = page!.cursor;
        }
        expect(new Set(seen).size).toBe(333);
        expect(seen).toHaveLength(333);
      }
      const found = yield* board(ORCHARD, { query: "row 99" });
      expect(counts(found)).toEqual({ Todo: 5, "In Review": 3, Done: 3 });
      expect(yield* Effect.flip(board(ORCHARD, { cursor: "nonsense" }))).toMatchObject({
        _tag: "IssueOperationError",
      });
    }),
  );

  test(
    "a ticket shows its newest run and pull request, and one with no run what its text names",
    Effect.gen(function* () {
      const { file, board, issues, asApp, sql } = yield* server({ orchard: [V3, "GEN"] });
      const built = yield* file(ORCHARD, "Build it");
      const told = yield* file(ORCHARD, "Told", "GEN", "See https://github.com/acme/web/pull/3.");
      yield* asApp(
        issues.comment({
          ...refOf(ORCHARD, told.key),
          body: "Now https://github.com/acme/web/pull/4.",
        }),
      );
      const bare = yield* file(ORCHARD, "Bare");
      const subject = JSON.stringify([V3, "v3studio", "gen", built.key]);
      const run = (id: string, day: number, more: { parent?: string; status?: string } = {}) => sql`
        INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key, title,
          status, started_at, updated_at, parent_run_id, subject_kind, subject_key)
        VALUES (${id}, 'loop', 1, 'tag', ${id}, ${`Run ${id}`}, ${more.status ?? "running"},
          ${`2026-07-0${day}T00:00:00.000Z`}, 'x', ${more.parent ?? null}, 'issue', ${subject})
      `;
      yield* run("old", 1);
      yield* run("new", 2);
      yield* run("child", 3, { parent: "new" });
      yield* run("skipped", 4, { status: "skipped" });
      const opens = (id: string, number: number) => sql`
        INSERT INTO workflow_run_references
          (run_id, kind, key, address_json, title, url, state, steps_json, origin, noted_at)
        VALUES (${id}, 'pullRequest', 'pr', ${JSON.stringify({
          projectId: ORCHARD,
          host: "github.com",
          repository: "acme/web",
          number,
        })}, '', ${`https://github.com/acme/web/pull/${number}`}, 'open', '[]', 'step', 'x')
      `;
      const shown = board(ORCHARD).pipe(
        Effect.map(
          ({ groups }) =>
            new Map(
              groups
                .flatMap((group) => group.tickets)
                .map((ticket) => [ticket.key, [ticket.run?.runId, ticket.pullRequest?.number]]),
            ),
        ),
      );
      // The newer run has opened none yet.
      yield* opens("old", 8);
      expect((yield* shown).get(built.key)).toEqual(["new", 8]);
      yield* opens("new", 9);
      const work = yield* shown;
      expect(work.get(built.key)).toEqual(["new", 9]);
      const needsYou = board(ORCHARD).pipe(
        Effect.map((read) =>
          read.groups.flatMap((group) => group.tickets).filter((ticket) => ticket.run?.needsYou),
        ),
      );
      expect(yield* needsYou).toEqual([]);
      yield* sql`
        INSERT INTO workflow_waits (run_id, name, workflow, token, schema_json, request_json, opened_at)
        VALUES ('child', 'ask', 'loop', 't', '{}', '{}', 'x')
      `;
      expect((yield* needsYou).map((ticket) => ticket.key)).toEqual([built.key]);
      expect(work.get(told.key)).toEqual([undefined, 4]);
      expect(work.get(bare.key)).toEqual([undefined, undefined]);

      // A run from before the ticket came over names it in Linear, by the key it had then.
      yield* sql`
        INSERT INTO builtin_issue_sources
          (prefix, number, source_id, workspace, keys_json, content, unread_json)
        VALUES ('GEN', ${Number(bare.key.split("-")[1])}, 'id', 'demo', ${JSON.stringify([bare.key, "OLD-3"])}, '', '[]')
      `;
      // One of a project that used another workspace is about that one's ticket.
      yield* sql`INSERT INTO builtin_issue_workspaces VALUES ('elsewhere', 'other')`;
      for (const [id, day, projectId] of [
        ["before", 1, ORCHARD],
        ["elsewhere", 3, "elsewhere"],
      ] as const) {
        yield* run(id, day);
        yield* sql`
          UPDATE workflow_runs SET
            subject_key = ${JSON.stringify(["linear", "linear.app", "old", "OLD-3"])},
            subject_json = ${JSON.stringify({ address: { projectId } })}
          WHERE run_id = ${id}
        `;
      }
      yield* opens("before", 7);
      expect((yield* shown).get(bare.key)).toEqual(["before", 7]);
      expect((yield* shown).get(built.key)).toEqual(["new", 9]);
    }),
  );

  test(
    "a project on Linear shows Linear's own states, and reads on",
    Effect.gen(function* () {
      const { board } = yield* server({ orchard: [LINEAR, "ENG"] });
      const first = yield* board(ORCHARD);
      expect(
        first.groups.map((group) => [
          group.state.name,
          group.count,
          group.tickets.map((ticket) => ticket.key),
        ]),
      ).toEqual([
        ["Todo", null, ["ENG-2"]],
        ["Doing", null, ["ENG-1"]],
        ["Checking", null, []],
        ["Shipped", null, ["ENG-3"]],
      ]);
      expect(first.groups.at(-1)!.cursor).toBeNull();
      const more = yield* board(ORCHARD, { cursor: first.groups[0]!.cursor! });
      expect(more.groups).toMatchObject([
        { state: TODO, tickets: [{ key: "ENG-4" }], cursor: null },
      ]);
    }),
  );

  test(
    "a project with no tracker says so, and an unknown one is refused",
    Effect.gen(function* () {
      const { board } = yield* server({});
      expect(yield* board(ORCHARD)).toMatchObject({ trackers: [], host: null, groups: [] });
      expect(yield* Effect.flip(board(ProjectId.make("nowhere")))).toMatchObject({
        reason: "not-found",
      });
    }),
  );
});

describe("tickets kept before projects were", () => {
  test(
    "get the one project their prefix is bound to, once",
    Effect.gen(function* () {
      const { file, sql, bind, forget, board } = yield* server({ orchard: [V3, "GEN"] });
      const known = yield* file(ORCHARD, "Known");
      yield* bind("meadow", V3, "OPS");
      const shared = yield* file(MEADOW, "Shared", "OPS");
      yield* bind("meadow", V3, "XYZ");
      const unknown = yield* file(MEADOW, "Unknown", "XYZ");
      yield* bind("meadow", V3, "OPS");
      // As the table stood before: no project column at all.
      yield* sql`DROP INDEX builtin_issues_project`;
      yield* sql`ALTER TABLE builtin_issues DROP COLUMN project_id`;
      yield* sql`UPDATE issue_tracker_bindings SET additional_scopes = '["ops"]' WHERE project_id = 'orchard'`;
      yield* BuiltInIssueTracker.setup;
      expect(keys(yield* board(ORCHARD))).toEqual([known.key]);
      expect(keys(yield* board(NO_PROJECT_ID)).toSorted()).toEqual([shared.key, unknown.key]);

      // A later start leaves a ticket nobody could place alone, though its prefix is now clear.
      yield* forget(MEADOW);
      yield* BuiltInIssueTracker.setup;
      expect(keys(yield* board(ORCHARD))).toEqual([known.key]);
    }),
  );
});
