import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { WorkflowDefinitionFiles } from "@t3tools/contracts/workflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

/** Waits to be let go. */
const hold = `T3.workflow("hold", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const greet = (says: string) => `const { workflow } = T3;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(${JSON.stringify(says)}),
);
`;

const makeInMemoryAgents = () => {
  const turns = new Map<string, Deferred.Deferred<AgentResult>>();
  const turn = (key: string) => {
    const existing = turns.get(key);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<AgentResult>();
    turns.set(key, created);
    return created;
  };
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turn(input.key);
        return {
          threadId: input.thread ?? `thread-${input.key}`,
          turnId: input.key,
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        };
      }),
    result: (started) => Deferred.await(turn(started.turnId)),
    interrupt: (thread) =>
      Effect.suspend(() => {
        const key = thread.turnId;
        const pending = key === undefined ? undefined : turns.get(key);
        if (pending === undefined) return Effect.succeed("ended" as const);
        return Deferred.succeed(pending, {
          ending: "stopped",
          detail: "interrupted",
          reply: "",
        }).pipe(Effect.map((stopped) => (stopped ? ("stopped" as const) : ("ended" as const))));
      }),
  });
};

const waitForProblem = (
  workflows: Workflows.Workflows["Service"],
  matches: boolean | ((problem: string | null | undefined) => boolean),
) =>
  Workflows.wholeLists(workflows.watch).pipe(
    Stream.filter((snapshot) =>
      typeof matches === "boolean"
        ? (snapshot.definition?.problem != null) === matches
        : matches(snapshot.definition?.problem),
    ),
    Stream.runHead,
  );

const makeFolder = Effect.fn("makeFolder")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-defs-" });
  const directory = path.join(home, "workflows");
  const at = (name: string) => path.join(directory, name);
  yield* fileSystem.makeDirectory(directory);
  return { fileSystem, path, home, directory, at };
});

/** A folder holding `hold.ts`, and the workflow runtime over it on a fresh database. */
const setup = Effect.fn("setup")(function* (
  options: {
    readonly wrap?: (fileSystem: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly agents?: WorkflowAgents["Service"];
    readonly store?: typeof WorkflowStore.layer;
  } = {},
) {
  const { fileSystem, path, home, directory, at } = yield* makeFolder();
  yield* fileSystem.writeFileString(at("hold.ts"), hold);
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );
  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions, options.store).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, options.agents ?? makeInMemoryAgents())),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    directory,
    Effect.succeed(true),
  ).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      options.wrap ? options.wrap(fileSystem) : fileSystem,
    ),
  );
  return { fileSystem, at, directory, made, runtime: Layer.effectContext(made) };
});

it.effect(
  "every file in the folder defines workflows, and a saved file is verified before it runs",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, runtime } = yield* setup({
        wrap: (fileSystem) => ({
          ...fileSystem,
          watch: () => Stream.fromQueue(changed),
        }),
      });
      const writeOutside = (name: string, contents: string) =>
        fileSystem
          .writeFileString(at(name), contents)
          .pipe(Effect.andThen(Queue.offer(changed, { _tag: "Update", path: at(name) })));

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        // A file that does not parse is not written, and says where it breaks.
        const broken = yield* definitions.save("greet.ts", "T3.workflow(\n  'x',\n];\n");
        assert.isFalse(broken.changed);
        assert.deepStrictEqual(
          broken.problems.map((problem) => [problem.file, problem.line]),
          [["greet.ts", 3]],
        );
        // Nor is one that defines what another file already does, or drops what a run needs.
        const twice = yield* definitions.save("again.ts", hold);
        assert.include(
          twice.problems[0]?.message ?? "",
          "hold@1 is defined twice, in again.ts and hold.ts",
        );
        const dropped = yield* definitions.save("hold.ts", greet("hello"));
        assert.include(
          dropped.problems[0]?.message ?? "",
          "hold@1 is no longer defined, and 1 of its runs",
        );
        // Nor one that exports something shaped like a workflow without what the engine walks.
        const shaped = yield* definitions.save(
          "shaped.ts",
          'export default [{ name: "shaped", version: 1, body: () => Effect.void }];\n',
        );
        assert.include(shaped.problems[0]?.message ?? "", "is not a workflow");
        // Nor one with an option nothing reads, or a time a schedule cannot fire at.
        const misspelt = yield* definitions.save(
          "misspelt.ts",
          'T3.workflow("misspelt", { version: 1, payload: Schema.Struct({}), retries: 2 }, () => Effect.void);\n',
        );
        assert.include(misspelt.problems[0]?.message ?? "", "does not take `retries`");
        const described = yield* definitions.save(
          "described.ts",
          'T3.workflow("described", { version: 1, payload: Schema.Struct({}), description: ["a"] }, () => Effect.void);\n',
        );
        assert.include(described.problems[0]?.message ?? "", "`description` must be a string");
        const late = yield* definitions.save(
          "late.ts",
          'T3.workflow("late", { version: 1, payload: T3.Tick, triggers: [T3.daily("9am")] }, () => Effect.void);\n',
        );
        assert.include(late.problems[0]?.message ?? "", "24-hour time");
        const weekday = yield* definitions.save(
          "weekday.ts",
          'T3.workflow("weekday", { version: 1, payload: T3.Tick, triggers: [T3.daily("09:00", 1)] }, () => Effect.void);\n',
        );
        assert.include(weekday.problems[0]?.message ?? "", "options must be an object");
        const banana = yield* definitions.save(
          "banana.ts",
          'T3.workflow("banana", { version: 1, payload: T3.Tick, triggers: [T3.every("banana")] }, () => Effect.void);\n',
        );
        assert.include(banana.problems[0]?.message ?? "", 'Write one such as "5 minutes"');
        const twoHooks = yield* definitions.save(
          "hooks.ts",
          'T3.workflow("hooks", { version: 1, payload: T3.WebhookRequest, triggers: [T3.webhook("in"), T3.webhook("in")] }, () => Effect.void);\n',
        );
        assert.include(twoHooks.problems[0]?.message ?? "", 'two hooks named "in"');
        assert.include((yield* definitions.remove("hold.ts")).problems[0]?.message ?? "", "hold@1");
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.name),
          ["hold.ts"],
        );
        // The same change made outside the app is refused as a whole: the file still reads as the
        // version that runs, until it is put back.
        yield* writeOutside("hold.ts", greet("hello"));
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        // Only that file is held back: another file's change still runs, and the held one says why.
        const other =
          'T3.workflow("other", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n';
        // A file the folder's naming leaves out says so, instead of never running without a word.
        yield* fileSystem.writeFileString(at("my flow.ts"), other);
        assert.deepStrictEqual(yield* definitions.save("other.ts", other), {
          changed: true,
          problems: [],
        });
        yield* workflows.start("other", {}, { idempotencyKey: "o" });
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => [file.name, file.problems.length]),
          [
            ["hold.ts", 1],
            ["other.ts", 0],
          ],
        );
        assert.deepStrictEqual(
          (yield* definitions.read).problems.map((problem) => problem.file),
          ["my flow.ts"],
        );
        yield* fileSystem.remove(at("my flow.ts"));
        assert.deepStrictEqual(yield* definitions.remove("other.ts"), {
          changed: true,
          problems: [],
        });
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);
        // A change outside the app that defines a version twice in one file is held back too.
        yield* writeOutside("hold.ts", hold + hold);
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);

        // A new file that passes is there from now on, and what it defines can be started.
        const saved = { changed: true, problems: [] };
        assert.deepStrictEqual(yield* definitions.save("greet.ts", greet("hello")), saved);
        assert.equal(yield* fileSystem.readFileString(at("greet.ts")), greet("hello"));
        const greeted = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
        const done = yield* workflows.waitFor(greeted.runId, (run) => run.status === "completed");
        assert.equal(done.result, "hello");
        // The run that was waiting came through the reload and can still be let go.
        yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");

        // Someone breaks a file outside the app: its last good version keeps running, and the
        // other files go on changing.
        yield* writeOutside("greet.ts", "T3.workflow(");
        yield* waitForProblem(workflows, true);
        const read = yield* definitions.read;
        assert.deepStrictEqual(
          read.files.map((file) => [file.name, file.problems.length]),
          [
            ["greet.ts", 1],
            ["hold.ts", 0],
          ],
        );
        const still = yield* workflows.start("greet", {}, { idempotencyKey: "g2" });
        assert.equal(
          (yield* workflows.waitFor(still.runId, (run) => run.status === "completed")).result,
          "hello",
        );
        // And fixes it, saying something else, this time as the file's one default export.
        yield* writeOutside(
          "greet.ts",
          greet("hi").replace("\nworkflow(", "\nexport default workflow("),
        );
        yield* waitForProblem(workflows, false);
        const fixed = yield* workflows.start("greet", {}, { idempotencyKey: "g3" });
        assert.equal(
          (yield* workflows.waitFor(fixed.runId, (run) => run.status === "completed")).result,
          "hi",
        );
        // A file taken away takes its workflows with it.
        assert.deepStrictEqual(yield* definitions.remove("greet.ts"), saved);
        const gone = yield* workflows
          .start("greet", {}, { idempotencyKey: "g4" })
          .pipe(Effect.flip);
        assert.equal(gone._tag, "WorkflowNotRegisteredError");
        // With no file left, nothing runs, and the runs that ended can still be read.
        assert.deepStrictEqual(yield* definitions.remove("hold.ts"), saved);
        assert.equal((yield* workflows.get(held.runId)).run.status, "completed");
        assert.includeMembers(
          (yield* workflows.list()).map((run) => run.runId),
          [held.runId, greeted.runId],
        );
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Vitest's module runner loads a file its own way; only Node keeps a CommonJS file by its path.
it.live("a file without imports or exports loads again after it changes", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("greet.ts"), greet("hi"));
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace('"hi"', '"hello"'));
        const second = yield* loadDefinitions(file, 2);
        return [first.length, second.length];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "--eval", twice, at("greet.ts")],
        { cwd: import.meta.dirname },
      ),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[1,1]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A helper whose name ends in the file's name is named first in the stack, but is not the file.
it.effect("a load error points at the file's line, not a helper whose name ends the same", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("_greet.ts"),
      'export const fail = () => {\n  throw new Error("no");\n};\n',
    );
    yield* fileSystem.writeFileString(
      at("greet.ts"),
      'import { fail } from "./_greet.ts";\n\nfail();\n',
    );
    const { files } = yield* Effect.flatMap(
      WorkflowRuntime.WorkflowDefinitions,
      (definitions) => definitions.read,
    ).pipe(Effect.provide(runtime), Effect.scoped);
    assert.deepStrictEqual(
      files
        .find((file) => file.name === "greet.ts")
        ?.problems.map((problem) => [problem.file, problem.line]),
      [["greet.ts", 3]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a definition without a payload is reported and keeps the other files' workflows", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("nopayload.ts"),
      'T3.workflow("nopayload", { version: 1 }, () => Effect.succeed("hi"));\n',
    );
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const started = yield* workflows
        .start("hold", {}, { idempotencyKey: "h" })
        .pipe(Effect.mapError(String), Effect.exit);
      assert.isTrue(Exit.isSuccess(started), String(started));
      const { files } = yield* Effect.flatMap(
        WorkflowRuntime.WorkflowDefinitions,
        (definitions) => definitions.read,
      );
      assert.include(
        files
          .find((file) => file.name === "nopayload.ts")
          ?.problems.map((problem) => problem.message)
          .join("\n") ?? "",
        "payload",
      );
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Node keeps an imported module by its address, so a helper the file imports must load again too.
it.live("a file loads again with the current version of the helpers it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("_helpers.ts"), 'export const x = "old";\n');
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { x } from "./_helpers.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(x));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "_helpers.ts");
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(helpers, 'export const x = "new";\\nexport const y = "added";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("{ x }", "{ x, y }").replace("version: 1", "version: 2"));
        const second = yield* loadDefinitions(file, 2).pipe(
          Effect.map((loaded) => loaded.map((definition) => definition.version)),
          Effect.catchCause((cause) => Effect.succeed(String(cause))),
        );
        return [first.map((definition) => definition.version), second];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[[1],[2]]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a change held back by a run goes in once that run ends, with no further edit", () =>
  Effect.gen(function* () {
    // The folder's changes are told by hand, so the test does not hang on a watcher starting.
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }),
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      yield* fileSystem.writeFileString(at("hold.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      yield* waitForProblem(workflows, true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
      // Nothing is told of the folder now: the held change goes in on its own.
      yield* waitForProblem(workflows, false);
      assert.deepStrictEqual(
        (yield* definitions.read).files.map((file) => file.workflows),
        [["greet@1"]],
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const tuned = (title: string) => `const tuned = T3.settings("tuned", {
  title: ${JSON.stringify(title)},
  shared: {
    word: { kind: "text", title: "Word", default: "hello" },
    every: { kind: "span", title: "Every", default: "1 hour" },
  },
});
T3.workflow("ticking", { version: 1, payload: T3.Tick, triggers: [T3.every(tuned.now().shared.every)] }, () =>
  Effect.void,
);
T3.workflow("tuned", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.sync(() => String(tuned.now().shared.word)),
);
T3.workflow("late", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.sync(() => T3.settings("late", { title: "Late" })),
);
`;

it.effect("a file's settings are listed, a save reaches its runs and loads it again", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }),
    });
    yield* fileSystem.writeFileString(at("tuned.ts"), tuned("Tuned"));
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const settings = yield* WorkflowSettings.WorkflowSettings;
      const run = Effect.fn("run")(function* (key: string) {
        const started = yield* workflows.start("tuned", {}, { idempotencyKey: key });
        return (yield* workflows.waitFor(started.runId, (one) => one.status === "completed"))
          .result;
      });

      const [group] = (yield* settings.list).groups;
      assert.strictEqual(group?.declaration.title, "Tuned");
      assert.deepStrictEqual(group?.values, {
        shared: { word: "hello", every: "1 hour" },
        entries: {},
      });
      assert.strictEqual(yield* run("a"), "hello");

      // Another file may not declare the same settings.
      const twice = yield* definitions.save(
        "again.ts",
        tuned("Again")
          .replaceAll('"tuned"', '"again"')
          .replace('T3.settings("again"', 'T3.settings("tuned"'),
      );
      assert.isFalse(twice.changed);
      assert.include(
        twice.problems[0]?.message ?? "",
        'settings("tuned") are declared in tuned.ts',
      );

      const revision = (yield* Workflows.wholeLists(workflows.watch).pipe(Stream.runHead)).pipe(
        Option.flatMap((snapshot) => Option.fromNullishOr(snapshot.definition?.revision)),
        Option.getOrElse(() => 0),
      );
      // A value the file's own trigger refuses is never kept, so the file keeps loading.
      const tooOften = yield* settings
        .save(
          {
            name: "tuned",
            baseVersion: 0,
            values: { shared: { word: "howdy", every: "30 seconds" }, entries: {} },
          },
          { label: "Laptop", sessionId: "s" },
        )
        .pipe(Effect.flip);
      assert.include(tooOften.message, "tuned.ts would not load with these settings");
      assert.include(tooOften.message, "shorter than the shortest, one minute");
      assert.deepStrictEqual(
        yield* settings.save(
          {
            name: "tuned",
            baseVersion: 0,
            values: { shared: { word: "howdy", every: "1 hour" }, entries: {} },
          },
          { label: "Laptop", sessionId: "s" },
        ),
        { version: 1 },
      );
      assert.strictEqual(yield* run("b"), "howdy");
      // The file loads again, so what it makes from its settings follows them.
      yield* Workflows.wholeLists(workflows.watch).pipe(
        Stream.filter((snapshot) => (snapshot.definition?.revision ?? 0) > revision),
        Stream.runHead,
      );

      // Renamed, the file keeps its settings: the old name's declaration is let go first.
      yield* fileSystem.rename(at("tuned.ts"), at("renamed.ts"));
      yield* Queue.offerAll(changed, [
        { _tag: "Remove", path: at("tuned.ts") },
        { _tag: "Create", path: at("renamed.ts") },
      ]);
      const renamed = yield* definitions.read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: ({ files }) =>
            files.some((file) => file.name === "renamed.ts" && file.workflows.length > 0) &&
            !files.some((file) => file.name === "tuned.ts"),
        }),
      );
      assert.deepStrictEqual(
        renamed.files.find((file) => file.name === "renamed.ts")?.problems,
        [],
      );
      assert.strictEqual((yield* settings.list).groups[0]?.version, 1);

      // Settings are declared as the file loads, never later from a run.
      const late = yield* workflows.start("late", {}, { idempotencyKey: "l" });
      const failed = yield* workflows.waitFor(late.runId, (one) => one.status !== "running");
      assert.include(
        JSON.stringify(failed),
        "T3.settings was called after its file finished loading",
      );

      // A file turned away because another declares its settings loads once that file goes,
      // though the file itself did not change.
      yield* fileSystem.writeFileString(
        at("again.ts"),
        tuned("Again")
          .replace(/T3\.workflow\("ticking"[\s\S]*$/, "")
          .concat(
            'T3.workflow("again", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>\n  Effect.sync(() => String(tuned.now().shared.word)),\n);\n',
          ),
      );
      yield* Queue.offer(changed, { _tag: "Create", path: at("again.ts") });
      const turnedAway = yield* definitions.read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: ({ files }) =>
            (files.find((file) => file.name === "again.ts")?.problems.length ?? 0) > 0,
        }),
      );
      assert.include(
        turnedAway.files.find((file) => file.name === "again.ts")?.problems[0]?.message ?? "",
        'settings("tuned") are declared in renamed.ts',
      );
      yield* fileSystem.remove(at("renamed.ts"));
      yield* Queue.offer(changed, { _tag: "Remove", path: at("renamed.ts") });
      const freed = yield* definitions.read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: ({ files }) =>
            files.some((file) => file.name === "again.ts" && file.workflows.length > 0),
        }),
      );
      assert.deepStrictEqual(freed.files.find((file) => file.name === "again.ts")?.problems, []);
      const [again] = (yield* settings.list).groups;
      assert.strictEqual(again?.declaration.title, "Again");
      assert.strictEqual(again?.version, 1);

      // A file that loaded, then clashed after an edit, lets everything go once it is deleted.
      const titles = Effect.map(settings.list, ({ groups }) =>
        groups.map((group) => group.declaration.title),
      );
      const settle = (
        done: (read: WorkflowDefinitionFiles, now: ReadonlyArray<string>) => boolean,
      ) =>
        Effect.all([definitions.read, titles]).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis"),
            until: ([read, now]) => done(read, now),
          }),
        );
      const other = (declares: string) =>
        `T3.settings(${JSON.stringify(declares)}, { title: "Other" });\nT3.workflow("otherflow", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n`;
      yield* fileSystem.writeFileString(at("other.ts"), other("other"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("other.ts") });
      yield* settle((_, now) => now.includes("Other"));
      yield* fileSystem.writeFileString(at("other.ts"), other("tuned"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("other.ts") });
      yield* settle(
        ({ files }) => (files.find((file) => file.name === "other.ts")?.problems.length ?? 0) > 0,
      );
      yield* fileSystem.remove(at("other.ts"));
      yield* Queue.offer(changed, { _tag: "Remove", path: at("other.ts") });
      const [gone, left] = yield* settle(
        ({ files, problem }, now) =>
          !files.some((file) => file.name === "other.ts") &&
          !now.includes("Other") &&
          !(problem ?? "").includes("other.ts"),
      );
      assert.deepStrictEqual(left, ["Again"]);
      assert.notInclude(gone.problem ?? "", "other.ts");

      // Two files that swap their settings in one change both load: each looks past what the
      // other declared before.
      const swapping = (file: string, declares: string) =>
        `T3.settings(${JSON.stringify(declares)}, { title: ${JSON.stringify(file)} });\nT3.workflow(${JSON.stringify(`${file}flow`)}, { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n`;
      yield* fileSystem.writeFileString(at("one.ts"), swapping("one", "first"));
      yield* fileSystem.writeFileString(at("two.ts"), swapping("two", "second"));
      yield* Queue.offerAll(changed, [
        { _tag: "Create", path: at("one.ts") },
        { _tag: "Create", path: at("two.ts") },
      ]);
      yield* settle((_, now) => now.includes("one") && now.includes("two"));
      yield* fileSystem.writeFileString(at("one.ts"), swapping("one", "second"));
      yield* fileSystem.writeFileString(at("two.ts"), swapping("two", "first"));
      yield* Queue.offerAll(changed, [
        { _tag: "Update", path: at("one.ts") },
        { _tag: "Update", path: at("two.ts") },
      ]);
      const declaredBy = Effect.map(settings.list, ({ groups }) =>
        Object.fromEntries(
          groups.map((group) => [group.declaration.name, group.declaration.title]),
        ),
      );
      const swapped = yield* declaredBy.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: (by) => by["first"] === "two" && by["second"] === "one",
        }),
      );
      assert.strictEqual(swapped["first"], "two");
      const afterSwap = yield* definitions.read;
      assert.deepStrictEqual(
        afterSwap.files
          .filter((file) => file.name === "one.ts" || file.name === "two.ts")
          .map((file) => file.problems),
        [[], []],
      );

      // A third file that takes a name another file has just taken in the same change is still
      // turned away: only files waiting for their second try are looked past.
      yield* fileSystem.writeFileString(at("three.ts"), swapping("three", "third"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("three.ts") });
      yield* settle((_, now) => now.includes("three"));
      yield* fileSystem.writeFileString(at("one.ts"), swapping("one", "first"));
      yield* fileSystem.writeFileString(at("two.ts"), swapping("two", "second"));
      yield* fileSystem.writeFileString(at("three.ts"), swapping("three", "first"));
      yield* Queue.offerAll(changed, [
        { _tag: "Update", path: at("one.ts") },
        { _tag: "Update", path: at("two.ts") },
        { _tag: "Update", path: at("three.ts") },
      ]);
      const [threeWay] = yield* Effect.all([definitions.read, declaredBy]).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: ([read, by]) =>
            by["first"] === "one" &&
            by["second"] === "two" &&
            (read.files.find((file) => file.name === "three.ts")?.problems.length ?? 0) > 0,
        }),
      );
      assert.include(
        threeWay.files.find((file) => file.name === "three.ts")?.problems[0]?.message ?? "",
        'settings("first") are declared in one.ts',
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const saving = `const tuned = T3.settings("tuned", {
  title: "Tuned",
  shared: { word: { kind: "text", title: "Word", default: "hello" } },
});
const { step, within, wait } = T3;
T3.workflow("saving", { version: 1, payload: Schema.Struct({ word: Schema.String }), returns: Schema.Array(Schema.String) }, ({ word }) =>
  within("tuning", { limit: 1 }, Effect.gen(function* () {
    yield* step("save", { returns: Schema.Void }, Effect.asVoid(tuned.save(
      () => ({ shared: { word }, entries: {} }), { answeredBySession: "phone" }, "Set " + word,
    )));
    yield* wait("go", { returns: Schema.Null });
    return [word, yield* step("last", { returns: Schema.String }, Effect.sync(() => String(tuned.now().shared.word)))];
  })),
);
`;

it.effect("a run that saves its own settings goes on after the reload, in the pool it holds", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: () => Stream.never }),
    });
    yield* fileSystem.writeFileString(at("saving.ts"), saving);
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const revision = Workflows.wholeLists(workflows.watch).pipe(
        Stream.map((snapshot) => snapshot.definition?.revision ?? 0),
      );
      const before = Option.getOrThrow(yield* Stream.runHead(revision));
      const first = yield* workflows.start("saving", { word: "one" }, { idempotencyKey: "1" });
      yield* revision.pipe(
        Stream.filter((at) => at > before),
        Stream.runHead,
      );
      const second = yield* workflows.start("saving", { word: "two" }, { idempotencyKey: "2" });
      for (const [run, result] of [
        [first, ["one", "one"]],
        [second, ["two", "two"]],
      ] as const) {
        yield* workflows.signal({ runId: run.runId, wait: "go" }, null, { id: run.runId });
        const {
          status,
          detail,
          result: said,
        } = yield* workflows.waitFor(
          run.runId,
          (one) => one.status === "completed" || one.status === "paused",
        );
        assert.deepStrictEqual([status, detail, said], ["completed", null, result]);
      }
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a touched file loads again, so its settings read the files they come from again", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }),
    });
    yield* fileSystem.writeFileString(at("who.json"), JSON.stringify({ who: "first" }));
    yield* fileSystem.writeFileString(
      at("seeded.ts"),
      `import * as NodeFS from "node:fs";
const from = ${JSON.stringify(at("who.json"))};
T3.settings("seeded", {
  title: "Seeded",
  shared: { who: { kind: "text", title: "Who", confirm: true } },
  seed: () => ({ from: "who.json", values: { shared: JSON.parse(NodeFS.readFileSync(from, "utf8")) } }),
});
T3.workflow("seededflow", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);
`,
    );
    yield* Effect.gen(function* () {
      const settings = yield* WorkflowSettings.WorkflowSettings;
      const who = settings.list.pipe(
        Effect.map((listed) => listed.groups[0]?.values.shared["who"]),
      );
      assert.strictEqual(yield* who, "first");
      // The file the settings come from changes, then the workflow file is touched.
      yield* fileSystem.writeFileString(at("who.json"), JSON.stringify({ who: "second" }));
      // Seconds since 1970: a time in 2100, later than any the file had.
      yield* fileSystem.utimes(at("seeded.ts"), 4_102_444_800, 4_102_444_800);
      yield* Queue.offer(changed, { _tag: "Update", path: at("seeded.ts") });
      assert.strictEqual(
        yield* who.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis"),
            until: (now) => now === "second",
          }),
        ),
        "second",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a file removed before the reload its settings save asked for lets its settings go", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    // Set, listing the folder waits for it: the save's reload is held there while the file goes.
    let gate: Deferred.Deferred<void> | undefined;
    const listing = yield* Deferred.make<void>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
        readDirectory: (path, options) => {
          const held = gate;
          return held === undefined
            ? fileSystem.readDirectory(path, options)
            : Deferred.succeed(listing, undefined).pipe(
                Effect.andThen(Deferred.await(held)),
                Effect.andThen(fileSystem.readDirectory(path, options)),
              );
        },
      }),
    });
    yield* fileSystem.writeFileString(at("tuned.ts"), tuned("Tuned"));
    yield* Effect.gen(function* () {
      const settings = yield* WorkflowSettings.WorkflowSettings;
      assert.strictEqual((yield* settings.list).groups.length, 1);
      const release = yield* Deferred.make<void>();
      gate = release;
      yield* settings.save(
        {
          name: "tuned",
          baseVersion: 0,
          values: { shared: { word: "howdy", every: "1 hour" }, entries: {} },
        },
        { label: "Laptop", sessionId: "s" },
      );
      yield* Deferred.await(listing);
      yield* fileSystem.remove(at("tuned.ts"));
      gate = undefined;
      yield* Deferred.succeed(release, undefined);
      const groups = yield* settings.list.pipe(
        Effect.map((listed) => listed.groups),
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: (groups) => groups.length === 0,
        }),
      );
      assert.deepStrictEqual(groups, []);
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A rescan loads a file again only when it or a helper it imports changed, so a load that fails
// on a missing helper must count that helper as imported for its creation to be seen.
it.live("a load that cannot find a helper counts it among the files it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { value } from "./helpers/value.ts";\nT3.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(value));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "helpers");
      const program = Effect.gen(function* () {
        const missing = new Set();
        const failed = yield* loadDefinitions(file, 1, missing).pipe(Effect.flip);
        NodeFS.mkdirSync(helpers);
        NodeFS.writeFileSync(NodePath.join(helpers, "value.ts"), 'export const value = "ready";\\n');
        const found = new Set();
        const loaded = yield* loadDefinitions(file, 2, found);
        return [
          failed._tag,
          [...missing].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          [...found].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          loaded.length,
        ];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(
      stdout.trim(),
      JSON.stringify([
        "WorkflowDefinitionsLoadError",
        ["helpers/value.ts"],
        ["helpers/value.ts"],
        1,
      ]),
      stderr,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("with no engine up, a change still keeps a version a waiting run needs", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let failing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.suspend(() =>
        failing ? Effect.die(new Error("database temporarily unavailable")) : WorkflowStore.make,
      ),
    );
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: () => Stream.fromQueue(changed) }),
      store,
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      // The replacement and the restore both fail, so no engine is left to ask about runs.
      failing = true;
      yield* fileSystem.writeFileString(at("greet.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("greet.ts") });
      yield* waitForProblem(workflows, (text) => text?.includes("engine did not start") === true);
      yield* fileSystem.writeFileString(at("hold.ts"), greet("bye").replace('"greet"', '"bye"'));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      failing = false;
      yield* waitForProblem(
        workflows,
        (text) => text?.includes("hold@1 is no longer defined") === true,
      );
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      assert.equal(
        (yield* workflows.waitFor(held.runId, (run) => run.status === "completed")).result,
        "go on",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a reload does not wait for an agent that is still at work, and its step ends with the turn",
  () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<AgentResult>();
      const started = yield* Deferred.make<void>();
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            Effect.as(Deferred.succeed(started, undefined), {
              threadId: "thread",
              turnId: input.key,
            }),
          result: () => Deferred.await(ended),
          interrupt: () => Effect.succeed("stopped" as const),
        },
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(T3.agent("work", { brief: "Do it.", project: "p" }), (done) => done.value),
);
`,
      );
      const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const helped = yield* ticking(
          Effect.gen(function* () {
            const run = yield* workflows.start("helper", {}, { idempotencyKey: "a" });
            yield* Deferred.await(started);
            yield* workflows.waitFor(run.runId, (row) => row.status === "waiting");
            return run;
          }),
        );

        // The test clock stands still during the save, so an engine that waited for the agent's
        // step to finish would never stop: the step is not given up on, and the turn does not end.
        // The swap cannot be interrupted, so a stuck save is unblocked by ending the turn.
        const saving = yield* Effect.forkChild(definitions.save("greet.ts", greet("hello")));
        const saved = yield* Fiber.await(saving).pipe(
          Effect.timeoutOption("10 seconds"),
          TestClock.withLive,
        );
        if (Option.isNone(saved)) {
          yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "late" });
          yield* ticking(Fiber.await(saving));
          assert.fail("The reload waited for the agent's turn to end.");
        }
        assert.isTrue(Exit.isSuccess(saved.value) && saved.value.value.changed);
        assert.equal((yield* workflows.get(helped.runId)).run.status, "waiting");

        // The turn ends after the reload, and the new engine carries its result into the run.
        yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "all done" });
        const done = yield* ticking(
          workflows.waitFor(helped.runId, (run) => run.status === "completed"),
        );
        assert.equal(done.result, "all done");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancellation stops linked launches and corrections acknowledged late", () =>
  Effect.gen(function* () {
    for (const late of ["work/0", "work/0/correct/0"]) {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const stops: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepThread: (...args) =>
              real
                .stepThread(...args)
                .pipe(
                  Effect.tap(() =>
                    args[4]?.endsWith(`/${late}`) === true
                      ? Deferred.succeed(recorded, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            (input.key.endsWith(`/${late}`)
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.void
            ).pipe(Effect.as({ threadId: "thread", environment: "env-b", turnId: input.key })),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "" }),
          interrupt: (turn) =>
            Effect.sync(() => {
              if (!turn.turnId?.endsWith(`/${late}`)) return "ended" as const;
              stops.push(turn);
              return "stopped" as const;
            }),
        },
        store,
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `T3.workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.asVoid(T3.agent("work", { brief: "Do it.", project: "p", environment: "env-b", returns: Schema.Struct({ head: Schema.String }) })),
);
`,
      );
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("helper", {}, { idempotencyKey: late });
        yield* Deferred.await(started);
        yield* workflows.cancel(runId);
        yield* Deferred.succeed(reply, undefined);
        yield* Deferred.await(recorded);
        yield* workflows.sweep;
        assert.deepStrictEqual(stops, [
          { threadId: "thread", environment: "env-b", turnId: `${runId}/${late}` },
        ]);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "workflows are off until turned on, and a run left waiting when they are turned off goes on once they are on again",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, directory, made } = yield* setup();
      // Its top level counts the times it was loaded.
      yield* fileSystem.writeFileString(
        at("counted.ts"),
        "globalThis.t3GatedLoads = (globalThis.t3GatedLoads ?? 0) + 1;\nexport default [];\n",
      );
      const loads = () => (globalThis as { t3GatedLoads?: number }).t3GatedLoads ?? 0;
      yield* Effect.gen(function* () {
        const { turn, context } = yield* WorkflowRuntime.gate(made, directory);
        const workflows = Context.get(context, Workflows.Workflows);
        const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
        const start = workflows.start("hold", {}, { idempotencyKey: "h" });

        assert.equal((yield* Effect.flip(start)).message, Workflows.OFF);
        assert.equal((yield* Effect.flip(workflows.list())).message, Workflows.OFF);
        assert.deepStrictEqual((yield* definitions.read).files, []);
        assert.equal(loads(), 0);

        yield* turn(true);
        assert.equal(loads(), 1);
        const held = yield* start;
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        yield* turn(false);
        const signal = workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        assert.equal((yield* Effect.flip(signal)).message, Workflows.OFF);

        yield* turn(true);
        yield* signal;
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");
      }).pipe(Effect.scoped, Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
