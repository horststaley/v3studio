import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The loop's workflow that opens the Studio chat: a server without it has none to offer. */
export const STUDIO_WORKFLOW = "loop-studio";
/** The loop's workflow that asks the owner for a project's changes on a card. */
export const STUDIO_CHANGE_WORKFLOW = "loop-studio-change";

/** The pages the Studio chat links to, by the web app's names for them: all in Settings but Usage. */
export const StudioPage = Schema.Literals([
  "general",
  "appearance",
  "chat",
  "diffs",
  "keybindings",
  "threads",
  "providers",
  "source-control",
  "worktrees",
  "projects",
  "connections",
  "access",
  "logins",
  "secrets",
  "tools",
  "maintenance",
  "labs",
  "about",
  "archived",
  "voice",
  "browser",
  "devices",
  "scheduled-tasks",
  "workflows",
  "diagnostics",
  "usage",
]);
export type StudioPage = typeof StudioPage.Type;

/**
 * The loop's settings of a project that the Studio chat may change, by their fields' keys: `now`, at
 * once, or `yes`, once the owner says yes on a card. It only links to every other. The server holds
 * the chat to this, and the loop holds the card's run to it.
 */
export const STUDIO_PROJECT_FIELDS: Readonly<Record<string, "now" | "yes">> = {
  // When the owner hears from a project, and nothing about its work.
  dispatcher_digest: "now",
  dispatcher_digest_times: "now",
  dispatcher_weekly: "now",
  dispatcher_weekly_day: "now",
  dispatcher_weekly_time: "now",
  dispatcher_zone: "now",
  // Reviewers, models and their reasoning, rounds and waiting times.
  dispatch: "yes",
  builder: "yes",
  reviewers: "yes",
  review_order: "yes",
  rounds: "yes",
  dispatcher_model: "yes",
  timeout_dispatch: "yes",
  timeout_build: "yes",
  timeout_review: "yes",
  timeout_question: "yes",
  ci_poll: "yes",
  ci_polls: "yes",
  prove_wait: "yes",
  prove_watch: "yes",
};

/** Who set a change back, and when. */
export const StudioUndone = Schema.Struct({ at: Schema.String, by: Schema.String });
export type StudioUndone = typeof StudioUndone.Type;

/** One setting the Studio chat changed, as its row shows it. */
export const StudioChange = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The setting's title, as its page has it. */
  title: Schema.String,
  /** The project whose workflow setting it is; absent for one of the whole server. */
  project: Schema.optionalKey(Schema.String),
  /** The two values, in words. */
  before: Schema.String,
  after: Schema.String,
  changedAt: Schema.String,
  /** Null while the change stands, or something else changed the setting since. */
  undone: Schema.NullOr(StudioUndone),
});
export type StudioChange = typeof StudioChange.Type;

export const StudioChangesInput = Schema.Struct({});
/** The newest changes first, as many as the chat's rows need. */
export const StudioChanges = Schema.Struct({ changes: Schema.Array(StudioChange) });
export type StudioChanges = typeof StudioChanges.Type;

export const StudioOpenInput = Schema.Struct({});
export const StudioOpenResult = Schema.Struct({ threadId: ThreadId });
export type StudioOpenResult = typeof StudioOpenResult.Type;

export const StudioUndoInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type StudioUndoInput = typeof StudioUndoInput.Type;

/** Why the chat can't be opened, or a change can't be made or undone, in words for the owner. */
export class StudioError extends Schema.TaggedError<StudioError>()("StudioError", {
  message: Schema.String,
}) {}
