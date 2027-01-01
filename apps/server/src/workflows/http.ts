import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  WorkflowDispatcherSites,
  WorkflowRunStepNames,
  WorkflowRunStepRead,
  WorkflowStepRepository,
} from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type { WorkflowRun, WorkflowStep } from "./WorkflowStore.ts";
import { DispatcherSites } from "./dispatcherSites.ts";
import { PhoneKeys } from "./phoneKeys.ts";
import { TURN_STOPPED } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";

/**
 * The repo a checkout pushes to: `origin` when it names another repo, as the identity prefers
 * `upstream`, which a fork can't push to. The host comes from the canonical key, past any SSH
 * host alias. Null unless the path is exactly an owner and a name.
 */
export function pushRepository(identity: RepositoryIdentity | null): WorkflowStepRepository | null {
  if (identity === null) return null;
  const pushed = identity.origin ?? identity;
  const remote = identity.origin === undefined ? identity.locator.remoteName : "origin";
  const [host, ...keyPath] = pushed.canonicalKey.split("/");
  // The display name keeps the remote's own spelling of the path; the key may not.
  const segments = (pushed.displayName ?? keyPath.join("/")).split("/");
  const [owner, name] = segments;
  if (!host || segments.length !== 2 || !owner || !name) return null;
  // A forge it doesn't know comes back as "unknown"; the contract names that null.
  const kind = sourceControlDefinitions.recognizeRemote(`https://${host}/${owner}/${name}`)?.kind;
  return {
    provider: kind === undefined || kind === "unknown" ? null : kind,
    host: host.toLowerCase(),
    owner,
    name,
    remote,
  };
}

export class WorkflowStepReadError extends Schema.TaggedError<WorkflowStepReadError>()(
  "WorkflowStepReadError",
  {
    reason: Schema.Literals(["workflow_run_not_found", "workflow_step_not_found", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** A step's thread as a read needs it: its project, and the workflow step it runs as. */
export interface WorkflowStepThread {
  readonly projectId: ProjectId;
  readonly workflowRun?: OrchestrationV2WorkflowOrigin | undefined;
}

/**
 * A thread shell as a step read needs it. Its origin counts only for a run on this server, `here`:
 * a thread a link started for another machine's run names that run, not one of this server's.
 */
export const stepThread = (
  shell: {
    readonly projectId: string;
    readonly workflowRun?: OrchestrationV2WorkflowOrigin | undefined;
  } | null,
  here: EnvironmentId,
): WorkflowStepThread | null =>
  shell === null
    ? null
    : {
        projectId: ProjectId.make(shell.projectId),
        workflowRun: shell.workflowRun?.environmentId === here ? shell.workflowRun : undefined,
      };

/** Where a step read looks: the run, the step's thread, its project, and the project's remote. */
export interface WorkflowStepSources<E> {
  readonly run: (runId: string) => Effect.Effect<
    {
      readonly run: WorkflowRun;
      readonly steps: ReadonlyArray<WorkflowStep>;
    },
    E
  >;
  readonly thread: (threadId: ThreadId) => Effect.Effect<WorkflowStepThread | null, E>;
  /**
   * Whether the thread runs a turn now that a message from an app the owner signed in to
   * started, with nothing added to it since but such messages.
   */
  readonly ownerTurn: (threadId: ThreadId) => Effect.Effect<boolean, E>;
  /** The sites the project's dispatcher may reach; null while the loop has none on for it. */
  readonly sites: (projectId: ProjectId) => Effect.Effect<WorkflowDispatcherSites | null, E>;
  readonly projectRoot: (projectId: ProjectId) => Effect.Effect<string | null, E>;
  readonly repositoryIdentity: (
    workspaceRoot: string,
  ) => Effect.Effect<RepositoryIdentity | null, E>;
}

const isRunNotFound = Schema.is(Workflows.WorkflowRunNotFoundError);

/** The workflow whose steps run a project's dispatcher, the one role a turn of the owner's keeps. */
const DISPATCHER_WORKFLOW = "loop-dispatcher";

/** Reads one step of one run, with its thread's project and that project's push repo. */
export const makeStepReader =
  <E>(sources: WorkflowStepSources<E>) =>
  (runId: string, stepName: string): Effect.Effect<WorkflowRunStepRead, WorkflowStepReadError> =>
    Effect.gen(function* () {
      const failed = (cause: E) => new WorkflowStepReadError({ reason: "failed", cause });
      const detail = yield* sources
        .run(runId)
        .pipe(
          Effect.mapError((cause) =>
            isRunNotFound(cause)
              ? new WorkflowStepReadError({ reason: "workflow_run_not_found" })
              : failed(cause),
          ),
        );
      const step = detail.steps.find((candidate) => candidate.name === stepName);
      if (step === undefined) {
        return yield* new WorkflowStepReadError({ reason: "workflow_step_not_found" });
      }
      // A step with no thread here, or whose thread or project is gone, has no project to name.
      const { project, role } = yield* Effect.gen(function* () {
        const none = { project: null, role: null };
        if (step.threadId === null || step.environmentId !== null) return none;
        const thread = yield* sources.thread(ThreadId.make(step.threadId));
        if (thread === null) return none;
        // The thread's own origin, and only for this run's step: a thread another step started
        // and this one continues keeps that step's role, which isn't this step's to claim.
        const origin = thread.workflowRun;
        const role =
          origin !== undefined && origin.runId === runId && origin.step === stepName
            ? (origin.role ?? null)
            : null;
        const root = yield* sources.projectRoot(thread.projectId);
        if (root === null) return { project: null, role };
        const identity = yield* sources.repositoryIdentity(root);
        return { project: { id: thread.projectId, repository: pushRepository(identity) }, role };
      }).pipe(Effect.mapError(failed));
      const sites =
        role === "dispatcher" && detail.run.workflow === DISPATCHER_WORKFLOW && project !== null
          ? yield* sources.sites(project.id).pipe(Effect.mapError(failed))
          : null;
      // Between wakes, the owner's turn in a live dispatcher's thread runs as its latest step,
      // so that step reads as running while the turn does, and no other message joins it, whether
      // the step completed or failed. One whose turn was stopped stays ended, and so does one
      // where a read fails or can't tell who started the turn.
      const ownersTurn =
        (step.status === "completed" ||
          (step.status === "failed" && step.detail?.startsWith(TURN_STOPPED) !== true)) &&
        step.kind === "agent" &&
        step.threadId !== null &&
        sites !== null &&
        (detail.run.status === "running" || detail.run.status === "waiting") &&
        (yield* sources
          .ownerTurn(ThreadId.make(step.threadId))
          .pipe(Effect.orElseSucceed(() => false)));
      return {
        run: { runId: detail.run.runId, workflow: detail.run.workflow, status: detail.run.status },
        step: ownersTurn ? { ...step, status: "running" as const } : step,
        role,
        project,
        ...(sites === null ? {} : { sites }),
      } satisfies WorkflowRunStepRead;
    });

/** Lists the names of every step of one run, as its detail has them. */
export const makeStepLister =
  <E>(run: WorkflowStepSources<E>["run"]) =>
  (runId: string): Effect.Effect<WorkflowRunStepNames, WorkflowStepReadError> =>
    run(runId).pipe(
      Effect.mapError((cause) =>
        isRunNotFound(cause)
          ? new WorkflowStepReadError({ reason: "workflow_run_not_found" })
          : new WorkflowStepReadError({ reason: "failed", cause }),
      ),
      Effect.map((detail) => ({
        runId: detail.run.runId,
        steps: detail.steps.map((step) => step.name),
      })),
    );

/**
 * Whether `threadId` runs a turn now that a message from an app the owner signed in to started,
 * with no message added to it since but the owner's: an agent's steer, a schedule's or a
 * message stored before messages said where they came from makes it no turn of the owner's.
 */
export const ownerTurnOf = Effect.fn("workflows.http.ownerTurnOf")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["preparing", "starting", "running", "waiting"],
  });
  const run = runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
  if (run === undefined) return false;
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [run.id],
  });
  const sent = messages.filter((message) => message.role === "user");
  return (
    sent.some((message) => message.id === run.userMessageId) &&
    sent.every((message) => message.fromSignedInApp === true)
  );
});

