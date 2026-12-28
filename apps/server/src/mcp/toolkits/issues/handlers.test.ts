import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueDetail,
  type IssueTrackerProjectBinding,
  type ThreadIssueLink,
  IssueOperationError,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Tool from "effect/ai/Tool";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";
import { IssueWriterRef } from "@t3tools/source-control-core/server/IssueTrackerHost";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  workflowRole?: "dispatcher",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(workflowRole === undefined ? {} : { workflowRole }),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const defaultIssueOverrides: Partial<IssueService.IssueService["Service"]> = {
  detail: () => Effect.succeed(detail),
  linkMetadata: () => Effect.succeed(detail),
  // Every project here is bound to this one repository only.
  projectScope: (projectId, select) =>
    select?.scope === undefined || select.scope === "t3tools/t3code"
      ? Effect.succeed({
          projectId,
          tracker: GITHUB,
          host: "github.com",
          scope: "t3tools/t3code",
        })
      : Effect.fail(
          new IssueOperationError({
            operation: "scope",
            reason: "not-found",
            detail: "This project does not track it.",
          }),
        ),
  // A repository no project here tracks resolves through this one, read-only; an unbound
  // team of a standalone tracker resolves writable, the way its fallback does.
  resolveUrl: (url) =>
    Effect.succeed({
      projectId: PROJECT_ID,
      tracker: GITHUB,
      host: "github.com",
      scope: url.includes("/elsewhere/")
        ? "elsewhere/shop"
        : url.includes("/unbound/")
          ? "unbound/team"
          : "t3tools/t3code",
      key: url.split("/").at(-1)!,
      writable: !url.includes("/elsewhere/"),
    }),
};

interface HarnessOptions {
  readonly issues?: ReadonlyArray<ThreadIssueLink>;
  readonly trackers?: ReadonlyArray<StandaloneIssueTrackerApi>;
  readonly binding?: IssueTrackerProjectBinding;
  readonly issueOverrides?: Partial<IssueService.IssueService["Service"]> | null;
  readonly workflowRun?: OrchestrationV2ThreadShell["workflowRun"];
}

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (options: HarnessOptions = {}) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-issues-",
    name: "mcp-issues",
    environmentDescriptor: {
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:issues"),
        aggregateKind: "project",
        aggregateId: PROJECT_ID,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: PROJECT_ID,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const shell = {
        ...liveThreadShell(THREAD_ID),
        projectId: PROJECT_ID,
        ...(options.workflowRun === undefined ? {} : { workflowRun: options.workflowRun }),
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:issues"),
          type: "thread.created",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:issues"),
          type: "run.created",
          threadId: THREAD_ID,
          runId: RUN_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: RUN_ID,
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:issues:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* eventSink.write({ events });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const [index, issue] of (options.issues ?? []).entries()) {
        yield* orchestrator.dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make(`seed:issue-link:${index}`),
          threadId: THREAD_ID,
          tracker: issue.tracker,
          host: issue.host,
          scope: issue.scope,
          key: issue.key,
          projectId: issue.projectId,
          url: issue.url,
          displayKey: issue.displayKey,
          title: issue.title,
          source: issue.source,
        });
      }
      if (options.binding !== undefined) {
        const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        yield* bindings.set({
          projectId: PROJECT_ID,
          binding: options.binding,
          updatedAt: project.updatedAt,
        });
      }
    }),
  );

  const layerBindings = IssueTrackerBindings.layer.pipe(Layer.provideMerge(layerBase));
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBindings));
  const layerProjects = Layer.merge(
    layerSupport,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getShell: (id) =>
            Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
          listShells: () => Effect.succeed([project]),
        }),
      ),
    ).pipe(Layer.provide(layerSupport)),
  );
  const layerRealIssueService = IssueService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers(options.trackers ?? []),
      ),
    ),
    Layer.provideMerge(layerProjects),
  );
  const overrides =
    options.issueOverrides === null ? undefined : (options.issueOverrides ?? defaultIssueOverrides);
  const layerIssueService =
    overrides === undefined
      ? layerRealIssueService
      : Layer.merge(
          layerRealIssueService,
          Layer.effect(
            IssueService.IssueService,
            Effect.map(IssueService.IssueService, (real) =>
              IssueService.IssueService.of({ ...real, ...overrides }),
            ),
          ).pipe(Layer.provide(layerRealIssueService)),
        );
  const layerThreadIssues = Layer.effect(
    ThreadIssueService.ThreadIssueService,
    Effect.map(ThreadIssueService.ThreadIssueService, (real) =>
      ThreadIssueService.ThreadIssueService.of({
        ...real,
        link: (input) =>
          Ref.update(links, (recorded) => [...recorded, input]).pipe(
            Effect.andThen(real.link(input)),
          ),
      }),
    ),
  ).pipe(Layer.provide(ThreadIssueService.layer), Layer.provideMerge(layerIssueService));

  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
      Layer.provideMerge(layerThreadIssues),
    ),
  );
  const toolkit = yield* IssuesToolkit.pipe(Effect.provideContext(built));
  const threadIssues = yield* ThreadIssueService.ThreadIssueService.pipe(
    Effect.provideContext(built),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
    workflowRole?: "dispatcher",
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        invocation(capabilities, workflowRole),
      ),
      Effect.provideContext(built),
    );
  return { links, call, threadIssues, services: built };
});

