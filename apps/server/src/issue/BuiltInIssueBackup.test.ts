import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueWriterRef,
  type IssueWriter,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerConfig from "../config.ts";
import * as BuiltInIssueBackup from "./BuiltInIssueBackup.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";

const at = { cwd: "/work/project", host: "v3studio", scope: "GEN" } as const;
const owner: IssueWriter = { kind: "owner", name: "Owner's laptop", ref: "session-1" };
const agent: IssueWriter = { kind: "agent", name: 'An agent in "Fix it"', ref: "thread-1" };
const loop: IssueWriter = { kind: "loop", name: "Workflow run run-1", ref: "run-1" };

const as =
  (writer: IssueWriter) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, IssueWriterRef, writer);

/** A fresh server database in its own folder; each `open` is one run of that server. */
const server = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ticket-backup-" });
  const filename = path.join(directory, "state.sqlite");
  return <A, E>(
    use: (tracker: StandaloneIssueTrackerApi) => Effect.Effect<A, E, SqlClient.SqlClient>,
  ) =>
    Effect.flatMap(BuiltInIssueTracker.make, use).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename })),
      Effect.scoped,
    );
});

const withFiles = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const create = (tracker: StandaloneIssueTrackerApi, title: string, labels: string[] = []) =>
  tracker.create!({ ...at, title, body: `About ${title}.`, labels, assignees: [] });

/** Two tickets with labels, comments by two writers, a state change and a rename. */
const fillIn = (tracker: StandaloneIssueTrackerApi) =>
  Effect.gen(function* () {
    const first = yield* as(owner)(create(tracker, "First", ["loop"]));
    const second = yield* as(agent)(create(tracker, "Second"));
    yield* as(loop)(tracker.comment!({ ...at, key: second.key, body: "Opened a PR." }));
    yield* as(owner)(tracker.comment!({ ...at, key: second.key, body: "Thanks." }));
    yield* as(loop)(tracker.setState!({ ...at, key: first.key, state: "Done" }));
    yield* as(owner)(tracker.update!({ ...at, key: second.key, title: "Second, renamed" }));
  });

const snapshot = (backup: BuiltInIssueBackup.TicketBackup) => ({
  scopes: backup.scopes,
  issues: backup.issues,
});

