import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds a real repository to launch from.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs git in that repository.
import * as NodeChildProcess from "node:child_process";
import * as Orchestrator from "./Orchestrator.ts";
import * as WorkflowStepBranch from "./workflowStepBranch.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Commands the orchestrator turns away, as it does a workspace change a busy session vetoes. */
  readonly refuse?: (command: OrchestrationV2ServerCommand) => boolean;
  /** A command dispatched just before the given one, as another client's that lands first. */
  readonly before?: (command: OrchestrationV2ServerCommand) => OrchestrationV2ServerCommand | null;
  /** A command dispatched just after the given one, as another client's that lands next. */
  readonly after?: (command: OrchestrationV2ServerCommand) => OrchestrationV2ServerCommand | null;
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
        ThreadManagement.ThreadManagementService.of({
          ...threads,
          dispatch: (command: OrchestrationV2ServerCommand) =>
            options.refuse?.(command) === true
              ? Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "The current session is still running background agents or commands.",
                  }),
                )
              : Effect.gen(function* () {
                  const first = options.before?.(command) ?? null;
                  if (first !== null) yield* threads.dispatch(first);
                  const result = yield* threads.dispatch(command);
                  const next = options.after?.(command) ?? null;
                  if (next !== null) yield* threads.dispatch(next);
                  return result;
                }),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run!.outputSchema, outputSchema);
      assert.isUndefined(next.run!.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

const stepBranch = "loop/gen-1-abc";
const stepOf = (runId: string) => ({
  environmentId: EnvironmentId.make("launch-test"),
  runId,
  workflow: "ticket",
  step: "build",
});

/** A workflow step's try, as `WorkflowAgentThreads` launches one: in a worktree on the step's branch. */
const stepTry = (
  thread: string,
  workflowRun: ReturnType<typeof stepOf> | undefined,
  startFromOrigin = false,
): ThreadLaunch.ThreadLaunchInput => ({
  ...launchInput({
    command: `command:${thread}`,
    thread,
    message: "Build it",
    workspace: { type: "worktree", baseRef: "main", branch: stepBranch, startFromOrigin },
  }),
  createdBy: "system",
  creationSource: "server",
  ...(workflowRun === undefined ? {} : { workflowRun }),
});

const failureOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []));
const noticeOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "system_notice" && item.title === "Earlier try's branch" ? [item.message] : [],
  );

type RunGit = (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, GitCommandError>;

const worktreesOf = (repo: string, run: RunGit) =>
  Effect.map(run(repo, ["worktree", "list", "--porcelain"]), (listed) =>
    listed.split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : [])),
  );

/**
 * A step's first try, whose setup fails once its worktree is made and recorded, as a turn that
 * fails for another reason leaves it; then `leave` changes what it left, and a second try runs.
 */
