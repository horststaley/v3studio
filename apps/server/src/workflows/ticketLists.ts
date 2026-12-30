// Where a project's tickets live: the lists it can use, and moving it to the one its owner picked.
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  issueTrackerBindingScopes,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import type { WorkflowSettingsChoices } from "@t3tools/contracts/workflowSettings";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as BuiltInIssueTracker from "../issue/BuiltInIssueTracker.ts";
import type { IssueService } from "../issue/IssueService.ts";
import type { IssueTrackerConnections } from "../issue/IssueTrackerConnections.ts";
import { ticketRunsGoing } from "./runTrackers.ts";
import * as WorkflowSettings from "./WorkflowSettings.ts";

const OWN = BuiltInIssueTracker.KIND;
const GITHUB = IssueTrackerKind.make("github");
/** How many new prefixes are offered. */
const NEW_PREFIXES = 3;

/** One list of tickets: a prefix of V3 Studio's own, a repository's issues, or a tracker's team. */
export interface TicketPlace {
  readonly tracker: string;
  readonly scope: string;
}
export interface TicketList extends TicketPlace {
  /** A prefix nothing uses yet, made when it is picked. */
  readonly isNew: boolean;
  readonly labels: WorkflowSettingsChoices;
  readonly states: WorkflowSettingsChoices;
}
export interface ProjectTickets {
  /** Where new tickets go now; null when the project has no tracker at all. */
  readonly now: TicketPlace | null;
  /** Somebody picked that list. Without, it is only the project's git host. */
  readonly bound: boolean;
  /** The lists it can use, the one it uses among them; V3 Studio's own that most projects use first. */
  readonly lists: ReadonlyArray<TicketList>;
}

/** A project to move to a list, as its owner said Yes to it. */
export interface TicketMove {
  readonly project: ProjectId;
  readonly tickets: TicketPlace;
  /** The list it was bound to then; undefined for none. */
  readonly from: TicketPlace | undefined;
  /** Made on V3 Studio's own list unless they are there. */
  readonly labels: ReadonlyArray<string>;
}
export type TicketsMoved =
  | { readonly state: "done" }
  /** Its tickets live somewhere else than the owner was shown, so nothing changed. */
  | { readonly state: "elsewhere"; readonly now: TicketPlace | null }
  /** Runs are going about its tickets on the list it would leave, so nothing changed. */
  | { readonly state: "busy"; readonly runs: number };

const samePlace = (a: TicketPlace | null | undefined, b: TicketPlace | null | undefined) =>
  a?.tracker === b?.tracker && a?.scope.toLowerCase() === b?.scope.toLowerCase();
/** GitHub takes a repository's name in any case; a setup writes it in small letters. */
const small = <A extends TicketPlace>(place: A): A =>
  place.tracker === GITHUB ? { ...place, scope: place.scope.toLowerCase() } : place;
const placeOf = (binding: IssueTrackerProjectBinding | undefined): TicketPlace | undefined =>
  binding === undefined ? undefined : { tracker: binding.tracker, scope: binding.scope };
/** A setup's card names one list to leave, so a project on several stays on them. */
const onSeveral = (binding: IssueTrackerProjectBinding | undefined) =>
  binding !== undefined && issueTrackerBindingScopes(binding).length > 1;

/** Up to three prefixes made from a project's name that `used` doesn't have, such as TAIL. */
export const newPrefixes = (title: string, used: ReadonlySet<string>): ReadonlyArray<string> => {
  const words = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => word !== "");
  const all = words.join("").replace(/^[0-9]+/, "");
  const start = all.length < 2 ? "PROJ" : all.slice(0, 4);
  const wanted = [
    start,
    words
      .map((word) => word[0])
      .join("")
      .slice(0, 5),
    words[0]?.slice(0, 10) ?? "",
    all.slice(0, 3),
    ...Array.from({ length: used.size + NEW_PREFIXES }, (_, at) => `${start}${at + 2}`),
  ];
  return [...new Set(wanted)]
    .filter((prefix) => /^[A-Z][A-Z0-9]+$/.test(prefix) && !used.has(prefix))
    .slice(0, NEW_PREFIXES);
};

type Issues = IssueService["Service"];
type Connections = IssueTrackerConnections["Service"];

/** The list a project's new tickets go to: the one it is bound to, else its git host's. */
const listOf = Effect.fnUntraced(function* (
  issues: Issues,
  id: ProjectId,
  binding: IssueTrackerProjectBinding | undefined,
) {
  const mine = placeOf(binding);
  if (mine !== undefined) return mine;
  const { tracker, scope } = yield* issues.projectScope(id);
  return small({ tracker, scope });
});

const choices = (names: ReadonlyArray<string>): WorkflowSettingsChoices => ({
  choices: names.map((name) => ({ value: name, label: name })),
  problem: null,
});

