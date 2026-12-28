// The project a dispatcher's thread is held to, and which workflow runs are that project's.
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  WorkflowReferenceKind,
  type WorkflowRun,
  type WorkflowStep,
} from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type * as Workflows from "../workflows/Workflows.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { loadCaller } from "./threadAccess.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The project of the dispatcher calling; undefined for every other caller. */
export const callingDispatcherProject = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread?.workflowRole !== "dispatcher") return undefined;
  const { caller } = yield* loadCaller();
  if (caller === undefined) return yield* invalid("This dispatcher's thread can't be read.");
  return caller.projectId;
});

const projectOf = (run: WorkflowRun): unknown => {
  const address = run.subject?.address;
  return address !== null && typeof address === "object" && !Array.isArray(address)
    ? (address as { readonly projectId?: unknown }).projectId
    : undefined;
};

/** Whether `run` is about a ticket of `projectId`, as the ticket workflow's subject says. */
export const aboutTicketOf = (run: WorkflowRun, projectId: string) =>
  run.subject?.kind === WorkflowReferenceKind.issue && projectOf(run) === projectId;

/**
 * Whether a dispatcher of `projectId` may read, resume and cancel `run`: one about a ticket of the
 * project, or one its dispatcher started for itself (`aboutDispatcher`), as a card or a wake-up.
 */
const runOfProject = (run: WorkflowRun, projectId: string) =>
  aboutTicketOf(run, projectId) ||
  (run.subject?.kind === WorkflowReferenceKind.thread && projectOf(run) === projectId);

/**
 * `step` without the words typed in an answer no signed-in app sent: the loop takes those as no
 * one's and passes them to no agent, so its dispatcher doesn't read them here either. A long answer
 * is kept as its JSON cut short, a string, which may not say who sent it: it is left out whole.
 */
const withoutUnsignedWords = (step: WorkflowStep): WorkflowStep => {
  const { kind, result } = step;
  if (kind !== "ask" || result === null) return step;
  const answer = (typeof result === "object" ? result : {}) as Schema.JsonObject;
  if (answer["answeredBySession"]) return step;
  // What it came to and the points under it can repeat them, as the answer to Aristotle's does.
  const { outcome: _outcome, points: _points, ...rest } = step;
  // Only what it chose: an answer's other fields hold whatever its sender put there.
  const { choice } = answer;
  return {
    ...rest,
    // One withdrawn says by whom and why, in words anyone who may withdraw it typed.
    detail: step.detail?.startsWith("withdrawn by ") === true ? "withdrawn" : step.detail,
    result: choice === undefined ? null : { choice },
  };
};

/** Run `runId`, if it is one of `projectId`'s. */
export const ownRun = Effect.fn("dispatcherProject.ownRun")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  runId: string,
) {
  const found = yield* workflows
    .get(runId)
    .pipe(Effect.mapError((error) => invalid(error.message)));
  if (!runOfProject(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not one of your project's.`);
  }
  return { ...found, steps: found.steps.map(withoutUnsignedWords) };
});

/** How many runs one read lists, to pick the project's among them. */
const PAGE = 500;

/** The project's newest `limit` runs that `filter` matches, and whether older ones follow. */
export const ownRuns = Effect.fn("dispatcherProject.ownRuns")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  filter: NonNullable<Parameters<Workflows.Workflows["Service"]["list"]>[0]>,
  limit: number,
) {
  const runs: Array<WorkflowRun> = [];
  let before = filter.before;
  for (;;) {
    const page: ReadonlyArray<WorkflowRun> = yield* workflows
      .list({ ...filter, limit: PAGE, ...(before === undefined ? {} : { before }) })
      .pipe(Effect.mapError((error) => invalid(error.message)));
    runs.push(...page.filter((run) => runOfProject(run, projectId)));
    before = page.at(-1)?.runId;
    if (runs.length > limit || page.length < PAGE) {
      return { runs: runs.slice(0, limit), more: runs.length > limit };
    }
  }
});
