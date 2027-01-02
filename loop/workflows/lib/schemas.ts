// What the ticket run's agents return and its steps journal.
import { WakeEvent } from "./wakes.ts";

/** A full commit id, as GitHub and the warden name a head. */
export const CommitId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

const PullNumber = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));

/** What a ticket asks Aristotle to check, as its planner read it there. */
const Asked = Schema.Struct({
  files: Schema.Array(Schema.String),
  /** Files the code needs, such as its headers and build files. */
  context: Schema.Array(Schema.String),
  /** Each thing to state, check or prove, in plain English. */
  properties: Schema.Array(Schema.String),
});
export type Asked = typeof Asked.Type;

/** The dispatcher's read of a ticket: whether the loop should build it, and how. */
export const Dispatch = Schema.Struct({
  decision: Schema.Literals(["build", "decline"]),
  /** What the builder should do, in a paragraph. */
  plan: Schema.String,
  /** Why, in a sentence. */
  reason: Schema.String,
  /** Only for a ticket that asks for them: a run before the build, and a proof of the finished PR. */
  spec: Schema.optional(Asked),
  proof: Schema.optional(Asked),
});
export type Dispatch = typeof Dispatch.Type;

/** What a builder hands back once its branch is pushed and its PR open. */
export const Built = Schema.Struct({
  pr: PullNumber,
  head: CommitId,
});
export type Built = typeof Built.Type;

/**
 * The builder's answer to one finding it was sent back, by the finding's number in its brief:
 * `fixed`, `rejected` as not a real problem, or `blocked` when nothing it can do from its box
 * settles it, which goes to the owner. It approves nothing.
 */
export const Answer = Schema.Struct({
  finding: PullNumber,
  answer: Schema.Literals(["fixed", "rejected", "blocked"]),
  /** Why, in a sentence. */
  reason: Schema.String,
});
export type Answer = typeof Answer.Type;

/** What a builder sent back hands in. A result stored before builders answered has no `answers`. */
export const Fixed = Schema.Struct({
  ...Built.fields,
  answers: Schema.optional(Schema.Array(Answer)),
});
export type Fixed = typeof Fixed.Type;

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
});
/** One in a late round, which names apart what holds the merge, its `findings`, and what doesn't. */
export const LateVerdict = Schema.Struct({
  ...Verdict.fields,
  small: Schema.optional(Schema.Array(Finding)),
});
export type Verdict = typeof LateVerdict.Type;

/** The warden's answer to a gate request. */
export const Gate = Schema.Struct({
  allow: Schema.Boolean,
  /** The audit record the warden made, which its `loop/gate` status names. */
  seq: Schema.NullOr(Schema.Number),
  reasons: Schema.Array(Schema.String),
  /**
   * All that stops it is that the owner's answer came from a device the warden takes none from.
   * Absent otherwise, and from a warden or a run from before it was told apart.
   */
  unlisted: Schema.optional(Schema.Literal(true)),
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

/** A failed check's log: its end, `cut` when that isn't all of it, or why it can't be read. */
export const JobLog = Schema.Union([
  Schema.Struct({ name: Schema.String, end: Schema.String, cut: Schema.Boolean }),
  Schema.Struct({ name: Schema.String, why: Schema.String }),
]);
export type JobLog = typeof JobLog.Type;

/**
 * The PR as read after a round's reviews. `sooner` marks a read by the version that asks when the
 * points stop falling, so a round a run in flight read before it never asks on its replay; `tells`,
 * likewise, one by the version that tells the project's dispatcher what the reviews found.
 */
export const Reviewed = Schema.Struct({
  ...Pull.fields,
  sooner: Schema.optional(Schema.Literal(true)),
  tells: Schema.optional(Schema.Literal(true)),
});

/** Where CI stands on a PR's head. `conflict`: no CI runs, since the PR conflicts with its base. */
export const Ci = Schema.Struct({
  head: CommitId,
  state: Schema.Literals(["pending", "passing", "failing", "closed", "conflict"]),
  failing: Schema.Array(Schema.String),
  /** Each check still waited for that isn't GitHub's own, with what it says. Absent when none is. */
  waiting: Schema.optional(Schema.Array(Schema.String)),
  /** GitHub hasn't worked out yet whether the PR conflicts with its base. */
  unsure: Schema.optional(Schema.Literal(true)),
  /** Last, as a long result is shown cut. Absent unless checks failed, and from an older read. */
  logs: Schema.optional(Schema.Array(JobLog)),
  /**
   * The builder's summary as the description had it then, null when it held none. The round's
   * reviewers check this text and the merge card shows it, whatever became of the description
   * since. Absent where no review can come next, and from an older read, whose reviewers got none.
   */
  summary: Schema.optional(
    Schema.NullOr(Schema.Struct({ changes: Schema.String, unsure: Schema.NullOr(Schema.String) })),
  ),
});
export type Ci = typeof Ci.Type;

/** How a merge went. Anything but `merged` merged nothing. */
export const Landed = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("merged"), sha: Schema.NullOr(Schema.String) }),
  Schema.Struct({ outcome: Schema.Literal("moved"), head: CommitId }),
  Schema.Struct({ outcome: Schema.Literal("closed") }),
  Schema.Struct({ outcome: Schema.Literal("conflict") }),
  /** The owner approved a newer text of the ticket since the reviews. */
  Schema.Struct({ outcome: Schema.Literal("ticket") }),
  /** GitHub refused while checks on the head, such as those leaving draft started, still run. */
  Schema.Struct({ outcome: Schema.Literal("checks"), why: Schema.String }),
  /** `gate` when it was the gate, asked again, that refused. */
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    why: Schema.String,
    gate: Schema.optional(Schema.Literal(true)),
    /** As the gate's. */
    unlisted: Schema.optional(Schema.Literal(true)),
  }),
]);
export type Landed = typeof Landed.Type;

