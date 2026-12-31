/**
 * Ends the Yeses to a thread's logins when the thread ends, and takes down a card that asked for
 * one before this server started: the call that waited for it went with the old server.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as LoginStore from "./LoginStore.ts";

/** Whether a thread has ended, and with it every Yes given to it. */
export const threadEnded = (
  thread: Pick<OrchestrationV2ThreadShell, "archivedAt" | "settledAt" | "deletedAt"> | null,
) =>
  thread === null ||
  thread.archivedAt !== null ||
  thread.settledAt !== null ||
  thread.deletedAt !== null;

const ENDS = ["thread.archived", "thread.deleted", "thread.settled"] as const;

/** When the store took a Yes, or the phone signed it: `loop/vault/src/uses.rs` sets its end by these. */
const givenAt = ({ tab, until }: LoginStore.HeldYes) =>
  until * 1000 - Duration.toMillis(tab === undefined ? "24 hours" : "5 minutes");

/** Whether a thread has ended after an event and a time, though it may be open again by now. */
export const endedAfter = Effect.fn("LoginYeses.endedAfter")(function* (
  threadId: ThreadId,
  afterSequence: number,
  time = 0,
) {
  const events = yield* EventSinkV2;
  const throughSequence = yield* events.latestSequence({ threadId });
  const end = yield* Stream.fromIterable(ENDS).pipe(
    Stream.flatMap((eventType) =>
      events.stream({ threadId, eventType, afterSequence, throughSequence }),
    ),
    Stream.filter(({ event }) => DateTime.toEpochMillis(event.occurredAt) >= time),
    Stream.runHead,
  );
  return Option.isSome(end);
});

/** Whether the thread of a Yes has ended since. Events are kept for a day, as long as a Yes holds. */
export const endedSince = (yes: LoginStore.HeldYes) =>
  endedAfter(ThreadId.make(yes.thread), 0, givenAt(yes));

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* LoginStore.LoginStore;
    const orchestrator = yield* OrchestratorV2;
    const workflows = yield* Workflows.Workflows;
    const started = DateTime.formatIso(yield* DateTime.now);

    const endOver = store.held.pipe(
      Effect.flatMap((held) =>
        Effect.forEach(
          held,
          (yes) =>
            orchestrator.getThreadShell(ThreadId.make(yes.thread)).pipe(
              Effect.flatMap((shell) =>
                threadEnded(shell) ? Effect.succeed(true) : endedSince(yes),
              ),
              // One that can't be looked up doesn't hold up the others: the agent can ask again.
              Effect.orElseSucceed(() => true),
              Effect.flatMap((over) => (over ? store.endYeses(yes.thread) : Effect.void)),
            ),
          { discard: true },
        ),
      ),
      Effect.catch((error) =>
        Effect.logDebug("Could not end ended threads' logins yet", { error: error.message }),
      ),
    );
    const threadEnds = orchestrator.streamReactorEvents("lifecycle").pipe(
      Stream.filter(({ type }) => ENDS.some((end) => end === type)),
      Stream.catchCause((cause) =>
        Stream.fromEffectDrain(Effect.logWarning("Watching for threads' ends stopped", { cause })),
      ),
    );
    // Also now and then, for an end while this server or the store was down. Until then `t3_logins`
    // looks at a Yes itself before it goes on with it.
    yield* forkParked(
      Stream.merge(threadEnds, Stream.tick("5 minutes")).pipe(
        // One look does for all the ends that came during the last one.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() => endOver),
      ),
    );
    yield* forkParked(
      workflows.openQuestions.pipe(
        Stream.take(1),
        Stream.flatMap(Stream.fromIterable),
        Stream.filter(({ kind, askedAt }) => kind === "login" && askedAt < started),
        Stream.runForEach(({ runId }) =>
          workflows
            .cancel(runId, "V3 Studio started again, so nothing waits for the login")
            .pipe(Effect.ignore),
        ),
      ),
    );
  }),
);
