import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";
import {
  IssueOperationError,
  IssueTrackerConnectionError,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkflowProjects from "./WorkflowProjects.ts";

interface Fake {
  readonly id: string;
  readonly driver: string;
  readonly withoutTools: boolean;
  readonly provider?: Partial<ServerProvider>;
  /** Each try's answer; undefined fails the try. */
  readonly answers?: ReadonlyArray<string | undefined>;
}
interface Call {
  readonly selection: ModelSelection;
  readonly cwd: string;
  readonly timeout: string | undefined;
}

const fakeInstance = (fake: Fake, calls: Array<Call>): ProviderInstance => {
  const answers = [...(fake.answers ?? ['{"pick":"one"}'])];
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.suspend(() => {
      calls.push({
        selection: request.modelSelection,
        cwd: request.cwd,
        timeout: request.responseTimeout,
      });
      const answer = answers.shift();
      return answer === undefined
        ? Effect.fail(
            new TextGenerationError({ operation: request.operation, detail: "It fell over." }),
          )
        : TextGenerationOperations.decodeJsonReply(request, "Test", answer);
    });
  const driver = ProviderDriverKind.make(fake.driver);
  const instanceId = ProviderInstanceId.make(fake.id);
  const snapshot: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: "1970-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...fake.provider,
  };
  return {
    instanceId,
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    textGeneration: TextGenerationOperations.fromRunner("Test", runner, {
      withoutTools: fake.withoutTools,
    }),
  } as unknown as ProviderInstance;
};

/** A git repository of its own, as a project's folder is. */
const makeRepository = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(yield* files.makeTempDirectoryScoped({ prefix: "t3-projects-" }), "app");
  yield* files.makeDirectory(root);
  const vcs = yield* VcsProcess.VcsProcess;
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/Owner/Example.git"],
  ]) {
    yield* vcs.run({ operation: "test", command: "git", args, cwd: root });
  }
  return root;
}).pipe(Effect.orDie);

