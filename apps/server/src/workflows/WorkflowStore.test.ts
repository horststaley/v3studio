import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { workflowResultCut } from "@t3tools/contracts/workflow";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunIndexesMigration from "../persistence/Migrations/114_WorkflowRunIndexes.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowRunsByWorkflowIndexMigration from "../persistence/Migrations/154_WorkflowRunsByWorkflowIndex.ts";
import WorkflowExpiryIndexesMigration from "../persistence/Migrations/155_WorkflowExpiryIndexes.ts";
import WorkflowRunsParentWaitIndexMigration from "../persistence/Migrations/158_WorkflowRunsParentWaitIndex.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

const sender = { answeredBy: "t3 CLI", answeredAt: "2026-01-01T00:00:00.000Z" };

const withStore = <A, E>(
  use: Effect.Effect<
    A,
    E,
    WorkflowStore.WorkflowStore | MilestoneHub.MilestoneHub | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-store-" });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    const migrated = Layer.effectDiscard(
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunIndexesMigration),
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
        Effect.andThen(WorkflowRunSubjectMigration),
        Effect.andThen(WorkflowOpenedRunReceiptsMigration),
        Effect.andThen(WorkflowRunTagIndexMigration),
        Effect.andThen(WorkflowRunResultPreviewsMigration),
        Effect.andThen(WorkflowRunsByWorkflowIndexMigration),
        Effect.andThen(WorkflowExpiryIndexesMigration),
        Effect.andThen(WorkflowRunsParentWaitIndexMigration),
        Effect.andThen(WorkflowStepMessageMigration),
      ),
    );
    return yield* Effect.provide(
      use,
      WorkflowStore.layer.pipe(
        Layer.provideMerge(Layer.merge(migrated, MilestoneHub.layer)),
        Layer.provideMerge(database),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect("a run still waits while one of the things it started side by side is out", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "duo",
        version: 1,
        engineTag: "duo@1",
        idempotencyKey: "k",
        input: {},
      });
      // Started again under its key: nothing changed, so nobody is told.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          yield* store.runStarted({
            runId: "r1",
            workflow: "duo",
            version: 1,
            engineTag: "duo@1",
            idempotencyKey: "k",
            input: {},
          });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      const now = Effect.map(store.run("r1"), (run) => [run?.status, run?.detail]);
      yield* store.stepStarted("r1", "left", "agent");
      yield* store.stepStarted("r1", "right", "agent");
      yield* store.stepStarted("r1", "approve", "ask");
      yield* store.runStatus("r1", "waiting", "agent left");

      yield* store.stepEnded("r1", "left", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "agent right"]);

      yield* store.stepEnded("r1", "right", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["waiting", "approve"]);

      yield* store.stepEnded("r1", "approve", "completed", null);
      yield* store.runResumed("r1");
      assert.deepStrictEqual(yield* now, ["running", null]);

      // One of them failed and paused the run: the others ending do not take that back.
      yield* store.stepStarted("r1", "again", "agent");
      yield* store.stepStarted("r1", "beside", "agent");
      yield* store.stepStarted("r1", "later", "wait");
      yield* store.runPaused("r1", "again gave up", true);
      yield* store.stepEnded("r1", "beside", "completed", null);
      yield* store.runResumed("r1");
      yield* store.runStatus("r1", "waiting", "later");
      const paused = yield* store.run("r1");
      assert.deepStrictEqual(
        [paused?.status, paused?.detail, Number(paused?.pauses), Number(paused?.held)],
        ["paused", "again gave up", 1, 1],
      );
      // The sweep's resume is for the pause it read, not for one that came after it.
      assert.isTrue(yield* store.runUnpaused("r1"));
      yield* store.runPaused("r1", "gave up again");
      assert.isFalse(
        yield* store.runUnpaused("r1", { pauses: 1, updatedAt: paused?.updated_at ?? "" }),
      );
      assert.equal((yield* store.run("r1"))?.status, "paused");
    }),
  ),
);

it.effect("a step started again holds no result from its last attempt", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r1",
        workflow: "review",
        version: 1,
        engineTag: "review@1",
        idempotencyKey: "k",
        input: {},
      });
      const step = Effect.map(store.steps("r1"), (rows) =>
        rows.find((row) => row.name === "review/1/glm"),
      );
      yield* store.stepStarted("r1", "review/1/glm", "agent");
      yield* store.stepResult("r1", "review/1/glm", { verdict: "approve" }, "looks fine");
      yield* store.stepEnded("r1", "review/1/glm", "completed", null);
      assert.equal((yield* step)?.result_json, '{"verdict":"approve"}');
      // Too large to keep whole: words stay words cut short; data becomes its JSON cut short,
      // which the clients read as data rather than words.
      yield* store.stepResult("r1", "review/1/glm", "w".repeat(9000));
      const words = JSON.parse((yield* step)?.result_json ?? "null") as string;
      assert.isTrue(words.startsWith("www") && words.endsWith("…"));
      assert.isFalse(workflowResultCut(words));
      // Words that fit are kept whole, however long their JSON is.
      const lines = `{${"\n".repeat(5000)}}`;
      yield* store.stepResult("r1", "review/1/glm", lines);
      assert.strictEqual(JSON.parse((yield* step)?.result_json ?? "null"), lines);
      yield* store.stepResult("r1", "review/1/glm", { payload: "x".repeat(9000) });
      const data = JSON.parse((yield* step)?.result_json ?? "null") as string;
      assert.isTrue(data.startsWith('{"payload":"xxx'));
      assert.isTrue(workflowResultCut(data));
      yield* store.stepStarted("r1", "review/1/glm", "agent");
      const again = yield* step;
      assert.deepStrictEqual(
        [again?.status, again?.result_json, again?.said],
        ["running", null, null],
      );
    }),
  ),
);

it.effect("a name asked before and run again as another kind no longer reads as a question", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const name = "merge/abc";
      const step = (runId: string) =>
        Effect.map(store.steps(runId), (rows) => rows.find((row) => row.name === name));
      for (const kind of ["agent", "step"] as const) {
        const runId = `reused-${kind}`;
        yield* store.runStarted({
          runId,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: runId,
          input: {},
        });
        yield* store.stepStarted(runId, name, "ask");
        yield* store.waitOpened({
          runId,
          name,
          workflow: "intake",
          key: undefined,
          token: `token-${runId}`,
          schemaJson: "{}",
          requestJson: JSON.stringify({ title: "Merge?", kind: "merge", data: { pr: "o/r#7" } }),
          watchJson: null,
          deadline: null,
        });
        yield* store.waitClosed(runId, name);
        yield* store.stepResult(runId, name, { choice: "Hold", answeredBySession: "phone" });
        yield* store.stepEnded(runId, name, "completed", null);
        assert.equal((yield* step(runId))?.kind, "ask");
        // Run again under the name as another kind, whatever it returns is that step's output,
        // never an answer to the question asked there before.
        yield* store.stepStarted(runId, name, kind);
        yield* store.stepResult(runId, name, { choice: "Merge", answeredBySession: "phone" });
        yield* store.stepEnded(runId, name, "completed", null);
        const reused = yield* step(runId);
        assert.deepStrictEqual([reused?.kind, reused?.request_json], [kind, null]);
      }
    }),
  ),
);