export class WorkflowStepReader extends Context.Service<
  WorkflowStepReader,
  {
    readonly read: (
      runId: string,
      step: string,
    ) => Effect.Effect<WorkflowRunStepRead, WorkflowStepReadError>;
    readonly list: (runId: string) => Effect.Effect<WorkflowRunStepNames, WorkflowStepReadError>;
  }
>()("t3/workflows/http/WorkflowStepReader") {}

export const layerStepReader = Layer.effect(
  WorkflowStepReader,
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const dispatcherSites = yield* DispatcherSites;
    const here = yield* ServerEnvironment.ServerEnvironment.pipe(
      Effect.flatMap((environment) => environment.getEnvironmentId),
    );
    return WorkflowStepReader.of({
      list: makeStepLister(workflows.get),
      read: makeStepReader<
        | Workflows.WorkflowRunNotFoundError
        | Workflows.WorkflowInputError
        | Orchestrator.OrchestratorV2Error
        | ProjectService.ProjectOperationError
        | RepositoryIdentityResolver.RepositoryIdentityUnavailableError
      >({
        run: workflows.get,
        thread: (threadId) =>
          threads.getThreadShell(threadId).pipe(Effect.map((shell) => stepThread(shell, here))),
        ownerTurn: (threadId) => ownerTurnOf(threads, threadId),
        sites: dispatcherSites.of,
        projectRoot: (projectId) =>
          projects
            .getById(projectId)
            .pipe(Effect.map(Option.match({ onNone: () => null, onSome: (p) => p.workspaceRoot }))),
        // Fresh, not cached: a remote changed a minute ago must not name the old repo.
        repositoryIdentity: (root) => identities.resolve(root, { refresh: true }),
      }),
    });
  }),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "workflows",
  Effect.fnUntraced(function* (handlers) {
    const reader = yield* WorkflowStepReader;
    const phoneKeys = yield* PhoneKeys;
    const answered = <A>(read: Effect.Effect<A, WorkflowStepReadError>) =>
      read.pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (error.reason === "failed") {
              return yield* failEnvironmentInternal("workflow_step_read_failed", error.cause);
            }
            return yield* failEnvironmentNotFound(error.reason);
          }),
        ),
      );
    return handlers
      .handle(
        "step",
        Effect.fn("environment.workflows.step")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* answered(reader.read(args.params.runId, args.params.step));
        }),
      )
      .handle(
        "steps",
        Effect.fn("environment.workflows.steps")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* answered(reader.list(args.params.runId));
        }),
      )
      .handle(
        "phoneKeys",
        Effect.fn("environment.workflows.phoneKeys")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* phoneKeys.list;
        }),
      );
  }),
);
