import { expect, it } from "@effect/vitest";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { LoginStoreError } from "@t3tools/contracts/login";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as LoginStore from "./LoginStore.ts";
import * as LoginYeses from "./LoginYeses.ts";

const OPEN = { archivedAt: null, settledAt: null, deletedAt: null };

/** An event of the thread "mine", so many minutes after the start of the clock. */
const at = (minutes: number, type: string) =>
  ({ type, threadId: "mine", occurredAt: DateTime.makeUnsafe(minutes * 60_000) }) as never;

/** Lets so many seconds go by, five at a time, and what waits for them run. */
const pass = (seconds: number) =>
  TestClock.adjust("5 seconds").pipe(
    Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))),
    Effect.repeat({ times: seconds / 5 - 1 }),
  );

const bench = Effect.fn(function* (
  options: {
    readonly questions?: ReadonlyArray<Partial<WorkflowQuestion>>;
    /** What happened before this server started. */
    readonly history?: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly held?: Partial<LoginStore.HeldYes>;
  } = {},
) {
  let thread: object | null = OPEN;
  const history = [...(options.history ?? [])];
  // Given for a whole thread as the clock started.
  const until = 24 * 60 * 60;
  const yes = { run: "run-1", login: 3, site: "a.example", thread: "mine", until, ...options.held };
  const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 100 });
  const seen = { ended: [] as Array<string | undefined>, cancelled: [] as Array<string> };
  const ended = yield* Deferred.make<void>();
  let failures = 0;
  yield* Layer.build(
    LoginYeses.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(LoginStore.LoginStore, {
            held: Effect.suspend(() =>
              failures-- > 0
                ? Effect.fail(new LoginStoreError({ reason: "no_answer" }))
                : Effect.succeed([yes]),
            ),
            endYeses: (thread) =>
              Effect.suspend(() => {
                seen.ended.push(thread);
                return Deferred.succeed(ended, undefined).pipe(Effect.asVoid);
              }),
          } as Partial<LoginStore.LoginStore["Service"]> as never),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () => Stream.fromPubSub(events),
            getThreadShell: () => Effect.sync(() => thread),
          } as Partial<Orchestrator.OrchestratorV2["Service"]> as never),
          Layer.succeed(EventSink.EventSinkV2, {
            latestSequence: () => Effect.sync(() => history.length),
            stream: (input) =>
              Stream.fromIterable(history).pipe(
                Stream.filter(
                  (event) => event.threadId === input?.threadId && event.type === input.eventType,
                ),
                Stream.map((event) => ({ sequence: 1, commandId: null, event })),
              ),
          } as Partial<EventSink.EventSinkV2["Service"]> as never),
          Layer.succeed(
            Workflows.Workflows,
            Workflows.Workflows.of({
              ...Workflows.disabled,
              openQuestions: Stream.succeed(
                (options.questions ?? []) as ReadonlyArray<WorkflowQuestion>,
              ),
              cancel: (runId) => Effect.sync(() => void seen.cancelled.push(runId)),
            }),
          ),
        ),
      ),
    ),
  );
  return {
    seen,
    ended: Deferred.await(ended),
    failing: (times: number) => void (failures = times),
    is: (now: object | null) => void (thread = now),
    say: Effect.fn(function* (type: string, threadId: string) {
      const event = { type, threadId, occurredAt: yield* DateTime.now } as never;
      history.push(event);
      yield* PubSub.publish(events, event);
    }),
  };
});

it.effect("ends a thread's Yeses when it is archived, deleted or settled, and no other's", () =>
  Effect.gen(function* () {
    for (const type of ["thread.archived", "thread.deleted", "thread.settled"]) {
      const { seen, ended, say } = yield* bench();
      yield* say("run.updated", "mine");
      yield* say("thread.archived", "other");
      yield* say(type, "mine");
      yield* ended;
      expect(seen.ended).toEqual(["mine"]);
    }
  }).pipe(Effect.scoped),
);

it.effect("ends them once the store is back, though the thread was opened again by then", () =>
  Effect.gen(function* () {
    const { seen, say, failing } = yield* bench();
    yield* pass(5);
    failing(200);
    yield* say("thread.archived", "mine");
    yield* say("thread.unarchived", "mine");
    yield* pass(15 * 60);
    expect(seen.ended).toEqual([]);
    yield* pass(3 * 60);
    expect(seen.ended[0]).toBe("mine");
  }).pipe(Effect.scoped),
);

it.effect("ends them after a start too, for an end since the Yes and no earlier one", () =>
  Effect.gen(function* () {
    const once = { tab: "tab-1", until: 65 * 60 };
    for (const [history, held, over] of [
      [[at(30, "thread.settled"), at(31, "thread.unsettled")], {}, true],
      [[at(-1, "thread.settled"), at(31, "thread.unsettled")], {}, false],
      [[at(61, "thread.archived")], once, true],
      [[at(59, "thread.archived")], once, false],
    ] as const) {
      const { seen } = yield* bench({ history, held });
      yield* pass(5);
      expect(seen.ended).toEqual(over ? ["mine"] : []);
    }
  }).pipe(Effect.scoped),
);

it.effect("ends the Yeses of a thread that is no longer open", () =>
  Effect.gen(function* () {
    const then = DateTime.makeUnsafe(1);
    const over = [{ archivedAt: then }, { settledAt: then }, { deletedAt: then }];
    for (const now of [...over.map((change) => ({ ...OPEN, ...change })), null]) {
      const { seen, is } = yield* bench();
      yield* pass(4 * 60);
      expect(seen.ended).toEqual([]);
      is(now);
      yield* pass(2 * 60);
      expect(seen.ended).toEqual(["mine"]);
    }
  }).pipe(Effect.scoped),
);

it.effect("takes down the login cards an earlier start of the server left, and no other", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 hour");
    const { seen } = yield* bench({
      questions: [
        { runId: "left", kind: "login", askedAt: "1970-01-01T00:30:00.000Z" },
        { runId: "root", kind: "root", askedAt: "1970-01-01T00:30:00.000Z" },
        { runId: "new", kind: "login", askedAt: "1970-01-01T01:00:00.000Z" },
      ],
    });
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    expect(seen.cancelled).toEqual(["left"]);
  }).pipe(Effect.scoped),
);