it.effect("keeps each thing a run touched once, with what the latest touch knew", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const issue = { kind: "issue", key: "i1", address: { scope: "me/app", key: "1" } };
      yield* store.referenceNoted("r1", null, {
        ...issue,
        title: "Crash",
        url: "https://x/1",
        state: "open",
      });
      yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
      // A kind the engine has never heard of comes back as it went in.
      const machine = { kind: "machine", key: "m1", address: { id: [1, 2] }, title: "box" };
      yield* store.referenceNoted("r1", "make", machine);
      yield* store.referenceNoted("r1", "fix", {
        ...issue,
        title: "Crash at noon",
        state: "closed",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const told = yield* PubSub.subscribe(store.changes);
          // Seen again by a step that already touched it, with nothing new: nobody is told.
          yield* store.referenceNoted("r1", "triage", { ...issue, title: "" });
          assert.equal(yield* PubSub.remaining(told), 0);
        }),
      );
      assert.deepStrictEqual(yield* store.references("r1"), [
        {
          ...issue,
          title: "Crash at noon",
          url: "https://x/1",
          state: "closed",
          steps: ["triage", "fix"],
          origin: "trigger",
        },
        { ...machine, url: null, state: null, steps: ["make"], origin: "step" },
      ]);
      assert.deepStrictEqual(yield* store.references("r2"), []);
    }),
  ),
);

it.effect("counts what waits on a person, and finds the run's latest agent thread", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "fix",
          version: 1,
          engineTag: "fix@1",
          idempotencyKey: runId,
          input: {},
        });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 0, active: 0, total: 0 });
      yield* Effect.forEach(["r1", "r2", "r3"], start);
      yield* store.runPaused("r1", "the build failed");
      assert.isTrue(yield* store.runEnded("r3", "completed", null, null));
      // A second ending, such as a cancel that lost the race, is not recorded and says so.
      assert.isFalse(yield* store.runEnded("r3", "cancelled", "late", null));
      assert.equal((yield* store.run("r3"))?.status, "completed");
      // Every run still going, with no list limit: the guard on dropping a version reads this.
      assert.equal((yield* store.unfinished).length, 2);
      yield* store.waitOpened({
        runId: "r2",
        name: "merge",
        workflow: "fix",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Merge?"}',
        watchJson: null,
        deadline: null,
      });
      // A paused run and an open question each wait on someone; a plain wait does not.
      yield* store.waitOpened({
        runId: "r2",
        name: "ci",
        workflow: "fix",
        key: undefined,
        token: "u",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      assert.deepStrictEqual(yield* store.counts, { needsYou: 2, active: 2, total: 3 });

      assert.deepStrictEqual(yield* store.latestThreads(["r1", "r2"]), new Map());
      yield* store.stepStarted("r2", "write", "agent");
      yield* store.stepThread("r2", "write", "thread-1", null, "turn-1");
      yield* store.stepStarted("r2", "review", "agent");
      yield* store.stepThread("r2", "review", "thread-2", "env-b", "turn-2");
      yield* store.stepStarted("r3", "write", "agent");
      yield* store.stepThread("r3", "write", "thread-3", null, "turn-3");
      yield* store.stepStarted("r3", "check", "step");
      assert.deepStrictEqual(
        yield* store.latestThreads(["r1", "r2", "r3", "r2", "missing"]),
        new Map([
          ["r2", { threadId: "thread-2", environmentId: "env-b" }],
          ["r3", { threadId: "thread-3", environmentId: null }],
        ]),
      );

      // A list's progress: steps done and failed, and the one started last, for every run asked.
      yield* store.stepEnded("r2", "write", "completed", null);
      yield* store.stepStarted("r1", "@pool:release", "queue");
      const progress = yield* store.progress(["r1", "r2"]);
      assert.deepStrictEqual(
        { ...progress.get("r2"), step: { ...progress.get("r2")?.step, startedAt: "" } },
        {
          done: 1,
          failed: 0,
          step: { name: "review", kind: "agent", status: "running", startedAt: "" },
        },
      );
      assert.isFalse(progress.has("r1"));

      // A parallel step that started later and already finished is not the current one.
      yield* store.stepStarted("r2", "tags/verify", "step");
      yield* store.stepEnded("r2", "tags/verify", "completed", null);
      const parallel = (yield* store.progress(["r2"])).get("r2");
      assert.strictEqual(parallel?.step?.name, "review");
      assert.strictEqual(parallel?.done, 2);

      // Two steps at once both fail: the failed step named is the one the run's reason is about,
      // not the one started last.
      yield* store.stepStarted("r2", "tags/a", "step");
      yield* store.stepStarted("r2", "tags/b", "step");
      yield* store.stepEnded("r2", "tags/b", "failed", "the disk is full");
      yield* store.stepEnded("r2", "tags/a", "failed", "the token expired");
      yield* store.runPaused("r2", "tags/a: the token expired");
      assert.strictEqual((yield* store.progress(["r2"])).get("r2")?.failedStep?.name, "tags/a");
      // A reason that names no step, such as the body breaking after a failure the workflow
      // took as an answer: no failed step is what the pause is about.
      yield* start("r4");
      yield* store.stepStarted("r4", "tags/a", "agent");
      yield* store.stepEnded("r4", "tags/a", "failed", "the token expired");
      yield* store.runPaused("r4", "the body broke");
      assert.isUndefined((yield* store.progress(["r4"])).get("r4")?.failedStep);
      // Nor a break of the body's own that starts with that step's name.
      yield* start("r5");
      yield* store.stepStarted("r5", "build", "agent");
      yield* store.stepEnded("r5", "build", "failed", "exit 1");
      yield* store.runPaused("r5", "build: the state is invalid");
      assert.isUndefined((yield* store.progress(["r5"])).get("r5")?.failedStep);

      // A long reason, kept cut as the run's detail is, is still that step's failure; one that
      // goes on otherwise after a long shared start is not.
      yield* start("r7");
      yield* store.stepStarted("r7", "build", "agent");
      yield* store.stepEnded("r7", "build", "failed", "y".repeat(2500));
      yield* store.runPaused("r7", `build: ${"y".repeat(2500)}`);
      assert.strictEqual((yield* store.progress(["r7"])).get("r7")?.failedStep?.name, "build");
      yield* start("r8");
      yield* store.stepStarted("r8", "build", "agent");
      yield* store.stepEnded("r8", "build", "failed", `${"x".repeat(200)} first`);
      yield* store.runPaused("r8", `build: ${"x".repeat(200)} later`);
      assert.isUndefined((yield* store.progress(["r8"])).get("r8")?.failedStep);
      // A reason of emoji, which the cut counts in UTF-16 units: still the step's.
      yield* start("r9");
      yield* store.stepStarted("r9", "build", "agent");
      yield* store.stepEnded("r9", "build", "failed", "😀".repeat(2500));
      yield* store.runPaused("r9", `build: ${"😀".repeat(2500)}`);
      assert.strictEqual((yield* store.progress(["r9"])).get("r9")?.failedStep?.name, "build");
      // A long character across the limit: the cut stops where it starts, well short of it.
      const marked = `${"x".repeat(1930)}e${"\u0301".repeat(67)}${"y".repeat(100)}`;
      yield* start("r10");
      yield* store.stepStarted("r10", "pr", "agent");
      yield* store.stepEnded("r10", "pr", "failed", marked);
      yield* store.runPaused("r10", `pr: ${marked}`);
      assert.strictEqual((yield* store.run("r10"))?.detail?.length, 1934);
      assert.strictEqual((yield* store.progress(["r10"])).get("r10")?.failedStep?.name, "pr");
      // A break of the body's own, near the limit but whole, that starts the step's failure.
      yield* start("r11");
      yield* store.stepStarted("r11", "build", "agent");
      yield* store.stepEnded("r11", "build", "failed", `${"x".repeat(1950)}tail`);
      yield* store.runPaused("r11", `build: ${"x".repeat(1950)}`);
      assert.isUndefined((yield* store.progress(["r11"])).get("r11")?.failedStep);
      // Whatever falls at the limit, the step's failure is kept cut as the run's detail is: line
      // ends, marks that join the character before or after, Hangul and Thai.
      const edges = ["\r\n", "\u0600x", "\u1100\u1100", "\u1160", "\u0e33", "\u0915\u094d\u0937"];
      for (const [index, edge] of edges.entries()) {
        for (const shift of [0, 1, 2, 3]) {
          const id = `edge-${index}-${shift}`;
          const reason = `${"x".repeat(1990 + shift)}${edge.repeat(6)}`;
          yield* start(id);
          yield* store.stepStarted(id, "build", "agent");
          yield* store.stepEnded(id, "build", "failed", reason);
          yield* store.runPaused(id, `build: ${reason}`);
          assert.strictEqual((yield* store.progress([id])).get(id)?.failedStep?.name, "build", id);
        }
      }
      // Of steps whose names are alike, the latest to fail with that reason is where it paused.
      yield* start("alike-1");
      yield* store.stepStarted("alike-1", "pr", "agent");
      yield* store.stepEnded("alike-1", "pr", "failed", "comments: x");
      yield* store.stepStarted("alike-1", "pr: comments", "agent");
      yield* store.stepEnded("alike-1", "pr: comments", "failed", "x");
      yield* store.runPaused("alike-1", "pr: comments: x");
      assert.strictEqual(
        (yield* store.progress(["alike-1"])).get("alike-1")?.failedStep?.name,
        "pr: comments",
      );
      yield* start("alike-2");
      yield* store.stepStarted("alike-2", "pr: comments", "agent");
      yield* store.stepEnded("alike-2", "pr: comments", "failed", "x");
      yield* store.stepStarted("alike-2", "pr", "agent");
      yield* store.stepEnded("alike-2", "pr", "failed", "comments: x");
      yield* store.runPaused("alike-2", "pr: comments: x");
      assert.strictEqual(
        (yield* store.progress(["alike-2"])).get("alike-2")?.failedStep?.name,
        "pr",
      );

      // Agents at work at once: the current step is the one the run says it waits for, which
      // the step started last need not be.
      yield* start("r6");
      yield* store.stepStarted("r6", "review/first", "agent");
      yield* store.stepStarted("r6", "review/second", "agent");
      yield* store.runResumed("r6");
      assert.strictEqual((yield* store.run("r6"))?.detail, "agent review/first");
      assert.strictEqual((yield* store.progress(["r6"])).get("r6")?.step?.name, "review/first");
    }),
  ),
);

