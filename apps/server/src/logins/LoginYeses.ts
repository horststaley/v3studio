/**
 * Ends what a thread's logins hang on when their thread ends, and takes down a card that asked for
 * one before this server started: the call that waited for it went with the old server.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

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

/** A store that restarts is back well within this. */
const AGAIN = Schedule.exponential("1 second").pipe(Schedule.upTo({ duration: "10 minutes" }));

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* LoginStore.LoginStore;
    const orchestrator = yield* OrchestratorV2;
    const workflows = yield* Workflows.Workflows;
    const started = DateTime.formatIso(yield* DateTime.now);

    const end = Effect.fn("LoginYeses.end")((threadId: string) =>
      store.held.pipe(
        Effect.map((held) => held.some(({ thread }) => thread === threadId)),
        Effect.flatMap((holds) => (holds ? store.endYeses(threadId) : Effect.void)),
        Effect.retry(AGAIN),
        Effect.catch((error) =>
          Effect.logWarning("Could not end a thread's logins", { reason: error.reason }),
        ),
      ),
    );
    yield* forkParked(
      orchestrator.streamReactorEvents("lifecycle").pipe(
        Stream.filter(
          ({ type }) =>
            type === "thread.archived" || type === "thread.deleted" || type === "thread.settled",
        ),
        Stream.mapEffect(({ threadId }) => end(threadId), { concurrency: "unbounded" }),
        Stream.runDrain,
        Effect.catchCause((cause) =>
          Effect.logWarning("Ending threads' logins stopped", { cause }),
        ),
      ),
    );
    // For an end this server missed: it was down, or the store was.
    const sweep = store.held.pipe(
      Effect.flatMap((held) =>
        Effect.forEach(
          new Set(held.map(({ thread }) => thread)),
          (thread) =>
            orchestrator
              .getThreadShell(ThreadId.make(thread))
              .pipe(
                Effect.flatMap((shell) =>
                  threadEnded(shell) ? store.endYeses(thread) : Effect.void,
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catch((error) =>
        Effect.logDebug("Could not look for ended threads' logins", { error: error.message }),
      ),
    );
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced("5 minutes"))));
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