const stepRetried = <LeaveError = never, CheckError = never>(
  prefix: string,
  options: {
    readonly withOrigin?: boolean;
    /** The second try's failure, when it is to stop. */
    readonly stops?: string;
    readonly before?: LaunchFixtureOptions["before"];
    readonly after?: LaunchFixtureOptions["after"];
    readonly refuse?: LaunchFixtureOptions["refuse"];
    readonly leave?: (ctx: {
      readonly worktree: string;
      readonly run: RunGit;
    }) => Effect.Effect<
      unknown,
      LeaveError,
      FileSystem.FileSystem | ThreadManagement.ThreadManagementService
    >;
  },
  check: (ctx: {
    readonly repo: string;
    readonly first: OrchestrationV2ThreadProjection;
    readonly firstWorktree: string;
    readonly second: OrchestrationV2ThreadProjection;
    readonly run: RunGit;
  }) => Effect.Effect<void, CheckError, FileSystem.FileSystem>,
) =>
  withGitRepo(prefix, ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const run = (cwd: string, args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      if (options.withOrigin === true) {
        yield* run(tmp, ["init", "--bare", "-b", "main", `${tmp}/origin.git`]);
        yield* run(repo, ["remote", "add", "origin", `${tmp}/origin.git`]);
        yield* run(repo, ["push", "--quiet", "origin", "main"]);
      }
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          input.threadId === "thread:try-1"
            ? Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: input.threadId,
                  worktreePath: input.worktreePath,
                  operation: "openTerminal",
                  cause: "the first try fails",
                }),
              )
            : Effect.succeed({ status: "no-script" as const }),
        ...(options.before === undefined ? {} : { before: options.before }),
        ...(options.after === undefined ? {} : { after: options.after }),
        ...(options.refuse === undefined ? {} : { refuse: options.refuse }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const origin = stepOf("run-1");
        const first = yield* launches.launch(stepTry("thread:try-1", origin, options.withOrigin));
        const firstSettled = yield* preparationSettled(first.threadId);
        assert.equal(firstSettled.runs[0]?.status, "failed");
        const firstWorktree = firstSettled.thread.worktreePath;
        assert.isNotNull(firstWorktree);
        yield* options.leave?.({ worktree: firstWorktree!, run }) ?? Effect.void;
        const second = yield* launches.launch(stepTry("thread:try-2", origin, options.withOrigin));
        const secondSettled = yield* preparationSettled(second.threadId);
        if (options.stops === undefined) {
          assert.deepEqual(failureOf(secondSettled), []);
          assert.equal(secondSettled.runs[0]?.status, "starting");
          assert.equal(secondSettled.thread.branch, stepBranch);
        } else {
          assert.equal(secondSettled.runs[0]?.status, "failed");
          assert.deepEqual(failureOf(secondSettled), [
            `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and ${options.stops}`,
          ]);
        }
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* check({
          repo,
          first: yield* threads.getThreadProjection(first.threadId),
          firstWorktree: firstWorktree!,
          second: secondSettled,
          run,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("a step's second try replaces the empty checkout its first try left", () =>
  stepRetried("launch-step-empty-", {}, ({ repo, first, second, run }) =>
    Effect.gen(function* () {
      // The first try's checkout is gone, and its path is free for the second's.
      assert.deepEqual(yield* worktreesOf(repo, run), [repo, second.thread.worktreePath]);
      assert.isNull(first.thread.worktreePath);
      assert.equal(
        yield* run(second.thread.worktreePath!, ["rev-parse", "HEAD"]),
        yield* run(repo, ["rev-parse", "main"]),
      );
      assert.equal(yield* run(repo, ["branch", "--list", `${stepBranch}-kept*`]), "");
      assert.deepEqual(noticeOf(second), [
        `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from the base.`,
      ]);
    }),
  ),
);

it.live("a run whose later tries failed on the branch under the old code goes on", () =>
  stepRetried(
    "launch-step-old-tries-",
    {
      // Each try the old code started failed on the existing branch before making anything,
      // and its thread still names the branch.
      leave: () =>
        Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
          threads.dispatch({
            type: "thread.create",
            createdBy: "system",
            creationSource: "server",
            commandId: CommandId.make("command:old-try"),
            threadId: ThreadId.make("thread:old-try"),
            projectId,
            title: "ticket: build",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: stepBranch,
            worktreePath: null,
            workflowRun: stepOf("run-1"),
          }),
        ),
    },
    ({ repo, second, run }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* worktreesOf(repo, run), [repo, second.thread.worktreePath]);
        assert.deepEqual(noticeOf(second), [
          `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from the base.`,
        ]);
      }),
  ),
);

it.live("a step stops when an earlier try's thread binds the checkout as the step clears it", () =>
  stepRetried(
    "launch-step-late-bind-",
    {
      stops: `thread thread:old-try took up a checkout on it while the step cleared it. The step did not start.`,
      leave: () =>
        Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
          threads.dispatch({
            type: "thread.create",
            createdBy: "system",
            creationSource: "server",
            commandId: CommandId.make("command:old-try"),
            threadId: ThreadId.make("thread:old-try"),
            projectId,
            title: "ticket: build",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: stepBranch,
            worktreePath: null,
            workflowRun: stepOf("run-1"),
          }),
        ),
      // The earlier try with no checkout takes up the first try's just as that one lets go.
      before: (command) =>
        command.type === "thread.metadata.update" &&
        command.threadId === "thread:try-1" &&
        command.worktreePath === null &&
        typeof command.expectedWorktreePath === "string"
          ? {
              type: "thread.metadata.update",
              commandId: CommandId.make("command:old-try-binds"),
              threadId: ThreadId.make("thread:old-try"),
              worktreePath: command.expectedWorktreePath,
            }
          : null,
    },
    ({ first, firstWorktree, run }) =>
      Effect.gen(function* () {
        // The checkout and branch stay, and the first try has its checkout back.
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
        assert.equal(first.thread.worktreePath, firstWorktree);
      }),
  ),
);

