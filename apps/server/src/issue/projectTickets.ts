/**
 * One project's tickets grouped by state, as the Tickets view shows them. V3 Studio's own are
 * counted and paged by the database, so a project with thousands costs no more than a small one.
 * Another tracker gives neither totals nor a listing by state, so its open and closed issues are
 * read a page at a time and grouped here.
 */
import {
  IssueOperationError,
  IssueRef,
  IssueTrackerKind,
  NO_PROJECT_ID,
  type IssueError,
  type IssueLinkedPullRequest,
  type IssueListEntry,
  type IssueState,
} from "@t3tools/contracts/issue";
import type {
  ProjectTicket,
  ProjectTicketGroup,
  ProjectTicketPullRequest,
  ProjectTicketRun,
  ProjectTicketsInput,
  ProjectTicketsResult,
} from "@t3tools/contracts/projectTickets";
import { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { WorkflowReferenceKind, type WorkflowRunStatus } from "@t3tools/contracts/workflow";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { issueReference } from "../workflows/runReferences.ts";
import { runKeysOf } from "./broughtOverKeys.ts";
import * as BuiltInIssueTracker from "./BuiltInIssueTracker.ts";
import type { IssueService } from "./IssueService.ts";

const STATE_PAGE = 50;
const OPEN_PAGE = 100;
const CLOSED_PAGE = 50;

/** Where a group carries on: a place in one state of our own, or another tracker's own cursors. */
const Cursor = Schema.Union([
  Schema.Struct({ state: Schema.String, offset: Schema.Int }),
  Schema.Struct({
    category: Schema.Literals(["open", "closed"]),
    cursors: Schema.Record(Schema.String, Schema.String),
  }),
]);
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));
const encodeCursor = (cursor: typeof Cursor.Type) => JSON.stringify(cursor);

type Row = IssueListEntry & {
  readonly linkedPullRequests?: ReadonlyArray<IssueLinkedPullRequest>;
};

interface TicketWork {
  readonly run: ProjectTicketRun;
  readonly pullRequest: ProjectTicketPullRequest | null;
}

const decodePullRequestAddress = Schema.decodeUnknownOption(Schema.fromJsonString(PullRequestRef));

/**
 * The newest run started for each ticket, and the newest pull request its runs touched, by the
 * keys runs keep an issue under. A run that only passed by, such as a sweep over every ticket, is
 * not the ticket's.
 */
const workOf = Effect.fn("projectTickets.workOf")(function* (tickets: ReadonlyArray<IssueRef>) {
  const found = new Map<string, TicketWork>();
  if (tickets.length === 0) return found;
  const sql = yield* SqlClient.SqlClient;
  const named = yield* runKeysOf(
    sql,
    tickets.map((ticket) => [issueReference(ticket).key, ticket.projectId]),
  );
  const rows = yield* sql<{
    readonly ticket: string;
    readonly run_id: string;
    readonly title: string;
    readonly status: WorkflowRunStatus;
    readonly detail: string | null;
    readonly needs_you: number;
    readonly address_json: string | null;
    readonly url: string | null;
  }>`
    WITH RECURSIVE named (ticket, key, workspace) AS (
      SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(${BuiltInIssueTracker.jsonList(named)})
    ), ticket_runs AS (
      SELECT n.ticket, r.run_id FROM named n JOIN workflow_runs r ON r.subject_key = n.key
      WHERE r.subject_kind = ${WorkflowReferenceKind.issue} AND NOT EXISTS (
        SELECT 1 FROM builtin_issue_workspaces w WHERE w.workspace <> n.workspace
          AND w.project_id = json_extract(r.subject_json, '$.address.projectId'))
      UNION
      SELECT n.ticket, ref.run_id FROM named n JOIN workflow_run_references ref ON ref.key = n.key
      WHERE ref.kind = ${WorkflowReferenceKind.issue} AND ref.origin = 'trigger'
        AND NOT EXISTS (
          SELECT 1 FROM builtin_issue_workspaces w WHERE w.workspace <> n.workspace
            AND w.project_id = json_extract(ref.address_json, '$.projectId'))
    ), newest AS (
      SELECT t.ticket, r.run_id, r.title, r.status, r.detail,
        ROW_NUMBER() OVER (PARTITION BY t.ticket ORDER BY r.started_at DESC, r.rowid DESC) AS place
      FROM ticket_runs t JOIN workflow_runs r ON r.run_id = t.run_id
      WHERE r.parent_run_id IS NULL AND r.status <> 'skipped'
    ), below (top, run_id, status) AS (
      SELECT run_id, run_id, 'top' FROM newest WHERE place = 1
      UNION
      SELECT b.top, r.run_id, r.status FROM below b JOIN workflow_runs r ON r.parent_run_id = b.run_id
    )
    SELECT n.ticket, n.run_id, n.title, n.status, n.detail, pr.address_json, pr.url,
      EXISTS (
        SELECT 1 FROM below b WHERE b.top = n.run_id AND (b.status = 'paused' OR EXISTS (
          SELECT 1 FROM workflow_waits w WHERE w.run_id = b.run_id
            AND w.request_json IS NOT NULL AND w.signalled_at IS NULL
        ))
      ) AS needs_you
    FROM newest n
    LEFT JOIN workflow_run_references pr ON pr.rowid = (
      SELECT MAX(p.rowid) FROM ticket_runs t
      JOIN workflow_run_references p ON p.run_id = t.run_id
      WHERE t.ticket = n.ticket AND p.kind = ${WorkflowReferenceKind.pullRequest}
    )
    WHERE n.place = 1
  `;
  for (const row of rows) {
    const address =
      row.address_json === null
        ? undefined
        : Option.getOrUndefined(decodePullRequestAddress(row.address_json));
    found.set(row.ticket, {
      run: {
        runId: row.run_id,
        title: row.title,
        status: row.status,
        detail: row.detail,
        needsYou: row.needs_you === 1,
      },
      pullRequest:
        address?.host === undefined
          ? null
          : {
              host: address.host,
              repository: address.repository,
              number: address.number,
              url: row.url?.trim() || null,
            },
    });
  }
  return found;
});

