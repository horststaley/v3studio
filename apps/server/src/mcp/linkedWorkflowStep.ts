import {
  CommandId,
  OrchestratorMcpFailure,
  type OrchestrationV2WorkflowOrigin,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { dispatchFailure, type Caller } from "./threadAccess.ts";

/**
 * A linked environment's workflow run continues a thread here as one of its steps, before its
 * send, so the thread's next session starts its program as that step. Only the link's own session
 * names a step: not an agent here, nor a call another environment forwards for its agent. The
 * orchestrator then takes only a thread that link started for that run, still that run's.
 */
export const continueLinkedStep = Effect.fn("mcp.continueLinkedStep")(function* (
  caller: Caller,
  threadId: ThreadId,
  step: OrchestrationV2WorkflowOrigin,
) {
  const client = caller.scope.client;
  if (
    caller.scope.thread !== undefined ||
    client?.linked !== true ||
    client.senderThread !== undefined
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Only a linked environment's workflow run can name the step a send continues a thread as.",
    });
  }
  // A run a link continues lives there, never here, where it would pass for this machine's own.
  if (step.environmentId === caller.scope.environmentId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `A linked environment's workflow run can't be one of this environment's (${step.environmentId}).`,
    });
  }
  // A new id each time, as a step here does: a replayed change could leave the thread the step's
  // that had it before.
  yield* caller.threads
    .dispatch({
      type: "thread.workflow-step.continue",
      commandId: CommandId.make(
        `workflow-continue:${yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())}`,
      ),
      threadId,
      environmentId: step.environmentId,
      runId: step.runId,
      workflow: step.workflow,
      step: step.step,
      ...(step.role === undefined ? {} : { role: step.role }),
      linkSessionId: client.sessionId,
    })
    .pipe(
      Effect.mapError((error) =>
        // Retrying can't make a thread the run's; a step that waits on a turn is resumed later.
        error._tag === "OrchestratorCommandRejectedError" && typeof error.cause === "string"
          ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.cause })
          : dispatchFailure(error),
      ),
    );
});