const layerPlatform = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const serve = <A, E>(
  options: {
    readonly fakes?: ReadonlyArray<Fake>;
    readonly calls?: Array<Call>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  },
  use: (
    projects: WorkflowProjects.WorkflowProjects["Service"],
    root: string,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const root = yield* makeRepository;
    const instances = (options.fakes ?? []).map((fake) => fakeInstance(fake, options.calls ?? []));
    // The two calls the service makes; a real project and tracker need the whole orchestrator.
    const projects = {
      getById: (id) =>
        Effect.succeed(
          id === "project-1"
            ? Option.some({ title: "Example", workspaceRoot: `${root}/` })
            : Option.none(),
        ),
    } as Partial<ProjectService.ProjectService["Service"]>;
    const issues: Partial<IssueService.IssueService["Service"]> = {
      projectScope: () =>
        Effect.fail(new IssueOperationError({ operation: "test", detail: "It has no tracker." })),
    };
    const layerProjects = Layer.succeed(
      ProjectService.ProjectService,
      projects as ProjectService.ProjectService["Service"],
    );
    const layerIssues = Layer.succeed(
      IssueService.IssueService,
      issues as IssueService.IssueService["Service"],
    );
    const connections: Partial<IssueTrackerConnections.IssueTrackerConnections["Service"]> = {
      list: Effect.fail(
        new IssueTrackerConnectionError({
          tracker: IssueTrackerKind.make("v3studio"),
          reason: "failed",
          detail: "It can't be read.",
        }),
      ),
    };
    const layerConnections = Layer.succeed(
      IssueTrackerConnections.IssueTrackerConnections,
      connections as IssueTrackerConnections.IssueTrackerConnections["Service"],
    );
    const layerInstances = Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...empty,
          listInstances: Effect.succeed(instances),
        }),
      ),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
    return yield* Effect.flatMap(WorkflowProjects.WorkflowProjects, (projects) =>
      use(projects, root),
    ).pipe(
      Effect.provide(
        WorkflowProjects.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerInstances,
              layerProjects,
              layerIssues,
              layerConnections,
              SqlitePersistence.layerMemory,
              VcsDriverRegistry.layer,
              ProviderInstallationGate.layer,
              ServerSettings.layerTest(options.settings ?? {}),
            ),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-projects-test-" })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerPlatform));

const Pick = Schema.Struct({ pick: Schema.String });
const claude: Fake = { id: "claude", driver: "claudeAgent", withoutTools: true };
const codex: Fake = { id: "codex", driver: "codex", withoutTools: false };

it.effect("asks the first model named that is ready and can run without tools", () => {
  const calls: Array<Call> = [];
  return Effect.gen(function* () {
    const answer = yield* serve(
      { fakes: [codex, { ...claude, id: "off", provider: { enabled: false } }, claude], calls },
      (projects) =>
        projects.generate({
          prompt: "Pick",
          returns: Pick,
          models: [
            { instanceId: "codex", model: "gpt-5" },
            { instanceId: "gone", model: "x" },
            { instanceId: "off", model: "claude-opus-5-6" },
            {
              instanceId: "claude",
              model: "claude-opus-5-6",
              options: [{ id: "effort", value: "high" }],
            },
          ],
        }),
    );
    expect(answer).toEqual({ value: { pick: "one" }, model: "claude-opus-5-6" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.selection.options).toEqual([{ id: "effort", value: "high" }]);
    expect(calls[0]?.timeout).toBe(WorkflowProjects.WITHOUT_TOOLS.timeout);
    // An empty folder made for the call, not one of the server's.
    expect(calls[0]?.cwd).toContain("t3-without-tools-");
  });
});

it.effect("uses the server's default model for a new project, on a server without Codex", () => {
  const calls: Array<Call> = [];
  return Effect.gen(function* () {
    yield* serve(
      {
        fakes: [claude],
        calls,
        settings: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-sonnet-5-6",
          },
        },
      },
      (projects) => projects.generate({ prompt: "Pick", returns: Pick }),
    );
    yield* serve({ fakes: [codex, claude], calls }, (projects) =>
      projects.generate({ prompt: "Pick", returns: Pick }),
    );
    expect(calls.map((call) => call.selection.model)).toEqual([
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);
  });
});

it.effect("never runs a prompt on a model that would have tools", () => {
  const calls: Array<Call> = [];
  return Effect.gen(function* () {
    const failed = yield* serve({ fakes: [codex], calls }, (projects) =>
      projects
        .generate({
          prompt: "Pick",
          returns: Pick,
          models: [{ instanceId: "codex", model: "gpt-5" }],
        })
        .pipe(Effect.flip),
    );
    expect(failed.message).toBe("No model that can run without tools is ready on this server.");
    expect(calls).toEqual([]);
  });
});

it.effect("tries twice, then says why, and takes no answer that doesn't fit", () => {
  const calls: Array<Call> = [];
  return Effect.gen(function* () {
    const second = yield* serve(
      { fakes: [{ ...claude, answers: ['{"other":1}', '{"pick":"two"}'] }], calls },
      (projects) => projects.generate({ prompt: "Pick", returns: Pick }),
    );
    expect(second.value).toEqual({ pick: "two" });
    const failed = yield* serve(
      { fakes: [{ ...claude, answers: [undefined, undefined, '{"pick":"three"}'] }], calls },
      (projects) => projects.generate({ prompt: "Pick", returns: Pick }).pipe(Effect.flip),
    );
    expect(failed.message).toBe("It fell over.");
    expect(calls).toHaveLength(4);
    const long = yield* serve({ fakes: [claude], calls }, (projects) =>
      projects
        .generate({
          prompt: "x".repeat(WorkflowProjects.WITHOUT_TOOLS.promptCharacters + 1),
          returns: Pick,
        })
        .pipe(Effect.flip),
    );
    expect(long.message).toContain("longer than");
    expect(calls).toHaveLength(4);
  });
});

it.effect(
  "reads a project's folder, worktrees and repository, and why its tracker gives none",
  () =>
    Effect.gen(function* () {
      const { found, none, root } = yield* serve(
        { settings: { worktreesDirectory: "/trees" } },
        (projects, root) =>
          Effect.all({
            found: projects.read("project-1"),
            none: projects.read("project-2"),
            root: Effect.succeed(root),
          }),
      );
      expect(none).toBeNull();
      expect(found).toMatchObject({
        id: "project-1",
        title: "Example",
        root,
        worktrees: "/trees/app",
        repos: { choices: [{ value: "owner/example", label: "owner/example" }], problem: null },
        labels: { choices: [] },
        states: { choices: [] },
      });
      expect(found?.labels.problem).toContain("could not be read");
    }),
);
