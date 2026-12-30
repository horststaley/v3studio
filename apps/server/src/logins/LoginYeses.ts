/**
 * Ends what a thread's logins hang on when their thread ends, and takes down a card that asked for
 * one before this server started: the call that waited for it went with the old server.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as LoginStore from "./LoginStore.ts";

/** A store that restarts is back well within this; its own limit of 24 hours ends the rest. */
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
