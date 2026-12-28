import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  threadIssueKeysEqual,
  type IssueDetail,
  type IssueRef,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { IssueWriterRef } from "@t3tools/source-control-core/server/IssueTrackerHost";

import { BindingsAsOf } from "../../../persistence/IssueTrackerBindings.ts";
import { runTrackersSince } from "../../../workflows/runTrackers.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { endedNote } from "../../../sourceControl/mergedListPage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  IssueLinkFailedError,
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssuesToolkit,
  IssueTargetIncompleteError,
  type IssueTargetInput,
  IssueThreadNotFoundError,
  IssueThreadRequiredError,
  type ListThreadIssuesResult,
} from "./tools.ts";

/** A resolved reference, with the host the link stores and whether it may be written. */
interface ResolvedTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
  /** Present when resolving the URL already read the issue. */
  readonly issue?: IssueDetail;
}

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
function listThreadIssues(
  thread: Pick<OrchestrationV2ThreadShell, "issues">,
): ListThreadIssuesResult {
  return {
    issues: (thread.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const sql = yield* SqlClient.SqlClient;

  /** The caller's own thread, read when a tool defaults to it. */
  const callerThread = Effect.fn("IssuesToolkit.callerThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    return scope.thread === undefined
      ? undefined
      : yield* engine.getThreadShell(scope.thread.threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((shell) => shell ?? undefined),
        );
  });

  const requireThread = Effect.fn("IssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new IssueThreadRequiredError();
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new IssueLinkFailedError({ cause })),
    );
    if (Option.isNone(thread) || thread.value.deletedAt !== null) {
      return yield* new IssueThreadNotFoundError({ threadId });
    }
    return thread.value;
  });

  /**
   * A project's dispatcher reads only its own project's tickets, however it names another's: by
   * key or scope, only its project's own trackers; by URL, only one in its project's own scope,
   * never another repository or team its project's account merely can read (`ownScope` false).
   */
  const heldToOwnProject = Effect.fn("IssuesToolkit.heldToOwnProject")(function* (
    projectId: ProjectId,
    ownScope = true,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    if (scope.thread?.workflowRole !== "dispatcher") return;
    if (!ownScope || (yield* callerThread())?.projectId !== projectId) {
      return yield* new IssueProjectNotFoundError({ projectId });
    }
  });

  /**
   * A dispatcher's link must name one of its project's own bindings too: a standalone tracker's
   * link resolves writable for any team or workspace its account reaches, bound to the project or not.
   */
  const boundToOwnProject = Effect.fn("IssuesToolkit.boundToOwnProject")(function* (resolved: {
    readonly projectId: ProjectId;
    readonly tracker: string;
    readonly host: string;
    readonly scope: string;
  }) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    if (scope.thread?.workflowRole !== "dispatcher") return;
    const bound = yield* issues
      .projectScope(resolved.projectId, { scope: resolved.scope })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      bound === null ||
      bound.tracker !== resolved.tracker ||
      bound.host.toLowerCase() !== resolved.host.toLowerCase() ||
      bound.scope.toLowerCase() !== resolved.scope.toLowerCase()
    ) {
      return yield* new IssueProjectNotFoundError({ projectId: resolved.projectId });
    }
  });

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const requireProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* (
    requested: ProjectId | undefined,
    select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
  ) {
    // A named project skips the caller's thread, so the capability is checked here too.
    yield* McpInvocationContext.requireMcpCapability("issues");
    const projectId = requested ?? (yield* callerThread())?.projectId;
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    yield* heldToOwnProject(projectId);
    return yield* issues.projectScope(projectId, select).pipe(
      Effect.catchTags({
        IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
      }),
    );
  });

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * binding, or the caller's thread's project.
   */
  const resolveTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* (
    input: IssueTargetInput,
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    if (input.url !== undefined) {
      const preferred = input.projectId ?? (yield* callerThread())?.projectId;
      const resolved = yield* issues.resolveUrl(input.url, preferred);
      // `writable` is a link in the resolving project's own scope, not one it only lends to.
      yield* heldToOwnProject(resolved.projectId, resolved.writable);
      yield* boundToOwnProject(resolved);
      return { ...resolved, url: input.url } satisfies ResolvedTarget;
    }
    if (input.key === undefined) return yield* new IssueTargetIncompleteError();
    // Every tracker's keys are numbers, shown as #7, or case-insensitive like ENG-7; links store them
    // canonical.
    const key = input.key
      .trim()
      .replace(/^#(?=\d+$)/, "")
      .toUpperCase();
    const scope = yield* requireProjectScope(input.projectId, { key });
    return {
      ...(yield* issues.followed({ ...scope, key })),
      url: null,
      writable: true,
    } satisfies ResolvedTarget;
  });

  /** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
  const identityOf = (target: ResolvedTarget) => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
    ...(target.url === null ? {} : { url: target.url }),
  });

  const refOf = (target: ResolvedTarget): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  /** An issue write from a tool is the agent's, named by its thread or its client. */
  const writerOfCaller = Effect.fn("IssuesToolkit.writerOfCaller")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    if (scope.thread !== undefined) {
      const shell = yield* callerThread();
      return {
        kind: "agent" as const,
        name: shell === undefined ? "An agent" : `An agent in "${shell.title}"`,
        ref: scope.thread.threadId,
      };
    }
    return {
      kind: "agent" as const,
      name: scope.client?.label ?? "An agent",
      ref: scope.client?.sessionId ?? null,
    };
  });
  const asAgent = <A, E, R>(write: Effect.Effect<A, E, R>) =>
    Effect.provideServiceEffect(write, IssueWriterRef, writerOfCaller());

  const readIssue = (target: ResolvedTarget) =>
    target.issue === undefined
      ? issues.detail({ ...refOf(target), brief: true })
      : Effect.succeed(target.issue);

  /** A link needs the issue's URL, which a key-only reference does not carry; one read fills it. */
  const linkFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new IssueLinkFailedError({ cause }));

  /** The thread's links to the issue, also one from before it came over from another tracker. */
  const linksTo = (thread: Pick<OrchestrationV2ThreadShell, "issues">, target: ResolvedTarget) =>
    Effect.filter(thread.issues ?? [], (link) =>
      threadIssueKeysEqual(link, target)
        ? Effect.succeed(true)
        : issues.followed(link).pipe(
            Effect.map((now) => threadIssueKeysEqual(now, target)),
            Effect.orElseSucceed(() => false),
          ),
    );
  const unlinkAll = (threadId: ThreadId, links: ReadonlyArray<ThreadIssueLink>) =>
    Effect.forEach(links, (key) => threadIssues.unlink({ threadId, key })).pipe(
      Effect.catchCause(linkFailure),
    );

  /** An agent of a workflow run finishes with the trackers the run began with, as its steps do. */
  const asItsRun =
    <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
    (params: P) =>
      Effect.flatMap(callerThread(), (thread) =>
        thread?.workflowRun === undefined
          ? handle(params)
          : Effect.provideService(
              handle(params),
              BindingsAsOf,
              runTrackersSince(sql, thread.workflowRun.runId),
            ),
      );
  const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
    McpToolAccess.reads(asItsRun(handle));
  const writes = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
    McpToolAccess.writesWithCapability(asItsRun(handle));

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], asItsRun(handle));

  return {
    list_issues: reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* requireProjectScope(input.projectId);
        const result = yield* issues.list({
          projectId,
          state: input.state ?? "open",
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          cutToLimit: true,
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: [
            ...result.errors.map((error) => ({
              projectId: error.projectId,
              message: error.message,
            })),
            ...(result.ended ?? []).map(({ projectId, host, scope }) => ({
              projectId,
              message: endedNote({
                name: scope,
                rows: "issues",
                cursorField: Object.keys(result.nextCursors).length === 0 ? null : "nextCursors",
                searches:
                  result.trackers.find((tracker) => tracker.host === host)?.capabilities?.search ===
                  true,
                query: input.query,
                state: input.state,
                limit: input.limit,
              }),
            })),
          ],
        };
      }),
    ),
    read_issue: reads((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const detail = yield* readIssue(target);
        return {
          ...identityOf(target),
          url: target.url ?? detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
          state: detail.state,
          writable: detail.writable,
          capabilities: detail.capabilities,
          states: detail.states,
          author: detail.author?.login ?? null,
          assignees: detail.assignees.map((actor) => actor.login),
          labels: detail.labels.map((label) => label.name),
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt,
          body: detail.body,
          comments: detail.comments.map((comment) => ({
            id: comment.id,
            author: comment.author?.login ?? null,
            body: comment.body,
            createdAt: comment.createdAt,
            ...(comment.internal === true ? { internal: true } : {}),
          })),
          commentsTruncated: detail.commentsCursor !== null || detail.commentsUnavailable === true,
          linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
            url: pullRequest.url,
            title: pullRequest.title,
            state: pullRequest.state,
            closesIssue: pullRequest.closesIssue,
          })),
        };
      }),
    ),
    create_issue: writes((input) =>
      Effect.gen(function* () {
        const scope = yield* requireProjectScope(input.projectId, { scope: input.scope });
        const created = yield* asAgent(
          issues.create({
            ...scope,
            title: input.title,
            body: input.body ?? "",
            labels: input.labels ?? [],
            assignees: input.assignees ?? [],
          }),
        );
        return {
          ...scope,
          key: created.key,
          url: created.url,
          displayKey: created.displayKey,
        };
      }),
    ),
    comment_on_issue: writes((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        yield* asAgent(
          issues.comment({ ...refOf(target), body: input.body, audience: input.audience }),
        );
        return identityOf(target);
      }),
    ),
    update_issue: writes((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        yield* asAgent(
          issues.update({
            ...refOf(target),
            title: input.title,
            body: input.body,
            labels: input.labels,
          }),
        );
        return identityOf(target);
      }),
    ),
    set_issue_state: writes((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        yield* asAgent(issues.setState({ ...refOf(target), state: input.state }));
        return identityOf(target);
      }),
    ),
    link_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const projectId = input.projectId ?? thread.projectId;
        const target: ResolvedTarget = yield* resolveTarget({ ...input, projectId });
        // A project that only lent its tracker to read the issue does not own the link: the
        // asked-for project's issues would never show it.
        if (!target.writable && target.projectId !== projectId) {
          return yield* new IssueOperationError({
            operation: "link",
            detail: `Project ${projectId} has no ${target.host} issue tracker for ${target.scope}.`,
          });
        }
        // The linked row already has its name, and linking again changes nothing.
        const links = yield* linksTo(thread, target);
        const linked = links.find((link) => threadIssueKeysEqual(link, target));
        if (linked !== undefined) {
          return { ...identityOf(target), url: target.url ?? linked.url, alreadyLinked: true };
        }
        // Reading the issue proves it exists and names it for the thread's row.
        const issue = target.issue ?? (yield* issues.linkMetadata(refOf(target)));
        const url = target.url ?? issue.url;
        const { alreadyLinked } = yield* threadIssues
          .link({
            threadId: thread.id,
            ref: refOf(target),
            url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "agent",
          })
          .pipe(Effect.catchCause(linkFailure));
        // It takes the place of the ones to where the issue was before.
        yield* unlinkAll(thread.id, links);
        return { ...identityOf(target), url, alreadyLinked };
      }),
    ),
    unlink_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const target = yield* resolveTarget({
          ...input,
          projectId: input.projectId ?? thread.projectId,
        });
        const links = yield* linksTo(thread, target);
        const [existing] = links;
        if (existing === undefined) return { ...identityOf(target), wasLinked: false };
        const unlinked = yield* unlinkAll(thread.id, links);
        return {
          ...identityOf(target),
          url: existing.url,
          wasLinked: unlinked.some(({ wasLinked }) => wasLinked),
        };
      }),
    ),
    list_thread_issues: reads((input) =>
      requireThread(input.threadId).pipe(Effect.map(listThreadIssues)),
    ),
  } satisfies McpToolAccess.Handlers<typeof IssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssuesToolkit, make);
