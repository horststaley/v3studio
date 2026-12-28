import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueState } from "@t3tools/contracts/issue";
import type {
  ProjectTicket,
  ProjectTicketGroup,
  ProjectTicketRun,
  ProjectTicketsInput,
  ProjectTicketsResult,
} from "@t3tools/contracts/projectTickets";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { NewIssueTarget } from "../issueList.ts";
import type { workflowRunState } from "../workflows.ts";
import { issueEntryKey } from "./issues.ts";

export interface ProjectTicketsTarget {
  readonly environmentId: EnvironmentId;
  /** Without a cursor: which pages follow is this module's to know. */
  readonly input: Omit<ProjectTicketsInput, "cursor" | "refresh">;
}

/** One state of the view: its heading, and the rows below it while it is open. */
export interface TicketGroupView {
  readonly state: IssueState;
  /** How many tickets the state has, or how many are read so far when `counted` is false. */
  readonly count: number;
  readonly counted: boolean;
  readonly open: boolean;
  readonly tickets: ReadonlyArray<ProjectTicket>;
  /** What "Show more" below this group carries on, or null when there is nothing after it. */
  readonly more: string | null;
  readonly loading: boolean;
  readonly failure: Cause.Cause<unknown> | null;
}

export interface ProjectTicketsView {
  readonly answer: ProjectTicketsResult | null;
  /** The project's own tracker, the one shown, and each other that has tickets of it. */
  readonly trackers: ProjectTicketsResult["trackers"];
  readonly groups: ReadonlyArray<TicketGroupView>;
  /** Why the tickets could not be read; an earlier answer still shows. */
  readonly failure: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
}

/** A ticket's run as `workflowRunState` reads one, so its row says what the run's own page says. */
export const ticketRunNode = (
  run: ProjectTicketRun,
): Parameters<typeof workflowRunState>[0] & { readonly children: readonly [] } => ({
  run,
  questions: run.needsYou ? [run] : [],
  children: [],
});

/**
 * The project "By project" opens on: the one looked at last while it is still here, or else the
 * first, a pinned one before the others.
 */
export function ticketsProjectToOpen(
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly pinnedAt?: unknown;
  }>,
  last: { readonly environmentId: string; readonly projectId: string } | null | undefined,
) {
  const project =
    projects.find(
      ({ environmentId, id }) => environmentId === last?.environmentId && id === last.projectId,
    ) ??
    projects.find(({ pinnedAt }) => pinnedAt != null) ??
    projects[0];
  return project === undefined
    ? null
    : { environmentId: project.environmentId, projectId: project.id };
}

/** Where a new ticket of the project shown can go: each of its tracker's scopes, the default first. */
export function newTicketTargets(
  environmentId: EnvironmentId,
  { projectId, projectTitle, capabilities, scopes }: ProjectTicketsResult,
): ReadonlyArray<NewIssueTarget> {
  if (capabilities?.create !== true) return [];
  return scopes.map(({ tracker, host, scope }) => ({
    environmentId,
    projectId,
    tracker,
    host,
    scope,
    labels: capabilities.labels,
    label: scopes.length > 1 ? `${projectTitle} · ${scope}` : projectTitle,
  }));
}

/** Groups read together carry on together: a tracker without totals pages open and closed issues. */
const pageKey = (group: Pick<ProjectTicketGroup, "state" | "count">) =>
  group.count === null ? group.state.category : group.state.name;

/** A closed state starts folded, so a project's long past does not stand before its work. */
const startsOpen = (state: IssueState) => state.category === "open";

/** Lays a later page over the groups held: a repeated ticket keeps its place, a new state joins. */
function withPage(
  held: ReadonlyArray<ProjectTicketGroup>,
  page: ReadonlyArray<ProjectTicketGroup>,
): ReadonlyArray<ProjectTicketGroup> {
  const added = new Map(page.map((group) => [group.state.name, group]));
  const groups = held.map((group) => {
    const next = added.get(group.state.name);
    if (next === undefined) return group;
    added.delete(group.state.name);
    const seen = new Set(group.tickets.map(issueEntryKey));
    return {
      ...group,
      count: next.count,
      tickets: [
        ...group.tickets,
        ...next.tickets.filter((ticket) => !seen.has(issueEntryKey(ticket))),
      ],
    };
  });
  return [...groups, ...added.values()].sort(
    (a, b) => Number(a.state.category === "closed") - Number(b.state.category === "closed"),
  );
}