it.effect("a step's thread is known before its turn, which a launcher's request reads", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runStarted({
        runId: "r",
        workflow: "fix",
        version: 1,
        engineTag: "fix@1",
        idempotencyKey: "r",
        input: {},
      });
      yield* store.stepStarted("r", "write", "agent");
      // A step continued on a linked machine before, now continued here: its old turn and
      // machine go with the thread it had.
      yield* store.stepThread("r", "write", "thread-old", "env-b", "turn-old");
      yield* store.stepThread("r", "write", "thread-1", null, null);
      assert.deepStrictEqual(yield* store.runningThreads("r"), [
        { name: "write", turn: { threadId: "thread-1" } },
      ]);
      yield* store.stepThread("r", "write", "thread-1", null, "turn-1");
      assert.deepStrictEqual(yield* store.runningThreads("r"), [
        { name: "write", turn: { threadId: "thread-1", turnId: "turn-1" } },
      ]);
      // Started again, the step keeps a thread it had a turn on...
      yield* store.stepEnded("r", "write", "failed", "stopped");
      yield* store.stepStarted("r", "write", "agent");
      assert.deepStrictEqual(yield* store.runningThreads("r"), [
        { name: "write", turn: { threadId: "thread-1", turnId: "turn-1" } },
      ]);
      // ...but not one it named before its send failed, which another run may hold by now.
      yield* store.stepThread("r", "write", "thread-2", "env-b", null);
      yield* store.stepEnded("r", "write", "failed", "the send failed");
      yield* store.stepStarted("r", "write", "agent");
      assert.deepStrictEqual(yield* store.runningThreads("r"), []);
    }),
  ),
);

