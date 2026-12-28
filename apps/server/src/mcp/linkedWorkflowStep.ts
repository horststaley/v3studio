import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import { dispatchFailure, type Caller, unavailable } from "./threadAccess.ts";

/**
 * A linked run's step takes a thread here, then `send` queues its turn as that step. Only the
 * link's own session names a step, never an agent here or a call forwarded for one, and the
 * orchestrator takes only a thread that link started for that run, still that run's.
 */
export const continueLinkedStep = Effect.fn("mcp.continueLinkedStep")(function* <A, E, R>(
  caller: Caller,
  input: OrchestratorMcpThreadSendInput & { readonly workflowRun: OrchestrationV2WorkflowOrigin },
  send: Effect.Effect<A, E, R>,
) {
  const client = caller.scope.client;
  const step = input.workflowRun;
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
  // What the send would refuse is refused before the thread changes hands, as a step here does.
  const outputProblem =
    input.outputSchema === undefined
      ? null
      : outputRequestProblem(input.outputSchema, { text: input.message });
  if (outputProblem !== null) {
    return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: outputProblem });
  }
  // Under the lock a step here takes too, so none takes the thread between the change and the send.
  return yield* caller.threads.withWorkflowContinuation(
    input.threadId,
    Effect.gen(function* () {
      // Gone is final, so the run there stops asking rather than retrying.
      const shell = yield* caller.threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(unavailable));
      if (shell === null || shell.deletedAt !== null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: `Thread ${input.threadId} no longer exists, so it cannot be continued.`,
        });
      }
      // A new id each time, as a step here does: a replayed change could leave the thread the
      // step's that had it before.
      yield* caller.threads
        .dispatch({
          type: "thread.workflow-step.continue",
          commandId: CommandId.make(
            `workflow-continue:${yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())}`,
          ),
          threadId: input.threadId,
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
      return yield* send;
    }),
  );
});