/** The lists a project can use, or null when that can't be told now. */
export const readTickets = Effect.fn("ticketLists.readTickets")(
  function* (
    services: { readonly issues: Issues; readonly connections: Connections },
    project: { readonly id: ProjectId; readonly title: string },
    current: { readonly labels: WorkflowSettingsChoices; readonly states: WorkflowSettingsChoices },
  ) {
    const { issues, connections } = services;
    const sql = yield* SqlClient.SqlClient;
    const { id } = project;
    const listed = yield* connections.list;
    const bindings = Object.entries({ ...listed.bindings, ...listed.accountBindings });
    const binding = bindings.find(([bound]) => bound === id)?.[1];
    const now = yield* listOf(issues, id, binding).pipe(Effect.orElseSucceed(() => null));

    const own = (listed.trackers.find(({ tracker }) => tracker === OWN)?.scopes ?? []).map(
      ({ key }) => key,
    );
    const uses = (prefix: string) =>
      bindings.filter(([, one]) => one.tracker === OWN && one.scope === prefix).length;
    const given = yield* sql<{ readonly prefix: string }>`
      SELECT DISTINCT prefix FROM ticket_import_numbers
    `;
    const used = new Set(
      [
        ...[...listed.trackers, ...(listed.accounts ?? [])].flatMap(({ scopes }) =>
          scopes.map(({ key }) => key),
        ),
        ...bindings.flatMap(([, one]) => issueTrackerBindingScopes(one)),
        ...given.map(({ prefix }) => prefix),
      ].map((prefix) => prefix.toUpperCase()),
    );

    const lists: Array<TicketList> = [];
    for (const prefix of own.toSorted((a, b) => uses(b) - uses(a))) {
      const has = yield* issues.candidates({ projectId: id, tracker: OWN, scope: prefix });
      lists.push({
        tracker: OWN,
        scope: prefix,
        isNew: false,
        labels: choices(has.labels.map(({ name }) => name)),
        states: choices((has.states ?? []).map(({ name }) => name)),
      });
    }
    for (const prefix of newPrefixes(project.title, used)) {
      lists.push({
        tracker: OWN,
        scope: prefix,
        isNew: true,
        labels: choices([]),
        states: choices(BuiltInIssueTracker.NEW_SCOPE_STATES),
      });
    }
    const { trackers } = yield* issues.projectTrackers(id);
    const github = trackers.find(({ tracker }) => tracker === GITHUB);
    const repository = github?.scopes[0];
    if (github !== undefined && repository !== undefined) {
      const at = { projectId: id, tracker: GITHUB, host: github.host, scope: repository };
      const read = (from: "tracker-labels" | "tracker-states") =>
        WorkflowSettings.trackerChoices(issues, { project: id, from }, at);
      const [labels, states] = samePlace(now, at)
        ? [current.labels, current.states]
        : yield* Effect.all([read("tracker-labels"), read("tracker-states")], {
            concurrency: "unbounded",
          });
      lists.push(small({ tracker: GITHUB, scope: repository, isNew: false, labels, states }));
    }
    if (now !== null && !lists.some((one) => samePlace(one, now))) {
      lists.push({ ...now, isNew: false, ...current });
    }
    return {
      now,
      bound: binding !== undefined,
      lists: onSeveral(binding) ? lists.filter((one) => samePlace(one, now)) : lists,
    } satisfies ProjectTickets;
  },
  Effect.orElseSucceed(() => null),
);

/** Moves a project to the list its owner picked, unless something has changed since or is at work. */
export const moveTickets = Effect.fn("ticketLists.moveTickets")(function* (
  { issues, connections }: { readonly issues: Issues; readonly connections: Connections },
  { project, tickets, from, labels }: TicketMove,
) {
  const sql = yield* SqlClient.SqlClient;
  const own = tickets.tracker === OWN;
  let moved: TicketsMoved = { state: "done" };
  const look = Effect.fnUntraced(function* (binding: IssueTrackerProjectBinding | undefined) {
    const now = yield* listOf(issues, project, binding).pipe(
      Effect.catchTags({ IssueUnavailableError: () => Effect.succeed(null) }),
    );
    const isThere = samePlace(now, tickets);
    if (!isThere) {
      // Only the owner's settings page binds a project to another tracker.
      const makes = own || (tickets.tracker === GITHUB && binding !== undefined);
      if (!makes || onSeveral(binding) || !samePlace(placeOf(binding), from)) {
        moved = { state: "elsewhere", now };
        return false;
      }
      const left = now === null ? GITHUB : IssueTrackerKind.make(now.tracker);
      const runs = yield* ticketRunsGoing(sql, project, left);
      if (runs > 0) {
        moved = { state: "busy", runs };
        return false;
      }
    }
    if (own) {
      yield* BuiltInIssueTracker.addScope(tickets.scope, 1);
      yield* BuiltInIssueTracker.addLabels(tickets.scope, labels);
    }
    return !isThere;
  });
  const binding = own ? { tracker: OWN, scope: tickets.scope } : null;
  yield* connections.bindProject({ projectId: project, binding }, (current) =>
    look(current).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  );
  return moved;
});