const LINEAR = IssueTrackerKind.make("linear");

const makeLinearTracker = (
  overrides: Partial<StandaloneIssueTrackerApi>,
): StandaloneIssueTrackerApi => ({
  kind: LINEAR,
  capabilities: detail.capabilities,
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: () => null,
  probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
  getViewer: () => Effect.succeed("user"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  getIssue: () => Effect.die("unused"),
  ...overrides,
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = "https://linear.app/acme/issue/ENG-7/seven";
        const readsLeft = yield* Ref.make(1);
        const linear = makeLinearTracker({
          parseIssueUrl: (link) =>
            link.href === url
              ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
              : null,
          getIssue: ({ key }) =>
            Ref.getAndUpdate(readsLeft, (left) => left - 1).pipe(
              Effect.flatMap((left) =>
                left > 0
                  ? Effect.succeed({
                      ...detail,
                      reactions: [],
                      key,
                      url,
                      displayKey: key,
                      body: "Repro steps",
                    })
                  : Effect.fail(
                      new IssueTrackerError({
                        tracker: LINEAR,
                        operation: "getIssue",
                        reason: "rate-limited",
                        detail: "Linear's rate limit was reached.",
                      }),
                    ),
              ),
            ),
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG" },
          issueOverrides: null,
        });
        const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Success",
          success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
        });
      }),
    ),
  );

  it.effect("files an issue in the bound Linear team an agent names", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
        const linear = makeLinearTracker({
          create: ({ scope }) =>
            Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
              Effect.as({
                key: `${scope}-1`,
                url: `https://linear.app/acme/issue/${scope}-1`,
                displayKey: `${scope}-1`,
              }),
            ),
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
          issueOverrides: null,
        });

        expect(
          yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
        ).toMatchObject({ tracker: LINEAR, scope: "OPS", key: "OPS-1" });
        expect(yield* harness.call("create_issue", { title: "Label typo" })).toMatchObject({
          scope: "ENG",
          key: "ENG-1",
        });
        const unbound = yield* harness
          .call("create_issue", { title: "Flaky test", scope: "QA" })
          .pipe(Effect.flip);
        expect(unbound).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
        expect(unbound.message).toContain("Use one of: ENG, OPS.");
        expect(yield* Ref.get(filedIn)).toEqual(["OPS", "ENG"]);
      }),
    ),
  );

  it.effect("files an issue where a run about a ticket began, once its project has moved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filedIn = (kind: IssueTrackerKind) =>
          makeLinearTracker({
            kind,
            create: ({ scope }) =>
              Effect.succeed({ key: `${scope}-1`, url: "https://linear.app/x", displayKey: "x" }),
          });
        const BUILT_IN = IssueTrackerKind.make("v3studio");
        for (const [subject, tracker] of [
          ["issue", LINEAR],
          [null, BUILT_IN],
        ] as const) {
          const harness = yield* makeHarness({
            trackers: [filedIn(LINEAR), filedIn(BUILT_IN)],
            binding: { tracker: LINEAR, scope: "ENG" },
            issueOverrides: null,
            workflowRun: {
              environmentId: ENVIRONMENT_ID,
              runId: "run-7",
              workflow: "fix",
              step: "write",
            },
          });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
                title, status, started_at, updated_at, subject_kind)
              VALUES ('run-7', 'fix', 1, 't', 'k', 'k', 'running', '2026-08-02T00:00:00.000Z',
                '2026-08-02T00:00:00.000Z', ${subject})
            `;
            const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
            yield* bindings.set({
              projectId: PROJECT_ID,
              binding: { tracker: BUILT_IN, scope: "ENG" },
              updatedAt: "2026-08-03T00:00:00.000Z",
            });
          }).pipe(Effect.provideContext(harness.services));
          expect(yield* harness.call("create_issue", { title: "A part left over" })).toMatchObject({
            tracker,
          });
        }
      }),
    ),
  );

  it.effect("holds a project's dispatcher to its own project's tickets", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const elsewhere = { key: "7", projectId: ProjectId.make("project-2") };
      const plain = yield* harness.call("read_issue", elsewhere).pipe(Effect.result);
      expect(plain._tag).toBe("Success");
      const held = yield* harness
        .call("read_issue", elsewhere, ["issues"], "dispatcher")
        .pipe(Effect.flip);
      expect(held).toMatchObject({ _tag: "IssueProjectNotFoundError", projectId: "project-2" });
      const own = yield* harness
        .call(
          "read_issue",
          { url: "https://github.com/t3tools/t3code/issues/7" },
          ["issues"],
          "dispatcher",
        )
        .pipe(Effect.result);
      expect(own._tag).toBe("Success");
      // Another repository its project's account can read is still not its project's.
      const lent = yield* harness
        .call(
          "read_issue",
          { url: "https://github.com/elsewhere/shop/issues/12" },
          ["issues"],
          "dispatcher",
        )
        .pipe(Effect.flip);
      expect(lent).toMatchObject({ _tag: "IssueProjectNotFoundError" });
      // Nor a team its project's tracker account reaches but its project isn't bound to.
      const unbound = yield* harness
        .call(
          "read_issue",
          { url: "https://github.com/unbound/team/issues/3" },
          ["issues"],
          "dispatcher",
        )
        .pipe(Effect.flip);
      expect(unbound).toMatchObject({ _tag: "IssueProjectNotFoundError" });
      const others = yield* harness
        .call("read_issue", { url: "https://github.com/unbound/team/issues/3" })
        .pipe(Effect.result);
      expect(others._tag).toBe("Success");
    }),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_issues", {}, ["pull-requests"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "issues",
        });
        // Naming the project or the issue outright must not skip the check.
        const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
        expect(
          yield* harness
            .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(
          yield* harness
            .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(
          yield* harness
            .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
      }),
    ),
  );

  it.effect("edits an issue's title and labels as the agent on the token's thread", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const harness = yield* makeHarness({
        issueOverrides: {
          resolveUrl: (url) =>
            Effect.succeed({
              projectId: PROJECT_ID,
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
              key: url.split("/").at(-1)!,
              writable: true,
            }),
          update: (input) =>
            Effect.flatMap(IssueWriterRef, (by) =>
              Ref.update(updates, (recorded) => [...recorded, { input, by: by.kind }]),
            ),
        },
      });
      const result = yield* harness.call("update_issue", {
        url: "https://github.com/T3Tools/T3Code/issues/7",
        title: "Seven, sharper",
        labels: ["loop"],
      });
      expect(result).toMatchObject({ key: "7", url: "https://github.com/T3Tools/T3Code/issues/7" });
      expect(yield* Ref.get(updates)).toEqual([
        {
          input: {
            projectId: PROJECT_ID,
            tracker: "github",
            host: "github.com",
            scope: "t3tools/t3code",
            key: "7",
            title: "Seven, sharper",
            body: undefined,
            labels: ["loop"],
          },
          by: "agent",
        },
      ]);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_issue", {
          url: "https://github.com/T3Tools/T3Code/issues/7",
        });
        expect(result).toEqual({
          projectId: PROJECT_ID,
          tracker: "github",
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          url: "https://github.com/T3Tools/T3Code/issues/7",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.links)).toEqual([
          {
            threadId: THREAD_ID,
            ref: {
              projectId: PROJECT_ID,
              tracker: "github",
              host: "github.com",
              scope: "t3tools/t3code",
              key: "7",
            },
            url: "https://github.com/T3Tools/T3Code/issues/7",
            displayKey: detail.displayKey,
            title: detail.title,
            source: "agent",
          },
        ]);
      }),
    ),
  );

  it.effect("reads but refuses to link an issue another project only lends its tracker for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const lent = { ...detail, projectId: ProjectId.make("other"), writable: false };
        const harness = yield* makeHarness({
          issueOverrides: {
            detail: () => Effect.succeed(lent),
            linkMetadata: () => Effect.succeed(lent),
            resolveUrl: (url) =>
              Effect.succeed({
                projectId: ProjectId.make("other"),
                tracker: GITHUB,
                host: "github.com",
                scope: "acme/api",
                key: url.split("/").at(-1)!,
                writable: false,
              }),
          },
        });
        const url = "https://github.com/acme/api/issues/5";
        expect(yield* harness.call("read_issue", { url })).toMatchObject({ key: "5" });
        for (const params of [{ url }, { url, projectId: PROJECT_ID }]) {
          expect(yield* harness.call("link_issue", params).pipe(Effect.flip)).toMatchObject({
            _tag: "IssueOperationError",
            operation: "link",
          });
        }
        expect(yield* Ref.get(harness.links)).toEqual([]);
      }),
    ),
  );

  it.effect("lists linked issues as named when linked and unlinks by display key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          issues: [
            {
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
              key: "7",
              projectId: PROJECT_ID,
              url: detail.url,
              source: "manual",
              linkedAt: "2026-08-10T00:00:00.000Z",
              displayKey: "#7",
              title: "Seven",
            },
          ],
        });
        const result = yield* harness.call("list_thread_issues", {});
        expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
        const unlinked = yield* harness.call("unlink_issue", { key: "#7" });
        expect(unlinked).toMatchObject({ key: "7", wasLinked: true });
      }),
    ),
  );

  it.effect("knows a thread's link from before its ticket came over from another tracker", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const before: ThreadIssueLink = {
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-7",
          projectId: PROJECT_ID,
          url: "https://linear.app/demo/issue/ENG-7",
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "ENG-7",
          title: "Seven",
        };
        const options = {
          issues: [before, { ...before, key: "ENG-8" }],
          issueOverrides: {
            ...defaultIssueOverrides,
            followed: (link: Parameters<IssueService.IssueService["Service"]["followed"]>[0]) =>
              Effect.succeed(
                link.key === "ENG-7"
                  ? {
                      ...link,
                      tracker: GITHUB,
                      host: "github.com",
                      scope: "t3tools/t3code",
                      key: "7",
                    }
                  : link,
              ),
          },
        };
        const linked = (harness: Effect.Success<ReturnType<typeof makeHarness>>) =>
          Effect.map(harness.call("list_thread_issues", {}), ({ issues }) =>
            issues.map(({ tracker, key }) => `${tracker} ${key}`),
          );
        const unlinking = yield* makeHarness(options);
        expect(yield* unlinking.call("unlink_issue", { key: "7" })).toMatchObject({
          url: before.url,
          wasLinked: true,
        });
        expect(yield* linked(unlinking)).toEqual(["linear ENG-8"]);

        // Linked again, it is the ticket here that is linked, once.
        const linking = yield* makeHarness(options);
        expect(yield* linking.call("link_issue", { key: "7" })).toMatchObject({
          alreadyLinked: false,
        });
        expect((yield* linked(linking)).toSorted()).toEqual(["github 7", "linear ENG-8"]);
      }),
    ),
  );

  describe.each([
    ["links a Linear issue by canonical key so linkedThreads and URL calls match", "ENG-7"],
    ["links a Linear issue by lowercase key so linkedThreads and URL calls match", "eng-7"],
  ] as const)("%s", (title, key) => {
    it.effect(title, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const url = "https://linear.app/acme/issue/ENG-7/seven";
          const linear = makeLinearTracker({
            parseIssueUrl: (link) =>
              link.href === url
                ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
                : null,
            getIssue: ({ key: requested }) => {
              const canonical = requested.trim().toUpperCase();
              return canonical === "ENG-7"
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key: canonical,
                    displayKey: canonical,
                    url,
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker: LINEAR,
                      operation: "getIssue",
                      reason: "not-found",
                      detail: "Not found",
                    }),
                  );
            },
          });
          const harness = yield* makeHarness({
            trackers: [linear],
            binding: { tracker: LINEAR, scope: "ENG" },
            issueOverrides: null,
          });

          const linked = yield* harness.call("link_issue", { key });
          expect(linked.alreadyLinked).toBe(false);

          const found = yield* harness.threadIssues.linkedThreads({
            tracker: LINEAR,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-7",
          });
          expect(found.threads.map((thread) => thread.id)).toEqual([THREAD_ID]);

          const relinked = yield* harness.call("link_issue", { url });
          expect(relinked.alreadyLinked).toBe(true);
          expect((yield* harness.call("list_thread_issues", {})).issues).toHaveLength(1);

          const unlinked = yield* harness.call("unlink_issue", { url });
          expect(unlinked.wasLinked).toBe(true);

          expect((yield* harness.call("link_issue", { url })).alreadyLinked).toBe(false);
          expect((yield* harness.call("unlink_issue", { key })).wasLinked).toBe(true);
        }),
      ),
    );
  });
});