it.effect("one buffered signal goes to one wait, and a claimed wait keeps what woke it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const open = (runId: string) =>
        Effect.andThen(
          store.runStarted({
            runId,
            workflow: "gate",
            version: 1,
            engineTag: "gate@1",
            idempotencyKey: runId,
            input: {},
          }),
          store.waitOpened({
            runId,
            name: "go",
            workflow: "gate",
            key: "ready",
            token: `token-${runId}`,
            schemaJson: "{}",
            requestJson: null,
            watchJson: null,
            deadline: null,
          }),
        );
      yield* open("r1");
      yield* open("r2");
      // The parts of an address are kept apart: this one is for another workflow's other key.
      yield* store.mailPut({
        signalId: "other",
        address: { workflow: "gate:ready", channel: "x" },
        valueJson: "1",
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready:x" }]));

      yield* store.mailPut({
        signalId: "s1",
        address: { workflow: "gate", channel: "ready" },
        valueJson: '"yes"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      // Who sent it is kept beside the value, as the server said it on receiving it.
      assert.deepStrictEqual(
        (yield* store.mailNext([{ workflow: "gate", channel: "ready" }]))?.sender,
        sender,
      );
      // A wait on a channel takes the oldest signal, sent to the channel or straight to the wait.
      yield* store.mailPut({
        signalId: "later",
        address: { runId: "r1", wait: "go" },
        valueJson: '"no"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      const oldest = yield* store.mailNext([
        { runId: "r1", wait: "go" },
        { workflow: "gate", channel: "ready" },
      ]);
      assert.deepStrictEqual(
        [oldest?.signalId, oldest?.address],
        ["s1", { workflow: "gate", channel: "ready" }],
      );
      const woke = { expired: false, value: "yes" };
      assert.equal(yield* store.mailDeliver("s1", "r1", "go", woke), "delivered");
      // The second wait finds the signal gone and stays open for the next one.
      assert.equal(yield* store.mailDeliver("s1", "r2", "go", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      assert.isTrue(yield* store.signalSeen("s1"));
      // Nor can the id, sent again straight to that wait, claim it: one id wakes one wait.
      assert.isFalse(yield* store.waitSignalled("r2", "go", woke, "s1"));
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // And a kept copy of an id that already woke a wait straight wakes none: the two sends of a
      // retry that overlapped, one buffered and one delivered.
      yield* store.mailPut({
        signalId: "s1",
        address: { workflow: "gate", channel: "ready" },
        valueJson: '"yes"',
        expiresAt: "2999-01-01T00:00:00.000Z",
        sender,
      });
      assert.equal(yield* store.mailDeliver("s1", "r2", "go", woke), "gone");
      assert.isDefined(yield* store.waitAt({ runId: "r2", wait: "go" }));
      // It is dropped, so a wait looking through its mail is not handed it again.
      assert.isUndefined(yield* store.mailNext([{ workflow: "gate", channel: "ready" }]));
      // A wait that is already claimed takes no second wake.
      assert.equal(yield* store.mailDeliver("other", "r1", "go", woke), "claimed");

      // Its wake is redone once the claim has gone unanswered for a while.
      assert.deepStrictEqual(yield* store.waitsToWake, []);
      yield* TestClock.adjust("1 minute");
      const again = yield* store.waitsToWake;
      assert.deepStrictEqual(
        again.map((wait) => [wait.run_id, wait.woke_json]),
        [["r1", JSON.stringify(woke)]],
      );

      // An id is remembered as long as its signal could have been kept, so a sender's retry
      // within a long time to live is still the same signal.
      yield* open("r3");
      yield* store.mailPut({
        signalId: "long",
        address: { runId: "r3", wait: "go" },
        valueJson: '"yes"',
        expiresAt: "1970-01-31T00:00:00.000Z",
        sender,
      });
      assert.equal(yield* store.mailDeliver("long", "r3", "go", woke), "delivered");
      yield* TestClock.adjust("10 days");
      yield* store.mailExpire;
      assert.isTrue(yield* store.signalSeen("long"));
    }),
  ),
);

it.effect.each([999, 1000])("buffered mail with a 1s TTL claimed after %i ms", (elapsed) =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const address = { workflow: "gate", channel: "ready" };
      yield* store.runStarted({
        runId: "r1",
        workflow: address.workflow,
        version: 1,
        engineTag: `${address.workflow}@1`,
        idempotencyKey: "r1",
        input: {},
      });
      yield* store.waitOpened({
        runId: "r1",
        name: "go",
        workflow: address.workflow,
        key: address.channel,
        token: "token",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      yield* store.mailPut({
        signalId: "first",
        address,
        valueJson: "1",
        expiresAt: "1970-01-01T00:00:01.000Z",
        sender,
      });
      yield* store.mailPut({
        signalId: "second",
        address,
        valueJson: "2",
        expiresAt: "1970-01-01T00:00:02.000Z",
        sender,
      });
      const selected = yield* store.mailNext([address]);
      assert.equal(selected?.signalId, "first");
      yield* TestClock.adjust(elapsed);
      const live = elapsed < 1000;
      assert.deepStrictEqual(
        {
          next: (yield* store.mailNext([address]))?.signalId,
          claim: yield* store.mailDeliver(selected!.signalId, "r1", "go", {
            expired: false,
            value: 1,
          }),
          waitOpen: (yield* store.waitAt({ runId: "r1", wait: "go" })) !== undefined,
          receipt: yield* store.signalSeen("first"),
          rowPresent: (yield* store.mailSender("first")) !== undefined,
        },
        live
          ? { next: "first", claim: "delivered", waitOpen: false, receipt: true, rowPresent: false }
          : { next: "second", claim: "gone", waitOpen: true, receipt: false, rowPresent: true },
      );
    }),
  ),
);

it.effect("tells the milestone hub of each run and question transition once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const hub = yield* MilestoneHub.MilestoneHub;
      const start = {
        runId: "r1",
        workflow: "review",
        version: 1,
        engineTag: "review@1",
        idempotencyKey: "k",
        input: {},
      };
      const ask = (name: string, request: Schema.Json) =>
        store.waitOpened({
          runId: "r1",
          name,
          workflow: "review",
          key: undefined,
          token: `token-${name}`,
          schemaJson: "{}",
          requestJson: WorkflowStore.jsonText(request),
          watchJson: null,
          deadline: null,
        });
      yield* store.runStarted(start);
      yield* store.runStarted(start);
      yield* ask("approve", { title: "Ship it?" });
      yield* ask("approve", { title: "Ship it?" });
      // A wait nobody is asked is no question.
      yield* store.waitOpened({
        runId: "r1",
        name: "checks",
        workflow: "review",
        key: undefined,
        token: "token-checks",
        schemaJson: "{}",
        requestJson: null,
        watchJson: null,
        deadline: null,
      });
      const asking = (yield* store.waitAt({ runId: "r1", wait: "approve" }))?.asking ?? "";
      // An answer that names no asking of it, or another, claims nothing and tells nobody.
      yield* store.waitSignalled("r1", "approve", { expired: false, value: true });
      yield* store.waitSignalled("r1", "approve", { expired: false, value: true, asking: "old" });
      yield* store.waitSignalled("r1", "approve", { expired: false, value: true, asking });
      yield* store.waitSignalled("r1", "approve", { expired: false, value: false, asking });
      yield* store.waitSignalled("r1", "checks", { expired: false, value: null });
      yield* ask("later", {});
      yield* store.waitSignalled("r1", "later", { expired: true, value: null });
      yield* ask("last", { title: "Anything else?" });
      yield* store.runPaused("r1", "agent failed");
      yield* store.runPaused("r1", "agent failed again");
      yield* store.runUnpaused("r1");
      yield* store.runUnpaused("r1");
      // A run another run invoked is muted unless asked for, as a subagent's thread is.
      yield* store.runStarted({
        ...start,
        runId: "r2",
        idempotencyKey: "child",
        parent: { runId: "r1", wait: "child" },
      });
      // A fresh hub after restart has no memory of the earlier resolution events.
      const afterRestart = yield* Effect.gen(function* () {
        const restarted = yield* WorkflowStore.make;
        const freshHub = yield* MilestoneHub.MilestoneHub;
        yield* restarted.runEnded("r1", "cancelled", "stopped by a person", null);
        return (yield* freshHub.recent()).events;
      }).pipe(Effect.provide(Layer.fresh(MilestoneHub.layer)));
      yield* store.runEnded("r1", "completed", null, null);
      // An ended run opens no wait: it would claim channel mail meant for a live run.
      yield* ask("too late", { title: "Still there?" });
      assert.isUndefined(yield* store.waitAt({ runId: "r1", wait: "too late" }));

      assert.notInclude(
        (yield* hub.recent()).events.map((event) => event.workflowRunId),
        "r2",
      );
      const { events } = yield* hub.recent({ filter: { includeSubagentChildren: true } });
      assert.deepStrictEqual(
        [...events, ...afterRestart].map((event): unknown => {
          const { id: _id, occurredAt: _at, ...rest } = event;
          return rest;
        }),
        [
          { type: "workflow.run_started" },
          { type: "workflow.needs_input", step: "approve", question: "Ship it?" },
          { type: "workflow.input_resolved", step: "approve", resolution: "answered" },
          { type: "workflow.needs_input", step: "later", question: "later" },
          { type: "workflow.input_resolved", step: "later", resolution: "expired" },
          { type: "workflow.needs_input", step: "last", question: "Anything else?" },
          { type: "workflow.run_paused", reason: "agent failed" },
          { type: "workflow.run_resumed" },
          {
            type: "workflow.run_started",
            isSubagentChild: true,
            workflowRunId: "r2",
            runTitle: "review child",
            parentWorkflowRunId: "r1",
          },
          { type: "workflow.input_resolved", step: "last", resolution: "cancelled" },
          { type: "workflow.run_ended", outcome: "cancelled", detail: "stopped by a person" },
        ].map((news) => ({
          projectId: null,
          threadId: null,
          parentThreadId: null,
          actor: { type: "system" },
          isSubagentChild: false,
          workflowRunId: "r1",
          workflow: "review",
          runTitle: "review k",
          parentWorkflowRunId: null,
          ...news,
        })),
      );
    }),
  ),
);

const started = (
  store: WorkflowStore.WorkflowStore["Service"],
  runId: string,
  workflow = "intake",
  parent?: WorkflowStore.RunParent,
) =>
  Effect.andThen(
    TestClock.adjust("1 second"),
    store.runStarted({
      runId,
      workflow,
      version: 1,
      engineTag: `${workflow}@1`,
      idempotencyKey: runId,
      input: { body: "a webhook payload" },
      parent,
    }),
  );

