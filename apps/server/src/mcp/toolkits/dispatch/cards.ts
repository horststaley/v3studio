import { WorkflowReferenceKind, type WorkflowRun } from "@t3tools/contracts/workflow";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type * as Workflows from "../../../workflows/Workflows.ts";

/** The loop's workflows that put a dispatcher's card before the owner, and the question each asks. */
const CARDS: ReadonlyMap<string, string> = new Map([
  ["loop-dispatcher-ask", "question"],
  ["loop-dispatcher-propose", "proposal"],
  ["loop-dispatcher-close", "close"],
  ["loop-dispatcher-site", "site"],
  ["loop-dispatcher-experiment", "experiment"],
  ["loop-server-update", "update"],
]);
/** What marks the card of a run that none asked for, as the project's switch starts for an update. */
const BY_ITSELF = "by-itself";
/** Who a card says took it back, which its run goes by: `loop/workflows/lib/dispatcherCards.ts`. */
const BY = "the project's dispatcher";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError) => invalid(error.message);

/** The question `run` asks, if it is a card of the project's dispatcher; undefined for any other. */
export const cardOf = (run: WorkflowRun, projectId: string) =>
  run.tags?.includes(BY_ITSELF) !== true &&
  run.subject?.kind === WorkflowReferenceKind.thread &&
  (run.subject.address as { readonly projectId?: unknown } | null)?.projectId === projectId
    ? CARDS.get(run.workflow)
    : undefined;

/** The dispatcher's open cards, newest first: also of a run that paused with its card up. */
export const openCards = Effect.fn("dispatch.openCards")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
) {
  const names = new Set(CARDS.values());
  const found: Array<WorkflowRun> = [];
  for (const { runId, name } of (yield* workflows.questions).toReversed()) {
    if (!names.has(name)) continue;
    const { run } = yield* workflows.get(runId);
    if (cardOf(run, projectId) === name) found.push(run);
  }
  return found;
}, Effect.mapError(refused));

/** Takes back an open card of the dispatcher's own. */
export const takeBack = Effect.fn("dispatch.takeBack")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  runId: string,
) {
  const { run } = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  const question = cardOf(run, projectId);
  if (question === undefined) {
    return yield* invalid(`Run ${runId} is not a question or proposal of yours.`);
  }
  // Closed in one write, so an answer that came first stands and is still told.
  const outcome = yield* workflows
    .withdraw(runId, question, { by: BY })
    .pipe(Effect.mapError(refused));
  if (outcome === "not_open") {
    return yield* invalid(
      "That card isn't open: it isn't up yet, so try again in a minute, or it has ended, and a message says how.",
    );
  }
  return {
    runId,
    status: "running" as const,
    text: "Taken back: its card is gone, and no message comes for it.",
  };
});

/** What a new proposal's run is told of the open one, `runId`, whose place it takes. */
export const replacing = Effect.fn("dispatch.replacing")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  runId: string | undefined,
) {
  if (runId === undefined) return {};
  const { run, questions } = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  const question = cardOf(run, projectId);
  if (question === undefined || question === "question") {
    return yield* invalid(`Run ${runId} is not a proposal of yours, so nothing can replace it.`);
  }
  if (!questions.some((open) => open.name === question)) {
    return yield* invalid(
      `Run ${runId} has no open card to replace: it isn't up yet, so try again in a minute, or it has ended, and a message says how.`,
    );
  }
  return { replaces: { run: runId, question } };
});
