import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type StudioChange, StudioError } from "@t3tools/contracts/studio";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as StudioSettings from "../../../studio/StudioSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as StudioHandlers from "./handlers.ts";
import { StudioToolkit } from "./tools.ts";

const CHANGE: StudioChange = {
  id: "studio-change:1" as StudioChange["id"],
  title: "Daily digest",
  project: "garden",
  before: "On",
  after: "Off",
  changedAt: "2026-12-25T10:00:00.000Z",
  undone: null,
};
const ROUNDS = { field: "rounds", before: 3, after: 5 };

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  role: "studio" | "dispatcher" | "none" = "studio",
) =>
  McpToolAccess.HandlersLayer.layer(StudioHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:studio"),
          requestNamespace: "thread:studio",
          thread: {
            threadId: ThreadId.make("thread-studio"),
            providerSessionId: "session-studio",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: false,
            ...(role === "none" ? {} : { workflowRole: role }),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
        Layer.succeed(StudioSettings.StudioSettings, {
          app: Effect.succeed({ pages: [] }),
          models: Effect.succeed([]),
          changes: Stream.empty,
          change: ({ setting, value }: { setting: string; value: unknown }) =>
            setting !== "dispatcher_digest"
              ? Effect.fail(new StudioError({ message: `${setting} can't be changed here.` }))
              : Effect.succeed(value === true ? null : CHANGE),
          asked: () => Effect.succeed([ROUNDS]),
        } as unknown as StudioSettings.StudioSettings["Service"]),
      ),
    ),
  );

const call = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* StudioToolkit;
    return yield* toolkit.handle("t3_studio", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });
const card = (n: number) =>
  ({
    runId: `run-${n}`,
    workflow: "loop-studio-change",
    title: "Settings of garden",
    status: "waiting",
    detail: "change",
    startedAt: "2026-12-25T10:00:00.000Z",
  }) as never;

it.effect("changes a setting at once, and gives the chat's row the change", () =>
  Effect.gen(function* () {
    const change = { action: "change", setting: "dispatcher_digest", project: "garden" };
    expect(yield* call({ ...change, value: false })).toEqual({
      text: "Daily digest: On before, Off now.",
      studioChangeId: "studio-change:1",
    });
    expect(yield* call({ ...change, value: true })).toEqual({
      text: "It already is so, so nothing changed.",
    });
    expect(yield* call({ ...change, setting: "merge_method", value: "merge" })).toMatchObject({
      message: "merge_method can't be changed here.",
    });
  }).pipe(Effect.provide(handlersWith({}))),
);

it.effect("puts a project's change on one card about its own thread, five at most", () => {
  const starts: Array<unknown> = [];
  let open = 0;
  let answered = false;
  return Effect.gen(function* () {
    const ask = {
      action: "ask",
      project: "garden",
      changes: [{ setting: "rounds", value: 5 }],
    };
    expect(yield* call(ask)).toMatchObject({
      text: expect.stringContaining("Nothing has changed yet"),
    });
    expect(starts).toMatchObject([
      [
        "loop-studio-change",
        { project: "garden", changes: [ROUNDS], chat: "thread-studio" },
        { subject: { kind: "thread", key: "thread-studio" } },
      ],
    ]);
    open = 5;
    expect(yield* call(ask)).toMatchObject({ message: expect.stringContaining("5 of your cards") });
    expect(starts).toHaveLength(1);
    expect(yield* call({ action: "cards" })).toMatchObject({
      read: Array.from({ length: 5 }, () => ({ title: "Settings of garden" })),
    });
    // The owner answered them: their runs wait to tell the chat, and no card does.
    answered = true;
    expect(yield* call({ action: "cards" })).toEqual({ read: [] });
    yield* call(ask);
    expect(starts).toHaveLength(2);
  }).pipe(
    Effect.provide(
      handlersWith({
        start: (...input) =>
          Effect.sync(() => {
            starts.push(input);
            return { runId: "run-1" } as never;
          }),
        waitFor: () => Effect.succeed(card(1)),
        list: (filter) =>
          Effect.succeed(
            filter?.status === "waiting" ? Array.from({ length: open }, (_, n) => card(n)) : [],
          ),
        questions: Effect.sync(() =>
          answered ? [] : Array.from({ length: open }, (_, n) => ({ runId: `run-${n}` }) as never),
        ),
      }),
    ),
  );
});