it.live("a step stops when its last try takes its checkout back as the step clears it", () =>
  stepRetried(
    "launch-step-late-rebind-",
    {
      stops: `thread thread:try-1 took up a checkout on it while the step cleared it. The step did not start.`,
      // The first try binds its checkout again just after it let go of it.
      after: (command) =>
        command.type === "thread.metadata.update" &&
        command.threadId === "thread:try-1" &&
        command.worktreePath === null &&
        typeof command.expectedWorktreePath === "string"
          ? {
              type: "thread.metadata.update",
              commandId: CommandId.make("command:try-1-rebinds"),
              threadId: ThreadId.make("thread:try-1"),
              worktreePath: command.expectedWorktreePath,
              branch: stepBranch,
            }
          : null,
    },
    ({ first, firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
        assert.equal(first.thread.worktreePath, firstWorktree);
      }),
  ),
);

it.live("a commit made as the step clears its last try's branch keeps the branch", () =>
  stepRetried(
    "launch-step-late-commit-",
    {
      stops: `it moved while the step cleared it, so it was left as it is. The step did not start: rename or delete the branch to run it again.`,
      // A commit lands in the first try's checkout just as that try lets go of it.
      refuse: (command) => {
        if (
          command.type === "thread.metadata.update" &&
          command.threadId === "thread:try-1" &&
          command.worktreePath === null &&
          typeof command.expectedWorktreePath === "string"
        ) {
          NodeChildProcess.execFileSync("git", [
            "-C",
            command.expectedWorktreePath,
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "late commit",
          ]);
        }
        return false;
      },
    },
    ({ repo, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(repo, ["log", "-1", "--format=%s", stepBranch]), "late commit");
      }),
  ),
);

it.live("a step's second try knows its first try's checkout by a path through a link", () =>
  stepRetried(
    "launch-step-linked-",
    {
      leave: ({ worktree }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const alias = `${worktree}-alias`;
          yield* fs.symlink(worktree, alias);
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:linked-path"),
            threadId: ThreadId.make("thread:try-1"),
            worktreePath: alias,
          });
        }),
    },
    ({ repo, first, second, run }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* worktreesOf(repo, run), [repo, second.thread.worktreePath]);
        assert.isNull(first.thread.worktreePath);
      }),
  ),
);

it.live("a step's second try keeps the commits its first try left under another name", () =>
  stepRetried(
    "launch-step-commits-",
    {
      leave: ({ worktree, run }) =>
        run(worktree, ["commit", "--allow-empty", "-m", "the first try's work"]),
    },
    ({ repo, first, second, run }) =>
      Effect.gen(function* () {
        // The commits are on the kept branch, so its clean checkout can go.
        assert.deepEqual(yield* worktreesOf(repo, run), [repo, second.thread.worktreePath]);
        assert.isNull(first.thread.worktreePath);
        assert.equal(
          yield* run(repo, ["log", "-1", "--format=%s", `${stepBranch}-kept`]),
          "the first try's work",
        );
        assert.equal(
          yield* run(second.thread.worktreePath!, ["rev-parse", "HEAD"]),
          yield* run(repo, ["rev-parse", "main"]),
        );
        assert.deepEqual(noticeOf(second), [
          `The last try of this step left 1 commit on branch ${stepBranch}. They are kept on branch ${stepBranch}-kept. This try starts from the base.`,
        ]);
      }),
  ),
);

