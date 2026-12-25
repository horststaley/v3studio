import {
  OrchestratorMcpFailure,
  WorkflowReferenceKind,
  type WorkflowRun,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  DispatchNotes,
  DispatchRetries,
  DispatchToolkit,
  NOTES_KEPT,
  notesHistoryKey,
  notesKey,
  proposalsKey,
  RETRIES,
  retriesKey,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError) => invalid(error.message);

/** Whether `run` is about a ticket of `projectId`, as the ticket workflow's subject says. */
const aboutProject = (run: WorkflowRun, projectId: string) => {
  const subject = run.subject;
  if (subject === undefined || subject.kind !== WorkflowReferenceKind.issue) return false;
  const address = subject.address;
  return (
    address !== null &&
    typeof address === "object" &&
    !Array.isArray(address) &&
    (address as { readonly projectId?: unknown }).projectId === projectId
  );
};

const shown = (run: WorkflowRun) => ({
  runId: run.runId,
  title: run.title,
  status: run.status,
  detail: run.detail,
  pauses: run.pauses,
  ticket: run.subject === undefined ? null : { title: run.subject.title, url: run.subject.url },
  startedAt: run.startedAt,
  endedAt: run.endedAt,
});

const decodeNotes = Schema.decodeUnknownOption(DispatchNotes);
const decodeHistory = Schema.decodeUnknownOption(Schema.Array(DispatchNotes));
const decodeRetries = Schema.decodeUnknownOption(DispatchRetries);

/** The project of the dispatcher calling, which every action is held to. */
const dispatcherProject = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread?.workflowRole !== "dispatcher") {
    return yield* invalid("Only a project's dispatcher thread can use this tool.");
  }
  const { caller } = yield* loadCaller();
  if (caller === undefined)
    return yield* invalid("Only a project's dispatcher thread can use this tool.");
  return caller.projectId;
});

const storedValue = (workflows: Workflows.Workflows["Service"], key: string) =>
  workflows.stored(key).pipe(
    Effect.mapError(refused),
    Effect.map((entries) => entries.find((entry) => entry.key === key)?.value),
  );

/**
 * The warden's refusal of a spend that would pass the project's limit for the day, as
 * `loop/warden/src/warden.rs` words it. A step that failed so would fail the same way again.
 */
export const SPENDING_REFUSED = /has spent \d+ of its \d+ today; \d+ more would pass it/;

const ENDED: ReadonlySet<string> = new Set(["completed", "stopped", "skipped", "cancelled"]);
/** How long a start is waited for, before the dispatcher is told to look again. */
const START_WAITS = "1 minute";

/** The `loop-dispatcher` run the calling thread was started for, which the loop tells apart by. */
const dispatcherRun = Effect.gen(function* () {
  const origin = (yield* McpInvocationContext.McpInvocationContext).thread?.workflowRun;
  return origin?.workflow === "loop-dispatcher" ? origin.runId : "";
});

const newKey = (prefix: string) =>
  Effect.map(Effect.sync(SecureRandom.uuidV4Unsafe), (id) => `${prefix}${id}/`);

interface ActInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly ticket?: string | undefined;
  readonly runId?: string | undefined;
}

/** Asks the owner, on a card, to approve a ticket as the dispatcher wrote it. */
const propose = Effect.fn("dispatch.propose")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.title === undefined) return yield* invalid("propose needs `title`.");
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-propose",
      {
        projectId,
        dispatcherRun: yield* dispatcherRun,
        title: input.title,
        body: input.body ?? "",
        ...(input.ticket === undefined ? {} : { ticket: input.ticket }),
      },
      { idempotencyKey: yield* newKey(proposalsKey(projectId)) },
    )
    .pipe(Effect.mapError(refused));
  // It asks the owner at once, unless it finds it isn't the dispatcher's to propose.
  const run = yield* workflows
    .waitFor(runId, (now) => now.status !== "running")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run) || run.value.status === "waiting") {
    return {
      runId,
      status: "waiting" as const,
      text: "The owner has it on a card. You get a message when the proposal ends.",
    };
  }
  return { runId, status: run.value.status, text: run.value.detail ?? "" };
});

/** Starts a ticket's run, if the owner allows it, within the owner's number. */
const start = Effect.fn("dispatch.start")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.ticket === undefined) return yield* invalid("start needs `ticket`, its web address.");
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-start",
      { projectId, dispatcherRun: yield* dispatcherRun, ticket: input.ticket },
      { idempotencyKey: yield* newKey(`loop/dispatcher-starts/${projectId}/`) },
    )
    .pipe(Effect.mapError(refused));
  const run = yield* workflows
    .waitFor(runId, (now) => ENDED.has(now.status) || now.status === "paused")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) {
    return {
      runId,
      status: "running" as const,
      text: "Still checking, behind another start or waiting for the tracker: look at runs in a minute.",
    };
  }
  if (run.value.status === "paused") {
    // A start goes one at a time: one left paused would hold up every later one.
    yield* workflows
      .cancel(runId, "A dispatcher's start whose step failed ends, so the next can go")
      .pipe(Effect.ignore);
    return {
      runId,
      status: "cancelled" as const,
      text: `Not started: ${run.value.detail ?? "a step failed"}`,
    };
  }
  return { runId, status: run.value.status, text: run.value.detail ?? "" };
});