it.effect("puts up no more than five cards when they are asked for together", () => {
  let open = 4;
  const ask = { action: "ask", project: "garden", changes: [{ setting: "rounds", value: 5 }] };
  return Effect.gen(function* () {
    const both = yield* Effect.all([call(ask), call(ask)], { concurrency: 2 });
    expect(both).toMatchObject([
      { text: expect.stringContaining("on a card") },
      { message: expect.stringContaining("5 of your cards") },
    ]);
    expect(open).toBe(5);
  }).pipe(
    Effect.provide(
      handlersWith({
        start: () => Effect.as(Effect.yieldNow, { runId: "run-new" } as never),
        waitFor: () =>
          Effect.sync(() => {
            open += 1;
            return card(open);
          }),
        list: (filter) =>
          Effect.sync(() =>
            filter?.status === "waiting" ? Array.from({ length: open }, (_, n) => card(n)) : [],
          ),
        questions: Effect.sync(() =>
          Array.from({ length: open }, (_, n) => ({ runId: `run-${n}` }) as never),
        ),
      }),
    ),
  );
});

it.effect("promises no card or message while a change is still getting ready", () =>
  Effect.gen(function* () {
    const asking = yield* call({
      action: "ask",
      project: "garden",
      changes: [{ setting: "rounds", value: 5 }],
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    expect(yield* Fiber.join(asking)).toMatchObject({
      text: expect.stringContaining("Don't say that there is a card until `cards` lists it"),
    });
  }).pipe(
    Effect.provide(
      handlersWith({
        start: () => Effect.succeed({ runId: "run-1" } as never),
        waitFor: () => Effect.never,
        list: () => Effect.succeed([]),
        questions: Effect.succeed([]),
      }),
    ),
  ),
);

it.effect("counts changes still getting ready, and not those whose card was answered", () => {
  // Each asked for more than a minute ago: three at work, and one paused as its card came up.
  const going = ["running", "running", "running", "paused"];
  let answered = false;
  return Effect.gen(function* () {
    const ask = { action: "ask", project: "garden", changes: [{ setting: "rounds", value: 5 }] };
    expect(yield* call(ask)).toMatchObject({
      message: expect.stringContaining("1 of your cards open and 4 on the way"),
    });
    answered = true;
    expect(yield* call(ask)).toMatchObject({ text: expect.stringContaining("on a card") });
  }).pipe(
    Effect.provide(
      handlersWith({
        start: () => Effect.succeed({ runId: "run-new" } as never),
        waitFor: () => Effect.succeed(card(9)),
        list: (filter) =>
          Effect.succeed(
            filter?.status === "waiting"
              ? [card(9)]
              : going.flatMap((status, n) =>
                  status === filter?.status ? [{ ...(card(n) as object), status } as never] : [],
                ),
          ),
        get: () =>
          Effect.sync(
            () =>
              ({
                steps: [
                  { kind: "step" },
                  { kind: "ask", status: answered ? "completed" : "running" },
                ],
              }) as never,
          ),
        questions: Effect.succeed([{ runId: "run-9" } as never]),
      }),
    ),
  );
});

it.effect("answers no thread but the Studio chat", () =>
  Effect.forEach(["dispatcher", "none"] as const, (role) =>
    call({ action: "settings" }).pipe(
      Effect.provide(handlersWith({}, role)),
      Effect.map((result) => expect(result).toBeInstanceOf(OrchestratorMcpFailure)),
    ),
  ),
);