it.live("a step's second try leaves the untracked files its first try left where they are", () =>
  stepRetried(
    "launch-step-untracked-",
    {
      leave: ({ worktree }) =>
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${worktree}/notes.txt`, "unsaved work"),
        ),
    },
    ({ first, firstWorktree, second, run }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        assert.equal(yield* fs.readFileString(`${firstWorktree}/notes.txt`), "unsaved work");
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), `${stepBranch}-kept`);
        assert.equal(first.thread.worktreePath, firstWorktree);
        assert.equal(first.thread.branch, `${stepBranch}-kept`);
        assert.notEqual(second.thread.worktreePath, firstWorktree);
        assert.deepEqual(noticeOf(second), [
          `The last try of this step left changes or untracked files in ${firstWorktree} on branch ${stepBranch}. They are kept on branch ${stepBranch}-kept. This try starts from the base.`,
        ]);
      }),
  ),
);

it.live("a step's second try starts from what its first try pushed", () =>
  stepRetried(
    "launch-step-pushed-",
    {
      withOrigin: true,
      leave: ({ worktree, run }) =>
        Effect.andThen(
          run(worktree, ["commit", "--allow-empty", "-m", "pushed work"]),
          run(worktree, ["push", "--quiet", "origin", stepBranch]),
        ),
    },
    ({ repo, second, run }) =>
      Effect.gen(function* () {
        assert.equal(
          yield* run(second.thread.worktreePath!, ["log", "-1", "--format=%s"]),
          "pushed work",
        );
        // Everything it had is on the remote, so nothing is kept.
        assert.equal(yield* run(repo, ["branch", "--list", `${stepBranch}-kept*`]), "");
        assert.deepEqual(noticeOf(second), [
          `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from what the last try pushed to origin/${stepBranch}.`,
        ]);
      }),
  ),
);

it.live("a step stops on its last try's checkout when another thread names it by a link", () =>
  stepRetried(
    "launch-step-linked-",
    {
      stops: `thread thread:linked uses it, which is not an earlier try of step "build". The step did not start.`,
      leave: ({ worktree }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.symlink(worktree, `${worktree}-link`);
          const threads = yield* ThreadManagement.ThreadManagementService;
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:linked"),
            threadId: ThreadId.make("thread:linked"),
            projectId,
            title: "Linked",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "elsewhere",
            worktreePath: `${worktree}-link`,
            createdBy: "user",
            creationSource: "web",
          });
        }),
    },
    ({ firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
      }),
  ),
);

it.live("a step stops on its last try's checkout when another thread works in a folder of it", () =>
  stepRetried(
    "launch-step-nested-",
    {
      stops: `thread thread:nested uses it, which is not an earlier try of step "build". The step did not start.`,
      leave: ({ worktree }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${worktree}/packages/app`, { recursive: true });
          const threads = yield* ThreadManagement.ThreadManagementService;
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:nested"),
            threadId: ThreadId.make("thread:nested"),
            projectId,
            title: "Nested",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "elsewhere",
            worktreePath: `${worktree}/packages/app`,
            createdBy: "user",
            creationSource: "web",
          });
        }),
    },
    ({ firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
      }),
  ),
);

it.live("a step stops on a pushed branch when its leftover has moved off what it pushed", () =>
  stepRetried(
    "launch-step-moved-off-",
    {
      withOrigin: true,
      stops: `origin/${stepBranch} has commits that no push from this clone shows an earlier try of step "build" made, so whose they are can't be told. The step did not start: rename or delete the branch here to run it from the base.`,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          // The try pushes a commit, then its branch goes back to before it.
          yield* run(worktree, ["commit", "--allow-empty", "-m", "pushed then dropped"]);
          yield* run(worktree, ["push", "--quiet", "origin", stepBranch]);
          yield* run(worktree, ["reset", "--quiet", "--hard", "HEAD~1"]);
        }),
    },
    ({ firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
      }),
  ),
);

it.live("a step's second try starts from the base when its push holds nothing past it", () =>
  stepRetried(
    "launch-step-pushed-empty-",
    {
      withOrigin: true,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          // The try pushes its branch before committing anything, and the base moves on.
          yield* run(worktree, ["push", "--quiet", "origin", stepBranch]);
          const { other, commit } = yield* elsewhere(worktree, run);
          yield* commit("the base moves on");
          yield* run(other, ["push", "--quiet", "origin", "main"]);
        }),
    },
    ({ repo, second, run }) =>
      Effect.gen(function* () {
        assert.equal(
          yield* run(second.thread.worktreePath!, ["log", "-1", "--format=%s"]),
          "the base moves on",
        );
        assert.equal(yield* run(repo, ["branch", "--list", `${stepBranch}-kept*`]), "");
        assert.deepEqual(noticeOf(second), [
          `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from the base.`,
        ]);
      }),
  ),
);

/** A clone of the test repository's origin beside `worktree`, as someone else's checkout. */
const elsewhere = (worktree: string, run: RunGit) =>
  Effect.gen(function* () {
    const common = yield* run(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const root = common.replace(/\/\.git$/, "");
    const other = `${worktree}-elsewhere`;
    yield* run(root, [
      "clone",
      "--quiet",
      yield* run(root, ["remote", "get-url", "origin"]),
      other,
    ]);
    const commit = (message: string) =>
      run(other, [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        message,
      ]);
    return { root, other, commit };
  });

it.live("a step stops on a pushed branch the leftover holds when no try here pushed it", () =>
  stepRetried(
    "launch-step-pushed-copy-",
    {
      withOrigin: true,
      stops: `origin/${stepBranch} has commits that no push from this clone shows an earlier try of step "build" made, so whose they are can't be told. The step did not start: rename or delete the branch here to run it from the base.`,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          yield* run(worktree, ["commit", "--allow-empty", "-m", "unpushed work"]);
          // Another clone pushes the step's branch with what the leftover has, not this one.
          const { root, other } = yield* elsewhere(worktree, run);
          yield* run(other, ["fetch", "--quiet", root, `refs/heads/${stepBranch}`]);
          yield* run(other, ["push", "--quiet", "origin", `FETCH_HEAD:refs/heads/${stepBranch}`]);
        }),
    },
    ({ firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
      }),
  ),
);