describe("BuiltInIssueBackup", () => {
  it.effect(
    "restores every ticket into an empty server, and gives out none of its keys again",
    () =>
      withFiles(
        Effect.gen(function* () {
          const before = yield* server;
          const exported = yield* before((tracker) =>
            fillIn(tracker).pipe(Effect.andThen(BuiltInIssueBackup.exportTickets)),
          );
          assert.deepStrictEqual(
            exported.issues.map((issue) => `${issue.prefix}-${issue.number}`),
            ["GEN-1000", "GEN-1001"],
          );
          assert.strictEqual(exported.scopes[0]?.nextNumber, 1002);
          // The file as written and read back, as `tickets import` reads it.
          const file = yield* BuiltInIssueBackup.formatTicketBackup(exported);
          const backup = yield* BuiltInIssueBackup.parseTicketBackup(file);

          const after = yield* server;
          const restored = yield* after((tracker) =>
            Effect.gen(function* () {
              const result = yield* BuiltInIssueBackup.importTickets(backup);
              const again = yield* BuiltInIssueBackup.exportTickets;
              const second = yield* tracker.getIssue({ ...at, key: "GEN-1001" });
              const next = yield* as(owner)(create(tracker, "Third"));
              return { result, again, second, next };
            }),
          );
          assert.deepStrictEqual(restored.result, {
            imported: ["GEN-1000", "GEN-1001"],
            skipped: [],
          });
          assert.deepStrictEqual(snapshot(restored.again).issues, snapshot(exported).issues);
          assert.deepStrictEqual(restored.again.scopes, [
            { ...exported.scopes[0]!, nextNumber: 1002 },
          ]);
          assert.strictEqual(restored.second.title, "Second, renamed");
          assert.deepStrictEqual(
            restored.second.comments.map((comment) => [comment.author?.name, comment.body]),
            [
              ["Workflow run run-1", "Opened a PR."],
              ["Owner's laptop", "Thanks."],
            ],
          );
          assert.strictEqual(restored.next.key, "GEN-1002");
        }),
      ),
  );

  it.effect("keeps each ticket's project, and places those an older file names none for", () =>
    withFiles(
      Effect.gen(function* () {
        const before = yield* server;
        const exported = yield* before((tracker) =>
          Effect.gen(function* () {
            yield* as(owner)(create(tracker, "Unplaced"));
            yield* as(owner)(
              tracker.create!({
                ...at,
                title: "Placed",
                body: "",
                labels: [],
                assignees: [],
                projectId: ProjectId.make("meadow"),
              }),
            );
            return yield* BuiltInIssueBackup.exportTickets;
          }),
        );
        const file = yield* BuiltInIssueBackup.formatTicketBackup(exported);
        const { issues, ...rest } = yield* BuiltInIssueBackup.parseTicketBackup(file);
        const [{ projectId: _, ...older }, placed] = [issues[0]!, issues[1]!];
        const backup = { ...rest, issues: [older, placed] };
        const after = yield* server;
        const projects = yield* after(() =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE projection_projects (project_id TEXT, deleted_at TEXT)`;
            yield* sql`INSERT INTO projection_projects VALUES ('orchard', NULL), ('meadow', NULL)`;
            yield* sql`
              CREATE TABLE issue_tracker_bindings
                (project_id TEXT, tracker TEXT, scope TEXT, additional_scopes TEXT)
            `;
            yield* sql`INSERT INTO issue_tracker_bindings VALUES ('orchard', 'v3studio', 'gen', '[]')`;
            yield* BuiltInIssueBackup.importTickets(backup);
            return (yield* BuiltInIssueBackup.exportTickets).issues.map((issue) => [
              issue.title,
              issue.projectId,
            ]);
          }),
        );
        assert.deepStrictEqual(projects, [
          ["Unplaced", ProjectId.make("orchard")],
          ["Placed", ProjectId.make("meadow")],
        ]);
      }),
    ),
  );

  it.effect("leaves a ticket whose key is in use as it is, and never lowers a counter", () =>
    withFiles(
      Effect.gen(function* () {
        const before = yield* server;
        const backup = yield* before((tracker) =>
          fillIn(tracker).pipe(Effect.andThen(BuiltInIssueBackup.exportTickets)),
        );

        const busy = yield* server;
        const result = yield* busy((tracker) =>
          Effect.gen(function* () {
            for (const title of ["Here 1", "Here 2", "Here 3"])
              yield* as(owner)(create(tracker, title));
            const imported = yield* BuiltInIssueBackup.importTickets(backup);
            const kept = yield* tracker.getIssue({ ...at, key: "GEN-1001" });
            const next = yield* as(owner)(create(tracker, "Next"));
            // A hand-made file whose counter is behind its own highest key.
            const behind = yield* BuiltInIssueBackup.importTickets({
              ...backup,
              scopes: [{ ...backup.scopes[0]!, nextNumber: 1 }],
              issues: [{ ...backup.issues[0]!, number: 1500 }],
            });
            const afterBehind = yield* as(owner)(create(tracker, "After"));
            return { imported, kept, next, behind, afterBehind };
          }),
        );
        assert.deepStrictEqual(result.imported, {
          imported: [],
          skipped: ["GEN-1000", "GEN-1001"],
        });
        assert.strictEqual(result.kept.title, "Here 2");
        assert.deepStrictEqual(result.kept.comments, []);
        assert.strictEqual(result.next.key, "GEN-1003");
        assert.deepStrictEqual(result.behind, { imported: ["GEN-1500"], skipped: [] });
        assert.strictEqual(result.afterBehind.key, "GEN-1501");
      }),
    ),
  );

  it.effect("refuses a file that isn't a backup, or names a state its prefix lacks", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* server;
        const outcome = yield* open((tracker) =>
          Effect.gen(function* () {
            yield* fillIn(tracker);
            const backup = yield* BuiltInIssueBackup.exportTickets;
            const notBackup = yield* Effect.flip(
              BuiltInIssueBackup.parseTicketBackup(JSON.stringify({ issues: [] })),
            );
            const badState = yield* Effect.flip(
              BuiltInIssueBackup.importTickets({
                ...backup,
                issues: [{ ...backup.issues[0]!, number: 2000, state: "Shipped" }],
              }),
            );
            const listed = yield* tracker.listIssues({
              ...at,
              projects: { notIn: [] },
              involvement: "all",
              state: "all",
              limit: 10,
              sort: "created",
            });
            return { notBackup, badState, keys: listed.items.map((issue) => issue.key) };
          }),
        );
        assert.match(outcome.notBackup.message, /^This is not a V3 Studio ticket backup/);
        assert.strictEqual(
          outcome.badState.message,
          'GEN-2000 is in state "Shipped", which prefix GEN doesn\'t list.',
        );
        assert.deepStrictEqual(outcome.keys.toSorted(), ["GEN-1000", "GEN-1001"]);
      }),
    ),
  );

  it.effect("writes one file a day beside the database and keeps the newest 30", () =>
    withFiles(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ticket-daily-" });
        const run = <A, E>(
          effect: Effect.Effect<
            A,
            E,
            SqlClient.SqlClient | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
          >,
        ) =>
          Effect.gen(function* () {
            const { dbPath } = yield* ServerConfig.ServerConfig;
            return yield* effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(home, home).pipe(Layer.provide(NodeServices.layer)),
            ),
          );

        const directory = yield* run(BuiltInIssueBackup.backupDirectory);
        const { dbPath } = yield* run(ServerConfig.ServerConfig);
        assert.strictEqual(directory, path.join(path.dirname(dbPath), "backups", "tickets"));
        yield* fileSystem.makeDirectory(directory, { recursive: true });
        const old = Array.from(
          { length: 31 },
          (_, index) => `tickets-2020-01-${String(index + 1).padStart(2, "0")}.json`,
        );
        for (const name of [...old, "notes.txt"]) {
          yield* fileSystem.writeFileString(path.join(directory, name), "{}");
        }

        yield* TestClock.setTime(Date.parse("2026-12-24T23:30:00Z"));
        const written = yield* run(BuiltInIssueBackup.writeDailyBackup);
        const again = yield* run(BuiltInIssueBackup.writeDailyBackup);
        assert.isNotNull(written);
        assert.isNull(again);
        const backup = yield* BuiltInIssueBackup.parseTicketBackup(
          yield* fileSystem.readFileString(written!),
        );
        assert.deepStrictEqual(
          backup.scopes.map((scope) => scope.prefix),
          ["GEN"],
        );
        const left = (yield* fileSystem.readDirectory(directory)).toSorted();
        assert.strictEqual(left.length, 31);
        assert.deepStrictEqual(left.slice(0, 2), ["notes.txt", "tickets-2020-01-03.json"]);
        assert.strictEqual(left.at(-1), "tickets-2026-12-24.json");
        assert.strictEqual(written, path.join(directory, "tickets-2026-12-24.json"));
      }),
    ),
  );
});
