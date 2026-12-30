// What a workflow file may ask of this server about a V3 Studio project, and of a model that has no
// tools: for a workflow that sets a project up, whose repository nobody has vouched for yet.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TextGenerationError } from "@t3tools/contracts/git";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import type { WorkflowSettingsChoices } from "@t3tools/contracts/workflowSettings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  moveTickets,
  type ProjectTickets,
  readTickets,
  type TicketMove,
  type TicketsMoved,
} from "./ticketLists.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

/** All that bounds a model call without tools: its prompt, each try's time, and how many tries. */
export const WITHOUT_TOOLS = {
  promptCharacters: 100_000,
  timeout: "3 minutes",
  tries: 2,
} as const;

export class WorkflowProjectsError extends Schema.TaggedError<WorkflowProjectsError>()(
  "WorkflowProjectsError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A project of this server, as a setup proposes from it. */
export interface WorkflowProject {
  readonly id: string;
  readonly title: string;
  /** Its folder on this server. */
  readonly root: string;
  /** The folder its worktrees are made in; null while the server's setting for it is no folder. */
  readonly worktrees: string | null;
  /** The GitHub repositories its remotes name, `owner/name` in lower case, the primary's first. */
  readonly repos: WorkflowSettingsChoices;
  readonly labels: WorkflowSettingsChoices;
  readonly states: WorkflowSettingsChoices;
  /** Where its tickets live and could live; null when that couldn't be read. */
  readonly tickets: ProjectTickets | null;
}

export interface GenerateRequest<S extends Schema.Top> {
  readonly prompt: string;
  readonly returns: S;
  /** Models to use, the first that is ready and can run without tools; else the server's own. */
  readonly models?: ReadonlyArray<{
    readonly instanceId: string;
    readonly model: string;
    readonly options?:
      | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
      | undefined;
  }>;
}

export class WorkflowProjects extends Context.Service<
  WorkflowProjects,
  {
    /** The project with this id; null when this server has none. */
    readonly read: (project: string) => Effect.Effect<WorkflowProject | null>;
    /** Moves a project's tickets to the list its owner said Yes to, making that list first. */
    readonly moveTickets: (move: TicketMove) => Effect.Effect<TicketsMoved, WorkflowProjectsError>;
    /**
     * One answer in the schema from a model that has no tools, in an empty folder. Its cost is
     * the server's, in no project's daily limit.
     */
    readonly generate: <S extends Schema.Top>(
      request: GenerateRequest<S>,
    ) => Effect.Effect<
      { readonly value: S["Type"]; readonly model: string },
      WorkflowProjectsError,
      S["DecodingServices"]
    >;
  }
>()("t3/workflows/WorkflowProjects") {}

export const layer = Layer.effect(
  WorkflowProjects,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const issues = yield* IssueService.IssueService;
    const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
    const sql = yield* SqlClient.SqlClient;
    const vcs = yield* VcsDriverRegistry.VcsDriverRegistry;
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const installations = yield* ProviderInstallationGate.ProviderInstallationGate;
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = Effect.fn("WorkflowProjects.read")(function* (id: string) {
      const found = yield* projects
        .getById(ProjectId.make(id))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(found)) return null;
      const { title, workspaceRoot } = found.value;
      const setting = yield* settings.getSettings.pipe(
        Effect.map((current) => current.worktreesDirectory),
        Effect.orElseSucceed(() => ""),
      );
      const worktrees = resolveWorktreesDirectory(
        setting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      const tracker = (from: "tracker-labels" | "tracker-states") =>
        WorkflowSettings.trackerChoices(issues, { project: id, from });
      const [repos, labels, states] = yield* Effect.all(
        [
          WorkflowSettings.projectRepos(
            {
              workspaceRoot: () => Effect.succeedSome(workspaceRoot),
              remotes: (cwd) =>
                vcs.resolve({ cwd }).pipe(
                  Effect.flatMap((handle) => handle.driver.listRemotes(cwd)),
                  Effect.map((listed) => listed.remotes),
                ),
            },
            id,
          ),
          tracker("tracker-labels"),
          tracker("tracker-states"),
        ],
        { concurrency: "unbounded" },
      );
      const root = path.resolve(workspaceRoot);
      const tickets = yield* readTickets(
        { issues, connections },
        { id: found.value.id, title },
        { labels, states },
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      return {
        id,
        title,
        root,
        // As the git driver names it when it makes a worktree.
        worktrees: worktrees === null ? null : path.join(worktrees, path.basename(root)),
        repos,
        labels,
        states,
        tickets,
      };
    });

    const move = (input: TicketMove) =>
      moveTickets({ issues, connections }, input).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(
          (cause) =>
            new WorkflowProjectsError({
              reason: "V3 Studio couldn't change where the project's tickets live.",
              cause,
            }),
        ),
      );

    /** Whether `instance` can take a call without tools on `model` now. */
    const ready = Effect.fn("WorkflowProjects.ready")(function* (
      instance: ProviderInstance,
      model: string,
    ) {
      if (instance.textGeneration.generateWithoutTools === undefined) return false;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const provider = yield* instance.snapshot.getSnapshot;
      return (
        provider.enabled &&
        provider.installed &&
        provider.status !== "error" &&
        provider.auth.status !== "unauthenticated" &&
        isProviderAvailable(provider) &&
        isProviderTextGenerationCapable(provider) &&
        provider.models.find((one) => one.slug === model)?.supportsTextGeneration !== false &&
        !exhaustedUsageWindow(provider, now, model)
      );
    });

    const pick = Effect.fn("WorkflowProjects.pick")(function* (
      asked: ReadonlyArray<ModelSelection>,
    ) {
      const own = yield* settings.getSettings.pipe(
        Effect.map((current) => current.defaultModelSelection),
        Effect.orElseSucceed(() => null),
      );
      const instances = yield* registry.listInstances;
      const defaults = instances.flatMap((instance): ReadonlyArray<ModelSelection> => {
        const model = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[instance.driverKind];
        return model === undefined ? [] : [{ instanceId: instance.instanceId, model }];
      });
      for (const selection of [...asked, ...(own === null ? [] : [own]), ...defaults]) {
        const instance = instances.find((one) => one.instanceId === selection.instanceId);
        if (instance !== undefined && (yield* ready(instance, selection.model))) {
          return { instance, selection };
        }
      }
      return undefined;
    });

    const generate = Effect.fn("WorkflowProjects.generate")(function* <S extends Schema.Top>(
      request: GenerateRequest<S>,
    ) {
      if (request.prompt.length > WITHOUT_TOOLS.promptCharacters) {
        return yield* new WorkflowProjectsError({
          reason: `The prompt is longer than ${WITHOUT_TOOLS.promptCharacters} characters.`,
        });
      }
      const picked = yield* pick(
        (request.models ?? []).map(({ instanceId, model, options }) => ({
          instanceId: ProviderInstanceId.make(instanceId),
          model,
          ...(options === undefined ? {} : { options }),
        })),
      );
      const run = picked?.instance.textGeneration.generateWithoutTools;
      if (picked === undefined || run === undefined) {
        return yield* new WorkflowProjectsError({
          reason: "No model that can run without tools is ready on this server.",
        });
      }
      const { selection } = picked;
      const value = yield* installations
        .execute(
          selection.instanceId,
          Effect.scoped(
            Effect.gen(function* () {
              // An empty folder of its own: a provider reads instructions from where it runs.
              const cwd = yield* files
                .makeTempDirectoryScoped({ prefix: "t3-without-tools-" })
                .pipe(Effect.orDie);
              return yield* run({
                cwd,
                prompt: request.prompt,
                outputSchema: request.returns,
                modelSelection: selection,
                responseTimeout: WITHOUT_TOOLS.timeout,
              });
            }),
          ),
        )
        .pipe(
          Effect.retry({ times: WITHOUT_TOOLS.tries - 1 }),
          Effect.mapError(
            (cause: TextGenerationError) =>
              new WorkflowProjectsError({ reason: cause.detail, cause }),
          ),
        );
      return { value, model: selection.model };
    });

    return WorkflowProjects.of({ read, moveTickets: move, generate });
  }),
);