/** The pull request a ticket's own text names last, for one that no run opened. */
const namedPullRequest = (row: Row): ProjectTicketPullRequest | null => {
  const last = row.linkedPullRequests?.at(-1);
  const host = last === undefined ? undefined : parseUrl(last.url)?.host;
  return last === undefined || !host
    ? null
    : { host, repository: last.repository, number: last.number, url: last.url };
};

const withWork = Effect.fn("projectTickets.withWork")(function* (rows: ReadonlyArray<Row>) {
  const keys = rows.map((row) => issueReference(row).key);
  const work = yield* workOf(rows).pipe(
    // The tickets are what the view is for; it shows them without their runs over not at all.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the workflow runs of a project's tickets", { cause }).pipe(
        Effect.as(new Map<string, TicketWork>()),
      ),
    ),
  );
  return rows.map(({ linkedPullRequests: _, ...row }, index): ProjectTicket => {
    const own = work.get(keys[index]!);
    return {
      ...row,
      run: own?.run ?? null,
      pullRequest: own?.pullRequest ?? namedPullRequest(rows[index]!),
    };
  });
});

type Issues = IssueService["Service"];
type Filters = Pick<ProjectTicketsInput, "projectId" | "query" | "labels">;

const ownPage = Effect.fn("projectTickets.ownPage")(function* (
  issues: Issues,
  filters: Filters,
  { state, count }: { readonly state: IssueState; readonly count: number },
  offset: number,
) {
  const rows = yield* issues.ownTicketsInState({
    ...filters,
    state: state.name,
    offset,
    limit: STATE_PAGE,
  });
  const next = offset + rows.length;
  return {
    state,
    count,
    tickets: yield* withWork(rows),
    cursor:
      rows.length > 0 && next < count ? encodeCursor({ state: state.name, offset: next }) : null,
  } satisfies ProjectTicketGroup;
});

const ownGroups = Effect.fn("projectTickets.ownGroups")(function* (
  issues: Issues,
  filters: Filters,
  cursor: { readonly state: string; readonly offset: number } | undefined,
) {
  const counts = yield* issues.ownTicketCounts(filters);
  if (cursor !== undefined) {
    const wanted = counts.find(({ state }) => state.name === cursor.state);
    return wanted === undefined ? [] : [yield* ownPage(issues, filters, wanted, cursor.offset)];
  }
  return yield* Effect.forEach(counts, (group) =>
    group.count === 0
      ? Effect.succeed<ProjectTicketGroup>({ ...group, tickets: [], cursor: null })
      : group.state.category === "closed"
        ? Effect.succeed<ProjectTicketGroup>({
            ...group,
            tickets: [],
            cursor: encodeCursor({ state: group.state.name, offset: 0 }),
          })
        : ownPage(issues, filters, group, 0),
  );
});

/** The states in the tracker's own order when one of the issues tells it, then any other seen. */
const statesInOrder = (told: ReadonlyArray<IssueState>, rows: ReadonlyArray<IssueListEntry>) => {
  const states = new Map(told.map((state) => [state.name, state]));
  for (const row of rows) if (!states.has(row.state.name)) states.set(row.state.name, row.state);
  return [...states.values()].toSorted(
    (a, b) => Number(a.category === "closed") - Number(b.category === "closed"),
  );
};

