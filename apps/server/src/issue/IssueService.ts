// A project bound to a standalone tracker (Linear) in settings lists it beside its git host's.
// References outside the project's own repositories (upstream and fork) may be read on the host,
// but every write must pass through requireWritable.
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  issueTrackerBindingScopes,
  NO_PROJECT_ID,
  type IssueCapabilities,
  type IssueState,
  type IssueTrackerAccountId,
  type IssueCandidates,
  type IssueCandidatesInput,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  type IssueDetailInput,
  type IssueError,
  type IssueListEntry,
  type IssueListInput,
  type IssueListProjectError,
  type IssueListResult,
  type IssueReactionInput,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type IssueSummariesInput,
  type IssueSummary,
  type IssueTemplateList,
  type IssueTrackerSummary,
  type IssueTrackerProjectBinding,
  type IssueUpdateInput,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  IssueTrackerError,
  isStandaloneIssueTracker,
  type IssueInvolvementFilter,
  type IssueProjectFilter,
  type IssueTrackerApi,
  type ProjectIssuesApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssueLink,
} from "@t3tools/source-control-core/server/IssueTracker";
import { asIssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import { parseUrl } from "@t3tools/shared/url";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import {
  type ListSlice,
  mergeListSlices,
  parseResumePoint,
} from "../sourceControl/mergedListPage.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;

/**
 * Whether a call reaches V3 Studio's own tickets of every project. Set only for the owner's apps:
 * without it, a call reaches the tickets of the project it names and no others.
 */
export const EveryProjectsTickets = Context.Reference<boolean>(
  "t3/issue/IssueService/EveryProjectsTickets",
  { defaultValue: () => false },
);

/** What stands in for a ticket's project when it has none, or its project was deleted. */
const NO_PROJECT: OrchestrationProjectShell = {
  id: NO_PROJECT_ID,
  title: "No project",
  // Never opened: only V3 Studio's own tracker serves these tickets, and it reads no checkout.
  workspaceRoot: "/",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "1970-01-01T00:00:00.000Z",
  updatedAt: "1970-01-01T00:00:00.000Z",
};

/** Set for a tracker that keeps each issue under one project, which V3 Studio's own alone does. */
const projectIssuesOf = (api: IssueTrackerApi): ProjectIssuesApi | undefined =>
  isStandaloneIssueTracker(api) ? api.projectIssues : undefined;

/** Equal by `key` alone, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly key: string;
  readonly lookup: Effect.Effect<TrackerIssueDetail, IssueError>;
  constructor(key: string, lookup: Effect.Effect<TrackerIssueDetail, IssueError>) {
    this.key = key;
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof DetailRead && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/** One issue as one tracker account sees it; the host's credential is the server's own. */
function detailCacheKey(project: ProjectTrackerBinding, key: string, brief: boolean): string {
  return [project.tracker, project.host, project.accountId ?? "", project.scope, key]
    .map((part) => part.toLowerCase())
    .concat(brief ? "brief" : [])
    .join(" ");
}

const interactive =
  <I, A>(call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const traced =
  <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.withSpan(`IssueService.${operation}`));

/** A tracker may fail with no detail; the wire errors carry a non-empty one. */
export function trackerDetail(error: IssueTrackerError): string {
  return error.detail.trim() || "The issue tracker request failed.";
}

/** One project's resolved tracker: which driver, where it is served from, and its container. */
interface ProjectTrackerBinding {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  readonly scope: string;
  /** The standalone tracker account the scope is read with; null for git hosts and first accounts. */
  readonly accountId: IssueTrackerAccountId | null;
}

/** A project the registry has a tracker for, ready to serve reads and writes. */
interface SupportedProject extends ProjectTrackerBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: IssueTrackerApi;
}

/**
 * The git-host path of resolution: the tracker is the host's own, named like the remote's
 * provider kind. A fork reads its upstream and its own repository.
 */
function resolveGitHostBindings(
  project: OrchestrationProjectShell,
): ReadonlyArray<ProjectTrackerBinding> {
  return sourceControlDefinitions.issueBindings(project.repositoryIdentity).map((binding) => ({
    ...binding,
    tracker: IssueTrackerKind.make(binding.tracker),
    accountId: null,
  }));
}

function findStandaloneIssueUrl(trackers: ReadonlyArray<StandaloneIssueTrackerApi>, value: string) {
  const url = parseUrl(value);
  if (url === null) return null;
  for (const api of trackers) {
    const link = api.parseIssueUrl(url);
    if (link !== null) return { api, tracker: api.kind, link };
  }
  return null;
}

/**
 * A tracker that keeps issues by project is read once per project and scope, so projects sharing a
 * prefix page apart.
 */