it.live("a step's second try starts from its push when the remote has more on top", () =>
  stepRetried(
    "launch-step-pushed-on-",
    {
      withOrigin: true,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          yield* run(worktree, ["commit", "--allow-empty", "-m", "pushed work"]);
          yield* run(worktree, ["push", "--quiet", "origin", stepBranch]);
          // Someone adds to the pushed branch, and the base moves on meanwhile.
          const { root, other, commit } = yield* elsewhere(worktree, run);
          yield* run(other, ["checkout", "--quiet", stepBranch]);
          yield* commit("added on the remote");
          yield* run(other, ["push", "--quiet", "origin", stepBranch]);
          yield* run(root, ["commit", "--quiet", "--allow-empty", "-m", "the base moves on"]);
          yield* run(root, ["push", "--quiet", "origin", "main"]);
        }),
    },
    ({ repo, second, run }) =>
      Effect.gen(function* () {
        assert.equal(
          yield* run(second.thread.worktreePath!, ["log", "-1", "--format=%s"]),
          "added on the remote",
        );
        assert.equal(yield* run(repo, ["branch", "--list", `${stepBranch}-kept*`]), "");
      }),
  ),
);

it.live("a step's try on a branch made again from its push still starts from that push", () =>
  stepRetried(
    "launch-step-remade-",
    {
      withOrigin: true,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          yield* run(worktree, ["commit", "--allow-empty", "-m", "pushed work"]);
          yield* run(worktree, ["push", "--quiet", "origin", stepBranch]);
          // As a later try leaves it: the branch made again at what was pushed.
          yield* run(worktree, ["checkout", "--quiet", "--detach"]);
          yield* run(worktree, ["branch", "-D", stepBranch]);
          yield* run(worktree, ["checkout", "--quiet", "-b", stepBranch]);
          const { other, commit } = yield* elsewhere(worktree, run);
          yield* run(other, ["checkout", "--quiet", stepBranch]);
          yield* commit("added on the remote");
          yield* run(other, ["push", "--quiet", "origin", stepBranch]);
        }),
    },
    ({ second, run }) =>
      Effect.gen(function* () {
        assert.equal(
          yield* run(second.thread.worktreePath!, ["log", "-1", "--format=%s"]),
          "added on the remote",
        );
      }),
  ),
);

it.live("a step stops on a pushed branch built on a base its leftover caught up with", () =>
  stepRetried(
    "launch-step-caught-up-",
    {
      withOrigin: true,
      stops: `origin/${stepBranch} has commits that no push from this clone shows an earlier try of step "build" made, so whose they are can't be told. The step did not start: rename or delete the branch here to run it from the base.`,
      leave: ({ worktree, run }) =>
        Effect.gen(function* () {
          const { root, other, commit } = yield* elsewhere(worktree, run);
          // The base moves on, and the leftover catches up with it, making nothing of its own.
          yield* run(root, ["commit", "--quiet", "--allow-empty", "-m", "the base moves on"]);
          yield* run(root, ["push", "--quiet", "origin", "main"]);
          yield* run(worktree, ["merge", "--quiet", "--ff-only", "main"]);
          // Someone else pushes a branch of the step's name on that base.
          yield* run(other, ["pull", "--quiet", "origin", "main"]);
          yield* commit("theirs");
          yield* run(other, ["push", "--quiet", "origin", `HEAD:${stepBranch}`]);
        }),
    },
    ({ firstWorktree, run }) =>
      Effect.gen(function* () {
        assert.equal(yield* run(firstWorktree, ["branch", "--show-current"]), stepBranch);
      }),
  ),
);

