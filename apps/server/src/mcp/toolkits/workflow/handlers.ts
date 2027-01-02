import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Workflows from "../../../workflows/Workflows.ts";
import { callingDispatcherProject, ownRun, ownRuns } from "../../dispatcherProject.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { aboutDispatcher } from "../dispatch/questions.ts";
import { WORKFLOW_READ_ACTIONS, WorkflowToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);
const refused = (error: Workflows.WorkflowError) => invalid(error.message);
const isRead = (action: string): action is (typeof WORKFLOW_READ_ACTIONS)[number] =>
  (WORKFLOW_READ_ACTIONS as ReadonlyArray<string>).includes(action);

/** What a project's dispatcher may do here, on its own project's runs alone. */
const DISPATCHER_ACTIONS: ReadonlySet<string> = new Set([
  "list",
  "read",
  "questions",
  "resume",
  "cancel",
  "proofs",
]);
/** How many runs a dispatcher's list gives when it names no `limit`. */
const DISPATCHER_LISTS = 50;
/** How long a look at proofs is waited for, within what an agent's tool call may take. */
const PROOFS_WAIT = "50 seconds";

/** The project a dispatcher calling is held to, once `action` is one it has; undefined for others. */
const heldTo = Effect.fn("workflow.heldTo")(function* (action: string) {
  const projectId = yield* callingDispatcherProject;
  if (projectId !== undefined && !DISPATCHER_ACTIONS.has(action)) {
    return yield* invalid(
      `A project's dispatcher has no \`${action}\` here: it lists, reads, resumes and cancels its project's runs, and lists their questions and proofs. Tickets start through \`t3_dispatch\`, and only the owner answers.`,
    );
  }
  return projectId;
});

/**
 * How a project's proofs on Aristotle stand, which one of the loop's own runs reads with its login
 * there. Only for a dispatcher, whose thread says which project: the caller names none.
 */
const proofsOf = Effect.fn("workflow.proofsOf")(function* (
  workflows: Workflows.Workflows["Service"],
  own: string | undefined,
  runId: string | undefined,
) {
  if (own === undefined) return yield* invalid("Only a project's dispatcher has `proofs`.");
  if (runId !== undefined) yield* ownRun(workflows, own, runId);
  const random = yield* SecureRandom.SecureRandom;
  const look = yield* workflows
    .start(
      "loop-dispatcher-proofs",
      { projectId: own, ...(runId === undefined ? {} : { runId }) },
      {
        idempotencyKey: `loop/dispatcher-proofs/${own}/${yield* random.uuidV4()}/`,
        ...(yield* aboutDispatcher(own)),
      },
    )
    .pipe(Effect.mapError(refused));
  // One that takes longer is given as it stands, for the dispatcher to read again.
  const ended = yield* workflows
    .waitFor(look.runId, (now) => now.status !== "running")
    .pipe(Effect.timeoutOption(PROOFS_WAIT));
  if (Option.isSome(ended) && ended.value.status === "paused") {
    // Nobody runs the failed step of a look again: the next look is a run of its own.
    yield* workflows
      .cancel(look.runId, `The look failed: ${ended.value.detail ?? "a step failed"}`)
      .pipe(Effect.ignore);
  }
  return { run: (yield* ownRun(workflows, own, look.runId)).run };
});