/** Runs a paused run's failed step again, at most `RETRIES` times a step. */
const retry = Effect.fn("dispatch.retry")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.runId === undefined) return yield* invalid("retry needs `runId`.");
  const runId = input.runId;
  const found = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  if (!aboutProject(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not about a ticket of your project.`);
  }
  if (found.run.status !== "paused") {
    return yield* invalid(`Run ${runId} is ${found.run.status}, not paused: nothing to retry.`);
  }
  if (found.questions.length > 0) {
    return yield* invalid(`Run ${runId} waits on the owner's answer: the owner decides.`);
  }
  const failed = found.steps.findLast((one) => one.status === "failed");
  if (failed === undefined) return yield* invalid(`Run ${runId} has no failed step to retry.`);
  if (SPENDING_REFUSED.test(found.run.detail ?? "") || SPENDING_REFUSED.test(failed.detail ?? "")) {
    return yield* invalid(
      `Not retried: step "${failed.name}" failed because the project has spent all the owner allows it today, so it would fail again. This didn't use one of its ${RETRIES} retries. It can go again once the owner raises the limit, or after midnight UTC.`,
    );
  }
  const key = retriesKey(projectId, runId);
  const before = yield* storedValue(workflows, key);
  const counts = before === undefined ? {} : Option.getOrElse(decodeRetries(before), () => ({}));
  const used = counts[failed.name] ?? 0;
  if (used >= RETRIES) {
    return yield* invalid(
      `Not retried: step "${failed.name}" of run ${runId} was retried ${RETRIES} times already, so the owner decides now.`,
    );
  }
  // Counted before it runs again, so a retry that fails to start still counts.
  yield* workflows
    .storeSet(key, { ...counts, [failed.name]: used + 1 })
    .pipe(Effect.mapError(refused));
  yield* workflows.resume(runId).pipe(Effect.mapError(refused));
  return {
    runId,
    status: "running" as const,
    text: `Running step "${failed.name}" again, retry ${used + 1} of ${RETRIES}.`,
  };
});

export const layer = McpToolAccess.toLayer(DispatchToolkit, {
  t3_dispatch: McpToolAccess.either(
    (input) => input.action === "runs" || input.action === "run" || input.action === "notes",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projectId = yield* dispatcherProject;
        const workflows = yield* Workflows.Workflows;
        if (input.action === "notes") {
          const value = yield* storedValue(workflows, notesKey(projectId));
          return { notes: value === undefined ? null : Option.getOrNull(decodeNotes(value)) };
        }
        if (input.action === "runs") {
          // Every run on the server is listed newest first; the project's are those about its tickets.
          const runs = yield* workflows
            .list({ ...(input.status === undefined ? {} : { status: input.status }), limit: 500 })
            .pipe(Effect.mapError(refused));
          return {
            runs: runs
              .filter((run) => aboutProject(run, projectId))
              .slice(0, input.limit ?? 50)
              .map(shown),
          };
        }
        if (input.runId === undefined) return yield* invalid("This action needs `runId`.");
        const found = yield* workflows.get(input.runId).pipe(Effect.mapError(refused));
        if (!aboutProject(found.run, projectId)) {
          return yield* invalid(`Run ${input.runId} is not about a ticket of your project.`);
        }
        return {
          run: shown(found.run),
          steps: found.steps.map((step) => ({
            name: step.name,
            status: step.status,
            attempts: step.attempts,
            detail: step.detail,
          })),
          questions: found.questions.map((question) => {
            const request = question.request;
            const title =
              request !== null && typeof request === "object" && !Array.isArray(request)
                ? (request as { readonly title?: unknown }).title
                : undefined;
            return { name: question.name, title: typeof title === "string" ? title : null };
          }),
        };
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const projectId = yield* dispatcherProject;
        const workflows = yield* Workflows.Workflows;
        if (input.action === "propose")
          return { done: yield* propose(workflows, projectId, input) };
        if (input.action === "start") return { done: yield* start(workflows, projectId, input) };
        if (input.action === "retry") return { done: yield* retry(workflows, projectId, input) };
        if (input.text === undefined) return yield* invalid("notes_set needs `text`.");
        const before = yield* storedValue(workflows, notesKey(projectId));
        const earlier = yield* storedValue(workflows, notesHistoryKey(projectId));
        const history =
          earlier === undefined ? [] : Option.getOrElse(decodeHistory(earlier), () => []);
        const previous = before === undefined ? Option.none() : decodeNotes(before);
        if (Option.isSome(previous)) {
          yield* workflows
            .storeSet(notesHistoryKey(projectId), [previous.value, ...history].slice(0, NOTES_KEPT))
            .pipe(Effect.mapError(refused));
        }
        const notes = { text: input.text, savedAt: DateTime.formatIso(yield* DateTime.now) };
        yield* workflows.storeSet(notesKey(projectId), notes).pipe(Effect.mapError(refused));
        return { notes };
      }),
    ),
  ),
});