it.effect("a question takes an answer only to the asking it names, by signal or by mail", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const ask = (runId: string, data: Schema.Json) =>
        Effect.andThen(
          store.stepStarted(runId, "permit", "ask"),
          store.waitOpened({
            runId,
            name: "permit",
            workflow: "intake",
            key: undefined,
            token: `token-${runId}`,
            schemaJson: "{}",
            requestJson: WorkflowStore.jsonText({ title: "Permit?", kind: "permit", data }),
            watchJson: null,
            deadline: null,
          }),
        );
      const open = Effect.map(
        store.waitAt({ runId: "r1", wait: "permit" }),
        (wait) => wait?.asking,
      );
      const answer = (asking?: string | null) => ({
        expired: false,
        value: { choice: "Permit" },
        ...(asking == null ? {} : { asking }),
      });
      yield* started(store, "r1");
      yield* ask("r1", { policy: "first" });
      const first = yield* open;
      assert.match(first ?? "", /^[0-9a-f]{32}$/);
      // It ends unanswered and is asked again under its name, with other data.
      yield* store.waitSignalled("r1", "permit", { expired: true, value: null });
      yield* store.waitClosed("r1", "permit");
      yield* ask("r1", { policy: "second" });
      const second = yield* open;
      assert.match(second ?? "", /^[0-9a-f]{32}$/);
      assert.notEqual(second, first);
      // The first asking's answer, still on its way, lands on nothing: straight or from the mail.
      assert.isFalse(yield* store.waitSignalled("r1", "permit", answer(first), "late"));
      assert.isFalse(yield* store.waitSignalled("r1", "permit", answer()));
      yield* store.mailPut({
        signalId: "kept",
        address: { runId: "r1", wait: "permit" },
        valueJson: '{"choice":"Permit"}',
        expiresAt: "9999-12-31T23:59:59.999Z",
        sender,
      });
      assert.equal(yield* store.mailDeliver("kept", "r1", "permit", answer(first)), "claimed");
      assert.equal(yield* open, second);
      // The asking open now takes its answer, once, and the step reads back which asking it was.
      assert.isTrue(yield* store.waitSignalled("r1", "permit", answer(second), "current"));
      assert.isFalse(yield* store.waitSignalled("r1", "permit", answer(second), "again"));
      const step = (yield* store.steps("r1")).find((row) => row.name === "permit");
      assert.equal(step?.asking, second);

      // A database whose table is from before askings were named gets the column, and each
      // question still open an asking; one that closed keeps none.
      yield* started(store, "r2");
      yield* ask("r2", { policy: "closed" });
      yield* store.waitClosed("r2", "permit");
      yield* started(store, "r3");
      yield* ask("r3", { policy: "open" });
      yield* sql`ALTER TABLE workflow_step_requests DROP COLUMN asking`;
      yield* WorkflowStore.make;
      const askings = yield* sql<{ readonly run_id: string; readonly asking: string | null }>`
        SELECT run_id, asking FROM workflow_step_requests ORDER BY run_id
      `;
      assert.deepStrictEqual(
        askings.map(({ run_id, asking }) => [run_id, asking !== null]),
        [
          ["r1", true],
          ["r2", false],
          ["r3", true],
        ],
      );
      const reopened = yield* store.waitAt({ runId: "r3", wait: "permit" });
      assert.match(reopened?.asking ?? "", /^[0-9a-f]{32}$/);
    }),
  ),
);

it.effect("a database whose labels are from before a column gets it, and keeps its words", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const label = {
        title: "Building it",
        group: null,
        task: null,
        taskPoints: [],
        together: null,
        waiting: [{ title: "Reviewer 2", note: "Waits for reviewer 1" }],
        section: "Checking the release",
        sectionStopped: "The check stopped",
        bookkeeping: false,
      };
      yield* started(store, "r1");
      yield* store.stepStarted("r1", "before", "step", label);
      yield* sql`ALTER TABLE workflow_step_labels DROP COLUMN section`;
      yield* sql`ALTER TABLE workflow_step_labels DROP COLUMN section_stopped`;
      yield* sql`ALTER TABLE workflow_step_labels DROP COLUMN waiting_json`;
      const again = yield* WorkflowStore.make;
      yield* again.stepStarted("r1", "after", "step", label);
      const steps = yield* again.steps("r1");
      assert.deepStrictEqual(
        steps.map((step) => [
          step.name,
          step.title,
          step.section,
          step.section_stopped,
          step.waiting_json,
        ]),
        [
          ["before", "Building it", null, null, null],
          [
            "after",
            "Building it",
            "Checking the release",
            "The check stopped",
            JSON.stringify(label.waiting),
          ],
        ],
      );
    }),
  ),
);

it.effect("keeps each workflow's latest skipped runs and deletes older ones with their steps", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const skipped = Effect.fnUntraced(function* (runId: string, workflow = "intake") {
        yield* started(store, runId, workflow);
        yield* store.stepStarted(runId, "look", "step");
        yield* store.stepEnded(runId, "look", "completed", null);
        yield* store.runEnded(runId, "skipped", "only a ping", null);
        yield* store.enginePruned(runId);
      });
      for (const n of [1, 2, 3, 4]) yield* skipped(`old${n}`);
      // Not deleted: it did something, its journal is still kept, or it invoked a run.
      yield* started(store, "done");
      yield* store.runEnded("done", "completed", null, null);
      yield* store.enginePruned("done");
      yield* started(store, "journaled");
      yield* store.runEnded("journaled", "skipped", "only a ping", null);
      yield* skipped("parent");
      yield* started(store, "invoked", "intake", { runId: "parent", wait: "w" });
      for (const n of [1, 2]) yield* skipped(`new${n}`);
      yield* skipped("other", "sweep");

      // A small batch leaves the rest to the next sweep.
      assert.equal(yield* store.pruneSkipped(2, 3), 3);
      assert.equal(yield* store.pruneSkipped(2, 100), 1);
      assert.equal(yield* store.pruneSkipped(2, 100), 0);

      const left = (yield* store.runs(undefined)).map((run) => run.run_id).toSorted();
      assert.deepStrictEqual(left, [
        "done",
        "invoked",
        "journaled",
        "new1",
        "new2",
        "other",
        "parent",
      ]);
      assert.deepStrictEqual(yield* store.steps("old1"), []);
      assert.equal((yield* store.steps("new1")).length, 1);

      // Keeping none deletes every skipped run the rules allow, in every workflow.
      assert.equal(yield* store.pruneSkipped(0, 100), 3);
      assert.deepStrictEqual((yield* store.runs(undefined)).map((run) => run.run_id).toSorted(), [
        "done",
        "invoked",
        "journaled",
        "parent",
      ]);
    }),
  ),
);

it.effect("a question's step says when it could first be answered, also opened again", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* started(store, "r1");
      const open = Effect.gen(function* () {
        yield* store.stepStarted("r1", "merge", "ask");
        yield* TestClock.adjust("1 second");
        yield* store.waitOpened({
          runId: "r1",
          name: "merge",
          workflow: "intake",
          key: undefined,
          token: "token",
          schemaJson: "{}",
          requestJson: '{"title":"Merge?"}',
          watchJson: null,
          deadline: null,
        });
        return (yield* store.steps("r1"))[0]?.started_at;
      });
      const first = "1970-01-01T00:00:02.000Z";
      assert.equal(yield* open, first);
      // A step cut short after its wait opened runs again, and finds that wait.
      assert.equal(yield* open, first);
      assert.equal((yield* store.waitAt({ runId: "r1", wait: "merge" }))?.opened_at, first);
    }),
  ),
);

