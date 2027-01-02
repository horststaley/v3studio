import {
  isDeliveredProviderTurn,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

/** Starts the id of every message a workflow step sends. */
export const AGENT_MESSAGE_ID_PREFIX = "workflow:";

/** The loop's workflow that wakes a project's dispatcher. */
export const DISPATCHER_WORKFLOW = "loop-dispatcher";

/**
 * The thread of a project's dispatcher: the server alone writes which step a thread runs as. Another
 * workflow's step can have the same role, so the workflow counts too.
 */
export const isDispatcherThread = ({
  workflowRun,
}: Pick<OrchestrationV2AppThread, "workflowRun">) =>
  workflowRun?.role === "dispatcher" && workflowRun.workflow === DISPATCHER_WORKFLOW;

/**
 * Whether `run` is a dispatcher's wake whose turn never started. Its workflow sends the news again
 * itself: resumed, or carried into a later turn, it would be told twice.
 */
export function isSentAgain(
  thread: Pick<OrchestrationV2AppThread, "workflowRun">,
  run: Pick<OrchestrationV2Run, "promptNeverSent" | "userMessageId">,
): boolean {
  return (
    isDispatcherThread(thread) &&
    run.promptNeverSent === true &&
    run.userMessageId.startsWith(AGENT_MESSAGE_ID_PREFIX)
  );
}

export function unsentManualContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  let sourceId = run?.manualContinuationOfRunId;
  if (sourceId === undefined) return undefined;
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const acceptedAttempts = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const latestAttempt = (
    runId: OrchestrationV2Run["id"],
    matches: (attempt: (typeof projection.attempts)[number]) => boolean,
  ) =>
    Math.max(
      0,
      ...projection.attempts
        .filter((attempt) => attempt.runId === runId && matches(attempt))
        .map((attempt) => attempt.attemptOrdinal),
    );
  const visited = new Set<OrchestrationV2Run["id"]>();
  while (sourceId !== undefined && !visited.has(sourceId)) {
    visited.add(sourceId);
    const source = runs.get(sourceId);
    if (source === undefined) return undefined;
    const accepted = latestAttempt(sourceId, (attempt) => acceptedAttempts.has(attempt.id));
    // An accepted attempt delivered everything before it; only a later steering restart's message is unsent.
    const restarted = latestAttempt(sourceId, (attempt) => attempt.reason === "steering_restart");
    if (restarted > accepted) return source;
    if (accepted > 0) return undefined;
    if (source.manualContinuationOfRunId === undefined) return source;
    sourceId = source.manualContinuationOfRunId;
  }
  return undefined;
}