it.live("a step stops on a pushed branch of its name that no earlier try made", () =>
  withGitRepo("launch-step-pushed-by-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* run(["init", "--bare", "-b", "main", `${tmp}/origin.git`]);
      yield* run(["remote", "add", "origin", `${tmp}/origin.git`]);
      yield* run(["push", "--quiet", "origin", "main"]);
      // Someone else's branch of the step's name, on the remote only.
      yield* run(["branch", stepBranch]);
      yield* run(["push", "--quiet", "origin", stepBranch]);
      yield* run(["branch", "-D", stepBranch]);
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          Effect.fail(
            new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
              threadId: input.threadId,
              worktreePath: input.worktreePath,
              operation: "openTerminal",
              cause: "that try fails",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const origin = stepOf("run-1");
        // It gets a commit of its own once the step's first try has made the branch here.
        const other = `${tmp}/other`;
        yield* run(["clone", "--quiet", `${tmp}/origin.git`, other]);
        yield* git.execute({
          operation: "launch-test",
          cwd: other,
          args: [
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "--allow-empty",
            "-q",
            "-m",
            "theirs",
          ],
        });
        yield* git.execute({
          operation: "launch-test",
          cwd: other,
          args: ["push", "--quiet", "origin", `HEAD:${stepBranch}`],
        });
        const first = yield* launches.launch(stepTry("thread:try-1", origin, true));
        const firstWorktree = (yield* preparationSettled(first.threadId)).thread.worktreePath;
        assert.isNotNull(firstWorktree);
        const second = yield* launches.launch(stepTry("thread:try-2", origin, true));
        const secondSettled = yield* preparationSettled(second.threadId);
        assert.equal(secondSettled.runs[0]?.status, "failed");
        assert.deepEqual(failureOf(secondSettled), [
          `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and origin/${stepBranch} has commits that no push from this clone shows an earlier try of step "build" made, so whose they are can't be told. The step did not start: rename or delete the branch here to run it from the base.`,
        ]);
        assert.equal(yield* run(["-C", firstWorktree!, "branch", "--show-current"]), stepBranch);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a try that prepares again while it holds its own checkout takes it over", () =>
  withGitRepo("launch-step-own-", ({ repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          Effect.fail(
            new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
              threadId: input.threadId,
              worktreePath: input.worktreePath,
              operation: "openTerminal",
              cause: "the first try fails",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const origin = stepOf("run-1");
        const first = yield* launches.launch(stepTry("thread:try-1", origin));
        const worktree = (yield* preparationSettled(first.threadId)).thread.worktreePath;
        assert.isNotNull(worktree);
        // As the try's preparation does when it runs again with the checkout still its own.
        const notices: Array<string> = [];
        const steps = yield* WorkflowStepBranch.make;
        const reclaimed = yield* steps.reclaim({
          commandId: CommandId.make("again"),
          cwd: repo,
          projectId,
          threadId: first.threadId,
          origin,
          branch: stepBranch,
          start: "main",
          remoteName: null,
          say: (notice) => Effect.sync(() => void notices.push(notice)),
        });
        assert.deepEqual(reclaimed, { start: "main" });
        assert.deepEqual(
          yield* worktreesOf(repo, (cwd, args) =>
            git
              .execute({ operation: "launch-test", cwd, args })
              .pipe(Effect.map((result) => result.stdout.trim())),
          ),
          [repo],
        );
        assert.equal(yield* run(["branch", "--list", stepBranch]), "");
        assert.isNull((yield* threads.getThreadProjection(first.threadId)).thread.worktreePath);
        assert.deepEqual(notices, [
          `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from the base.`,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a step whose last try's checkout can't be removed keeps it the last try's", () =>
  withGitRepo("launch-step-locked-", ({ repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          input.threadId === "thread:try-3"
            ? Effect.succeed({ status: "no-script" as const })
            : Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: input.threadId,
                  worktreePath: input.worktreePath,
                  operation: "openTerminal",
                  cause: "that try fails",
                }),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const origin = stepOf("run-1");
        const first = yield* launches.launch(stepTry("thread:try-1", origin));
        const firstWorktree = (yield* preparationSettled(first.threadId)).thread.worktreePath;
        assert.isNotNull(firstWorktree);
        // Git won't remove a locked checkout without being told twice.
        yield* run(["worktree", "lock", firstWorktree!]);
        const second = yield* launches.launch(stepTry("thread:try-2", origin));
        const secondSettled = yield* preparationSettled(second.threadId);
        assert.equal(secondSettled.runs[0]?.status, "failed");
        assert.deepEqual(noticeOf(secondSettled), []);
        assert.equal(yield* run(["-C", firstWorktree!, "branch", "--show-current"]), stepBranch);
        const firstThread = (yield* threads.getThreadProjection(first.threadId)).thread;
        assert.equal(firstThread.worktreePath, firstWorktree);
        assert.equal(firstThread.branch, stepBranch);

        // Still the last try's, it is replaced once it can go.
        yield* run(["worktree", "unlock", firstWorktree!]);
        const third = yield* launches.launch(stepTry("thread:try-3", origin));
        const thirdSettled = yield* preparationSettled(third.threadId);
        assert.deepEqual(failureOf(thirdSettled), []);
        assert.equal(thirdSettled.runs[0]?.status, "starting");
        assert.deepEqual(noticeOf(thirdSettled), [
          `The last try of this step left branch ${stepBranch} with nothing the new start lacks, so it was replaced. This try starts from the base.`,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a checkout its last try won't let go of stays where it is, on the kept branch", () =>
  withGitRepo("launch-step-held-", ({ repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          input.threadId === "thread:try-1"
            ? Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: input.threadId,
                  worktreePath: input.worktreePath,
                  operation: "openTerminal",
                  cause: "the first try fails",
                }),
              )
            : Effect.succeed({ status: "no-script" as const }),
        refuse: (command) =>
          command.type === "thread.metadata.update" &&
          command.threadId === "thread:try-1" &&
          command.worktreePath === null,
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const origin = stepOf("run-1");
        const first = yield* launches.launch(stepTry("thread:try-1", origin));
        const firstWorktree = (yield* preparationSettled(first.threadId)).thread.worktreePath;
        assert.isNotNull(firstWorktree);
        const second = yield* launches.launch(stepTry("thread:try-2", origin));
        const secondSettled = yield* preparationSettled(second.threadId);
        assert.deepEqual(failureOf(secondSettled), []);
        assert.equal(secondSettled.runs[0]?.status, "starting");
        assert.equal(secondSettled.thread.branch, stepBranch);
        assert.notEqual(secondSettled.thread.worktreePath, firstWorktree);
        // The first try's checkout is where it was, on the kept branch, and its thread follows.
        const kept = `${stepBranch}-kept`;
        assert.equal(yield* run(["-C", firstWorktree!, "branch", "--show-current"]), kept);
        const firstThread = (yield* threads.getThreadProjection(first.threadId)).thread;
        assert.equal(firstThread.worktreePath, firstWorktree);
        assert.equal(firstThread.branch, kept);
        assert.deepEqual(noticeOf(secondSettled), [
          `The last try of this step left the checkout ${firstWorktree}, which its try still holds on branch ${stepBranch}. They are kept on branch ${kept}. This try starts from the base.`,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a file written to the last try's checkout as the step clears it stops the step", () =>
  withGitRepo("launch-step-late-write-", ({ repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          input.threadId === "thread:try-1"
            ? Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: input.threadId,
                  worktreePath: input.worktreePath,
                  operation: "openTerminal",
                  cause: "the first try fails",
                }),
              )
            : Effect.succeed({ status: "no-script" as const }),
        // Something writes to the checkout just as its try lets go of it.
        refuse: (command) => {
          if (
            command.type === "thread.metadata.update" &&
            command.threadId === "thread:try-1" &&
            command.worktreePath === null &&
            typeof command.expectedWorktreePath === "string"
          ) {
            NodeFS.writeFileSync(`${command.expectedWorktreePath}/late.txt`, "late\n");
          }
          return false;
        },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const origin = stepOf("run-1");
        const first = yield* launches.launch(stepTry("thread:try-1", origin));
        const firstWorktree = (yield* preparationSettled(first.threadId)).thread.worktreePath;
        assert.isNotNull(firstWorktree);
        const second = yield* launches.launch(stepTry("thread:try-2", origin));
        const secondSettled = yield* preparationSettled(second.threadId);
        assert.equal(secondSettled.runs[0]?.status, "failed");
        assert.deepEqual(failureOf(secondSettled), [
          `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and changes or untracked files were written to ${firstWorktree} while the step cleared it. The step did not start.`,
        ]);
        // The checkout, what was written and the branch are as they were, and the try has it back.
        assert.equal(yield* run(["-C", firstWorktree!, "branch", "--show-current"]), stepBranch);
        assert.equal(yield* run(["-C", firstWorktree!, "status", "--porcelain"]), "?? late.txt");
        const firstThread = (yield* threads.getThreadProjection(first.threadId)).thread;
        assert.equal(firstThread.worktreePath, firstWorktree);
        assert.equal(firstThread.branch, stepBranch);

        // The next try finds what was written and keeps it.
        const third = yield* launches.launch(stepTry("thread:try-3", origin));
        const thirdSettled = yield* preparationSettled(third.threadId);
        assert.deepEqual(failureOf(thirdSettled), []);
        assert.equal(thirdSettled.thread.branch, stepBranch);
        assert.equal(
          yield* run(["-C", firstWorktree!, "branch", "--show-current"]),
          `${stepBranch}-kept`,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("a step stops on a branch the run didn't make, and other threads keep today's error", () =>
  withGitRepo("launch-step-stranger-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd: repo, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: (input) =>
          input.threadId === "thread:other-run" || input.threadId === "thread:replaced-1"
            ? Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: input.threadId,
                  worktreePath: input.worktreePath,
                  operation: "openTerminal",
                  cause: "that try fails",
                }),
              )
            : Effect.succeed({ status: "no-script" as const }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const failureAt = (input: ThreadLaunch.ThreadLaunchInput) =>
          launches.launch(input).pipe(
            Effect.flatMap((launched) => preparationSettled(launched.threadId)),
            Effect.map((settled) => {
              assert.equal(settled.runs[0]?.status, "failed");
              return failureOf(settled);
            }),
          );

        yield* run(["branch", stepBranch]);
        const madeBy = yield* run(["rev-parse", stepBranch]);
        // The first try's thread names the branch it asked for, but made none: the next try,
        // as the step's retry after a failed turn starts it, still leaves the branch alone.
        for (const thread of ["thread:stranger-1", "thread:stranger-2"]) {
          assert.deepEqual(yield* failureAt(stepTry(thread, stepOf("run-1"))), [
            `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and no earlier try of step "build" has a checkout on it, so whose it is can't be told. The step did not start: rename or delete the branch to run it again.`,
          ]);
        }
        assert.equal(yield* run(["rev-parse", stepBranch]), madeBy);

        // Made again by someone once the first try's checkout and branch were gone, it is theirs.
        yield* run(["branch", "-D", stepBranch]);
        const replaced = yield* launches.launch(stepTry("thread:replaced-1", stepOf("run-1")));
        const replacedWorktree = (yield* preparationSettled(replaced.threadId)).thread.worktreePath;
        assert.isNotNull(replacedWorktree);
        yield* run(["worktree", "remove", "--force", replacedWorktree!]);
        yield* run(["branch", "-D", stepBranch]);
        yield* run(["branch", stepBranch]);
        const remade = yield* run(["rev-parse", stepBranch]);
        assert.deepEqual(yield* failureAt(stepTry("thread:replaced-2", stepOf("run-1"))), [
          `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and no earlier try of step "build" has a checkout on it, so whose it is can't be told. The step did not start: rename or delete the branch to run it again.`,
        ]);
        assert.equal(yield* run(["rev-parse", stepBranch]), remade);

        // A checkout on it that no earlier try has as its own is not the step's either.
        const byHand = `${tmp}/by-hand`;
        yield* run(["worktree", "add", "--quiet", byHand, stepBranch]);
        assert.deepEqual(yield* failureAt(stepTry("thread:replaced-3", stepOf("run-1"))), [
          `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and it is checked out at ${byHand}, which no earlier try of step "build" has as its checkout, so whose it is can't be told. The step did not start: remove that checkout and rename or delete the branch to run it again.`,
        ]);
        assert.equal(yield* run(["-C", byHand, "branch", "--show-current"]), stepBranch);
        yield* run(["worktree", "remove", "--force", byHand]);

        // Another run's leftover is that run's.
        yield* run(["branch", "-D", stepBranch]);
        const other = yield* launches.launch(stepTry("thread:other-run", stepOf("run-0")));
        const otherWorktree = (yield* preparationSettled(other.threadId)).thread.worktreePath;
        assert.isNotNull(otherWorktree);
        assert.deepEqual(yield* failureAt(stepTry("thread:this-run", stepOf("run-1"))), [
          `Workspace preparation failed during provision worktree: Branch "${stepBranch}" already exists, and thread thread:other-run uses it, which is not an earlier try of step "build". The step did not start.`,
        ]);
        assert.equal(yield* run(["-C", otherWorktree!, "branch", "--show-current"]), stepBranch);

        // A thread that is no step's still gets the branch's own error.
        const [plain] = yield* failureAt(stepTry("thread:plain", undefined));
        assert.include(plain, "provision worktree");
        assert.notInclude(plain, "earlier try");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);
