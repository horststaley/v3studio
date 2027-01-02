import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as StudioChat from "./StudioChat.ts";

interface Shell {
  archivedAt: string | null;
  deletedAt: string | null;
  latestRunId: string | null;
  role?: string;
}

const provider = (instanceId: string, driver = "claudeAgent") =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    models: [{ slug: `${instanceId}-model`, name: instanceId }],
  }) as unknown as ServerProvider;

/** A server whose `loop-studio` makes a thread, as the loop's own does. */
const world = (
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** How the workflow ends without a thread. */
    readonly stops?: string;
    /** Whether the workflow's first message never reaches the thread it makes. */
    readonly unsent?: boolean;
    /** Whether the workflow is held before its first step, which tags its run. */
    readonly held?: boolean;
  } = {},
) => {
  const shells = new Map<string, Shell>();
  const started: Array<{ readonly workflow: string; readonly payload: unknown }> = [];
  const runs = new Map<
    string,
    { thread: string | null; endedAt: string | null; status: "running" | "paused" | "cancelled" }
  >();
  const cancelled: Array<string> = [];
  let stored: string | undefined;
  /** The chat's first turn is over, and its workflow has kept the thread. */
  const settle = () => {
    for (const run of runs.values()) {
      run.endedAt = "now";
      stored = run.thread ?? undefined;
    }
  };
  let held = options.held === true;
  let settlesNext = false;
  /** What a read finds, and then the turn that is to end right after it. */
  const reads = <A>(read: () => A) =>
    Effect.sync(() => {
      const found = read();
      if (settlesNext) settle();
      settlesNext = false;
      return found;
    });
  const layer = StudioChat.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({
            ...Workflows.disabled,
            start: (workflow, payload) =>
              Effect.gen(function* () {
                // As long as a start takes, in which another device's would come.
                yield* Effect.yieldNow;
                started.push({ workflow, payload });
                const runId = `run-${started.length}`;
                const thread = options.stops === undefined ? `thread-${started.length}` : null;
                if (thread !== null) {
                  const latestRunId = options.unsent ? null : "turn-1";
                  shells.set(thread, { archivedAt: null, deletedAt: null, latestRunId });
                }
                runs.set(runId, {
                  thread,
                  endedAt: thread === null || options.unsent ? "now" : null,
                  status: "running",
                });
                return { runId } as never;
              }),
            get: (runId) =>
              Effect.succeed({
                run: {
                  endedAt: runs.get(runId)?.endedAt,
                  status: runs.get(runId)?.status,
                  detail: options.stops,
                },
                steps: held ? [] : [{ threadId: runs.get(runId)?.thread ?? null }],
                references: [],
                questions: [],
              } as never),
            list: (filter) =>
              reads(() =>
                filter?.tag !== undefined && held
                  ? []
                  : [...runs]
                      .map(([runId, run]) => ({
                        runId,
                        workflow: "loop-studio",
                        ...run,
                      }))
                      .filter(({ status }) => (filter?.status ?? status) === status)
                      .toReversed(),
              ) as never,
            cancel: (runId) =>
              Effect.sync(() => {
                cancelled.push(runId);
                runs.get(runId)!.endedAt = "now";
              }),
            stored: () =>
              reads(() =>
                stored === undefined ? [] : [{ key: "engine/studio/thread", value: stored }],
              ),
          }),
        ),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadShell: (id: ThreadId) =>
            Effect.sync(() => {
              const shell = shells.get(id);
              return shell === undefined
                ? null
                : ({ id, ...shell, workflowRun: { role: shell.role ?? "studio" } } as never);
            }),
          dispatch: (command: OrchestrationV2Command) =>
            Effect.sync(() => {
              assert.equal(command.type, "thread.unarchive");
              if ("threadId" in command) shells.get(command.threadId)!.archivedAt = null;
              return {} as never;
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
          ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
        } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(options.providers ?? [provider("claudeAgent")]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        ServerSettings.layerTest(options.settings ?? {}),
      ),
    ),
  );
  return {
    layer,
    shells,
    started,
    cancelled,
    settle,
    /** The first run failed at a step, such as the one that keeps its thread. */
    pause: (thread: string | null) => {
      Object.assign(runs.get("run-1")!, { status: "paused", thread });
    },
    /** The owner stopped the first run before it kept its thread. */
    stop: () => {
      Object.assign(runs.get("run-1")!, { status: "cancelled", endedAt: "now" });
    },
    /** The workflow goes on. */
    release: () => {
      held = false;
    },
    /** It is over right after the server's next read of what there is. */
    settleAfterNextRead: () => {
      settlesNext = true;
    },
  };
};
const open = Effect.flatMap(StudioChat.StudioChat, (chat) => chat.open);