it.effect("keeps what a question asked past its answer and its run's end, until a prune", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const table = sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_step_requests'
      `;
      // The store made the fork's table on a fresh database, and a second start keeps it as it is.
      assert.equal((yield* table).length, 1);
      const request = { title: "Merge?", choices: ["Merge", "Leave"], kind: "merge", data: {} };
      const asked = Effect.fnUntraced(function* (runId: string) {
        yield* started(store, runId);
        yield* store.stepStarted(runId, "merge/abc", "ask");
        yield* store.waitOpened({
          runId,
          name: "merge/abc",
          workflow: "intake",
          key: undefined,
          token: `token-${runId}`,
          schemaJson: "{}",
          requestJson: JSON.stringify(request),
          watchJson: null,
          deadline: null,
        });
      });
      yield* asked("kept");
      yield* asked("answered");
      yield* store.waitClosed("answered", "merge/abc");
      yield* store.stepResult("answered", "merge/abc", { choice: "Leave" });
      // A question opened before the table was there gets its request from its wait at start.
      // Asked again before the table, it kept its earlier answer on the step: that goes.
      yield* sql`
        UPDATE workflow_steps SET result_json = '{"choice":"Merge"}', said = 'merge it'
        WHERE run_id = 'kept' AND name = 'merge/abc'
      `;
      yield* sql`DELETE FROM workflow_step_requests`;
      yield* WorkflowStore.make;
      assert.equal((yield* table).length, 1);
      const readStep = Effect.fnUntraced(function* (runId: string) {
        return (yield* store.steps(runId)).find((row) => row.name === "merge/abc");
      });
      const readRequest = Effect.fnUntraced(function* (runId: string) {
        const step = yield* readStep(runId);
        return step?.request_json === null || step === undefined
          ? undefined
          : (JSON.parse(step.request_json) as unknown);
      });
      assert.deepStrictEqual(yield* readRequest("kept"), request);
      const kept = yield* readStep("kept");
      assert.deepStrictEqual([kept?.result_json, kept?.said], [null, null]);
      // A closed question's answer stays: only an open one's step is cleared.
      assert.equal((yield* readStep("answered"))?.result_json, '{"choice":"Leave"}');
      // Opening it again while it waits, as a replayed open would, changes nothing it asked.
      yield* store.waitOpened({
        runId: "kept",
        name: "merge/abc",
        workflow: "intake",
        key: undefined,
        token: "token-replayed",
        schemaJson: "{}",
        requestJson: JSON.stringify({ ...request, data: { pr: "acme/other#9" } }),
        watchJson: null,
        deadline: null,
      });
      assert.deepStrictEqual(yield* readRequest("kept"), request);

      // The answer closes the wait; the request stays with the step, and past the run's end.
      yield* store.waitClosed("kept", "merge/abc");
      yield* store.stepResult("kept", "merge/abc", { choice: "Merge" });
      yield* store.stepEnded("kept", "merge/abc", "completed", null);
      assert.deepStrictEqual(yield* readRequest("kept"), request);
      assert.isTrue(yield* store.runEnded("kept", "completed", null, null));
      assert.deepStrictEqual(yield* readRequest("kept"), request);
      // A question opened after its run ended records nothing.
      yield* store.waitOpened({
        runId: "kept",
        name: "late",
        workflow: "intake",
        key: undefined,
        token: "late",
        schemaJson: "{}",
        requestJson: '{"title":"Late?"}',
        watchJson: null,
        deadline: null,
      });
      const rows = sql<{ readonly run_id: string; readonly name: string }>`
        SELECT run_id, name FROM workflow_step_requests ORDER BY run_id, name
      `;
      assert.deepStrictEqual(yield* rows, [{ run_id: "kept", name: "merge/abc" }]);

      // A question asked again under its name never reads back the earlier answer beside the
      // new request: not while it waits, nor when it closes with no answer.
      yield* asked("again");
      yield* store.waitClosed("again", "merge/abc");
      yield* store.stepEnded("again", "merge/abc", "completed", null);
      yield* store.stepResult("again", "merge/abc", { choice: "Merge", answeredBySession: "s" });
      const other = { ...request, data: { pr: "acme/other#9" } };
      const reask = (requestJson: string | null) =>
        Effect.andThen(
          store.stepStarted("again", "merge/abc", "ask"),
          store.waitOpened({
            runId: "again",
            name: "merge/abc",
            workflow: "intake",
            key: undefined,
            token: "token-again-2",
            schemaJson: "{}",
            requestJson,
            watchJson: null,
            deadline: null,
          }),
        );
      yield* reask(JSON.stringify(other));
      const step = Effect.map(store.steps("again"), (steps) =>
        steps.find((row) => row.name === "merge/abc"),
      );
      assert.deepStrictEqual(yield* readRequest("again"), other);
      assert.isNull((yield* step)?.result_json);
      yield* store.waitClosed("again", "merge/abc");
      yield* store.stepEnded("again", "merge/abc", "completed", "timed out");
      assert.deepStrictEqual(yield* readRequest("again"), other);
      assert.isNull((yield* step)?.result_json);
      // Asked again as a plain wait, it has no request left to read.
      yield* reask(null);
      assert.isNull((yield* step)?.request_json);
      yield* store.waitClosed("again", "merge/abc");
      yield* store.runEnded("again", "completed", null, null);

      // A skipped run's prune takes its requests with its steps.
      yield* asked("pruned");
      yield* store.waitClosed("pruned", "merge/abc");
      yield* store.stepEnded("pruned", "merge/abc", "completed", null);
      yield* store.runEnded("pruned", "skipped", "nothing to merge", null);
      yield* store.enginePruned("pruned");
      assert.deepStrictEqual((yield* rows).length, 2);
      assert.equal(yield* store.pruneSkipped(0, 100), 1);
      assert.deepStrictEqual(yield* rows, [{ run_id: "kept", name: "merge/abc" }]);
    }),
  ),
);

it.effect("reads that run on every change or sweep do not read every run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const [index, status] of ["skipped", "skipped", "completed", "running"].entries()) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        if (status !== "running") yield* store.runEnded(`r${index}`, status as never, null, null);
      }
      yield* store.runTags("r2", ["pr"]);
      const reads = {
        list: store.runs(undefined),
        listApart: store.runs(undefined, "preview", ["intake"]),
        listOfStatus: store.runs("skipped"),
        listOfWorkflow: store.runsWhere({ workflow: "intake" }),
        listOfWorkflowStatus: store.runsWhere({ workflow: "intake", status: "completed" }),
        listOfKeys: store.runsWhere({ workflow: "intake", keyPrefix: "hook:" }),
        listOfKeysStatuses: store.runsWhere({
          workflow: "intake",
          keyPrefix: "hook:",
          status: ["running", "completed"],
        }),
        listOfStatusTag: store.runsWhere({ status: "completed", tag: "pr" }),
        listLastOfTitle: store.runsWhere({ workflow: "intake", lastOfTitle: true }),
        listPage: store.runsWhere({ workflow: "intake", before: "r2", limit: 1 }),
        counts: store.counts,
        unfinished: store.unfinished,
        untold: store.untold,
        waitsToWake: store.waitsToWake,
        pruneSkipped: store.pruneSkipped(1, 100),
      };
      const plans: Record<string, ReadonlyArray<string>> = {};
      for (const [name, read] of Object.entries(reads)) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* (read as Effect.Effect<unknown>).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        plans[name] = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((plan) => plan.map((row) => row.detail));
      }
      for (const [name, plan] of Object.entries(plans)) {
        // A scan of an index is fine: a partial one holds only the few rows it is for.
        const scans = plan.filter((detail) => /^SCAN (workflow_runs|c|r)$/.test(detail));
        assert.deepStrictEqual(scans, [], `${name}: ${JSON.stringify(plan)}`);
      }
      // A list of one status comes in index order, with no sort of every run of that status.
      assert.isFalse(
        plans.listOfStatus!.some((detail) => detail.includes("TEMP B-TREE")),
        JSON.stringify(plans.listOfStatus),
      );
      // The sweep stays on one workflow's skipped runs, not every workflow's.
      assert.isTrue(
        plans
          .pruneSkipped!.filter((detail) => /^(SCAN|SEARCH) (workflow_runs|r) /.test(detail))
          .every((detail) => detail.includes("workflow_runs_skipped")),
        JSON.stringify(plans.pruneSkipped),
      );
      // Tags are read from the index, not from each run of the status behind its large input.
      assert.isTrue(
        plans.listOfStatusTag!.some((detail) => detail.includes("workflow_runs_status_tags")),
        JSON.stringify(plans.listOfStatusTag),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ status: "completed", tag: "pr" })).map((run) => run.run_id),
        ["r2"],
      );
      // The list leaves skipped runs to their own index-ordered half.
      assert.isTrue(
        plans.list!.some((detail) => detail.includes("workflow_runs_listed")),
        JSON.stringify(plans.list),
      );
      assert.deepStrictEqual(
        (yield* store.runsWhere({ workflow: "intake", status: "skipped" })).map(
          (run) => run.run_id,
        ),
        ["r1", "r0"],
      );
      // Several statuses are read at once, newest first.
      assert.deepStrictEqual(
        (yield* store.runsWhere({
          workflow: "intake",
          keyPrefix: "hook:",
          status: ["running", "completed"],
        })).map((run) => run.run_id),
        ["r3", "r2"],
      );
    }),
  ),
);

it.effect("the expiry sweep reads only expired mail and receipts, not every one kept", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.mailExpire.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.deepStrictEqual(
        plan.filter((detail) => /^SCAN (workflow_mail|workflow_signals)$/.test(detail)),
        [],
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect(
  "the untold sweep finds each open wait's child by parent and wait, not every sibling",
  () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.untold.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isTrue(
          plan.some((detail) => /^SEARCH c .*\(parent_run_id=\? AND parent_wait=\?\)/.test(detail)),
          JSON.stringify(plan),
        );
      }),
    ),
);

it.effect("the cancel recovery sweep starts from running steps, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.cancelsCutShort("onEnd").pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|r)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("the orphan sweep starts from unfinished runs, not from every cancelled run", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* store.orphans.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      const plan = (yield* Effect.forEach(statements, ([query, params]) =>
        sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
      )).flatMap((rows) => rows.map((row) => row.detail));
      assert.isFalse(
        plan.some((detail) => /^(SCAN|SEARCH) (workflow_runs|p)\b.*\(status=\?\)/.test(detail)),
        JSON.stringify(plan),
      );
    }),
  ),
);

it.effect("a page of one workflow's runs comes in index order, with no sort of all its runs", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const sql = yield* SqlClient.SqlClient;
      for (const index of [0, 1, 2]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
        yield* store.runEnded(`r${index}`, "completed", null, null);
      }
      for (const filter of [
        { workflow: "intake", limit: 25, omitResult: true },
        { workflow: "intake", before: "r2", limit: 25, omitResult: true },
      ]) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* store.runsWhere(filter).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const plan = (yield* Effect.forEach(statements, ([query, params]) =>
          sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
        )).flatMap((rows) => rows.map((row) => row.detail));
        assert.isFalse(
          plan.some((detail) => detail.includes("TEMP B-TREE")),
          `${JSON.stringify(filter)}: ${JSON.stringify(plan)}`,
        );
      }
    }),
  ),
);

it.effect("pages of runs, each after the last run of the one before, list every run once", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const index of [0, 1, 2, 3, 4]) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "intake",
          version: 1,
          engineTag: "intake@1",
          idempotencyKey: `hook:${index}`,
          input: {},
        });
      }
      yield* store.runEnded("r2", "completed", null, "answer");
      const rows = yield* store.runsWhere({ workflow: "intake" });
      assert.equal(rows.find((row) => row.run_id === "r2")?.result_json, '"answer"');
      const all = rows.map((run) => run.run_id);
      assert.deepStrictEqual(all.toSorted(), ["r0", "r1", "r2", "r3", "r4"]);
      const paged: Array<string> = [];
      let before: string | undefined;
      while (true) {
        const page = yield* store.runsWhere({
          workflow: "intake",
          before,
          limit: 2,
          omitResult: true,
        });
        assert.isTrue(page.every((run) => run.result_json === null));
        paged.push(...page.map((run) => run.run_id));
        if (page.length < 2) break;
        before = page.at(-1)!.run_id;
      }
      // Runs started in the same instant are still told apart, so none is skipped or repeated.
      assert.deepStrictEqual(paged, all);
    }),
  ),
);

it.effect("the last run of each title is found however many of another title ran since", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const [index, title] of ["Garden", "Garden", "Museum", "Museum", "Museum"].entries()) {
        yield* store.runStarted({
          runId: `r${index}`,
          workflow: "keeper",
          version: 1,
          engineTag: "keeper@1",
          idempotencyKey: `k${index}`,
          input: {},
        });
        yield* store.runTitle(`r${index}`, title);
      }
      const last = yield* store.runsWhere({ workflow: "keeper", lastOfTitle: true });
      assert.deepStrictEqual(
        last.map((run) => run.run_id),
        ["r4", "r1"],
      );
    }),
  ),
);

it.effect("a run waiting on you is listed however many runs started after it", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const start = (runId: string) =>
        store.runStarted({
          runId,
          workflow: "ask",
          version: 1,
          engineTag: "ask@1",
          idempotencyKey: runId,
          input: {},
        });
      yield* start("old");
      yield* store.runStatus("old", "waiting", "waiting on you");
      yield* store.waitOpened({
        runId: "old",
        name: "approve",
        workflow: "ask",
        key: undefined,
        token: "t",
        schemaJson: "{}",
        requestJson: '{"title":"Ship it?"}',
        watchJson: null,
        deadline: null,
      });
      yield* start("paused");
      yield* store.runPaused("paused", "gave up", true);
      for (let index = 0; index < 500; index++) {
        yield* TestClock.adjust("1 second");
        yield* start(`new-${index}`);
        yield* store.runEnded(`new-${index}`, "completed", null, null);
      }
      assert.deepStrictEqual(
        (yield* store.requests).map((wait) => wait.run_id),
        ["old"],
      );
      // Needs you lists the paused runs and open questions it is sent; one it is not sent is lost.
      const listed = new Set((yield* store.runs(undefined)).map((run) => run.run_id));
      assert.isTrue(listed.has("old"));
      assert.isTrue(listed.has("paused"));

      // Runs of a workflow counted apart push none of the rest out, and are still listed.
      yield* store.runStarted({
        runId: "timer",
        workflow: "timer",
        version: 1,
        engineTag: "timer@1",
        idempotencyKey: "timer",
        input: {},
      });
      const apart = (yield* store.runs(undefined, "preview", ["timer"])).map((run) => run.run_id);
      assert.include(apart, "timer");
      assert.include(apart, "new-0");
      assert.notInclude(
        (yield* store.runs(undefined, "preview")).map((run) => run.run_id),
        "new-0",
      );
    }),
  ),
);

/** Runs in one pool `p` unless a place names another, and what the store did to their places. */
const pools = Effect.fnUntraced(function* (runIds: ReadonlyArray<string>) {
  const store = yield* WorkflowStore.WorkflowStore;
  const sql = yield* SqlClient.SqlClient;
  for (const runId of runIds) {
    yield* store.runStarted({
      runId,
      workflow: "pooled",
      version: 1,
      engineTag: "pooled@1",
      idempotencyKey: runId,
      input: {},
    });
  }
  const named = (given: ReadonlyArray<WorkflowStore.PlaceRow>) =>
    given.map((place) => `${place.run_id}/${place.name}`);
  return {
    /** Asks for a place, and says whether the run holds it now. */
    ask: (runId: string, name: string, size: number, pool = "p") =>
      Effect.map(store.placeAsked({ runId, name, pool, size }), (asked) => asked.held),
    pause: (runId: string) => store.runPaused(runId, "a step failed"),
    /** Resumes the run, and returns the places that gave out. */
    resume: (runId: string) =>
      Effect.andThen(
        Effect.andThen(store.runUnpaused(runId), store.placesBack(runId)),
        Effect.map(store.placesGiven, named),
      ),
    /** Gives a place back, and returns the places that gave out. */
    leave: (runId: string, name: string) =>
      Effect.andThen(store.placeLeft(runId, name), Effect.map(store.placesGiven, named)),
    held: Effect.map(
      sql<{ readonly place: string }>`
        SELECT run_id || '/' || name AS place FROM workflow_pool_places
        WHERE state IN ('held', 'back') ORDER BY seq
      `,
      (rows) => rows.map((row) => row.place),
    ),
  };
});

it.effect("a resumed run takes back every place it had or none, ahead of whoever is queued", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave, held } = yield* pools(["a", "e", "h", "z"]);
      // Three runs that each held two of the pool's three places, one after the other.
      for (const runId of ["a", "e", "h"]) {
        assert.deepStrictEqual(
          [yield* ask(runId, "one", 3), yield* ask(runId, "two", 3)],
          [true, true],
        );
        yield* pause(runId);
      }
      assert.deepStrictEqual(yield* resume("a"), ["a/one", "a/two"]);
      // One place is free. Taking it would leave `e` holding a place while it cannot go on.
      assert.deepStrictEqual(yield* resume("e"), []);
      assert.deepStrictEqual(yield* resume("h"), []);
      assert.deepStrictEqual(yield* held, ["a/one", "a/two"]);
      // A newcomer does not take the free place from the runs that wait to come back.
      assert.isFalse(yield* ask("z", "one", 3));
      assert.deepStrictEqual(yield* leave("a", "one"), ["e/one", "e/two"]);
      assert.deepStrictEqual(yield* leave("a", "two"), []);
      // `h` comes back as soon as two are free, and the newcomer takes the place after that.
      assert.deepStrictEqual(yield* leave("e", "one"), ["h/one", "h/two"]);
      assert.deepStrictEqual(yield* leave("e", "two"), ["z/one"]);
      assert.deepStrictEqual(yield* held, ["h/one", "h/two", "z/one"]);
    }),
  ),
);

it.effect("a resumed run holds nothing in one pool while it waits for a place in another", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave, held } = yield* pools(["a", "y"]);
      assert.deepStrictEqual(
        [yield* ask("a", "outer", 1, "p"), yield* ask("a", "inner", 1, "q")],
        [true, true],
      );
      yield* pause("a");
      assert.isTrue(yield* ask("y", "outer", 1, "p"));
      // `q` is free, but `a` cannot go on without `p`, and `y` needs `q` to ever leave `p`.
      assert.deepStrictEqual(yield* resume("a"), []);
      assert.deepStrictEqual(yield* held, ["y/outer"]);
      assert.isTrue(yield* ask("y", "inner", 1, "q"));
      assert.deepStrictEqual(yield* leave("y", "inner"), []);
      assert.deepStrictEqual(yield* leave("y", "outer"), ["a/outer", "a/inner"]);
    }),
  ),
);

it.effect("a pool lets in no more than the smallest limit of those inside it", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, leave, held } = yield* pools(["two", "three", "four", "n"]);
      assert.isTrue(yield* ask("two", "one", 2));
      assert.isTrue(yield* ask("three", "one", 3));
      // Three would fit by its own limit, but one of those inside asked for two.
      assert.isFalse(yield* ask("four", "one", 3));
      assert.isFalse(yield* ask("n", "lock", 1));
      // The one in line first goes in when there is room for it; the lock waits for an empty pool.
      assert.deepStrictEqual(yield* leave("two", "one"), ["four/one"]);
      assert.deepStrictEqual(yield* leave("three", "one"), []);
      assert.deepStrictEqual(yield* leave("four", "one"), ["n/lock"]);
      assert.deepStrictEqual(yield* held, ["n/lock"]);
    }),
  ),
);

it.effect("a run paused again before its places came back keeps nobody waiting", () =>
  withStore(
    Effect.gen(function* () {
      const { ask, pause, resume, leave } = yield* pools(["a", "y", "z"]);
      assert.isTrue(yield* ask("a", "lock", 1));
      yield* pause("a");
      assert.isTrue(yield* ask("y", "lock", 1));
      assert.deepStrictEqual(yield* resume("a"), []);
      yield* pause("a");
      assert.deepStrictEqual(yield* leave("y", "lock"), []);
      assert.isTrue(yield* ask("z", "lock", 1));
      assert.deepStrictEqual(yield* resume("a"), []);
      assert.deepStrictEqual(yield* leave("z", "lock"), ["a/lock"]);
    }),
  ),
);

it("cuts a long detail between grapheme clusters", () => {
  const flag = "\u{1F1FA}\u{1F1F8}";
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1998)}${flag}`), "a".repeat(1998));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}e\u0301`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut(`${"a".repeat(1999)}\u1000\u102b`), "a".repeat(1999));
  assert.strictEqual(WorkflowStore.detailCut("a".repeat(2001)), "a".repeat(2000));
});

it.effect("a list sends a large result as data, never a field name in words", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      const listed = Effect.gen(function* () {
        const rows = yield* store.runs(undefined, "preview");
        return rows.map((row) => JSON.parse(row.result_json ?? "null") as Schema.Json);
      });
      yield* store.runStarted({
        runId: "big",
        workflow: "fix",
        version: 1,
        engineTag: "fix@1",
        idempotencyKey: "big",
        input: {},
      });
      yield* store.runEnded("big", "completed", null, { ["k".repeat(400)]: "x".repeat(3000) });
      const [preview] = yield* listed;
      assert.isTrue(typeof preview === "string" && preview.startsWith('{"kkk'));
      assert.isTrue(workflowResultCut(preview));
    }),
  ),
);

it.effect("keeps new runs in start order when the list and watch share a timestamp", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      for (const runId of ["run-a", "run-c", "run-b"]) {
        yield* store.runStarted({
          runId,
          workflow: "batch",
          version: 1,
          engineTag: "batch@1",
          idempotencyKey: runId,
          input: {},
        });
      }
      for (const mode of [undefined, "preview"] as const) {
        const listed = yield* store.runs(undefined, mode);
        assert.strictEqual(new Set(listed.map((run) => run.started_at)).size, 1);
        assert.deepStrictEqual(
          listed.map((run) => run.run_id),
          ["run-b", "run-c", "run-a"],
        );
      }
    }),
  ),
);
