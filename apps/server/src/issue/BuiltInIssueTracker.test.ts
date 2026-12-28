import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import {
  IssueWriterRef,
  type IssueWriter,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";

const at = { cwd: "/work/project", host: "v3studio", scope: "GEN" } as const;
const owner: IssueWriter = { kind: "owner", name: "Owner's laptop", ref: "session-1" };
const agent: IssueWriter = { kind: "agent", name: 'An agent in "Fix it"', ref: "thread-1" };
const loop: IssueWriter = { kind: "loop", name: "Workflow run run-1", ref: "run-1" };

const as =
  (writer: IssueWriter) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, IssueWriterRef, writer);

/** A file the tracker keeps, opened afresh by each `open`, as a server restart would. */
const database = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-builtin-issues-" });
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
  tracker.create!({ ...at, title, body: "", labels, assignees: [] });

describe("BuiltInIssueTracker", () => {
  it.effect("numbers GEN keys from 1000 and keeps them, and the counter, across a restart", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const first = yield* open((tracker) =>
          Effect.gen(function* () {
            const a = yield* as(owner)(create(tracker, "First"));
            const b = yield* as(owner)(create(tracker, "Second"));
            yield* as(agent)(tracker.comment!({ ...at, key: b.key, body: "Looking at it." }));
            return [a.key, b.key];
          }),
        );
        assert.deepStrictEqual(first, ["GEN-1000", "GEN-1001"]);

        const after = yield* open((tracker) =>
          Effect.gen(function* () {
            const detail = yield* tracker.getIssue({ ...at, key: "GEN-1001" });
            const next = yield* as(owner)(create(tracker, "Third"));
            return { detail, next };
          }),
        );
        assert.strictEqual(after.detail.title, "Second");
        assert.deepStrictEqual(
          after.detail.comments.map((comment) => comment.body),
          ["Looking at it."],
        );
        assert.strictEqual(after.next.key, "GEN-1002");
        assert.strictEqual(after.next.url, "v3studio://tickets/GEN-1002");
      }),
    ),
  );

  it.effect("gives two writers at once different keys and keeps both writes", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const result = yield* open((tracker) =>
          Effect.gen(function* () {
            const created = yield* Effect.all(
              Array.from({ length: 20 }, (_, index) =>
                as(index % 2 === 0 ? owner : agent)(create(tracker, `Ticket ${index}`)),
              ),
              { concurrency: "unbounded" },
            );
            const key = created[0]!.key;
            yield* Effect.all(
              [
                as(owner)(tracker.comment!({ ...at, key, body: "From the app." })),
                as(loop)(tracker.setState!({ ...at, key, state: "In Progress" })),
                as(agent)(tracker.comment!({ ...at, key, body: "From an agent." })),
                as(owner)(tracker.update!({ ...at, key, labels: ["loop"] })),
              ],
              { concurrency: "unbounded" },
            );
            return {
              keys: created.map((issue) => issue.key),
              detail: yield* tracker.getIssue({ ...at, key }),
            };
          }),
        );
        assert.deepStrictEqual(
          result.keys.toSorted(),
          Array.from({ length: 20 }, (_, index) => `GEN-${1000 + index}`).toSorted(),
        );
        assert.strictEqual(result.detail.state.name, "In Progress");
        assert.deepStrictEqual(result.detail.comments.map((comment) => comment.body).toSorted(), [
          "From an agent.",
          "From the app.",
        ]);
        assert.deepStrictEqual(
          result.detail.labels.map((label) => label.name),
          ["loop"],
        );
      }),
    ),
  );

  it.effect("never gives out a key again, even past a ticket set by hand or one canceled", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const keys = yield* open((tracker) =>
          Effect.gen(function* () {
            const first = yield* as(owner)(create(tracker, "Will be canceled"));
            yield* as(owner)(tracker.setState!({ ...at, key: first.key, state: "Canceled" }));
            const second = yield* as(owner)(create(tracker, "Next"));
            return [first.key, second.key];
          }),
        );
        // A ticket written straight to the table, as an import or a restore would, is skipped over.
        const sqlite = yield* open(() =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
            INSERT INTO builtin_issues (prefix, number, title, body, state, actor_kind,
              actor_name, actor_ref, created_at, updated_at, closed_at)
            VALUES ('GEN', 1005, 'Imported', '', 'Todo', 'server', 'Import', NULL,
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL)
          `;
          }),
        );
        assert.strictEqual(sqlite, undefined);
        const later = yield* open((tracker) =>
          Effect.gen(function* () {
            const third = yield* as(owner)(create(tracker, "After the import"));
            const fourth = yield* as(owner)(create(tracker, "And another"));
            return [third.key, fourth.key];
          }),
        );
        assert.deepStrictEqual(keys, ["GEN-1000", "GEN-1001"]);
        assert.deepStrictEqual(later, ["GEN-1006", "GEN-1007"]);
      }),
    ),
  );

  it.effect("opens on the newest comments and pages back to the oldest", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const { detail, older, past } = yield* open((tracker) =>
          Effect.gen(function* () {
            const { key } = yield* as(owner)(create(tracker, "Busy"));
            for (let index = 1; index <= 103; index += 1) {
              yield* as(loop)(tracker.comment!({ ...at, key, body: `Comment ${index}` }));
            }
            const detail = yield* tracker.getIssue({ ...at, key });
            const older = yield* tracker.getComments({
              ...at,
              key,
              cursor: detail.commentsCursor!,
            });
            const past = yield* tracker.getComments({ ...at, key, cursor: "1" });
            return { detail, older, past };
          }),
        );
        assert.strictEqual(detail.comments.length, 100);
        assert.strictEqual(detail.comments[0]?.body, "Comment 4");
        assert.strictEqual(detail.comments.at(-1)?.body, "Comment 103");
        assert.deepStrictEqual(
          older.comments.map((comment) => comment.body),
          ["Comment 1", "Comment 2", "Comment 3"],
        );
        assert.strictEqual(older.nextCursor, null);
        assert.deepStrictEqual(past, { comments: [], nextCursor: null });
      }),
    ),
  );

  it.effect("names who made each change in the history and on comments", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const detail = yield* open((tracker) =>
          Effect.gen(function* () {
            const { key } = yield* as(owner)(create(tracker, "Named"));
            yield* as(agent)(tracker.update!({ ...at, key, title: "Renamed", labels: ["bug"] }));
            yield* as(loop)(tracker.setState!({ ...at, key, state: "Done" }));
            yield* as(loop)(
              tracker.comment!({
                ...at,
                key,
                body: "The loop opened https://github.com/acme/app/pull/12 for this.",
              }),
            );
            // Any git host's change request counts, and a sentence's full stop is not part of it.
            yield* as(owner)(
              tracker.comment!({
                ...at,
                key,
                body: "Also https://gitlab.com/acme/app/-/merge_requests/7. And https://github.com/acme/app/pull/12 again.",
              }),
            );
            return yield* tracker.getIssue({ ...at, key });
          }),
        );
        assert.deepStrictEqual(detail.author, {
          login: "owner",
          name: "Owner's laptop",
          avatarUrl: null,
        });
        assert.deepStrictEqual(
          detail.events.map((event) => [event.kind, event.detail, event.actor?.login]),
          [
            ["renamed", "Renamed", "agent"],
            ["labeled", "bug", "agent"],
            ["state-changed", "Done", "loop"],
          ],
        );
        assert.strictEqual(detail.comments[0]?.author?.name, "Workflow run run-1");
        assert.strictEqual(detail.state.category, "closed");
        assert.notStrictEqual(detail.closedAt, null);
        assert.deepStrictEqual(
          detail.linkedPullRequests.map((pullRequest) => [
            pullRequest.repository,
            pullRequest.number,
          ]),
          [
            ["acme/app", 12],
            ["acme/app", 7],
          ],
        );
        assert.deepStrictEqual(
          detail.states.map((state) => state.name),
          ["Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"],
        );
      }),
    ),
  );

  it.effect("lists by state, label and words, and refuses a state it lacks", () =>
    withFiles(
      Effect.gen(function* () {
        const open = yield* database;
        const result = yield* open((tracker) =>
          Effect.gen(function* () {
            const loopTicket = yield* as(owner)(create(tracker, "Loop ticket", ["loop"]));
            const other = yield* as(owner)(create(tracker, "Something else"));
            yield* as(owner)(tracker.setState!({ ...at, key: other.key, state: "Done" }));
            const list = (input: Partial<Parameters<typeof tracker.listIssues>[0]>) =>
              tracker
                .listIssues({
                  ...at,
                  projects: { notIn: [] },
                  involvement: "all",
                  state: "open",
                  limit: 50,
                  sort: "created",
                  ...input,
                } as Parameters<typeof tracker.listIssues>[0])
                .pipe(Effect.map((page) => page.items.map((item) => item.key)));
            const refused = yield* Effect.flip(
              as(owner)(tracker.setState!({ ...at, key: loopTicket.key, state: "Shipped" })),
            );
            return {
              open: yield* list({}),
              closed: yield* list({ state: "closed" }),
              all: yield* list({ state: "all" }),
              labelled: yield* list({ state: "all", labels: ["loop"] }),
              byWord: yield* list({ state: "all", query: "else" }),
              byKey: yield* list({ state: "all", query: loopTicket.key }),
              byOtherPrefix: yield* list({ state: "all", query: "OPS-1000" }),
              refused: refused.detail,
            };
          }),
        );
        assert.deepStrictEqual(result.open, ["GEN-1000"]);
        assert.deepStrictEqual(result.closed, ["GEN-1001"]);
        assert.deepStrictEqual(result.all, ["GEN-1001", "GEN-1000"]);
        assert.deepStrictEqual(result.labelled, ["GEN-1000"]);
        assert.deepStrictEqual(result.byWord, ["GEN-1001"]);
        assert.deepStrictEqual(result.byKey, ["GEN-1000"]);
        assert.deepStrictEqual(result.byOtherPrefix, []);
        assert.include(result.refused, "Shipped");
      }),
    ),
  );

  it("reads only its own addresses", () => {
    assert.deepStrictEqual(
      BuiltInIssueTracker.parseBuiltInIssueUrl(new URL("v3studio://tickets/GEN-1000")),
      { host: "v3studio", workspace: "v3studio", scope: "GEN", key: "GEN-1000" },
    );
    assert.strictEqual(
      BuiltInIssueTracker.parseBuiltInIssueUrl(new URL("https://linear.app/x/issue/GEN-1")),
      null,
    );
    // A malformed escape is no address, not a crash.
    assert.strictEqual(
      BuiltInIssueTracker.parseBuiltInIssueUrl(new URL("v3studio://tickets/%ZZ")),
      null,
    );
  });
});