const foreignPage = Effect.fn("projectTickets.foreignPage")(function* (
  issues: Issues,
  { projectId, query, labels }: Filters,
  tracker: { readonly tracker: IssueTrackerKind; readonly host: string },
  category: "open" | "closed",
  options: {
    readonly cursors?: Readonly<Record<string, string>>;
    readonly refresh?: boolean | undefined;
  },
) {
  const result = yield* issues.list({
    projectId,
    host: tracker.host,
    state: category,
    limit: category === "open" ? OPEN_PAGE : CLOSED_PAGE,
    ...(query === undefined ? {} : { query }),
    ...(labels === undefined ? {} : { labels }),
    ...(options.cursors === undefined ? {} : { cursors: options.cursors }),
    ...(options.refresh === true ? { refresh: true } : {}),
  });
  const unreadable = result.trackers.find(
    (candidate) => candidate.host === tracker.host && !candidate.configured,
  );
  // A tracker that cannot search is narrowed here instead, as the Issues list does it.
  const needle = query?.toLowerCase();
  const narrows =
    needle !== undefined &&
    result.trackers.find((candidate) => candidate.host === tracker.host)?.capabilities?.search !==
      true;
  return {
    category,
    rows: narrows
      ? result.entries.filter((entry) =>
          `${entry.displayKey} ${entry.title}`.toLowerCase().includes(needle),
        )
      : result.entries,
    cursor:
      Object.keys(result.nextCursors).length === 0
        ? null
        : encodeCursor({ category, cursors: result.nextCursors }),
    errors: [
      ...(unreadable?.detail ? [unreadable.detail] : []),
      ...result.errors.map((error) => error.message),
    ],
  };
});

type ForeignPage = Effect.Success<ReturnType<typeof foreignPage>>;

const groupForeign = Effect.fn("projectTickets.groupForeign")(function* (
  pages: ReadonlyArray<ForeignPage>,
  told: ReadonlyArray<IssueState>,
) {
  const rows = yield* withWork(pages.flatMap((page) => page.rows));
  const byState = Map.groupBy(rows, (row) => row.state.name);
  return statesInOrder(told, rows).flatMap((state): ReadonlyArray<ProjectTicketGroup> => {
    const page = pages.find((candidate) => candidate.category === state.category);
    if (page === undefined) return [];
    return [
      {
        state,
        count: null,
        tickets: byState.get(state.name) ?? [],
        cursor: page.cursor,
      },
    ];
  });
});

const foreignGroups = Effect.fn("projectTickets.foreignGroups")(function* (
  issues: Issues,
  filters: Filters,
  tracker: { readonly tracker: IssueTrackerKind; readonly host: string },
  refresh: boolean | undefined,
) {
  const pages = yield* Effect.all(
    [
      foreignPage(issues, filters, tracker, "open", { refresh }),
      foreignPage(issues, filters, tracker, "closed", { refresh }),
    ],
    { concurrency: 2 },
  );
  // Most trackers name their states only with an issue, so one issue is read for all of them.
  const first = pages.flatMap((page) => page.rows)[0];
  const told =
    first === undefined
      ? []
      : yield* issues.detail(issueRefOf(first)).pipe(
          Effect.map((detail) => detail.states),
          Effect.orElseSucceed((): ReadonlyArray<IssueState> => []),
        );
  return {
    groups: yield* groupForeign(pages, told),
    errors: [...new Set(pages.flatMap((page) => page.errors))],
  };
});

const issueRefOf = ({ projectId, tracker, host, scope, key }: IssueListEntry): IssueRef => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

export const readProjectTickets = Effect.fn("projectTickets.read")(function* (
  issues: Issues,
  input: ProjectTicketsInput,
): Effect.fn.Return<ProjectTicketsResult, IssueError, SqlClient.SqlClient> {
  const cursor = input.cursor === undefined ? Option.none() : decodeCursor(input.cursor);
  if (input.cursor !== undefined && Option.isNone(cursor)) {
    return yield* new IssueOperationError({
      operation: "projectTickets",
      detail: "The next tickets could not be read. Refresh the list.",
    });
  }
  const { title, trackers } = yield* issues.projectTrackers(input.projectId);
  const host = input.host?.trim().toLowerCase();
  const shown = trackers.find((tracker) => tracker.host.toLowerCase() === host) ?? trackers[0];
  const filters = { projectId: input.projectId, query: input.query, labels: input.labels };
  const at = Option.getOrUndefined(cursor);
  const read =
    shown === undefined
      ? { groups: [], errors: [] }
      : shown.tracker === BuiltInIssueTracker.KIND
        ? {
            groups: yield* ownGroups(
              issues,
              filters,
              at !== undefined && "state" in at ? at : undefined,
            ),
            errors: [],
          }
        : at !== undefined && "category" in at
          ? yield* foreignPage(issues, filters, shown, at.category, { cursors: at.cursors }).pipe(
              Effect.flatMap((page) =>
                Effect.map(groupForeign([page], []), (groups) => ({
                  groups,
                  errors: page.errors,
                })),
              ),
            )
          : yield* foreignGroups(issues, filters, shown, input.refresh);
  const unplaced = yield* issues.ownTicketCounts({ projectId: NO_PROJECT_ID }).pipe(
    Effect.map((counts) => counts.reduce((sum, { count }) => sum + count, 0)),
    Effect.orElseSucceed(() => 0),
  );
  return {
    projectId: input.projectId,
    projectTitle: title,
    trackers: trackers.map((tracker) => ({ tracker: tracker.tracker, host: tracker.host })),
    host: shown?.host ?? null,
    capabilities: shown?.capabilities ?? null,
    scopes: (shown?.scopes ?? []).map((scope) => ({
      projectId: input.projectId,
      tracker: shown!.tracker,
      host: shown!.host,
      scope,
    })),
    ...read,
    withoutProject: unplaced,
  };
});