/**
 * The ticket as the run first reads it. `messages` marks a run that gives its builder what its
 * dispatcher told it between steps, `approval` one that looks for the owner's changes to the
 * ticket, and `beside` one that reviews while the tests run, asks less of late rounds and asks the
 * owner about what its builder can't settle, so one from before any of them replays as it was.
 */
export const TicketFacts = Schema.Struct({
  key: Schema.String,
  displayKey: Schema.String,
  title: Schema.String,
  url: Schema.String,
  body: Schema.String,
  closed: Schema.Boolean,
  messages: Schema.optional(Schema.Literal(true)),
  /** When the owner's last Yes to the ticket was kept, read just before it; null without one. */
  approval: Schema.optional(Schema.NullOr(Schema.String)),
  beside: Schema.optional(Schema.Literal(true)),
});
export type TicketFacts = typeof TicketFacts.Type;

/**
 * Whether the head's screens were seen: why the owner is asked before the gate (`hold`), or null,
 * with a line for each reviewer. `moved` when the PR's head was no longer the one checked.
 */
export const PicturesCheck = Schema.Struct({
  moved: Schema.Boolean,
  hold: Schema.NullOr(Schema.String),
  points: Schema.Array(Schema.String),
});
export type PicturesCheck = typeof PicturesCheck.Type;
/** The builder's answer to whether an approved PR has a part worth proving. */
export const Offer = Schema.Struct({
  worth: Schema.Boolean,
  /** Why, in a sentence. */
  why: Schema.String,
  /** The files to prove, at least one of them the PR's: empty when nothing is worth proving. */
  files: Schema.Array(Schema.String),
  /** Unchanged files the code needs, such as its headers and build files. */
  context: Schema.Array(Schema.String),
  /** Each property in plain English. */
  properties: Schema.Array(Schema.String),
});
export type Offer = typeof Offer.Type;

/** The builder's reply to Aristotle's question: an answer, or the owner's to decide. */
export const ProofReply = Schema.Struct({
  decision: Schema.Literals(["answer", "owner"]),
  /** The answer, or for the owner the builder's recommendation. */
  answer: Schema.String,
  /** Why, in a sentence: for the owner, what the ticket leaves open. */
  why: Schema.String,
});
export type ProofReply = typeof ProofReply.Type;

const Outcome = Schema.Literals(["proved", "refuted", "in_progress", "unresolved", "unknown"]);

const Property = Schema.Struct({
  id: Schema.String,
  mark: Schema.String,
  name: Schema.String,
  outcome: Outcome,
  why: Schema.String,
});

