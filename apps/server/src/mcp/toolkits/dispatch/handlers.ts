import {
  OrchestratorMcpFailure,
  WorkflowReferenceKind,
  type WorkflowRun,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { DispatchNotes, DispatchToolkit, NOTES_KEPT, notesHistoryKey, notesKey } from "./tools.ts";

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

export const layer = McpToolAccess.toLayer(DispatchToolkit, {
  t3_dispatch: McpToolAccess.either(
    (input) => input.action !== "notes_set",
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