it.effect("two devices that open it at once get one chat, and the same one ever after", () => {
  const w = world();
  return Effect.gen(function* () {
    const both = yield* Effect.all([open, open], { concurrency: 2 });
    const same = { threadId: ThreadId.make("thread-1") };
    assert.deepEqual(both, [same, same]);
    assert.deepEqual(w.started, [
      {
        workflow: "loop-studio",
        payload: {
          project: "scratch",
          model: { instanceId: "claudeAgent", model: "claudeAgent-model" },
        },
      },
    ]);
    w.settle();
    w.shells.get("thread-1")!.archivedAt = "yesterday";
    assert.deepEqual(yield* open, same);
    assert.isNull(w.shells.get("thread-1")!.archivedAt);
    assert.lengthOf(w.started, 1);
    // Deleted, it is made anew.
    w.shells.get("thread-1")!.deletedAt = "today";
    assert.deepEqual(yield* open, { threadId: ThreadId.make("thread-2") });
  }).pipe(Effect.provide(w.layer));
});

it.effect("finds the chat whose first turn ends just as another device opens it", () => {
  const w = world();
  return Effect.gen(function* () {
    const first = yield* open;
    w.settleAfterNextRead();
    assert.deepEqual(yield* open, first);
    assert.lengthOf(w.started, 1);
  }).pipe(Effect.provide(w.layer));
});

it.effect("finds the chat that was given up on before its workflow's first step", () => {
  const w = world({ held: true });
  return Effect.gen(function* () {
    const first = yield* open.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("45 seconds");
    assert.include((yield* Fiber.join(first)).message, "just now");
    const second = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
    w.release();
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* Fiber.join(second), { threadId: ThreadId.make("thread-1") });
    assert.lengthOf(w.started, 1);
  }).pipe(Effect.provide(w.layer));
});

it.effect("finds the chat of a run that paused before it kept it, also out of the archive", () => {
  const w = world();
  return Effect.gen(function* () {
    const first = yield* open;
    w.pause("thread-1");
    w.shells.get("thread-1")!.archivedAt = "yesterday";
    assert.deepEqual(yield* open, first);
    assert.isNull(w.shells.get("thread-1")!.archivedAt);
    // Nor is it lost when the owner then stops that run.
    w.stop();
    assert.deepEqual(yield* open, first);
    assert.lengthOf(w.started, 1);
    assert.lengthOf(w.cancelled, 0);
  }).pipe(Effect.provide(w.layer));
});

it.effect("stops a paused run that made no chat, so it can't make a second one later", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* open;
    w.pause(null);
    assert.deepEqual(yield* open, { threadId: ThreadId.make("thread-2") });
    assert.deepEqual(w.cancelled, ["run-1"]);
  }).pipe(Effect.provide(w.layer));
});

it.effect("doesn't open a thread its workflow couldn't write in, which it wouldn't keep", () => {
  const w = world({ unsent: true });
  return Effect.gen(function* () {
    const error = yield* Effect.flip(open);
    assert.include(error.message, "couldn't be opened");
  }).pipe(Effect.provide(w.layer));
});

it.effect("never opens a thread that isn't held to the chat's own role", () => {
  const w = world();
  return Effect.gen(function* () {
    yield* open;
    w.settle();
    w.shells.get("thread-1")!.role = "builder";
    assert.deepEqual(yield* open, { threadId: ThreadId.make("thread-2") });
  }).pipe(Effect.provide(w.layer));
});

it.effect("runs on the default model where that is Claude's own, and never in a box", () => {
  const boxed = {
    driver: ProviderDriverKind.make("claudeAgent"),
    config: { binaryPath: "/usr/local/bin/loop-box-claude" },
  };
  const chosen = { instanceId: ProviderInstanceId.make("work"), model: "opus" };
  const work = { ...provider("work"), models: [...provider("work").models, { slug: "opus" }] };
  const providers = [provider("codex", "codex"), provider("box"), work as ServerProvider];
  const modelOf = (defaultModelSelection: typeof chosen) => {
    const w = world({
      providers,
      settings: { defaultModelSelection, providerInstances: { [boxedId]: boxed } },
    });
    return open.pipe(
      Effect.provide(w.layer),
      Effect.map(() => (w.started[0]!.payload as { readonly model: unknown }).model),
    );
  };
  const boxedId = ProviderInstanceId.make("box");
  return Effect.gen(function* () {
    assert.deepEqual(yield* modelOf(chosen), chosen);
    const other = { instanceId: "work", model: "work-model" };
    assert.deepEqual(yield* modelOf({ ...chosen, instanceId: boxedId }), other);
    assert.deepEqual(yield* modelOf({ ...chosen, model: "one that is gone" }), other);
    assert.deepEqual(
      yield* modelOf({ ...chosen, instanceId: ProviderInstanceId.make("codex") }),
      other,
    );
  });
});

it.effect("says why it can't be opened", () =>
  Effect.gen(function* () {
    const why = (options: Parameters<typeof world>[0]) =>
      Effect.flip(open).pipe(
        Effect.provide(world(options).layer),
        Effect.map(({ message }) => message),
      );
    const boxed = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: { binaryPath: "/usr/local/bin/loop-box-claude" },
    };
    for (const options of [
      { providers: [provider("codex", "codex")] },
      { settings: { providerInstances: { [ProviderInstanceId.make("claudeAgent")]: boxed } } },
    ]) {
      assert.include(
        yield* why(options),
        "a Claude account that is on and doesn't run in a loop box",
      );
    }
    assert.include(yield* why({ stops: "No such model" }), "No such model");
  }),
);