/** How an Aristotle run ended, as the run keeps it. */
export const ProofResult = Schema.Struct({
  status: Schema.String,
  updated: Schema.NullOr(Schema.String),
  summary: Schema.String,
  url: Schema.NullOr(Schema.String),
  properties: Schema.Array(Property),
  /**
   * What it asked and got no answer to; absent when that can't be told, and from a result before it
   * was kept, or before one that left nothing said so.
   */
  left: Schema.optional(Schema.Array(Schema.String)),
});

/** A continued project before the send: its tasks, and its properties and questions as they stood. */
export const ProofBefore = Schema.NullOr(
  Schema.Struct({
    tasks: Schema.Array(Schema.String),
    properties: Schema.Array(Schema.Struct({ id: Schema.String, mark: Schema.String })),
    /** The ids of its questions with no answer; absent when Aristotle didn't list them. */
    questions: Schema.optional(Schema.Array(Schema.String)),
  }),
);

/** Why none can go: each problem, and for a run the ticket asks for, all of them in plain words. */
const ProofRefused = Schema.Struct({
  state: Schema.Literal("refused"),
  problems: Schema.Array(Schema.String),
  /** Absent for a builder's offer, and from a check before it was kept. */
  why: Schema.optional(Schema.String),
});

/**
 * An Aristotle project the settings name, as it stood when the run looked: `ready` for a proof, or
 * why none can go there now.
 */
export const ProofReady = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ready"),
    /** Changes whenever the project does. */
    seen: Schema.String,
    task: Schema.NullOr(Schema.String),
    updated: Schema.NullOr(Schema.String),
    url: Schema.NullOr(Schema.String),
    before: Schema.Struct({
      tasks: Schema.Array(Schema.String),
      properties: Schema.Array(Schema.Struct({ id: Schema.String, mark: Schema.String })),
      questions: Schema.optional(Schema.Array(Schema.String)),
    }),
    /** Its files that aren't as at the head (`Differs` in `proof.ts`). */
    older: Schema.Array(Schema.String),
    absent: Schema.Array(Schema.String),
    stale: Schema.Array(Schema.String),
    /** Why others may not be either, so that the result won't count; null when all are told. */
    unsure: Schema.NullOr(Schema.String),
    /** What Aristotle's CLI said of it: only for the owner, as it can name an account. */
    said: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    state: Schema.Literal("busy"),
    paused: Schema.Boolean,
    url: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ state: Schema.Literals(["unread", "gone"]), why: Schema.String }),
  ProofRefused,
]);
export type ProofReady = typeof ProofReady.Type;

/** What a run before the build found, whole, as the builder gets it. */
export const SpecResults = Schema.Struct({
  summary: Schema.String,
  /** Whether each property's own words were read, or only its name and what a result keeps. */
  whole: Schema.Boolean,
  properties: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      outcome: Schema.String,
      states: Schema.String,
      why: Schema.String,
      at: Schema.NullOr(Schema.String),
    }),
  ),
});
export type SpecResults = typeof SpecResults.Type;

/** Whose credits ran out: the organization's, or its member's own monthly budget. */
const Short = Schema.Literals(["organization", "member"]);

/** A proof's start: its project and task, or why it didn't start, or that the CLI can't say. */
export const ProofStarted = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("started"),
    project: Schema.String,
    task: Schema.NullOr(Schema.String),
    /** The project's page on Aristotle, and when it started; absent from an older start. */
    url: Schema.optional(Schema.NullOr(Schema.String)),
    at: Schema.optional(Schema.String),
    files: Schema.Union([
      Schema.Struct({ kind: Schema.Literals(["sent", "unsure"]) }),
      Schema.Struct({ kind: Schema.Literal("older"), why: Schema.String }),
    ]),
  }),
  /** `said` is the first line of what the CLI said of a send that failed, in both of these. */
  Schema.Struct({ state: Schema.Literal("unknown"), said: Schema.optional(Schema.String) }),
  /** Aristotle answered, and has no such project, so it didn't start. */
  Schema.Struct({
    state: Schema.Literal("absent"),
    said: Schema.optional(Schema.String),
    short: Schema.optional(Short),
  }),
  /** Nothing sent: the project the settings name changed since the run looked at it. */
  Schema.Struct({ state: Schema.Literal("changed") }),
  Schema.Struct({
    state: Schema.Literal("refused"),
    why: Schema.String,
    /** Set when it was for want of credits; absent from a start before that was told apart. */
    short: Schema.optional(Short),
  }),
]);

