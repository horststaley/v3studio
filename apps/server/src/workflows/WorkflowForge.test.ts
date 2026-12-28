import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerKind, type IssueUpdateInput } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: "1".repeat(40),
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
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
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  issueOverrides?: Partial<IssueService.IssueService["Service"]>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [makeProject(workspaceRoot)],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.succeed(changeRequestDetail),
            runAction: () => Effect.void,
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        prHarness.projectService,
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      const issuesLayer =
        issueOverrides === undefined
          ? issueServiceLayer
          : Layer.effect(
              IssueService.IssueService,
              Effect.map(IssueService.IssueService, (real) =>
                IssueService.IssueService.of({ ...real, ...issueOverrides }),
              ),
            ).pipe(Layer.provide(issueServiceLayer));
      return WorkflowForge.layer.pipe(
        Layer.provide(Layer.mergeAll(issuesLayer, prHarness.layer, projectServiceLayer)),
      );
    }),
  );

const issueReads: Array<{ readonly refresh?: boolean | undefined }> = [];
const issueUpdates: Array<IssueUpdateInput> = [];
const issueAnswers: Partial<IssueService.IssueService["Service"]> = {
  update: (input) => Effect.sync(() => void issueUpdates.push(input)),
  // One scope read, one that couldn't be, and more to read in the first. Labelled `clean`,
  // every scope reads; `untooled`, a tracker has no credentials and says so only there.
  list: (input) =>
    Effect.succeed({
      viewers: {},
      trackers: input.labels?.includes("untooled")
        ? [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              projectCount: 1,
              capabilities: null,
              configured: false,
              detail: "No Linear token",
            },
          ]
        : [],
      entries: [],
      errors:
        input.labels?.includes("clean") || input.labels?.includes("untooled")
          ? []
          : [{ projectId, projectTitle: "App", message: "The token expired" }],
      nextCursors: input.cursors === undefined ? { "me/app": "page-2" } : {},
    }),
  // The project is bound to one GitHub repository.
  projectScope: (id) =>
    Effect.succeed({
      projectId: id,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
    }),
  detail: (input) =>
    Effect.sync(() => {
      issueReads.push(input);
      return {
        title: "Minutes wrap",
        url: "https://github.com/me/app/issues/3",
        state: { category: "open", name: "Open" },
      } as never;
    }),
};
const forge = makeForge("/home/me/app", issueAnswers).pipe(Layer.provide(NodeServices.layer));

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    yield* Effect.gen(function* () {
      const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
      const noted: Array<ReferenceInput> = [];
      const inStep = Context.make(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      });
      const issue = {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      };
      yield* Effect.provideContext(
        Effect.all([
          // By its address, then as a listing names it: the same pull request either way.
          pullRequests.act(
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
            "merge",
          ),
          pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
          issues.comment(issue, "Looking at it."),
        ]),
        inStep,
      );
      // Outside a step nothing is kept.
      yield* issues.comment(issue, "Again.");
      assert.deepStrictEqual(
        noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
        [
          { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
          {
            kind: "pullRequest",
            key: '["github.com","me/app",7]',
            title: "Minutes wrap at the hour",
            state: "merged",
          },
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const issueListResult = {
  entries: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
      displayKey: "#3",
      title: "Issue 3",
      url: "https://github.com/me/app/issues/3",
      author: null,
      state: { category: "open" as const, name: "open" },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    },
  ],
  errors: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      message: "Linear unavailable",
    },
  ],
  trackers: [],
  viewers: {},
  nextCursors: {},
};

it.effect("an issue listing missing a tracker scope says it is incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let current = issueListResult;
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const partial = yield* issues.listPage({ project: workspaceRoot });
      assert.isTrue(partial.incomplete);
      assert.lengthOf(partial.entries, 1);
      assert.lengthOf(yield* issues.list({ project: workspaceRoot }), 1);

      current = { ...issueListResult, errors: [] };
      assert.isFalse((yield* issues.listPage({ project: workspaceRoot })).incomplete);
    }).pipe(Effect.provide(makeForge(workspaceRoot, { list: () => Effect.succeed(current) })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step reads an issue from the tracker, never from a recent shared read", () =>
  Effect.gen(function* () {
    const { issues } = yield* WorkflowForge.WorkflowForge;
    issueReads.length = 0;
    yield* issues.read({
      projectId,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
    });
    assert.deepStrictEqual(
      issueReads.map((input) => input.refresh),
      [true],
    );
  }).pipe(Effect.provide(forge)),
);

it.effect("a step rewrites only the issue fields it names", () =>
  Effect.gen(function* () {
    const { issues } = yield* WorkflowForge.WorkflowForge;
    issueUpdates.length = 0;
    const issue = {
      projectId,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
    };
    yield* issues.update(issue, { title: "Minutes wrap past the hour", labels: ["loop"] });
    assert.deepStrictEqual(issueUpdates, [
      { ...issue, title: "Minutes wrap past the hour", labels: ["loop"] },
    ]);
  }).pipe(Effect.provide(forge)),
);

it.effect(
  "a step tells an issue of its project's own binding from one its account only reaches",
  () =>
    Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const issue = (tracker: string, scope: string) => ({
        projectId,
        tracker: IssueTrackerKind.make(tracker),
        host: tracker === "github" ? "github.com" : "linear.app",
        scope,
        key: "3",
      });
      assert.isTrue(yield* issues.bound(issue("github", "Me/App")));
      assert.isFalse(yield* issues.bound(issue("github", "me/other")));
      assert.isFalse(yield* issues.bound(issue("linear", "me/app")));
    }).pipe(Effect.provide(forge)),
);

it.effect("a step reads a listing a page at a time, and knows when a scope was left out", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const project = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const first = yield* issues.listPage({ project, labels: ["loop"] });
      assert.deepStrictEqual(first, {
        entries: [],
        cursors: { "me/app": "page-2" },
        complete: false,
        incomplete: true,
      });
      const next = yield* issues.listPage({ project, cursors: first.cursors });
      assert.isUndefined(next.cursors);
      const read = (label: string) => issues.listPage({ project, labels: [label] });
      assert.isTrue((yield* read("clean")).complete);
      // A tracker without its tool or credentials read none of its scopes, which is no failed read:
      // a trigger over the listing goes on.
      const untooled = yield* read("untooled");
      assert.isFalse(untooled.complete);
      assert.isFalse(untooled.incomplete);
    }).pipe(Effect.provide(makeForge(project, issueAnswers)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a step's link to a V3 Studio ticket reaches only the project the step names", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-forge-" });
    const reads: Array<string> = [];
    const owners = new Map([
      ["GEN-1", projectId],
      ["GEN-2", ProjectId.make("project-2")],
    ]);
    const context = yield* Layer.build(
      makeForge(workspaceRoot, {
        resolveUrl: (url) => {
          const key = url.slice(url.lastIndexOf("/") + 1);
          return Effect.succeed({
            projectId: owners.get(key)!,
            tracker: IssueTrackerKind.make("v3studio"),
            host: "v3studio",
            scope: "GEN",
            key,
            writable: true,
          });
        },
        comment: ({ key }) => Effect.sync(() => void reads.push(key)),
      }),
    );
    const forge = Context.get(context, WorkflowForge.WorkflowForge);
    const at = (key: string) => ({ project: projectId, url: `v3studio://tickets/${key}` });
    yield* forge.issues.comment(at("GEN-1"), "Mine.");
    const refused = yield* Effect.flip(forge.issues.comment(at("GEN-2"), "Not mine."));
    assert.include(refused.message, "among the project's tickets");
    assert.deepStrictEqual(reads, ["GEN-1"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
