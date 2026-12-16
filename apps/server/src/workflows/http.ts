import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  ProjectId,
  type RepositoryIdentity,
  ThreadId,
  type WorkflowRunStepNames,
  type WorkflowRunStepRead,
  type WorkflowStepRepository,
} from "@t3tools/contracts";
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
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type { WorkflowRun, WorkflowStep } from "./WorkflowStore.ts";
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

/** Where a step read looks: the run, the step's thread, its project, and the project's remote. */
export interface WorkflowStepSources<E> {
  readonly run: (runId: string) => Effect.Effect<
    {
      readonly run: WorkflowRun;
      readonly steps: ReadonlyArray<WorkflowStep>;
    },
    E
  >;
  readonly threadProject: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  readonly projectRoot: (projectId: ProjectId) => Effect.Effect<string | null, E>;
  readonly repositoryIdentity: (
    workspaceRoot: string,
  ) => Effect.Effect<RepositoryIdentity | null, E>;
}

const isRunNotFound = Schema.is(Workflows.WorkflowRunNotFoundError);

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
      const project = yield* Effect.gen(function* () {
        if (step.threadId === null || step.environmentId !== null) return null;
        const projectId = yield* sources.threadProject(ThreadId.make(step.threadId));
        if (projectId === null) return null;
        const root = yield* sources.projectRoot(projectId);
        if (root === null) return null;
        const identity = yield* sources.repositoryIdentity(root);
        return { id: projectId, repository: pushRepository(identity) };
      }).pipe(Effect.mapError(failed));
      return {
        run: { runId: detail.run.runId, workflow: detail.run.workflow, status: detail.run.status },
        step,
        project,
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
    return WorkflowStepReader.of({
      list: makeStepLister(workflows.get),
      read: makeStepReader<
        | Workflows.WorkflowRunNotFoundError
        | Workflows.WorkflowInputError
        | Orchestrator.OrchestratorV2Error
        | ProjectService.ProjectOperationError
      >({
        run: workflows.get,
        threadProject: (threadId) =>
          threads
            .getThreadShell(threadId)
            .pipe(Effect.map((shell) => (shell === null ? null : ProjectId.make(shell.projectId)))),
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
      );
  }),
);