/**
 * Why a head's files weren't confirmed on Aristotle, or null when they were. A plain reason is
 * from a check that didn't wait, as every one was before they looked again.
 */
export const ProofMissing = Schema.NullOr(
  Schema.Union([
    Schema.String,
    Schema.Struct({
      why: Schema.String,
      /** Aristotle never said, at the last look, what the project holds. */
      unread: Schema.Boolean,
      /** Whether the proof still worked at the last look, and its page if that gave it. */
      stands: Schema.Literals(["working", "ended", "paused", "unknown"]),
      url: Schema.NullOr(Schema.String),
    }),
  ]),
);

/** What a run had cost when it was looked at, in small credits: its own, or its whole project's. */
const ProofCost = Schema.Struct({
  credits: Schema.Number,
  of: Schema.Literals(["run", "project"]),
});

/** How far a proof was when a watch looked: how many of its properties stood where. */
export const ProofProgress = Schema.Struct({
  proved: Schema.Number,
  refuted: Schema.Number,
  unresolved: Schema.Number,
  /** With no result yet. */
  open: Schema.Number,
  /** The project's others, which read as they did before this proof. */
  earlier: Schema.Number,
  /** How many of those are refuted; absent from a watch before it was kept. */
  earlierRefuted: Schema.optional(Schema.Number),
  /** When one of this proof's last changed, and when it looked, as ISO times. */
  changed: Schema.NullOr(Schema.String),
  at: Schema.String,
  /** What of this proof's is refuted, the newest first; absent, as the next three, from an older watch. */
  refutations: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        /** An earlier run refuted it, and this one hasn't changed that. */
        carried: Schema.optional(Schema.Literal(true)),
        /** What Aristotle says of it, for the first ones alone. */
        says: Schema.optional(
          Schema.Struct({
            states: Schema.String,
            why: Schema.String,
            at: Schema.NullOr(Schema.String),
            paths: Schema.Array(Schema.String),
            morePaths: Schema.Number,
          }),
        ),
      }),
    ),
  ),
  /** What it refuted at an earlier look and no longer does, and how that reads now. */
  back: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        /** Null when Aristotle lists it no more. */
        now: Schema.NullOr(Outcome),
      }),
    ),
  ),
  /** The rest of this proof's. */
  others: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, outcome: Outcome }))),
  /** Null when it couldn't be read. An older watch has none: it didn't ask, so nothing is said of it. */
  cost: Schema.optional(Schema.NullOr(ProofCost)),
});
export type ProofProgress = typeof ProofProgress.Type;

/** Whether Aristotle's credits are used up; null when it didn't tell. */
export const CreditsLeft = Schema.NullOr(Schema.Literals(["some", "none"]));

/**
 * What ended a look at a paused proof: it `went on`, credits `came` that its card didn't tell of, the
 * owner's card about it was `answered` or ran out, or its state stays `unsaid`, as with the login gone.
 */
export const PauseOver = Schema.Literals(["went on", "came", "answered", "unsaid"]);

/**
 * What ended the looks beside a card that asks whether to wait on: the proof `ended`, `paused` or
 * `asked` something, the other run in its project is `over`, or the card was `answered` or not.
 */
export const LateOver = Schema.Literals([
  "ended",
  "paused",
  "asked",
  "over",
  "answered",
  "unanswered",
]);

/**
 * What every watch keeps: how long it waited, and, since watches kept it, how long it might. `seen`
 * where it saw the run paused, so that a later one which doesn't find the run is an error.
 */
const watchedFor = {
  waited: Schema.Number,
  given: Schema.optional(Schema.Number),
  seen: Schema.optional(Schema.Literal(true)),
};
/** How far the proof was at a look that didn't find it ended. */
const far = {
  progress: Schema.optional(ProofProgress),
  /** What it had cost, where the rest couldn't be read; null when neither could. */
  cost: Schema.optional(Schema.NullOr(ProofCost)),
};
export const ProofFar = Schema.Struct(far);
export type ProofFar = typeof ProofFar.Type;

