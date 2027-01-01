// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import {
  agentMessageId,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";
import { withoutRoutineSpans } from "@t3tools/shared/observability";
import {
  isProviderNativeSubagentThread,
  SIGN_IN_CHANGING_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const ISSUE_LINK_TIMEOUT = Duration.seconds(30);

// A message refused before it was stored says why (such as its length), so the script can fix it.
const isRejected = Schema.is(OrchestratorCommandRejectedError);
const isLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const refusalOf = (cause: unknown): string | undefined =>
  isRejected(cause)
    ? typeof cause.cause === "string"
      ? cause.cause
      : undefined
    : isLaunchError(cause)
      ? refusalOf(cause.cause)
      : undefined;

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${refusalOf(cause) ?? (cause instanceof Error ? cause.message : String(cause))}`,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linked = yield* WorkflowAgentLinks.make;
  const forge = yield* WorkflowForge;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const scope = yield* Effect.scope;
  // The step records its turn only once `start` returns, so a slow or down tracker must not
  // hold that up or cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.timeout(ISSUE_LINK_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              cause: error,
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.logWarning("Stopped linking a workflow agent's thread to its issue", {
              threadId,
            }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  const agents = WorkflowAgents.of({
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const id = agentMessageId(input.key);
      const environment = elsewhere(input.environment);
      if (environment !== undefined) return yield* linked.start(input, environment, id, here);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const outputSchema =
        input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };
      const headline = input.headline === undefined ? {} : { headline: input.headline };

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        // One continuation of a thread at a time, from its read to its send, so two steps (a
        // linked run's among them) can't both take it before either's turn is queued.
        const sent = yield* threads.withWorkflowContinuation(
          threadId,
          Effect.gen(function* () {
            const shell = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(failed("Could not read the thread to continue")));
            if (shell === null || shell.deletedAt !== null) {
              return yield* new WorkflowAgentError({
                reason: `Thread ${input.thread} no longer exists, so it cannot be continued.`,
              });
            }
            // What the send would refuse is refused before the thread changes hands. A send that
            // fails later leaves the thread this step's; a retry of the step takes it again.
            if (shell.archivedAt !== null) {
              return yield* new WorkflowAgentError({
                reason: `Thread ${input.thread} is archived, so it cannot be continued.`,
              });
            }
            if (shell.handoff?.state === "departing" || shell.handoff?.state === "departed") {
              return yield* new WorkflowAgentError({
                reason: `Thread ${input.thread} has moved to ${shell.handoff.label}, so it cannot be continued here.`,
              });
            }
            if (isProviderNativeSubagentThread(shell)) {
              return yield* new WorkflowAgentError({
                reason: `Thread ${input.thread} is a provider's own subagent, so it cannot be continued.`,
              });
            }
            const outputProblem =
              input.outputSchema === undefined
                ? null
                : outputRequestProblem(input.outputSchema, { text: input.prompt });
            if (outputProblem !== null) {
              return yield* new WorkflowAgentError({ reason: outputProblem });
            }
            // A thread no step started is the owner's: its programs run as the owner, unboxed,
            // so no step may send it work. The orchestrator refuses it too.
            const held = shell.workflowRun;
            if (held === undefined) {
              return yield* new WorkflowAgentError({
                reason: `Thread ${input.thread} wasn't started by a workflow step, so a step can continue only a thread a step started.`,
              });
            }
            // The step is the thread's, not each turn's: a turn of another step still to start
            // or running would start its program as this one. Refused here with a plain error;
            // the orchestrator checks again under the thread's lock.
            if (held.runId !== input.origin.runId || held.step !== input.origin.step) {
              const { runs } = yield* threads
                .getThreadRecords(threadId, ["runs"])
                .pipe(Effect.mapError(failed("Could not read the thread to continue")));
              if (runs.some((run) => !ThreadManagement.isTerminalRunStatus(run.status))) {
                return yield* new WorkflowAgentError({
                  reason: `Thread ${input.thread} still has a turn of step "${held.step}" of run ${held.runId} queued or running, so another step cannot continue it yet.`,
                });
              }
            }
            // A new id each time, never a receipt's replay: the thread can change hands and back
            // with its turns unchanged (sends that fail before a turn), and a replayed change would
            // leave it another step's. The change itself is idempotent: a thread already this
            // step's is left alone.
            const continueId = `workflow-continue:${yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())}`;
            // A step's thread now serves this step, so the program its next session starts asks
            // for this step's credentials rather than those of the step that started it. It
            // changes before the send, which may start that session.
            yield* threads
              .dispatch({
                type: "thread.workflow-step.continue",
                commandId: CommandId.make(continueId),
                threadId,
                environmentId: here,
                runId: input.origin.runId,
                workflow: input.origin.workflow,
                step: input.origin.step,
                ...(input.origin.role === undefined ? {} : { role: input.origin.role }),
              })
              .pipe(Effect.mapError(failed("Could not give the thread to this step")));
            // Named only once the thread is this step's, so a refused continuation leaves the step
            // naming no thread of another run's; still before the send can start its program.
            if (input.onThread !== undefined) yield* input.onThread(threadId);
            return yield* threads
              .sendToThread({
                projectId: shell.projectId,
                commandId,
                threadId,
                messageId,
                text: input.prompt,
                ...headline,
                attachments: [],
                mode: "queue",
                ...outputSchema,
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(
                Effect.mapError(failed("Could not send to the thread")),
                Effect.flatMap(({ run }) =>
                  run === null
                    ? Effect.fail(
                        new WorkflowAgentError({
                          reason: `Thread ${input.thread} started no turn for the step's message.`,
                        }),
                      )
                    : Effect.succeed(run),
                ),
              );
          }),
        );
        yield* showIssue(input.issue, threadId);
        return { threadId, turnId: sent.id };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const defaults = yield* projectDefaults(projectId);
      const models = { settings: defaults, providers: yield* providers.getProviders };
      const modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: replaceHiddenModel(
                models,
                projectId,
                defaults.defaultModelSelection,
              ),
              fallbackSelection: replaceHiddenModel(
                models,
                projectId,
                defaults.fallbackModelSelection,
              ),
              ...models,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      if (input.onThread !== undefined) yield* input.onThread(id);
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: {
            messageId,
            text: input.prompt,
            ...headline,
            attachments: [],
            ...outputSchema,
          },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return { threadId: launched.threadId, turnId: run.id };
    }),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          run = owed.run;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status !== "completed") {
          // Interrupted or cancelled is someone stopping it; the rest is the turn dying.
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          // The wait follows a continuation of the step's turn, whose own message says nothing of it.
          const unread =
            run.promptNeverSent === true && run.id === turn.turnId ? { neverStarted: true } : {};
          const records = yield* threads
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemRunId: run.id,
              turnItemTypes: ["error"],
            })
            .pipe(Effect.mapError(failed("Could not read the turn's failure")), Effect.result);
          if (Result.isFailure(records)) {
            // A stopped turn only needs the detail for display. A failed turn needs it to decide
            // whether to start another turn.
            if (ending === "stopped") return { ending, detail: run.status, reply: "", ...unread };
            return {
              ending: "unreadable" as const,
              detail: records.failure.reason,
              reply: "",
              ...unread,
            };
          }
          const items = records.success.turnItems;
          const failure = items.findLast((item) => item.type === "error")?.failure;
          const limited = latestRootProviderFailure(run, items)?.class === "usage_limit";
          return {
            ending,
            detail: failure?.message ? `${run.status}: ${failure.message}` : run.status,
            reply: "",
            ...(limited ? { usageLimited: true } : {}),
            ...(failure?.code === SIGN_IN_CHANGING_ERROR_CODE ? { signInChanging: true } : {}),
            ...unread,
          };
        }
        const records = yield* threads
          .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunId: run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
          })
          .pipe(Effect.mapError(failed("Could not read the turn's reply")));
        // Read again: the turn ran in it, so a worktree made after the launch is bound by now.
        const worktree = (yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread"))))?.worktreePath;
        return {
          ending: "completed" as const,
          detail: "",
          reply: subagentResultForRun(records, run).text,
          ...(run.output === undefined ? {} : { output: run.output.value }),
          ...(worktree == null ? {} : { worktree }),
        };
      }
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target, options) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined)
        return yield* linked.interrupt(target.threadId, environment, target.turnId, options);
      const thread = target.threadId;
      const threadId = ThreadId.make(thread);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return "ended" as const;
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `workflow:interrupt:${thread}:${target.turnId ?? ""}:${yield* Clock.currentTimeMillis}`,
          ),
          reason: options?.reason ?? "Its workflow run was cancelled",
          ...(target.turnId === undefined
            ? // Without a turn, only while the thread is still the step's: another step may
              // have taken it since this one named it.
              target.origin === undefined
              ? {}
              : { workflowStep: target.origin }
            : { runId: target.turnId as RunId, followRestart: true }),
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      return stopped.type === "interrupt_requested" ? ("stopped" as const) : ("ended" as const);
    }),
  });
  // Thread launches and sends are user work, not engine bookkeeping, so they are never sampled.
  return WorkflowAgents.of({
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      return yield* withoutRoutineSpans(agents.result(turn, options));
    }),
    interrupt: Effect.fnUntraced(function* (target, options) {
      return yield* withoutRoutineSpans(agents.interrupt(target, options));
    }),
  });
});

export const layer = Layer.effect(WorkflowAgents, make);
