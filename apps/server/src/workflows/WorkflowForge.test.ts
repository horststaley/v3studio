import { assert, it } from "@effect/vitest";
import { IssueTrackerKind, type IssueUpdateInput, ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const issueReads: Array<{ readonly refresh?: boolean | undefined }> = [];
const issueUpdates: Array<IssueUpdateInput> = [];
const forge = WorkflowForge.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(IssueService.IssueService)({
        comment: () => Effect.void,
        update: (input) => Effect.sync(() => void issueUpdates.push(input)),
        // One scope read, one that couldn't be, and more to read in the first. Labelled `clean`,
        // every scope reads; `untooled`, a tracker has no credentials and says so only there.
        list: (input) =>
          Effect.succeed({
            viewers: {},
            trackers: input.labels?.includes("untooled")
              ? [
                  {
                    tracker: "linear",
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
          } as never),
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
      }),
      Layer.mock(PullRequestService.PullRequestService)({
        runAction: () => Effect.void as never,
        detail: () =>
          Effect.succeed({
            projectId,
            repository: "Me/App",
            number: 7,
            title: "Minutes wrap at the hour",
            url: "https://github.com/Me/App/pull/7",
            state: "merged",
          } as never),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getByWorkspaceRoot: () => Effect.succeedSome({ id: projectId } as never),
      }),
    ),
  ),
);

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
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
          { project: "/home/me/app", url: "https://github.com/Me/App/pull/7" },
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
        { kind: "issue", key: '["github","github.com","me/app","3"]', title: "", state: undefined },
      ],
    );
    assert.deepStrictEqual(noted[1]!.address, {
      projectId,
      host: "github.com",
      repository: "me/app",
      number: 7,
    });
  }).pipe(Effect.provide(forge)),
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
    const { issues } = yield* WorkflowForge.WorkflowForge;
    const first = yield* issues.listPage({ project: "/home/me/app", labels: ["loop"] });
    assert.deepStrictEqual(first, {
      entries: [],
      cursors: { "me/app": "page-2" },
      complete: false,
    });
    const next = yield* issues.listPage({ project: "/home/me/app", cursors: first.cursors });
    assert.isUndefined(next.cursors);
    const read = (label: string) => issues.listPage({ project: "/home/me/app", labels: [label] });
    assert.isTrue((yield* read("clean")).complete);
    // A tracker without its tool or credentials read none of its scopes.
    assert.isFalse((yield* read("untooled")).complete);
  }).pipe(Effect.provide(forge)),
);