type Query<E> = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: ProjectTicketsInput;
}) => Atom.Atom<AsyncResult.AsyncResult<ProjectTicketsResult, E>>;

/**
 * A project's tickets as the view shows them: the first read, with each state's later pages laid
 * over it. Every page is a query of its own, so a refresh reads again just as deep as was shown.
 */
export function createProjectTicketsAtoms<E>({
  projectTickets,
  oweRefresh,
}: {
  readonly projectTickets: Query<E>;
  readonly oweRefresh: (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) => void;
}) {
  /** Which states were opened or folded by hand, per project and tracker. */
  const folds = Atom.family((_project: string) =>
    Atom.make<Readonly<Record<string, boolean>>>({}).pipe(Atom.setIdleTTL("10 minutes")),
  );
  /** How many pages "Show more" reached past the first read, per listing. */
  const depths = Atom.family((_listing: string) =>
    Atom.make<Readonly<Record<string, number>>>({}).pipe(Atom.setIdleTTL("10 minutes")),
  );
  /** What each project's view last showed, so a search or a label keeps the rows until it answers. */
  const shown = Atom.family((_project: string) =>
    Atom.make((): { view: ProjectTicketsView | null } => ({ view: null })).pipe(
      Atom.setIdleTTL("1 minute"),
    ),
  );
  const projectKey = ({ environmentId, input }: ProjectTicketsTarget) =>
    JSON.stringify([environmentId, input.projectId, input.host ?? null]);
  /** A ticket must carry every label asked for, so their order makes no other listing. */
  const listingKey = ({ environmentId, input }: ProjectTicketsTarget) =>
    JSON.stringify({
      environmentId,
      input: {
        projectId: input.projectId,
        ...(input.host === undefined ? {} : { host: input.host }),
        ...(input.query ? { query: input.query } : {}),
        ...(input.labels?.length ? { labels: [...input.labels].sort() } : {}),
      },
    } satisfies ProjectTicketsTarget);

  const readsOf = new WeakMap<Atom.Atom<unknown>, EnvironmentId>();
  const query = ({ environmentId, input }: ProjectTicketsTarget, cursor?: string) => {
    const atom = projectTickets({
      environmentId,
      input: cursor === undefined ? input : { ...input, cursor },
    });
    readsOf.set(atom, environmentId);
    return atom;
  };

  const views = Atom.family((key: string) =>
    Atom.make((get): ProjectTicketsView => {
      const target = JSON.parse(key) as ProjectTicketsTarget;
      const first = get(query(target));
      const answer = Option.getOrNull(AsyncResult.value(first));
      let failure = first._tag === "Failure" ? first.cause : null;
      const last = get(shown(projectKey(target)));
      if (answer === null)
        return failure === null && last.view !== null
          ? { ...last.view, failure, isPending: true }
          : { answer, trackers: [], groups: [], failure, isPending: first.waiting };

      const previous = Option.getOrNull(get.self<ProjectTicketsView>());
      const folded = get(folds(projectKey(target)));
      const depth = get(depths(key));
      const isOpen = (state: IssueState) => folded[state.name] ?? startsOpen(state);
      let isPending = first.waiting;
      let groups = answer.groups;
      const errors = new Set(answer.errors);
      const tails = new Map<
        string,
        Pick<TicketGroupView, "more" | "loading" | "failure"> & { readonly unread: boolean }
      >();
      for (const group of answer.groups) {
        const page = pageKey(group);
        if (tails.has(page)) continue;
        const together = answer.groups.filter((other) => pageKey(other) === page);
        const unread = group.tickets.length === 0 && (group.count ?? 0) > 0;
        const wanted = together.some(({ state }) => isOpen(state))
          ? Math.max(depth[page] ?? 0, unread ? 1 : 0)
          : 0;
        let cursor = group.cursor;
        let tail = { loading: false, failure: null as Cause.Cause<unknown> | null, unread: false };
        for (let read = 0; read < wanted && cursor !== null; read += 1) {
          const result = get(query(target, cursor));
          isPending ||= result.waiting;
          const next = Option.getOrNull(AsyncResult.value(result));
          if (next === null) {
            tail = {
              loading: result.waiting,
              failure: result._tag === "Failure" && !result.waiting ? result.cause : null,
              unread: true,
            };
            break;
          }
          // Rows of a page that could not be read again stay, as the first page's do.
          if (result._tag === "Failure" && !result.waiting) failure ??= result.cause;
          for (const error of next.errors) errors.add(error);
          groups = withPage(groups, next.groups);
          cursor = next.groups[0]?.cursor ?? null;
        }
        tails.set(page, { ...tail, more: cursor === null ? null : page });
      }
      // Another tracker is read beside this one, which doesn't wait for it.
      const hasTickets = (host: string) =>
        Option.match(
          AsyncResult.value(
            get(
              query({
                environmentId: target.environmentId,
                input: { projectId: target.input.projectId, host },
              }),
            ),
          ),
          {
            onNone: () => false,
            onSome: (read) =>
              read.groups.some(({ count, tickets }) => (count ?? tickets.length) > 0),
          },
        );
      // Folding the last of the groups read together must not take "Show more" from the others.
      const lastOf = new Map(
        [false, true].flatMap((open) =>
          groups.flatMap((group, index) =>
            isOpen(group.state) === open ? [[pageKey(group), index] as const] : [],
          ),
        ),
      );
      const view: ProjectTicketsView = {
        answer: errors.size > answer.errors.length ? { ...answer, errors: [...errors] } : answer,
        trackers: answer.trackers.filter(
          ({ host }, index) => index === 0 || host === answer.host || hasTickets(host),
        ),
        failure,
        isPending,
        groups: groups.map((group, index): TicketGroupView => {
          const page = pageKey(group);
          const tail = tails.get(page);
          const isLast = lastOf.get(page) === index;
          // A page read again under a cursor that moved keeps the rows it had until it answers.
          const held =
            tail?.unread === true && tail.loading
              ? previous?.groups.find(({ state }) => state.name === group.state.name)?.tickets
              : undefined;
          const tickets =
            held !== undefined && held.length > group.tickets.length ? held : group.tickets;
          return {
            state: group.state,
            count: group.count ?? tickets.length,
            counted: group.count !== null || (tail?.more ?? null) === null,
            open: isOpen(group.state),
            tickets,
            more: isLast ? (tail?.more ?? null) : null,
            loading: isLast && tail?.loading === true,
            failure: isLast ? (tail?.failure ?? null) : null,
          };
        }),
      };
      last.view = view;
      return view;
    }).pipe(Atom.withLabel(`issues:project-tickets:${key}`)),
  );

  /** Each read of `environmentId` something still shows, first pages and later ones. */
  const shownReads = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    [...registry.getNodes().values()].flatMap((node) =>
      readsOf.get(node.atom) === environmentId ? [node.atom] : [],
    );

  return {
    view: (target: ProjectTicketsTarget) => views(listingKey(target)),
    setOpen(
      registry: AtomRegistry.AtomRegistry,
      target: ProjectTicketsTarget,
      state: IssueState,
      open: boolean,
    ) {
      const atom = folds(projectKey(target));
      registry.set(atom, { ...registry.get(atom), [state.name]: open });
    },
    /** Reads the next page of `group.more`, or asks again for one that failed. */
    showMore(
      registry: AtomRegistry.AtomRegistry,
      target: ProjectTicketsTarget,
      group: TicketGroupView,
    ) {
      if (group.more === null || group.loading) return;
      if (group.failure !== null) {
        for (const atom of shownReads(registry, target.environmentId)) {
          const result = registry.get(atom) as AsyncResult.AsyncResult<unknown>;
          if (result._tag === "Failure" && !result.waiting) registry.refresh(atom);
        }
        return;
      }
      const atom = depths(listingKey(target));
      const depth = registry.get(atom);
      const shown = depth[group.more] ?? 0;
      // The first page of a state that came without rows was read by opening it.
      const opened = !startsOpen(group.state) && group.counted ? 1 : 0;
      registry.set(atom, { ...depth, [group.more]: Math.max(shown, opened) + 1 });
    },
    /** `manual` also asks the server to skip what it holds of another tracker's issues. */
    refreshEnvironment(
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      mode: "manual" | "background" = "background",
    ) {
      for (const atom of shownReads(registry, environmentId)) {
        if (mode === "manual") oweRefresh(registry, atom);
        registry.refresh(atom);
      }
    },
  };
}
