// What the ticket run's agents return and its steps journal.

/** A full commit id, as GitHub and the warden name a head. */
export const CommitId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

const PullNumber = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));

/** The dispatcher's read of a ticket: whether the loop should build it, and how. */
export const Dispatch = Schema.Struct({
  decision: Schema.Literals(["build", "decline"]),
  /** What the builder should do, in a paragraph. */
  plan: Schema.String,
  /** Why, in a sentence. */
  reason: Schema.String,
  /** The checkout it read, for cleanup at the run's end. */
  worktree: Schema.String,
});
export type Dispatch = typeof Dispatch.Type;

/** What a builder hands back once its branch is pushed and its PR open. */
export const Built = Schema.Struct({
  pr: PullNumber,
  head: CommitId,
  /** The checkout it worked in, for cleanup at the run's end. */
  worktree: Schema.String,
});
export type Built = typeof Built.Type;

export const Finding = Schema.Struct({
  summary: Schema.String,
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
});
export type Finding = typeof Finding.Type;

/**
 * A reviewer's verdict on one head. The warden's gate counts a review step only when its result
 * is `{ verdict: "approve", head }` for the head it gates.
 */
export const Verdict = Schema.Struct({
  verdict: Schema.Literals(["approve", "changes"]),
  head: CommitId,
  findings: Schema.Array(Finding),
  worktree: Schema.String,
});
export type Verdict = typeof Verdict.Type;

/** The warden's answer to a gate request. */
export const Gate = Schema.Struct({
  allow: Schema.Boolean,
  /** The audit record the warden made, which its `loop/gate` status names. */
  seq: Schema.NullOr(Schema.Number),
  reasons: Schema.Array(Schema.String),
});
export type Gate = typeof Gate.Type;

/** A pull request as GitHub has it. */
export const Pull = Schema.Struct({
  number: PullNumber,
  state: Schema.Literals(["open", "closed", "merged"]),
  head: CommitId,
  headRef: Schema.String,
  /** `owner/name` of the repo the head branch is in. */
  headRepo: Schema.NullOr(Schema.String),
  base: Schema.String,
  url: Schema.String,
});
export type Pull = typeof Pull.Type;

/** Where CI stands on a PR's head. */
export const Ci = Schema.Struct({
  head: CommitId,
  state: Schema.Literals(["pending", "passing", "failing", "closed"]),
  failing: Schema.Array(Schema.String),
});
export type Ci = typeof Ci.Type;

/** How a merge went. Anything but `merged` merged nothing. */
export const Landed = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("merged"), sha: Schema.NullOr(Schema.String) }),
  Schema.Struct({ outcome: Schema.Literal("moved"), head: CommitId }),
  Schema.Struct({ outcome: Schema.Literal("closed") }),
  Schema.Struct({ outcome: Schema.Literal("conflict") }),
  Schema.Struct({ outcome: Schema.Literal("refused"), why: Schema.String }),
]);
export type Landed = typeof Landed.Type;

/** The ticket as the run reads it once. */
export const TicketFacts = Schema.Struct({
  key: Schema.String,
  displayKey: Schema.String,
  title: Schema.String,
  url: Schema.String,
  body: Schema.String,
  closed: Schema.Boolean,
});
export type TicketFacts = typeof TicketFacts.Type;