/** One watch of a proof: questions waiting, the run ended, or still going after so long. */
export const ProofWatched = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("asked"),
    questions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        content: Schema.String,
        suggestions: Schema.Array(Schema.String),
      }),
    ),
    /**
     * Marks a watch by the version that looks at the proof again before it asks whether to wait
     * on, so a run in flight that asked after an older watch does so on its replay too. "once" is a
     * look once a wait; true, the version before, was one after every question.
     */
    looks: Schema.optional(Schema.Literals([true, "once"])),
    ...watchedFor,
    ...far,
  }),
  Schema.Struct({ state: Schema.Literal("ended"), result: ProofResult, ...watchedFor }),
  /**
   * Aristotle paused it, with what it had by then. A watch from before the owner was asked about a
   * pause has it as `ended`, which its run goes on from.
   */
  Schema.Struct({
    state: Schema.Literal("paused"),
    result: ProofResult,
    why: Schema.NullOr(Schema.Literals(["credits", "budget", "check-in"])),
    /** Whether any credits were left, where Aristotle said and they can be what it waits for. */
    credits: CreditsLeft,
    /** Aristotle gave no properties, so the result says nothing of them. */
    unread: Schema.optional(Schema.Literal(true)),
    ...watchedFor,
    ...far,
  }),
  /** Not looked at: another ticket's run went into the project while this one was paused. */
  Schema.Struct({ state: Schema.Literal("overtaken") }),
  Schema.Struct({
    state: Schema.Literal("running"),
    url: Schema.optional(Schema.String),
    ...watchedFor,
    ...far,
  }),
]);

/** The files named that stay out, as Aristotle doesn't take their kind; absent when none does. */
const left = Schema.optional(Schema.Array(Schema.String));
/** What the run checked before asking to prove: the files it may send, or why none can go. */
export const ProofChecked = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ok"), bytes: Schema.Number, left }),
  Schema.Struct({ ...ProofRefused.fields, left }),
]);

/**
 * One proof as its run keeps it for the project's dispatcher: `sending` until it is known whether
 * it started, then `never` or `started`, and at last `ended`. `other` ran without the head's files,
 * and in what `lost` found, another ticket's can't be told apart.
 */
export const ProofRecord = Schema.Struct({
  purpose: Schema.Literals(["proof", "spec"]),
  ticket: Schema.String,
  head: Schema.String,
  files: Schema.Array(Schema.String),
  state: Schema.Literals(["sending", "never", "started", "other", "lost", "ended"]),
  /** Why it never started, or doesn't count; or that its send failed. None of the CLI's words. */
  why: Schema.optional(Schema.String),
  /**
   * The step that sent it last, when, and the Aristotle project it continues; absent from a proof
   * sent before this was kept.
   */
  sent: Schema.optional(
    Schema.Struct({
      step: Schema.String,
      at: Schema.String,
      into: Schema.optional(Schema.String),
    }),
  ),
  /** An earlier send of it into an Aristotle project, which may have gone in all the same. */
  lost: Schema.optional(Schema.Struct({ into: Schema.String, at: Schema.String })),
  /** Where it is on Aristotle, and how the project it continues stood before it. */
  on: Schema.optional(
    Schema.Struct({
      project: Schema.String,
      task: Schema.NullOr(Schema.String),
      url: Schema.NullOr(Schema.String),
      before: Schema.optional(
        Schema.Struct({
          properties: Schema.Array(Schema.Struct({ id: Schema.String, mark: Schema.String })),
          questions: Schema.NullOr(Schema.Array(Schema.String)),
          updated: Schema.optional(Schema.NullOr(Schema.String)),
          /** Those of its properties the run counts as this proof's: refuted, and never sent back. */
          carried: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
  /** What it found; `uncounted` is why that isn't taken as of this head. */
  result: Schema.optional(
    Schema.Struct({ ...ProofResult.fields, uncounted: Schema.optional(Schema.String) }),
  ),
  /** What it had cost, and when its run read that. */
  cost: Schema.optional(Schema.Struct({ ...ProofCost.fields, at: Schema.String })),
  /**
   * What the dispatcher was told is refuted while it goes on, and how often it was told. `next` is a
   * message not queued for it yet.
   */
  told: Schema.optional(
    Schema.Struct({
      times: Schema.Number,
      refuted: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      next: Schema.optional(WakeEvent),
    }),
  ),
  /** When this last changed. */
  at: Schema.String,
});
export type ProofRecord = typeof ProofRecord.Type;

/** The threads a project's dispatcher runs made, and the one it last worked in. */
export const DispatcherThreads = Schema.Struct({
  last: Schema.String,
  made: Schema.Array(Schema.String),
});
