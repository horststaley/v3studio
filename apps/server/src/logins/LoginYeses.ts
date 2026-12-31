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
import * as Schedule from "effect/Schedule";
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

const LOOK = "5 minutes";
const ENDS = ["thread.archived", "thread.deleted", "thread.settled"] as const;

/** When the store took a Yes, or the phone signed it: `loop/vault/src/uses.rs` sets its end by these. */
const givenAt = ({ tab, until }: LoginStore.HeldYes) =>
  until * 1000 - Duration.toMillis(tab === undefined ? "24 hours" : "5 minutes");

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* LoginStore.LoginStore;
    const orchestrator = yield* OrchestratorV2;
    const events = yield* EventSinkV2;
    const workflows = yield* Workflows.Workflows;
    const started = DateTime.formatIso(yield* DateTime.now);

    /** Whether the thread of a Yes has ended since, though it may be open again by now. */
    const isOver = Effect.fn("LoginYeses.isOver")(function* (yes: LoginStore.HeldYes) {
      const threadId = ThreadId.make(yes.thread);
      if (threadEnded(yield* orchestrator.getThreadShell(threadId))) return true;
      const throughSequence = yield* events.latestSequence({ threadId });
      // Events are kept for a day at least, as long as a Yes holds at most.
      const end = yield* Stream.fromIterable(ENDS).pipe(
        Stream.flatMap((eventType) => events.stream({ threadId, eventType, throughSequence })),
        Stream.filter(({ event }) => DateTime.toEpochMillis(event.occurredAt) >= givenAt(yes)),
        Stream.runHead,
      );
      return Option.isSome(end);
    });
    const endOver = store.held.pipe(
      Effect.flatMap((held) =>
        Effect.forEach(
          held,
          (yes) =>
            isOver(yes).pipe(
              // One that can't be looked up doesn't hold up the others: the agent can ask again.
              Effect.orElseSucceed(() => true),
              Effect.flatMap((over) => (over ? store.endYeses(yes.thread) : Effect.void)),
            ),
          { discard: true },
        ),
      ),
      // Until the next look, so that a store that is back gives nothing out for an ended thread.
      Effect.retry(Schedule.spaced("5 seconds").pipe(Schedule.upTo({ duration: LOOK }))),
      Effect.catch((error) =>
        Effect.logWarning("Could not end ended threads' logins yet", { error: error.message }),
      ),
    );
    const threadEnds = orchestrator.streamReactorEvents("lifecycle").pipe(
      Stream.filter(({ type }) => ENDS.some((end) => end === type)),
      Stream.catchCause((cause) =>
        Stream.fromEffectDrain(Effect.logWarning("Watching for threads' ends stopped", { cause })),
      ),
    );
    // Also now and then, for an end while this server was down.
    yield* forkParked(
      Stream.merge(threadEnds, Stream.tick(LOOK)).pipe(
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