export const layer = McpToolAccess.toLayer(WorkflowToolkit, {
  t3_workflow: McpToolAccess.either(
    (input) => isRead(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const own = yield* heldTo(input.action);
        if (input.action === "questions") {
          const all = yield* workflows.questions.pipe(Effect.mapError(refused));
          const questions =
            own === undefined
              ? all
              : yield* Effect.filter(all, (question) =>
                  ownRun(workflows, own, question.runId).pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  ),
                );
          return {
            questions:
              input.kind === undefined
                ? questions
                : questions.filter((question) => question.kind === input.kind),
          };
        }
        if (input.action === "store") {
          return {
            entries: yield* workflows.stored(input.key ?? "").pipe(Effect.mapError(refused)),
          };
        }
        if (input.action === "proofs") return yield* proofsOf(workflows, own, input.runId);
        if (input.action === "list") {
          const filter = {
            ...(input.status === undefined ? {} : { status: input.status }),
            ...(input.tag === undefined ? {} : { tag: input.tag }),
            ...(input.subject === undefined ? {} : { subject: input.subject }),
            ...(input.before === undefined ? {} : { before: input.before }),
          };
          if (own !== undefined) {
            return yield* ownRuns(workflows, own, filter, input.limit ?? DISPATCHER_LISTS);
          }
          const paged = input.limit !== undefined || input.before !== undefined;
          const limit = input.limit ?? 500;
          const runs = yield* (
            workflows
              // One more than asked, to tell whether more follow.
              .list({ ...filter, ...(paged ? { limit: limit + 1 } : {}) })
              .pipe(Effect.mapError(refused))
          );
          return paged ? { runs: runs.slice(0, limit), more: runs.length > limit } : { runs };
        }
        const runId = yield* required(input.runId, "runId");
        if (own !== undefined) return yield* ownRun(workflows, own, runId);
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
    McpToolAccess.writesOwnerWork("start or change workflow runs, or read hook paths", (input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const own = yield* heldTo(input.action);
        // A hook's path holds its secret, and posting to it starts a run.
        if (input.action === "hooks") {
          return { hooks: yield* workflows.hooks.pipe(Effect.mapError(refused)) };
        }
        if (input.action === "start") {
          const name = yield* required(input.workflow, "workflow");
          const idempotencyKey = yield* required(input.idempotencyKey, "idempotencyKey");
          yield* Workflows.refuseStudioStart(name).pipe(Effect.mapError(refused));
          const { runId } = yield* workflows
            .start(name, input.input === undefined ? {} : input.input, { idempotencyKey })
            .pipe(Effect.mapError(refused));
          return yield* workflows.get(runId).pipe(Effect.mapError(refused));
        }
        if (input.action === "signal") {
          const value = yield* required(input.value, "value");
          const byRun = input.runId !== undefined || input.wait !== undefined;
          const byChannel = input.workflow !== undefined || input.channel !== undefined;
          if (byRun && byChannel) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or with `workflow` and `channel`, not both.",
            );
          }
          const address =
            input.runId !== undefined && input.wait !== undefined
              ? { runId: input.runId, wait: input.wait }
              : input.workflow !== undefined && input.channel !== undefined
                ? { workflow: input.workflow, channel: input.channel }
                : undefined;
          if (address === undefined) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or `workflow` and `channel`.",
            );
          }
          const random = yield* SecureRandom.SecureRandom;
          const id = input.signalId ?? (yield* random.uuidV4());
          // No thread gets here (`heldTo` stops a dispatcher's), so the caller is a client. An
          // agent answers through the CLI, a client it names after its thread.
          const answeredBy = (yield* McpInvocationContext.McpInvocationContext).client?.label;
          const delivery = yield* workflows
            .signal(address, value, { id, ...(answeredBy === undefined ? {} : { answeredBy }) })
            .pipe(Effect.mapError(refused));
          // Older CLIs read only `delivered` and `buffered`.
          return delivery === "already_delivered"
            ? { delivery: "delivered", alreadyDelivered: true }
            : { delivery };
        }
        if (input.action === "withdraw") {
          const runId = yield* required(input.runId, "runId");
          const wait = yield* required(input.wait, "wait");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const by =
            scope.thread !== undefined
              ? `thread ${scope.thread.threadId}`
              : (scope.client?.label ?? "a person");
          const withdrawal = yield* workflows
            .withdraw(runId, wait, { by, reason: input.reason })
            .pipe(Effect.mapError(refused));
          return { withdrawal, ...(yield* workflows.get(runId).pipe(Effect.mapError(refused))) };
        }
        if (input.action === "store_set" || input.action === "store_delete") {
          const key = yield* required(input.key, "key");
          const value =
            input.action === "store_set" ? yield* required(input.value, "value") : undefined;
          yield* (
            value === undefined ? workflows.storeDelete(key) : workflows.storeSet(key, value)
          ).pipe(Effect.mapError(refused));
          return { entries: yield* workflows.stored(key).pipe(Effect.mapError(refused)) };
        }
        const runId = yield* required(input.runId, "runId");
        if (own !== undefined) yield* ownRun(workflows, own, runId);
        yield* (
          input.action === "resume"
            ? workflows.resume(runId)
            : workflows.cancel(
                runId,
                own === undefined
                  ? input.reason
                  : `Its project's dispatcher cancelled it${input.reason === undefined ? "" : `: ${input.reason}`}`,
              )
        ).pipe(Effect.mapError(refused));
        if (own !== undefined) return yield* ownRun(workflows, own, runId);
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
  ),
});
