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

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as LoginStore from "./LoginStore.ts";
import * as LoginYeses from "./LoginYeses.ts";

const OPEN = { archivedAt: null, settledAt: null, deletedAt: null };

const bench = Effect.fn(function* (questions: ReadonlyArray<Partial<WorkflowQuestion>> = []) {
  let thread: object | null = OPEN;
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
                : Effect.succeed([{ run: "run-1", login: 3, site: "a.example", thread: "mine" }]),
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
          Layer.succeed(
            Workflows.Workflows,
            Workflows.Workflows.of({
              ...Workflows.disabled,
              openQuestions: Stream.succeed(questions as ReadonlyArray<WorkflowQuestion>),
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
    say: (type: string, threadId: string) =>
      PubSub.publish(events, { type, threadId } as OrchestrationV2DomainEvent),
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

it.effect("tries again while the store doesn't answer", () =>
  Effect.gen(function* () {
    const { seen, ended, say, failing } = yield* bench();
    failing(3);
    yield* say("thread.archived", "mine");
    yield* TestClock.adjust("10 seconds");
    yield* ended;
    expect(seen.ended).toEqual(["mine"]);
  }).pipe(Effect.scoped),
);

it.effect("ends the Yeses of a thread whose end it missed", () =>
  Effect.gen(function* () {
    const at = DateTime.makeUnsafe(1);
    const over = [{ archivedAt: at }, { settledAt: at }, { deletedAt: at }];
    for (const now of [...over.map((change) => ({ ...OPEN, ...change })), null]) {
      const { seen, failing, is } = yield* bench();
      yield* TestClock.adjust("5 minutes");
      expect(seen.ended).toEqual([]);
      is(now);
      failing(1);
      yield* TestClock.adjust("5 minutes");
      expect(seen.ended).toEqual([]);
      yield* TestClock.adjust("5 minutes");
      expect(seen.ended).toEqual(["mine"]);
    }
  }).pipe(Effect.scoped),
);

it.effect("takes down the login cards an earlier start of the server left, and no other", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 hour");
    const { seen } = yield* bench([
      { runId: "left", kind: "login", askedAt: "1970-01-01T00:30:00.000Z" },
      { runId: "root", kind: "root", askedAt: "1970-01-01T00:30:00.000Z" },
      { runId: "new", kind: "login", askedAt: "1970-01-01T01:00:00.000Z" },
    ]);
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 second");
    expect(seen.cancelled).toEqual(["left"]);
  }).pipe(Effect.scoped),
);
