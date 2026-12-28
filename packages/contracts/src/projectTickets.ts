import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  IssueCapabilities,
  IssueListEntry,
  IssueScopeRef,
  IssueState,
  IssueTrackerKind,
} from "./issue.ts";
import { WorkflowRunStatus } from "./workflow.ts";

/** The newest workflow run about a ticket. */
export const ProjectTicketRun = Schema.Struct({
  runId: TrimmedNonEmptyString,
  title: Schema.String,
  status: WorkflowRunStatus,
  detail: Schema.NullOr(Schema.String),
  /** The run, or one it started, waits on a person. */
  needsYou: Schema.Boolean,
});
export type ProjectTicketRun = typeof ProjectTicketRun.Type;

/** A pull request a ticket has: the newest its runs touched, or the one its text names. */
export const ProjectTicketPullRequest = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: Schema.NullOr(TrimmedNonEmptyString),
});
export type ProjectTicketPullRequest = typeof ProjectTicketPullRequest.Type;

export const ProjectTicket = Schema.Struct({
  ...IssueListEntry.fields,
  run: Schema.NullOr(ProjectTicketRun),
  pullRequest: Schema.NullOr(ProjectTicketPullRequest),
});
export type ProjectTicket = typeof ProjectTicket.Type;

/** One state's tickets, newest change first. */
export const ProjectTicketGroup = Schema.Struct({
  state: IssueState,
  /** How many tickets are in the state, or null from a tracker that gives no totals. */
  count: Schema.NullOr(NonNegativeInt),
  /** Empty for a closed state of V3 Studio's own tracker until `cursor` is read. */
  tickets: Schema.Array(ProjectTicket),
  /** Where the state's tickets carry on; groups read together share one. Null once whole. */
  cursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type ProjectTicketGroup = typeof ProjectTicketGroup.Type;

export const ProjectTicketsInput = Schema.Struct({
  /** `NO_PROJECT_ID` asks for the tickets that belong to none. */
  projectId: ProjectId,
  /** Which of the project's trackers, by host. Absent means the one chosen for the project. */
  host: Schema.optional(TrimmedNonEmptyString),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** Label names a ticket must carry, every one of them. */
  labels: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(20),
    ),
  ),
  /** Reads on from a group; the answer then holds only the groups that read adds to. */
  cursor: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(16_384))),
  refresh: Schema.optional(Schema.Boolean),
});
export type ProjectTicketsInput = typeof ProjectTicketsInput.Type;

/** One project's tickets by state, in its tracker's workflow order. */
export const ProjectTicketsResult = Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  /** The project's trackers, the one chosen for it first. Empty when it has none. */
  trackers: Schema.Array(Schema.Struct({ tracker: IssueTrackerKind, host: TrimmedNonEmptyString })),
  /** The tracker these tickets are from. */
  host: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: Schema.NullOr(IssueCapabilities),
  /** Where a new ticket can go and whose labels a filter offers, the default first. */
  scopes: Schema.Array(IssueScopeRef),
  groups: Schema.Array(ProjectTicketGroup),
  /** What could not be read; the groups hold the rest. */
  errors: Schema.Array(TrimmedNonEmptyString),
  /** How many of V3 Studio's own tickets belong to no project. */
  withoutProject: NonNegativeInt,
});
export type ProjectTicketsResult = typeof ProjectTicketsResult.Type;