function listCursorKeyOf(project: SupportedProject): string {
  return projectIssuesOf(project.api) === undefined
    ? listCursorKey(project)
    : `${project.host} ${project.project.id}/${project.scope.toLowerCase()}`;
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. Clients group by the leading host. */
function listCursorKey(project: ProjectTrackerBinding): string {
  const scope = project.scope.toLowerCase();
  return project.accountId === null
    ? `${project.host} ${scope}`
    : `${project.host} ${project.accountId}/${scope}`;
}

function viewerKey(project: ProjectTrackerBinding): string {
  return project.accountId === null ? project.host : `${project.host} ${project.accountId}`;
}

function isTrackerUnusable(error: IssueTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

function toIssueError(operation: string): (error: IssueTrackerError) => IssueError {
  return (error) =>
    isTrackerUnusable(error)
      ? new IssueUnavailableError({
          reason: error.reason === "missing-tool" ? "tool-missing" : "unauthenticated",
          tracker: error.tracker,
          cause: error,
        })
      : new IssueOperationError({
          operation,
          detail: trackerDetail(error),
          ...(error.reason === "not-found" || error.reason === "rate-limited"
            ? { reason: error.reason }
            : {}),
          ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          cause: error,
        });
}

/** A key naming its team or project, like ENG-7; git hosts number their issues. */
const PREFIXED_KEY = /^[a-z][a-z0-9_]*-\d+$/i;

const isNotFound = (error: IssueError) =>
  error._tag === "IssueOperationError" && error.reason === "not-found";

const readOnly = (operation: string) =>
  new IssueOperationError({
    operation,
    reason: "read-only",
    detail:
      "This issue belongs to a repository outside the selected project and cannot be changed from here.",
  });

const projectsUnreadable = (cause: unknown) =>
  new IssueOperationError({
    operation: "listProjects",
    detail: "The project list could not be read.",
    cause,
  });

const unsupported = (operation: string, what: string) =>
  new IssueOperationError({ operation, detail: `This tracker does not support ${what}.` });

export interface OwnTicketsInput {
  /** `NO_PROJECT_ID` for the tickets of no project, or of one since deleted. */
  readonly projectId: ProjectId;
  readonly query?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
}

export class IssueService extends Context.Service<
  IssueService,
  {
    readonly list: (
      input: IssueListInput & {
        /** Holds the merged list to `limit`, which otherwise bounds each scope. */
        readonly cutToLimit?: boolean;
      },
    ) => Effect.Effect<
      IssueListResult & {
        /** Scopes with more rows that `nextCursors` cannot reach. */
        readonly ended?: ReadonlyArray<{
          readonly projectId: ProjectId;
          readonly host: string;
          readonly scope: string;
        }>;
      },
      IssueError
    >;
    readonly summaries: (
      input: IssueSummariesInput,
    ) => Effect.Effect<ReadonlyArray<IssueSummary>, IssueError>;
    /** A `brief` detail may lack reactions, events and permissions, for a faster answer. */
    readonly detail: (
      input: IssueDetailInput & { readonly brief?: boolean },
    ) => Effect.Effect<IssueDetail, IssueError>;
    readonly linkMetadata: (input: IssueRef) => Effect.Effect<TrackerIssueLink, IssueError>;
    /**
     * What a reference names now: its ticket may have come over from another tracker since, or be
     * named by a key it had there.
     */
    readonly followed: (
      ref: IssueRef & { readonly host: string },
    ) => Effect.Effect<IssueRef & { readonly host: string }, IssueError>;
    readonly comments: (
      input: IssueCommentsPageInput,
    ) => Effect.Effect<IssueCommentsPage, IssueError>;
    readonly templates: (input: IssueScopeRef) => Effect.Effect<IssueTemplateList, IssueError>;
    readonly candidates: (
      input: IssueCandidatesInput,
    ) => Effect.Effect<IssueCandidates, IssueError>;
    readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueError>;
    readonly comment: (input: IssueCommentInput) => Effect.Effect<void, IssueError>;
    readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueError>;
    readonly setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>;
    readonly react: (input: IssueReactionInput) => Effect.Effect<void, IssueError>;
    /** A project's trackers and what each covers, the one chosen for the project first. */
    readonly projectTrackers: (projectId: ProjectId) => Effect.Effect<
      {
        readonly title: string;
        readonly trackers: ReadonlyArray<{
          readonly tracker: IssueTrackerKind;
          readonly host: string;
          readonly capabilities: IssueCapabilities;
          readonly scopes: ReadonlyArray<string>;
        }>;
      },
      IssueError
    >;
    /** V3 Studio's own tickets of one project, or of none: how many are in each state. */
    readonly ownTicketCounts: (
      input: OwnTicketsInput,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly state: IssueState; readonly count: number }>,
      IssueError
    >;
    /** The tickets in one state, newest change first. */
    readonly ownTicketsInState: (
      input: OwnTicketsInput & {
        readonly state: string;
        readonly offset: number;
        readonly limit: number;
      },
    ) => Effect.Effect<
      ReadonlyArray<IssueListEntry & Pick<TrackerIssueDetail, "linkedPullRequests">>,
      IssueError
    >;
    /**
     * The tracker and container a project's own issues live in: the bound `scope` when named, else
     * the one `key`'s prefix names, else the project's default.
     */
    readonly projectScope: (
      projectId: ProjectId,
      select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
    ) => Effect.Effect<IssueScopeRef & { readonly host: string }, IssueError>;
    /**
     * Resolve through a matching project, preferring `preferredProjectId`; other scopes are read-only.
     * A standalone link with no project bound to its tracker resolves through `preferredProjectId`,
     * and must match the workspace in the issue's canonical URL from the connected tracker; that
     * read comes back as `issue`, so callers need not read it again.
     */
    readonly resolveUrl: (
      url: string,
      preferredProjectId?: ProjectId,
    ) => Effect.Effect<
      IssueRef & {
        readonly host: string;
        readonly writable: boolean;
        readonly issue?: IssueDetail;
      },
      IssueError
    >;
  }
>()("t3/issue/IssueService") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
  });
  /** After a write, the next read must see it. */
  const invalidateDetail = (project: ProjectTrackerBinding, key: string) =>
    Effect.forEach(
      [false, true],
      (brief) =>
        Cache.invalidate(
          details,
          new DetailRead(detailCacheKey(project, key, brief), Effect.never),
        ),
      { discard: true },
    );

  const resolveStandaloneBindings = Effect.fn("IssueService.resolveStandaloneBindings")(function* (
    binding: IssueTrackerProjectBinding | undefined,
  ) {
    if (binding === undefined) return [];
    const api = yield* registry.get(binding.tracker);
    if (api === null || !isStandaloneIssueTracker(api)) return [];
    const host = api.standalone.host;
    const accountId = binding.accountId ?? null;
    return issueTrackerBindingScopes(binding).map((scope) => ({
      tracker: binding.tracker,
      host,
      scope,
      accountId,
    }));
  });

  /**
   * Where a project's issues live: its bound standalone tracker, its git host's, or both. The
   * tracker bound in Settings leads, as the one the user chose for the project.
   */
  const resolveProjectTracker = (
    project: OrchestrationProjectShell,
    binding: IssueTrackerProjectBinding | undefined,
  ) =>
    (project.repositoryIdentity != null
      ? Effect.succeed(project.repositoryIdentity)
      : repositoryIdentities.resolve(project.workspaceRoot).pipe(Effect.orElseSucceed(() => null))
    ).pipe(
      Effect.zipWith(resolveStandaloneBindings(binding), (repositoryIdentity, standalone) => [
        ...standalone,
        ...resolveGitHostBindings({ ...project, repositoryIdentity }),
      ]),
    );

  /** V3 Studio's own tracker, or null in a test that stands up none. */
  const ownTracker = registry.get(BuiltInIssueTracker.KIND).pipe(
    Effect.map((api) => {
      const issues = api === null ? undefined : projectIssuesOf(api);
      return api === null || issues === undefined ? null : { api, issues };
    }),
  );

  /**
   * A project's tickets show whatever prefix they carry, and still show once the project is bound
   * to another tracker, so the prefixes they use count as the project's too. Without a project
   * named, only the owner's apps read these tickets.
   */
  const withOwnTickets = Effect.fn("IssueService.withOwnTickets")(function* (
    supported: ReadonlyArray<SupportedProject>,
    projectId: ProjectId | undefined,
  ) {
    const own = yield* ownTracker;
    if (own === null) return supported;
    const everyProject = projectId === undefined || projectId === NO_PROJECT_ID;
    if (everyProject && !(yield* EveryProjectsTickets)) {
      return supported.filter((project) => project.tracker !== BuiltInIssueTracker.KIND);
    }
    const shell = everyProject ? NO_PROJECT : Option.getOrUndefined(yield* readShell(projectId));
    if (shell === undefined) return supported;
    const bound = new Set(
      supported
        .filter((project) => project.tracker === BuiltInIssueTracker.KIND)
        .map((project) => project.scope.toLowerCase()),
    );
    const used = yield* own.issues
      .scopesOf(everyProject ? { notIn: [] } : yield* ticketsIn(projectId))
      .pipe(Effect.mapError(toIssueError("listProjects")));
    return [
      ...supported,
      ...used
        .filter((scope) => !bound.has(scope.toLowerCase()))
        .map((scope) => ownTicketsAt(own.api, shell, scope)),
    ];
  });

  /** Every read of a binding, so one that fails is never taken for a project without one. */
  const bindingUnread = (cause: unknown) =>
    new IssueOperationError({
      operation: "listProjects",
      detail: "The project's issue tracker binding could not be read.",
      cause,
    });
  const readBindings = (projectId?: ProjectId) =>
    bindings.list(projectId).pipe(Effect.mapError(bindingUnread));
  /** The one a project last read a tracker it has left with, or undefined if it never did. */
  const pastAccount = (projectId: ProjectId, tracker: IssueTrackerKind) =>
    bindings.pastAccounts(projectId, tracker).pipe(
      Effect.map((accounts) => accounts[0]),
      Effect.mapError(bindingUnread),
    );

  /**
   * One project's own tickets. Those that came over are for its agents and workflows only once it
   * uses this tracker, which the owner decides in a step of its own; the owner's apps show them.
   */
  const ticketsIn = Effect.fn("IssueService.ticketsIn")(function* (projectId: ProjectId) {
    if (yield* EveryProjectsTickets) return { in: projectId };
    const binding = (yield* readBindings(projectId)).get(projectId);
    return { in: projectId, withoutBroughtOver: binding?.tracker !== BuiltInIssueTracker.KIND };
  });

  /**
   * The ticket of ours a key of Linear now names, once its project uses V3 Studio. Named
   * by one project, only the owner's apps are led to another project's.
   */
  const broughtOverAs = Effect.fn("IssueService.broughtOverAs")(function* (named: {
    readonly key: string;
    readonly workspace?: string;
    readonly projectId?: ProjectId;
  }) {
    const own = yield* ownTracker;
    if (own === null) return undefined;
    const all = yield* own.issues
      .broughtOver(named)
      .pipe(Effect.mapError(toIssueError("resolveUrl")));
    const near = all.filter((ticket) => ticket.projectId === named.projectId);
    const anywhere = named.projectId === undefined || (yield* EveryProjectsTickets);
    for (const ticket of anywhere ? [...near, ...all] : near) {
      if (ticket.projectId === null) continue;
      const binding = (yield* readBindings(ticket.projectId)).get(ticket.projectId);
      if (binding?.tracker === BuiltInIssueTracker.KIND) return ticket;
    }
    return undefined;
  });

  const ownTicketsAt = (
    api: IssueTrackerApi,
    project: OrchestrationProjectShell,
    scope: string,
  ): SupportedProject => ({
    project,
    api,
    tracker: BuiltInIssueTracker.KIND,
    host: BuiltInIssueTracker.HOST,
    scope,
    accountId: null,
  });

  const readShell = (projectId: ProjectId) =>
    projects.getShell(projectId).pipe(Effect.mapError(projectsUnreadable));

  const listProjects = (filter: {
    readonly projectId?: IssueListInput["projectId"];
    readonly excludeProjectIds?: IssueListInput["excludeProjectIds"];
    readonly host?: string | undefined;
    /** The link's `host:port`, for a host whose binding keeps its port. */
    readonly authority?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(projectsUnreadable),
      Effect.flatMap(
        Effect.fnUntraced(function* (allShells) {
          const shells = allShells.filter(
            (project) => !filter.excludeProjectIds?.includes(project.id),
          );
          if (shells.length === 0) return [];
          // One read per listing, not per project, and never cached so Settings changes apply.
          const bound = yield* readBindings(filter.projectId);
          return yield* Effect.forEach(
            shells,
            (project) =>
              resolveProjectTracker(project, bound.get(project.id)).pipe(
                Effect.map((candidates) =>
                  candidates.map((candidate) => ({ project, ...candidate })),
                ),
              ),
            { concurrency: SCOPE_CONCURRENCY },
          );
        }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (bound) {
          const host = filter.host?.trim().toLowerCase();
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          for (const candidate of bound.flat()) {
            if (
              host !== undefined &&
              candidate.host !== host &&
              candidate.host !== filter.authority
            )
              continue;
            const api = yield* registry.get(candidate.tracker);
            if (api === null) {
              const counted = unimplemented.get(candidate.host);
              if (counted === undefined)
                unimplemented.set(candidate.host, {
                  tracker: candidate.tracker,
                  projectIds: new Set([candidate.project.id]),
                });
              else counted.projectIds.add(candidate.project.id);
              continue;
            }
            supported.push({ ...candidate, api: asIssueTrackerAccount(api, candidate.accountId) });
          }
          return {
            supported: yield* withOwnTickets(supported, filter.projectId),
            unimplemented,
          };
        }),
      ),
    );

  /**
   * A project with no binding for a standalone tracker, the No project included, serves its
   * references with the account it last read that tracker with. The tracker decides what the
   * account may change.
   */
  const requireStandaloneProject = (
    ref: IssueScopeRef,
    api: StandaloneIssueTrackerApi,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> => {
    const host = ref.host?.trim().toLowerCase();
    if (host !== undefined && host !== api.standalone.host) {
      return Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }));
    }
    return Effect.gen(function* () {
      const project = yield* readShell(ref.projectId);
      if (Option.isNone(project)) {
        return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
      }
      // What it still names there was on the account it used; without one, the tracker's first.
      const accountId = (yield* pastAccount(ref.projectId, ref.tracker)) ?? null;
      return {
        project: project.value,
        api: asIssueTrackerAccount(api, accountId),
        accountId,
        tracker: ref.tracker,
        host: api.standalone.host,
        scope: ref.scope.trim(),
        writable: true,
      };
    });
  };

  /**
   * The project whose checkout and credentials serve a reference, and whether the reference is
   * one of the project's own scopes. A reference naming another scope on the same tracker and
   * host is served by the project but marked read-only. A project with two trackers serves the
   * one the reference names, and one with no binding for a standalone tracker still serves it.
   */
  const requireProject = (
    ref: IssueScopeRef & { readonly key?: string },
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> =>
    ref.tracker === BuiltInIssueTracker.KIND && ref.key !== undefined
      ? requireOwnTicket(ref.scope, ref.key, ref.projectId)
      : requireScope(ref);

  /**
   * What a ticket kept from before its project moved here is now: a thread's link, or a row a
   * workflow read. One another project still reads on its old tracker stays that project's. A key
   * of ours that names no ticket of the project may be one that a ticket had there before.
   */
  const followed = Effect.fn("IssueService.followed")(function* <
    R extends IssueScopeRef & { readonly key: string },
  >(ref: R) {
    if (ref.tracker === BuiltInIssueTracker.KIND) {
      const own = yield* ownTracker;
      const scope = ref.scope.trim().toUpperCase();
      if (own === null) return ref;
      const placed = yield* Effect.option(own.issues.projectOf({ scope, key: ref.key }));
      // Another project's ticket with this key isn't one the caller can mean.
      if (
        Option.isSome(placed) &&
        (placed.value === ref.projectId || (yield* EveryProjectsTickets))
      ) {
        return ref;
      }
    } else if (
      ref.tracker !== BuiltInIssueTracker.LINEAR ||
      (yield* readBindings(ref.projectId)).get(ref.projectId)?.tracker === ref.tracker
    ) {
      return ref;
    }
    const now = yield* broughtOverAs({ key: ref.key, projectId: ref.projectId });
    return now === undefined
      ? ref
      : {
          ...ref,
          tracker: BuiltInIssueTracker.KIND,
          host: BuiltInIssueTracker.HOST,
          scope: now.scope,
          key: now.key,
        };
  });

  /**
   * A ticket of V3 Studio's own, served by the project it belongs to. A caller that names another
   * project is told there is no such ticket, unless it is one of the owner's apps, whose links
   * outlive a move.
   */
  const requireOwnTicket = Effect.fn("IssueService.requireOwnTicket")(function* (
    ref: string,
    key: string,
    named: ProjectId | undefined,
  ) {
    const own = yield* ownTracker;
    if (own === null) return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    const scope = ref.trim().toUpperCase();
    const placed = yield* own.issues
      .projectOf({ scope, key })
      .pipe(Effect.mapError(toIssueError("detail")));
    const shell = placed === null ? Option.none() : yield* readShell(placed);
    const everyProject = yield* EveryProjectsTickets;
    if (!everyProject && (Option.isNone(shell) || placed !== named)) {
      return yield* new IssueOperationError({
        operation: "detail",
        reason: "not-found",
        detail: `${key} is not one of this project's tickets.`,
      });
    }
    return {
      ...ownTicketsAt(
        own.api,
        Option.getOrElse(shell, () => NO_PROJECT),
        scope,
      ),
      writable: true,
    };
  });

  const requireScope = (
    ref: IssueScopeRef,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> =>
    listProjects({ projectId: ref.projectId }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* ({ supported }) {
          const host = ref.host?.trim().toLowerCase();
          const onTracker = supported.filter((candidate) => candidate.tracker === ref.tracker);
          const api = yield* registry.get(ref.tracker);
          if (onTracker.length === 0 && api !== null && isStandaloneIssueTracker(api)) {
            return yield* requireStandaloneProject(ref, api);
          }
          const onHost = onTracker.filter(
            (candidate) => host === undefined || candidate.host === host,
          );
          const scope = ref.scope.trim();
          const own = onHost.find(
            (candidate) => candidate.scope.toLowerCase() === scope.toLowerCase(),
          );
          const served = own ?? onHost[0];
          if (served === undefined) {
            return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
          }
          return { ...served, scope, writable: own !== undefined };
        }),
      ),
    );

  const requireWritable = (ref: IssueScopeRef & { readonly key?: string }, operation: string) =>
    requireProject(ref).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const projectTitles = Effect.suspend(() => projects.listShells()).pipe(
    Effect.map((shells) => new Map(shells.map((shell) => [shell.id, shell.title]))),
    Effect.mapError(projectsUnreadable),
  );
  /** A deleted project's tickets count as those of no project, so none is lost from every view. */
  const ticketsOf = (projectId: ProjectId): Effect.Effect<IssueProjectFilter, IssueError> =>
    projectId === NO_PROJECT_ID
      ? projectTitles.pipe(
          Effect.map((titles): IssueProjectFilter => ({ notIn: [...titles.keys()] })),
        )
      : ticketsIn(projectId);
  const placeOf = (titles: ReadonlyMap<ProjectId, string>, projectId: ProjectId | null) => {
    const projectTitle = projectId === null ? undefined : titles.get(projectId);
    return projectId === null || projectTitle === undefined
      ? { projectId: NO_PROJECT.id, projectTitle: NO_PROJECT.title }
      : { projectId, projectTitle };
  };

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    if (Object.values(input.cursors ?? {}).some((cursor) => parseResumePoint(cursor) === null)) {
      return yield* new IssueOperationError({
        operation: "list",
        detail: "The list could not be carried on from where it left off.",
      });
    }
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const { supported, unimplemented } = yield* listProjects({
      projectId: input.projectId,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    // Worktrees of one repository are separate projects, and every repository of an Azure
    // DevOps project shares its work items; read each scope once.
    const scopes = new Map<string, SupportedProject>();
    // V3 Studio's own tickets of every project are one read per prefix, each row naming its project.
    const cursorKey = input.projectId === undefined ? listCursorKey : listCursorKeyOf;
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = cursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const ownProjects: IssueProjectFilter =
      input.projectId === undefined
        ? { notIn: input.excludeProjectIds ?? [] }
        : yield* ticketsOf(input.projectId);
    const titles =
      input.projectId === undefined &&
      supported.some((project) => project.tracker === BuiltInIssueTracker.KIND)
        ? yield* projectTitles
        : undefined;
    const continuing = input.cursors;
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const slices: ListSlice<IssueListEntry>[] = [];
    const errors: IssueListProjectError[] = [];
    const nextCursors: Record<string, string> = {};

    const involvement = input.involvement ?? "all";
    const sort = input.sort ?? "updated";
    // Only a narrowed listing compares against the signed-in account; `all` never reads it.
    const viewerRequests = new Map<string, Effect.Effect<string, IssueTrackerError>>();
    for (const project of involvement === "all" ? [] : scopes.values()) {
      const key = viewerKey(project);
      if (viewerRequests.has(key)) continue;
      const request = yield* Effect.cached(
        project.api
          .getViewer({ cwd: project.project.workspaceRoot, host: project.host })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      );
      viewerRequests.set(key, request);
    }

    // Every project counts once, including worktrees of a scope read once below and forks.
    const counted = new Set<string>();
    for (const project of supported) {
      const countKey = `${project.host} ${project.project.id}`;
      if (counted.has(countKey)) continue;
      counted.add(countKey);
      const existing = trackers.get(project.host);
      trackers.set(
        project.host,
        existing === undefined
          ? {
              tracker: project.tracker,
              host: project.host,
              projectCount: 1,
              capabilities: project.api.capabilities,
              configured: true,
              detail: null,
            }
          : project.project === NO_PROJECT
            ? existing
            : { ...existing, projectCount: existing.projectCount + 1 },
      );
    }
    // Accounts of one tracker share its host: the host is unusable only when every account read
    // failed for want of a tool or credential. Otherwise a failure stays its projects' error.
    const hostAccounts = new Map<string, Set<string>>();
    for (const project of scopes.values()) {
      const accounts = hostAccounts.get(project.host) ?? new Set();
      hostAccounts.set(project.host, accounts.add(viewerKey(project)));
    }
    const unusable = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (project: SupportedProject, failure: IssueTrackerError) => {
      if (isTrackerUnusable(failure)) unusable.set(viewerKey(project), trackerDetail(failure));
      else usable.add(project.host);
    };

    yield* Effect.forEach(
      scopes.values(),
      (project) =>
        Effect.gen(function* () {
          const key = cursorKey(project);
          // A continuation names the scopes it wants; one not named has nothing to add.
          if (continuing !== undefined && continuing[key] === undefined) return;
          const from = parseResumePoint(continuing?.[key])!;
          const filter: Effect.Effect<IssueInvolvementFilter, IssueTrackerError> =
            involvement === "all"
              ? Effect.succeed({ involvement })
              : viewerRequests
                  .get(viewerKey(project))!
                  .pipe(Effect.map((viewer) => ({ involvement, viewer })));
          const page = yield* filter.pipe(
            Effect.flatMap((filter) =>
              project.api.listIssues({
                ...filter,
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor: from.cursor,
                refresh: input.refresh,
                ...(projectIssuesOf(project.api) === undefined ? {} : { projects: ownProjects }),
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (continuing?.[key] !== undefined) nextCursors[key] = continuing[key];
            recordFailure(project, page.failure);
            // A fork or a multi-team binding reads several scopes; the failure names its own.
            const forked = supported.some(
              (other) => other.project.id === project.project.id && other.scope !== project.scope,
            );
            errors.push({
              projectId: project.project.id,
              projectTitle: forked
                ? `${project.project.title} (${project.scope})`
                : project.project.title,
              message: trackerDetail(page.failure),
            });
            return;
          }
          usable.add(project.host);
          slices.push({
            key,
            from,
            rows: page.success.items.map((item) => ({
              ...item,
              tracker: project.tracker,
              host: project.host,
              scope: project.scope,
              ...(titles === undefined || item.projectId === undefined
                ? { projectId: project.project.id, projectTitle: project.project.title }
                : placeOf(titles, item.projectId)),
            })),
            nextCursor: page.success.nextCursor,
          });
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    for (const [host, accounts] of hostAccounts) {
      const details = [...accounts].map((account) => unusable.get(account));
      const existing = trackers.get(host);
      if (existing === undefined || usable.has(host) || details.includes(undefined)) continue;
      trackers.set(host, { ...existing, configured: false, detail: details[0] ?? null });
    }
    for (const [host, { tracker, projectIds }] of unimplemented) {
      trackers.set(host, {
        tracker,
        host,
        projectCount: projectIds.size,
        capabilities: null,
        configured: false,
        detail: "Issues cannot be browsed for this host yet.",
      });
    }
    const sortField = sort === "created" ? "createdAt" : "updatedAt";
    const parseSortTime = (iso: string) => {
      const time = Date.parse(iso);
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    const merged = mergeListSlices(slices, {
      limit: input.cutToLimit === true ? limit : undefined,
      idOf: (entry) => entry.key,
      compare: (a, b) => {
        const aTime = parseSortTime(a[sortField]);
        const bTime = parseSortTime(b[sortField]);
        if (aTime !== bTime) return bTime > aTime ? 1 : -1;
        return b[sortField].localeCompare(a[sortField]);
      },
    });
    Object.assign(nextCursors, merged.nextCursors);
    const read = new Set(scopes.values());
    return {
      viewers: Object.fromEntries(viewers),
      trackers: [...trackers.values()],
      entries: merged.rows,
      errors,
      nextCursors,
      // Each project on a prefix is named, since a new ticket belongs to the one it is made in.
      scopes: [
        ...scopes.values(),
        ...supported.filter(
          (project) =>
            projectIssuesOf(project.api) !== undefined &&
            (host === undefined || project.host === host) &&
            !read.has(project),
        ),
      ]
        .filter((project) => project.project !== NO_PROJECT)
        .map((project) => ({
          projectId: project.project.id,
          tracker: project.tracker,
          host: project.host,
          scope: project.scope,
        })),
      ...(merged.ended.length === 0
        ? {}
        : {
            ended: merged.ended.map((key) => {
              const { project, host, scope } = scopes.get(key)!;
              return { projectId: project.id, host, scope };
            }),
          }),
    };
  });

  const toDetail = (
    project: SupportedProject & { readonly writable: boolean },
    issue: TrackerIssueDetail,
  ): IssueDetail => ({
    ...issue,
    tracker: project.tracker,
    host: project.host,
    scope: project.scope,
    projectId: project.project.id,
    projectTitle: project.project.title,
    writable: project.writable,
    capabilities: project.api.capabilities,
  });

  const summaries = Effect.fn("IssueService.summaries")(function* (input: IssueSummariesInput) {
    const project = yield* requireProject(input);
    const read = project.api.getIssueSummaries;
    if (!read) return yield* unsupported("summaries", "reading linked issues together");
    const { tracker, host, scope } = project;
    const items = yield* read({
      cwd: project.project.workspaceRoot,
      host,
      scope,
      keys: input.keys,
    }).pipe(Effect.mapError(toIssueError("summaries")));
    const everyProject = yield* EveryProjectsTickets;
    return items
      .filter(
        (item) =>
          item.projectId === undefined || everyProject || item.projectId === input.projectId,
      )
      .map((item) => ({ ...item, tracker, host, scope }));
  });

  const detail: IssueService["Service"]["detail"] = (input) =>
    requireProject(input).pipe(
      Effect.tap((project) =>
        input.refresh === true ? invalidateDetail(project, input.key) : Effect.void,
      ),
      Effect.flatMap((project) => {
        const read = (brief: boolean) =>
          new DetailRead(
            detailCacheKey(project, input.key, brief),
            project.api
              .getIssue({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                brief,
              })
              .pipe(Effect.mapError(toIssueError("detail"))),
          );
        const whole = read(false);
        // A whole detail already here serves a brief one too.
        return (input.brief === true ? Cache.has(details, whole) : Effect.succeed(true)).pipe(
          Effect.flatMap((useWhole) => Cache.get(details, useWhole ? whole : read(true))),
          Effect.map((issue) => toDetail(project, issue)),
        );
      }),
    );

  const linkMetadata: IssueService["Service"]["linkMetadata"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getIssueLink ?? project.api.getIssue;
        return read({
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
        }).pipe(
          Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
          Effect.mapError(toIssueError("detail")),
        );
      }),
    );

  const comments: IssueService["Service"]["comments"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api
          .getComments({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            cursor: input.cursor,
          })
          .pipe(Effect.mapError(toIssueError("comments"))),
      ),
    );

  const templates: IssueService["Service"]["templates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listTemplates === undefined || !project.api.capabilities.templates
          ? Effect.fail(unsupported("templates", "issue templates"))
          : project.api
              .listTemplates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
              })
              .pipe(Effect.mapError(toIssueError("templates"))),
      ),
    );

  const candidates: IssueService["Service"]["candidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listCandidates === undefined ||
        !(project.api.capabilities.labels || project.api.capabilities.assignees)
          ? Effect.fail(unsupported("candidates", "labels or assignees"))
          : project.api
              .listCandidates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                ...(input.query?.trim() ? { query: input.query.trim() } : {}),
              })
              .pipe(Effect.mapError(toIssueError("candidates"))),
      ),
    );

  const create: IssueService["Service"]["create"] = (input) =>
    requireWritable(input, "create").pipe(
      Effect.filterOrFail(
        (project) => project.project !== NO_PROJECT,
        () =>
          new IssueOperationError({
            operation: "create",
            detail: "Choose a project for the new ticket.",
          }),
      ),
      Effect.flatMap((project) =>
        project.api.create === undefined || !project.api.capabilities.create
          ? Effect.fail(unsupported("create", "filing issues"))
          : project.api
              .create({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                title: input.title,
                body: input.body,
                labels: input.labels,
                assignees: input.assignees,
                projectId: project.project.id,
              })
              .pipe(Effect.mapError(toIssueError("create"))),
      ),
    );

  const comment: IssueService["Service"]["comment"] = (input) =>
    requireWritable(input, "comment").pipe(
      Effect.flatMap((project) => {
        if (input.body.trim().length === 0) {
          return Effect.fail(
            new IssueOperationError({ operation: "comment", detail: "A comment needs some text." }),
          );
        }
        if (input.audience === "internal" && project.api.capabilities.internalComments !== true) {
          return Effect.fail(unsupported("comment", "internal notes"));
        }
        return project.api.comment === undefined || !project.api.capabilities.comment
          ? Effect.fail(unsupported("comment", "comments"))
          : project.api
              .comment({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                body: input.body,
                audience: input.audience,
              })
              .pipe(
                Effect.mapError(toIssueError("comment")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              );
      }),
    );

  const update: IssueService["Service"]["update"] = (input) =>
    requireWritable(input, "update").pipe(
      Effect.flatMap((project) => {
        const { capabilities } = project.api;
        const wantsWords = input.title !== undefined || input.body !== undefined;
        const { moveTo } = input;
        const wantsWrite =
          wantsWords || input.labels !== undefined || input.assignees !== undefined;
        if (!wantsWrite && moveTo === undefined) {
          return Effect.fail(
            new IssueOperationError({ operation: "update", detail: "Nothing to change." }),
          );
        }
        if (project.api.update === undefined) return Effect.fail(unsupported("update", "edits"));
        if (wantsWords && !capabilities.edit)
          return Effect.fail(unsupported("update", "editing the title or body"));
        if (input.labels !== undefined && !capabilities.labels)
          return Effect.fail(unsupported("update", "labels"));
        if (input.assignees !== undefined && !capabilities.assignees)
          return Effect.fail(unsupported("update", "assignees"));
        const move = moveTo === undefined ? Effect.void : moveOwnTicket(project, input.key, moveTo);
        if (!wantsWrite) return move;
        return project.api
          .update({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.andThen(move),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  /** Only the owner's apps move a ticket: it leaves the sight of whoever works in its project. */
  const moveOwnTicket = Effect.fn("IssueService.moveOwnTicket")(function* (
    project: SupportedProject,
    key: string,
    projectId: ProjectId,
  ) {
    const own = projectIssuesOf(project.api);
    if (own === undefined || !(yield* EveryProjectsTickets)) {
      return yield* unsupported("update", "moving an issue to another project");
    }
    const target = yield* readShell(projectId);
    if (Option.isNone(target)) {
      return yield* new IssueOperationError({
        operation: "update",
        reason: "not-found",
        detail: "The project to move this ticket to was not found.",
      });
    }
    yield* own
      .move({ scope: project.scope, key, projectId, projectTitle: target.value.title })
      .pipe(
        Effect.mapError(toIssueError("update")),
        Effect.ensuring(invalidateDetail(project, key)),
      );
  });

  const projectTrackers: IssueService["Service"]["projectTrackers"] = Effect.fn(
    "IssueService.projectTrackers",
  )(function* (projectId) {
    if (projectId === NO_PROJECT_ID) {
      const own = yield* ownTracker;
      return {
        title: NO_PROJECT.title,
        trackers:
          own === null
            ? []
            : [
                {
                  tracker: BuiltInIssueTracker.KIND,
                  host: BuiltInIssueTracker.HOST,
                  capabilities: own.api.capabilities,
                  scopes: [],
                },
              ],
      };
    }
    const shell = yield* readShell(projectId);
    if (Option.isNone(shell)) {
      return yield* new IssueOperationError({
        operation: "projectTickets",
        reason: "not-found",
        detail: "This project was not found.",
      });
    }
    const { supported } = yield* listProjects({ projectId });
    return {
      title: shell.value.title,
      trackers: [...Map.groupBy(supported, (candidate) => candidate.host).values()].map(
        (candidates) => ({
          tracker: candidates[0]!.tracker,
          host: candidates[0]!.host,
          capabilities: candidates[0]!.api.capabilities,
          scopes: candidates.map((candidate) => candidate.scope),
        }),
      ),
    };
  });

  /** The filter for one project's own tickets, refusing "No project" to all but the owner's apps. */
  const ownTicketsOf = Effect.fn("IssueService.ownTicketsOf")(function* (projectId: ProjectId) {
    const own = yield* ownTracker;
    if (own === null || (projectId === NO_PROJECT_ID && !(yield* EveryProjectsTickets))) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    return { issues: own.issues, projects: yield* ticketsOf(projectId) };
  });

  const ownTicketCounts: IssueService["Service"]["ownTicketCounts"] = Effect.fn(
    "IssueService.ownTicketCounts",
  )(function* ({ projectId, query, labels }) {
    const { issues, projects: owned } = yield* ownTicketsOf(projectId);
    return yield* issues
      .countByState({ projects: owned, query, labels })
      .pipe(Effect.mapError(toIssueError("projectTickets")));
  });

  const ownTicketsInState: IssueService["Service"]["ownTicketsInState"] = Effect.fn(
    "IssueService.ownTicketsInState",
  )(function* ({ projectId, ...input }) {
    const { issues, projects: owned } = yield* ownTicketsOf(projectId);
    const shell = projectId === NO_PROJECT_ID ? Option.none() : yield* readShell(projectId);
    const place = Option.getOrElse(shell, () => NO_PROJECT);
    const rows = yield* issues
      .listInState({ ...input, projects: owned })
      .pipe(Effect.mapError(toIssueError("projectTickets")));
    return rows.map((row) => ({
      ...row,
      tracker: BuiltInIssueTracker.KIND,
      host: BuiltInIssueTracker.HOST,
      projectId: place.id,
      projectTitle: place.title,
    }));
  });

  const setState: IssueService["Service"]["setState"] = (input) =>
    requireWritable(input, "setState").pipe(
      Effect.flatMap((project) => {
        if (project.api.setState === undefined)
          return Effect.fail(unsupported("setState", "changing an issue's state"));
        return project.api
          .setState({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  const react: IssueService["Service"]["react"] = (input) =>
    requireWritable(input, "react").pipe(
      Effect.flatMap((project) =>
        project.api.setReaction === undefined || !project.api.capabilities.reactions
          ? Effect.fail(unsupported("react", "reactions"))
          : project.api
              .setReaction({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              })
              .pipe(
                Effect.mapError(toIssueError("react")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              ),
      ),
    );

  const projectScope: IssueService["Service"]["projectScope"] = Effect.fn(
    "IssueService.projectScope",
  )(function* (projectId, select) {
    const { supported } = yield* listProjects({ projectId });
    if (supported.length === 0) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    const named = select?.scope?.trim().toLowerCase();
    const key = select?.key?.trim();
    const prefix = key?.toLowerCase();
    const prefixed = key !== undefined && PREFIXED_KEY.test(key);
    const own =
      named === undefined
        ? (supported.find((candidate) => prefix?.startsWith(`${candidate.scope.toLowerCase()}-`)) ??
          (prefixed
            ? supported.find((candidate) => registry.standaloneKinds.includes(candidate.tracker))
            : supported[0]))
        : supported.find((candidate) => candidate.scope.toLowerCase() === named);
    if (own === undefined && named === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${key}. Name the project bound to its team, or pass the issue's URL.`,
      });
    }
    if (own === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${select?.scope?.trim()}. Use one of: ${[...new Set(supported.map((candidate) => candidate.scope))].join(", ")}.`,
      });
    }
    return { projectId, tracker: own.tracker, host: own.host, scope: own.scope };
  });

  /** A host whose hostname does not name it, such as GitHub Enterprise Server, is vouched for by a project on it. */
  const parseOnProjectHost = (value: string) => {
    const url = parseUrl(value);
    if (url === null) return Effect.succeed(null);
    return listProjects({ host: url.hostname, authority: url.host.toLowerCase() }).pipe(
      Effect.map(({ supported }) => {
        for (const project of supported) {
          const parsed = sourceControlDefinitions.parseIssueUrl(
            value,
            SourceControlProviderKind.make(project.tracker),
          );
          if (parsed !== null) return parsed;
        }
        return null;
      }),
    );
  };

  const resolveUrl: IssueService["Service"]["resolveUrl"] = Effect.fn("IssueService.resolveUrl")(
    function* (url, preferredProjectId) {
      const recognized = sourceControlDefinitions.parseIssueUrl(url);
      const standalone =
        recognized === null ? findStandaloneIssueUrl(yield* registry.standalone, url) : null;
      const gitHost = recognized ?? (standalone === null ? yield* parseOnProjectHost(url) : null);
      const parsed =
        gitHost === null
          ? standalone
          : { tracker: IssueTrackerKind.make(gitHost.definition.kind), link: gitHost.link };
      if (parsed === null) {
        return yield* new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This is not a recognised issue URL.",
        });
      }
      const { tracker, link } = parsed;
      const own =
        tracker === BuiltInIssueTracker.KIND
          ? link
          : standalone?.tracker === BuiltInIssueTracker.LINEAR
            ? yield* broughtOverAs(standalone.link)
            : undefined;
      if (own !== undefined) {
        // The link names no project, so the ticket's own serves it, whichever project asked.
        const served = yield* requireOwnTicket(own.scope, own.key, undefined).pipe(
          Effect.provideService(EveryProjectsTickets, true),
        );
        if (served.project === NO_PROJECT && !(yield* EveryProjectsTickets)) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            reason: "not-found",
            detail: `${own.key} belongs to no project.`,
          });
        }
        const issue = yield* detail({
          projectId: served.project.id,
          tracker: BuiltInIssueTracker.KIND,
          scope: served.scope,
          key: own.key,
        }).pipe(Effect.provideService(EveryProjectsTickets, true));
        return {
          projectId: issue.projectId,
          tracker: BuiltInIssueTracker.KIND,
          host: issue.host,
          scope: issue.scope,
          key: own.key,
          writable: issue.writable,
          issue,
        };
      }
      // A link names its server's port; a binding does only when its remote or web URL did.
      const authority = new URL(url).host.toLowerCase();
      const { supported } = yield* listProjects({ host: link.host, authority });
      const onHost = supported.filter((project) => project.tracker === tracker);
      const onAuthority = onHost.filter((project) => project.host === authority);
      const onTracker = onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === preferredProjectId) ?? projects[0];
      const scope = link.scope.toLowerCase();
      const serve = (candidates: ReadonlyArray<SupportedProject>) => {
        const own =
          preferFirst(candidates.filter((project) => project.scope.toLowerCase() === scope)) ??
          preferFirst(
            candidates.filter(
              (project) => project.scope.toLowerCase() === gitHost?.link.scopeAlias,
            ),
          );
        const lender = own ?? preferFirst(candidates);
        if (lender === undefined) return null;
        const served = {
          ...lender,
          scope: own === undefined ? link.scope : lender.scope,
          writable: own !== undefined,
        };
        const resolved = {
          projectId: lender.project.id,
          tracker: lender.tracker,
          host: lender.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
        };
        return { lender, served, resolved };
      };
      if (standalone === null) {
        const found = serve(onTracker);
        if (found === null) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            detail: `No project in T3 Code is on ${link.host}. Add any ${link.host} project to read its issues.`,
          });
        }
        return found.resolved;
      }
      // Team keys repeat across workspaces, and each account reaches one: try the accounts in
      // preference order, and keep the one whose canonical issue URL names the link's workspace.
      // The exact team before a fallback, as `serve` and the client resolver pick it.
      const exact = onTracker.filter((project) => project.scope.toLowerCase() === scope);
      const preferred = (projects: ReadonlyArray<SupportedProject>) => [
        ...projects.filter((project) => project.project.id === preferredProjectId),
        ...projects,
      ];
      const ordered = [...preferred(exact), ...preferred(onTracker)];
      const accounts = [...new Set(ordered.map((project) => project.accountId))];
      let failure: IssueError | null = null;
      for (const accountId of accounts) {
        const found = serve(onTracker.filter((project) => project.accountId === accountId));
        if (found === null) continue;
        const read = yield* found.lender.api
          .getIssue({
            cwd: found.lender.project.workspaceRoot,
            host: found.lender.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")), Effect.result);
        if (read._tag === "Failure") {
          // Another workspace's account not having the key is a miss, not why the link failed.
          if (failure === null || isNotFound(failure)) failure = read.failure;
          continue;
        }
        const canonicalUrl = parseUrl(read.success.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical !== null && canonical.workspace === standalone.link.workspace) {
          return { ...found.resolved, issue: toDetail(found.served, read.success) };
        }
      }
      // No project is bound to the tracker with the account that is left: the caller's project, the
      // No project included, reads the link with the one it used, or the environment's. One that is
      // still on the tracker has had its turn above, with its own account.
      const past =
        preferredProjectId === undefined ||
        onTracker.some((project) => project.project.id === preferredProjectId)
          ? undefined
          : yield* pastAccount(preferredProjectId, tracker);
      if (accounts.length === 0 && preferredProjectId === undefined) {
        return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
      }
      if (
        preferredProjectId !== undefined &&
        (accounts.length === 0 || (past !== undefined && !accounts.includes(past)))
      ) {
        const served = yield* requireStandaloneProject(
          { projectId: preferredProjectId, tracker, scope: link.scope },
          standalone.api,
        );
        const issue = yield* served.api
          .getIssue({
            cwd: served.project.workspaceRoot,
            host: served.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")));
        const canonicalUrl = parseUrl(issue.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical !== null && canonical.workspace === standalone.link.workspace) {
          return {
            projectId: served.project.id,
            tracker: served.tracker,
            host: served.host,
            scope: served.scope,
            key: link.key,
            writable: served.writable,
            issue: toDetail(served, issue),
          };
        }
      }
      return yield* (
        failure ??
        new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        })
      );
    },
  );

  const follow =
    <R extends IssueScopeRef & { readonly key: string }, A>(
      call: (input: R) => Effect.Effect<A, IssueError>,
    ) =>
    (input: R) =>
      Effect.flatMap(followed(input), call);

  return IssueService.of({
    list,
    summaries,
    detail: traced("detail", follow(detail)),
    linkMetadata: traced("linkMetadata", follow(linkMetadata)),
    followed,
    comments: traced("comments", follow(comments)),
    templates: traced("templates", templates),
    candidates: interactive(traced("candidates", candidates)),
    create: interactive(traced("create", create)),
    comment: interactive(traced("comment", follow(comment))),
    update: interactive(traced("update", follow(update))),
    setState: interactive(traced("setState", follow(setState))),
    react: interactive(traced("react", follow(react))),
    projectTrackers,
    ownTicketCounts,
    ownTicketsInState,
    projectScope,
    resolveUrl,
  });
});

export const layer = Layer.effect(IssueService, make);
