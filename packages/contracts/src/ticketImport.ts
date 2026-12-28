/**
 * Bringing a Linear project's tickets over to V3 Studio's own tracker. One page of Settings follows
 * it: look at everything first, bring exactly that over, then, on its own, move the project across.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { IssueTrackerAccountId } from "./issue.ts";

/** One Linear project the server's Linear accounts can read. */
export const TicketImportSource = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  archived: Schema.Boolean,
  /** The prefixes its tickets' keys may start with. */
  prefixes: Schema.Array(Schema.String),
  workspace: Schema.String,
  /** The Linear account that reads it; absent for the first. */
  accountId: Schema.optionalKey(IssueTrackerAccountId),
});
export type TicketImportSource = typeof TicketImportSource.Type;

export const TicketImportSources = Schema.Struct({
  sources: Schema.Array(TicketImportSource),
  /** Why an account's projects are missing, in the server's words. */
  problems: Schema.Array(Schema.String),
});
export type TicketImportSources = typeof TicketImportSources.Type;

/** What tickets have in Linear that V3 Studio keeps no place for, as numbers of tickets. */
export const TicketImportLost = Schema.Struct({
  trash: NonNegativeInt,
  assignees: NonNegativeInt,
  dueDates: NonNegativeInt,
  priorities: NonNegativeInt,
  estimates: NonNegativeInt,
  cycles: NonNegativeInt,
  /** Emoji reactions, not tickets. */
  reactions: NonNegativeInt,
});
export type TicketImportLost = typeof TicketImportLost.Type;

export const TicketImportPreview = Schema.Struct({
  /** Tickets this would write: the new ones and the changed ones. */
  fresh: NonNegativeInt,
  changed: NonNegativeInt,
  unchanged: NonNegativeInt,
  /** Came over before and changed in V3 Studio since, so they are left as they are. */
  changedHere: NonNegativeInt,
  /** Their key is another ticket's here, or one V3 Studio can't give. */
  blocked: NonNegativeInt,
  /** Came over before to another project here, so they stay there. */
  elsewhere: NonNegativeInt,
  /** The tickets this would write, by the state they are in. */
  states: Schema.Array(Schema.Struct({ name: Schema.String, count: NonNegativeInt })),
  comments: NonNegativeInt,
  files: NonNegativeInt,
  lost: TicketImportLost,
  /** The number each prefix's next new ticket gets once these are over. */
  nextKeys: Schema.Array(Schema.String),
});
export type TicketImportPreview = typeof TicketImportPreview.Type;

export const TicketImportLeftReason = Schema.Literals([
  "changed-here",
  "changed-in-both",
  "number-taken",
  "unusable-key",
  "in-another-project",
]);
export type TicketImportLeftReason = typeof TicketImportLeftReason.Type;

export const TicketImportFileReason = Schema.Literals([
  "not-found",
  "refused",
  "unreachable",
  "too-large",
  "not-saved",
]);
export type TicketImportFileReason = typeof TicketImportFileReason.Type;

export const TicketImportResult = Schema.Struct({
  fresh: NonNegativeInt,
  changed: NonNegativeInt,
  unchanged: NonNegativeInt,
  trash: NonNegativeInt,
  left: Schema.Array(
    Schema.Struct({ key: Schema.String, title: Schema.String, reason: TicketImportLeftReason }),
  ),
  /** Files that could not be copied. Their tickets still point at Linear for them. */
  files: Schema.Array(
    Schema.Struct({ key: Schema.String, name: Schema.String, reason: TicketImportFileReason }),
  ),
  /** Tickets with more labels, links or related tickets than Linear gives at once. */
  cutShort: Schema.Array(Schema.Struct({ key: Schema.String, title: Schema.String })),
});
export type TicketImportResult = typeof TicketImportResult.Type;

export const TicketImport = Schema.Struct({
  projectId: ProjectId,
  /** The Linear project's name. */
  source: Schema.String,
  /** Its id, as `TicketImportSource` names it. */
  sourceId: Schema.String,
  /** `looking` reads Linear, `looked` has a preview, `bringing` writes, `brought` has a result. */
  step: Schema.Literals(["looking", "looked", "bringing", "brought"]),
  /** False for a `looking` or `bringing` that stopped and can go on. */
  running: Schema.Boolean,
  /** Why it stopped by itself. */
  problem: Schema.NullOr(Schema.String),
  /** While it rests for Linear's hourly limit, when it goes on. */
  restsUntil: Schema.NullOr(IsoDateTime),
  /** Tickets read from Linear, the ones in its trash among them. */
  read: NonNegativeInt,
  /** Of those, how many `bringing` has dealt with. */
  handled: NonNegativeInt,
  preview: Schema.NullOr(TicketImportPreview),
  result: Schema.NullOr(TicketImportResult),
  /** Workflow runs about a ticket of this project in Linear that have not ended. */
  runsGoing: NonNegativeInt,
  /** Whether the project uses V3 Studio's tracker now. */
  moved: Schema.Boolean,
  /** What going back would make the project's tracker, "" for none; null when there is no way back. */
  goBackTo: Schema.NullOr(Schema.String),
});
export type TicketImport = typeof TicketImport.Type;

export const TicketImportInput = Schema.Struct({
  /** Absent for the project whose tickets were looked at last. */
  projectId: Schema.optionalKey(ProjectId),
});
export type TicketImportInput = typeof TicketImportInput.Type;

export const TicketImportActInput = Schema.Struct({
  projectId: ProjectId,
  action: Schema.Union([
    /** Reads the Linear project from its start. Nothing here changes. */
    Schema.TaggedStruct("look", {
      sourceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
      accountId: Schema.optionalKey(IssueTrackerAccountId),
    }),
    Schema.TaggedStruct("stop", {}),
    /** Carries on what stopped, from where it was. */
    Schema.TaggedStruct("go-on", {}),
    /** Writes what the preview showed. */
    Schema.TaggedStruct("bring", {}),
    /** Makes V3 Studio's tracker the project's. */
    Schema.TaggedStruct("move", {}),
    /** Gives the project back the tracker it had before that. */
    Schema.TaggedStruct("go-back", {}),
  ]),
});
export type TicketImportActInput = typeof TicketImportActInput.Type;
export type TicketImportAction = TicketImportActInput["action"];

export class TicketImportError extends Schema.TaggedError<TicketImportError>()(
  "TicketImportError",
  { detail: TrimmedNonEmptyString, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}
