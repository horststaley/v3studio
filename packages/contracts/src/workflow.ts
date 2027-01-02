import * as Schema from "effect/Schema";

import { IssueRef } from "./issue.ts";
import { WorkflowAgentRole } from "./orchestrationV2.ts";
import { PullRequestRef } from "./pullRequest.ts";

/** What the name of a pool starts with where the loop's proofs take turns in one Aristotle project. */
export const PROOF_TURNS = "aristotle-project/";

export const WorkflowRunStatus = Schema.Literals([
  "running",
  "waiting",
  "paused",
  "completed",
  "stopped",
  /** Ended by the workflow as not its to do. Lists leave these out unless asked. */
  "skipped",
  "cancelled",
]);
export type WorkflowRunStatus = typeof WorkflowRunStatus.Type;

/**
 * The one thing a run is about, as the workflow declared it: an issue, a pull request, a thread
 * or a web address. Its `kind`, `key` and `address` read as a `WorkflowRunReference`'s.
 */
export const WorkflowRunSubject = Schema.Struct({
  kind: Schema.String,
  key: Schema.String,
  address: Schema.Json,
  /** Empty until something that touched it knew its title. */
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
});
export type WorkflowRunSubject = typeof WorkflowRunSubject.Type;

/**
 * Where a run is, in a line: how many of its steps finished and failed, and the step it is on
 * now. Lists draw progress from it without reading each run's steps.
 */
export const WorkflowRunProgress = Schema.Struct({
  done: Schema.Number,
  failed: Schema.Number,
  /** The step started last, with what kind it is and where it stands. */
  step: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      /** The step in words, as its workflow titled it. Absent for a step with no title. */
      title: Schema.optional(Schema.String),
      kind: Schema.String,
      status: Schema.String,
      startedAt: Schema.String,
      /** The heading it sits under, such as a review round. */
      group: Schema.optional(Schema.String),
      /** For a sleep still under way, when it wakes. Absent from an older server. */
      wakesAt: Schema.optional(Schema.String),
    }),
  ),
  /**
   * The step that failed last, when one has: with steps in parallel, `step` can be another still
   * under way. Absent from a server older than it.
   */
  failedStep: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      title: Schema.optional(Schema.String),
      kind: Schema.optional(Schema.String),
    }),
  ),
});
export type WorkflowRunProgress = typeof WorkflowRunProgress.Type;

export const WorkflowRun = Schema.Struct({
  runId: Schema.String,
  workflow: Schema.String,
  version: Schema.Number,
  title: Schema.String,
  status: WorkflowRunStatus,
  /**
   * Why it is paused, what it waits on, or how it ended: for a completed run, what it came to in
   * the words its workflow gives, or null.
   */
  detail: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.Json),
  /** How many times in a row it has been paused by a failing step. */
  pauses: Schema.Number,
  /** Its version is no longer registered, so it cannot go on until that version is back. */
  retired: Schema.Boolean,
  /** When a paused run is resumed without anyone asking; null when it waits for a person. */
  resumesAt: Schema.NullOr(Schema.String),
  /** The run that invoked this one and waits for it; null for a run started by itself. */
  parentRunId: Schema.NullOr(Schema.String),
  /** The step of that run this one was invoked as. */
  parentStep: Schema.NullOr(Schema.String),
  /** What the workflow tagged the run with, for filtering. Absent for a run with no tags. */
  tags: Schema.optional(Schema.Array(Schema.String)),
  /** What the run is about. Absent for a run that declared nothing. */
  subject: Schema.optional(WorkflowRunSubject),
  /** In lists only: where the run is. Absent for a run with no steps yet. */
  progress: Schema.optional(WorkflowRunProgress),
  /**
   * In lists only: the thread of its latest agent step, for a run whose subject names no project,
   * so a list can tell its project by that thread's. A dispatcher's run has the
   * one its subject names until then.
   */
  thread: Schema.optional(
    Schema.Struct({ threadId: Schema.String, environmentId: Schema.NullOr(Schema.String) }),
  ),
  /** A person started it from a client. Absent for every other run, and from an older server. */
  byHand: Schema.optional(Schema.Boolean),
  startedAt: Schema.String,
  updatedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
});
export type WorkflowRun = typeof WorkflowRun.Type;

/**
 * A picture an agent of the step took, from a loop box's browser. The server, not the agent,
 * recorded who took it, the commit its checkout started at and when; the agent set only the
 * caption and view. `attachmentId` is a PNG among the server's attachments.
 */
export const WorkflowStepPicture = Schema.Struct({
  attachmentId: Schema.String,
  caption: Schema.String,
  view: Schema.String,
  /** The role the step's agent had, such as `builder` or `reviewer`. */
  role: Schema.String,
  /** The commit the step's checkout started at; null where the server couldn't read it. */
  commit: Schema.NullOr(Schema.String),
  takenAt: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});
export type WorkflowStepPicture = typeof WorkflowStepPicture.Type;

export const WorkflowStep = Schema.Struct({
  name: Schema.String,
  // A sleep's `detail` is when it wakes, as an ISO time. A `queue` step waits for a place in a pool.
  kind: Schema.Literals(["step", "wait", "agent", "ask", "sleep", "queue"]),
  status: Schema.Literals(["running", "completed", "failed"]),
  attempts: Schema.Number,
  detail: Schema.NullOr(Schema.String),
  /** The thread an agent step ran in. */
  threadId: Schema.NullOr(Schema.String),
  /** The linked environment that thread is in; null when it is this one. */
  environmentId: Schema.NullOr(Schema.String),
  /** What it produced: a step's value, an agent's data or reply, the answer to a question. */
  result: Schema.NullOr(Schema.Json),
  /** For a question, what `ask` was given: its title, choices, kind and data. */
  request: Schema.optional(Schema.Json),
  /**
   * For a question, which asking of it `request` is. Its answer in `result` names the same one;
   * absent for a question that closed before askings were named.
   */
  asking: Schema.optional(Schema.String),
  /** What an agent said in closing, when its result is data and not that reply. */
  said: Schema.NullOr(Schema.String),
  /** For a `queue` step still waiting, how many asked for a place in its pool before it. */
  ahead: Schema.optional(Schema.Number),
  /**
   * The step in words, as its workflow titled it. Its `name` stays what replays and services key
   * on. This and the fields below are the workflow's text: plain, one line, and cut short.
   */
  title: Schema.optional(Schema.String),
  /** What it was asked to do, in words, from its start: the build a ticket asks for. */
  task: Schema.optional(Schema.String),
  /** The points under its task, such as the findings a fix works on. */
  taskPoints: Schema.optional(Schema.Array(Schema.String)),
  /** What it came to, in words, once it completed. */
  outcome: Schema.optional(Schema.String),
  /** The points under its outcome, such as a reviewer's findings, one line each. */
  points: Schema.optional(Schema.Array(Schema.String)),
  /** The heading it sits under, such as a review round. */
  group: Schema.optional(Schema.String),
  /** What it and the steps that run at the same time under the same words are called: "2 reviews". */
  together: Schema.optional(Schema.String),
  /** What waits for it to complete, such as the next reviewer: "Waits for reviewer 1". */
  waiting: Schema.optional(
    Schema.Array(Schema.Struct({ title: Schema.String, note: Schema.String })),
  ),
  /**
   * The part of the run it belongs to: steps in a row under the same words are one row, folded
   * until it is opened.
   */
  section: Schema.optional(Schema.String),
  /**
   * What its section reads as once it failed, or its run stopped partway through it, so it doesn't
   * say it goes on.
   */
  sectionStopped: Schema.optional(Schema.String),
  /** Bookkeeping a person need not follow: shown only among all the steps, unless it fails. */
  bookkeeping: Schema.optional(Schema.Boolean),
  /** The pictures its agent took and the server kept, oldest first. */
  pictures: Schema.optional(Schema.Array(WorkflowStepPicture)),
  /** One plain line on the pictures the server refused or that never arrived whole. */
  picturesRefused: Schema.optional(Schema.String),
  startedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
});
export type WorkflowStep = typeof WorkflowStep.Type;

const WORKFLOW_NAME_HEX = /^[0-9a-f]{12,}$/;

/**
 * A step's name as words, for a step its workflow gave no title: `review/1/kimi` reads "Review 1 ·
 * kimi", or "review 1 · kimi" inside a sentence. A commit in a name shows as its first seven characters.
 */
export function readableWorkflowStepName(name: string, sentenceStart = true): string {
  const parts: string[] = [];
  for (const segment of name.split("/")) {
    const words = WORKFLOW_NAME_HEX.test(segment)
      ? segment.slice(0, 7)
      : segment
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .replace(/[_-]+/g, " ")
          .trim();
    if (words === "") continue;
    if (/^\d+$/.test(words) && parts.length > 0) parts[parts.length - 1] += ` ${words}`;
    else parts.push(words);
  }
  const line = parts.join(" · ");
  if (line === "") return name;
  return sentenceStart ? `${line.charAt(0).toUpperCase()}${line.slice(1)}` : line;
}

// Bookkeeping still under way after this long is stuck, and shows. A sleep is stuck once it is
// this long past when it was to wake.
const WORKFLOW_STUCK_MS = 2 * 60_000;

/** Whether a step still under way at `nowMs` has gone on so long that it must show. */
const workflowStepStuck = (
  step: Pick<WorkflowStep, "kind" | "status" | "detail" | "startedAt">,
  nowMs: number,
): boolean => {
  if (step.status !== "running") return false;
  const wakes = step.kind === "sleep" && step.detail !== null ? Date.parse(step.detail) : NaN;
  return Number.isFinite(wakes)
    ? nowMs - wakes >= WORKFLOW_STUCK_MS
    : nowMs - Date.parse(step.startedAt) >= WORKFLOW_STUCK_MS;
};

/**
 * Whether a step shows where a run is read without all its steps: bookkeeping does only once it
 * fails or is stuck.
 */
export const workflowStepShown = (
  step: Pick<WorkflowStep, "kind" | "status" | "detail" | "startedAt" | "bookkeeping">,
  nowMs: number,
): boolean =>
  step.bookkeeping !== true || step.status === "failed" || workflowStepStuck(step, nowMs);

/**
 * Whether a paused run's detail is the failure of step `name`, whose own recorded failure is
 * `reason`: a step's failure pauses its run with "<name>: <reason>", and the server keeps the
 * step's reason cut as the run's detail is, so the two are the same text. A break in the
 * workflow's own code that starts with the name is not it.
 */
export const workflowPausedBy = (
  detail: string | null,
  name: string,
  reason: string | null,
): boolean => detail !== null && reason !== null && detail === `${name}: ${reason}`;

/** What waits for `step` now: only while it runs, or while its run is paused at it. */
export const workflowStepWaiting = (
  run: Pick<WorkflowRun, "status" | "detail" | "endedAt">,
  step: Pick<WorkflowStep, "name" | "status" | "detail" | "waiting">,
): NonNullable<WorkflowStep["waiting"]> =>
  run.endedAt === null &&
  (step.status === "running" ||
    (step.status === "failed" &&
      run.status === "paused" &&
      workflowPausedBy(run.detail, step.name, step.detail)))
    ? (step.waiting ?? [])
    : [];

/**
 * A result too large to keep or list whole, which the server sent as a string of its JSON cut
 * short: data, not words, though it is a string. It starts as JSON does and ends with "…".
 */
export const workflowResultCut = (result: unknown): boolean =>
  typeof result === "string" && /^[\s\uFEFF]*[[{"]/.test(result) && result.endsWith("…");

/**
 * What a step reads as in a line, in its workflow's words: what it came to once it ended, else its
 * title, else its name made readable. A failed step has an outcome only when its workflow took the
 * failure as an answer (`agent.try`) and its label said what that came to.
 */
export const workflowStepWords = (
  step: Pick<WorkflowStep, "name" | "status" | "title" | "outcome">,
): string =>
  (step.status === "running" ? undefined : step.outcome) ??
  step.title ??
  readableWorkflowStepName(step.name);

/**
 * The GitHub repo a project's checkout pushes to, read from its git remote: `origin` when the
 * checkout has one, else the remote V3 Studio names the project by.
 */
export const WorkflowStepRepository = Schema.Struct({
  /** The forge V3 Studio recognizes the remote as, such as `github`; null when it knows none. */
  provider: Schema.NullOr(Schema.String),
  /** The host the remote resolves to, past any SSH host alias, such as `github.com`. */
  host: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  /** The git remote it was read from. */
  remote: Schema.String,
});
export type WorkflowStepRepository = typeof WorkflowStepRepository.Type;

/**
 * The internet sites a project's dispatcher may reach. A name stands for that site alone, and
 * `*.` before one for it and every site under it. `refused` wins over the others.
 */
export const WorkflowDispatcherSites = Schema.Struct({
  all: Schema.Boolean,
  allowed: Schema.Array(Schema.String),
  refused: Schema.Array(Schema.String),
  /** The sites open over SSH, each for itself alone: neither `all` nor `allowed` opens one so. */
  ssh: Schema.Array(Schema.String),
});
export type WorkflowDispatcherSites = typeof WorkflowDispatcherSites.Type;

/**
 * One step of one run as it stands, for a service that acts for it: the loop's warden handing the
 * step's session its credentials, or gating on a question step's request and answer. Read-only.
 */
export const WorkflowRunStepRead = Schema.Struct({
  /** The run, with its workflow's name. */
  run: Schema.Struct({
    runId: Schema.String,
    workflow: Schema.String,
    status: WorkflowRunStatus,
  }),
  /** The step as the run's detail has it. */
  step: WorkflowStep,
  /**
   * The role of the step's thread, from its workflow origin, which only the server writes. Null
   * for a step with no thread here, or whose thread's origin names no role or another step.
   */
  role: Schema.NullOr(WorkflowAgentRole),
  /**
   * The project of the step's thread, with the repo its checkout pushes to. Null for a step with
   * no thread here, or a thread or project this server no longer has.
   */
  project: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      repository: Schema.NullOr(WorkflowStepRepository),
    }),
  ),
  /**
   * The sites the step's box may reach, for a step of a project's dispatcher while it is on.
   * Absent for every other step, whose box reaches none, and from an older server.
   */
  sites: Schema.optional(WorkflowDispatcherSites),
});
export type WorkflowRunStepRead = typeof WorkflowRunStepRead.Type;

/**
 * The names of every step a run has, in the order the run's detail lists them, so a service can
 * read each one it needs and miss none: the loop's warden finding a run's latest review round.
 * Read-only.
 */
export const WorkflowRunStepNames = Schema.Struct({
  runId: Schema.String,
  steps: Schema.Array(Schema.String),
});
export type WorkflowRunStepNames = typeof WorkflowRunStepNames.Type;

/**
 * What a merge question's `data.change` tells a person to judge it by. It is information alone:
 * nothing acts on it. Each text is one line an agent wrote, to be shown as it is, never as Markdown.
 */
export const WorkflowMergeChange = Schema.Struct({
  /** The builder's words from the pull request; null when it holds no summary that can be read. */
  summary: Schema.NullOr(
    Schema.Struct({
      changes: Schema.String,
      /** What isn't certain; null when the builder named nothing. */
      unsure: Schema.NullOr(Schema.String),
    }),
  ),
  /** The reviewers' points that don't hold the merge, each after its reviewer's name. */
  points: Schema.Array(Schema.String),
});
export type WorkflowMergeChange = typeof WorkflowMergeChange.Type;

/** A question a run asked. Answer it with a signal to its run and name that names its `asking`. */
export const WorkflowQuestion = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  /** What `ask` was given: a title, the choices, and data to lay out. */
  request: Schema.Json,
  /** The kind of question its workflow declared for it. Absent for a question asked without one. */
  kind: Schema.optional(Schema.String),
  askedAt: Schema.String,
  /**
   * This asking of the question. A question asked again under its name is a new asking, and an
   * answer is taken only by the asking it names. Absent from an older server.
   */
  asking: Schema.optional(Schema.String),
  /** The run's latest agent thread, for talking it through before answering. */
  thread: Schema.NullOr(
    Schema.Struct({ threadId: Schema.String, environmentId: Schema.NullOr(Schema.String) }),
  ),
  /**
   * One line a project's dispatcher added under this asking, shown as its own and never as an
   * answer. Absent when it added none.
   */
  advice: Schema.optional(Schema.Struct({ text: Schema.String, at: Schema.String })),
  /**
   * There when any answer but "No" needs the signature of one of the owner's phones, with the
   * name of this server, which the signature covers. Absent from an older server.
   */
  signed: Schema.optional(Schema.Struct({ server: Schema.String })),
});
export type WorkflowQuestion = typeof WorkflowQuestion.Type;

/**
 * The kinds of question whose Yes a phone signs, as the loop's warden has them in its own code
 * (`loop/warden/src/signed.rs`), which alone decides what counts. Here they mark the card.
 */
const SIGNED_QUESTION_KINDS: ReadonlyArray<unknown> = ["root", "login"];
export const workflowKindSigned = (kind: unknown): boolean => SIGNED_QUESTION_KINDS.includes(kind);
/** The one choice of a signed question that needs no signature. */
export const UNSIGNED_CHOICE = "No";

/** An ECDSA signature by a phone's P-256 key over SHA-256, in DER, as lower-case hex. */
const PhoneSignature = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2}){8,72}$/));

/** When a phone signed an answer, by its own clock: whole seconds, in UTC. */
const PhoneSignedAt = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
);

/** How long a signed Yes counts, and how far a phone's clock may be ahead: as in the warden. */
const SIGNED_YES_LASTS_SECONDS = 3600;
const SIGNED_YES_AHEAD_SECONDS = 300;

/** Why a Yes signed at `signedAt` doesn't count at `now`, in milliseconds since 1970. */
export const signedYesOutOfTime = (signedAt: string, now: number): "old" | "ahead" | undefined => {
  const age = Math.floor(now / 1000) - Date.parse(signedAt) / 1000;
  if (age < -SIGNED_YES_AHEAD_SECONDS) return "ahead";
  return age <= SIGNED_YES_LASTS_SECONDS ? undefined : "old";
};

/** A phone's public key: an uncompressed P-256 point, as lower-case hex. */
export const PhonePublicKey = Schema.String.check(Schema.isPattern(/^04[0-9a-f]{128}$/));

/** A phone telling this server the key it signs with, kept with the phone's sign-in session. */
export const PhoneKeyRegisterInput = Schema.Struct({ publicKey: PhonePublicKey });
export type PhoneKeyRegisterInput = typeof PhoneKeyRegisterInput.Type;

/** The keys phones told this server, for the warden's owner to add one by its code. */
export const PhoneKeyList = Schema.Struct({
  keys: Schema.Array(Schema.Struct({ publicKey: PhonePublicKey, name: Schema.String })),
});
export type PhoneKeyList = typeof PhoneKeyList.Type;

/** Where a workflow takes requests. `path` holds the hook's secret. */
export const WorkflowHook = Schema.Struct({
  workflow: Schema.String,
  name: Schema.String,
  path: Schema.String,
});
export type WorkflowHook = typeof WorkflowHook.Type;

/** What a client shows of workflows: recent runs, newest first, and the questions still open. */
/** A workflow this server has registered, at its newest version, and what starts it. */
/**
 * How a workflow says its runs are listed, when they are not work a person follows: `background`
 * runs keep other work going, such as a timer or a watcher, and `dispatcher` runs each stand for
 * one project's dispatcher and its chat.
 */
export const WorkflowListed = Schema.Literals(["background", "dispatcher"]);
export type WorkflowListed = typeof WorkflowListed.Type;

export const WorkflowSummary = Schema.Struct({
  name: Schema.String,
  version: Schema.Number,
  /** Its name in plain words, as its definition gives it: "Work on a ticket". */
  title: Schema.optional(Schema.String),
  /** What it does, in a sentence its definition gives. Absent when it gives none. */
  description: Schema.optional(Schema.String),
  /** In words: "every 1h", "daily at 09:00", "webhook issues". Empty when only started by hand. */
  triggers: Schema.Array(Schema.String),
  /** The kinds of question it declares, in that order, each with its label. Absent when none. */
  asks: Schema.optional(Schema.Array(Schema.Struct({ kind: Schema.String, label: Schema.String }))),
  /** What a run takes, in short, as in `{ issue: number; note?: string }`. Absent when nothing. */
  payload: Schema.optional(Schema.String),
  /** Absent for a workflow whose runs are work, and from an older server. */
  listed: Schema.optional(WorkflowListed),
});
export type WorkflowSummary = typeof WorkflowSummary.Type;

/** Something wrong with the definitions: in `file` when it is one file's, at `line` when it names one. */
export const WorkflowDefinitionProblem = Schema.Struct({
  message: Schema.String,
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
});
export type WorkflowDefinitionProblem = typeof WorkflowDefinitionProblem.Type;

/** Which loading of the definitions file is running, and what is wrong with the file now. */
export const WorkflowDefinitionState = Schema.Struct({
  /** Goes up whenever the file is loaded or found wrong, so a client knows to read it again. */
  revision: Schema.Number,
  /** Why the file on disk is not what runs. The last version that loaded keeps running. */
  problem: Schema.NullOr(Schema.String),
});

export const WorkflowDefinitionFile = Schema.Struct({
  name: Schema.String,
  /** The file as it is on disk, which is not what runs while it has problems. */
  source: Schema.String,
  /** The workflows its last good version defines, each as `name@version`. */
  workflows: Schema.Array(Schema.String),
  problems: Schema.Array(WorkflowDefinitionProblem),
});
export type WorkflowDefinitionFile = typeof WorkflowDefinitionFile.Type;

/** The files that define this server's workflows. */
export const WorkflowDefinitionFiles = Schema.Struct({
  /** The folder the files are in. */
  directory: Schema.String,
  /** The server was pointed at one file: no file can be added beside it or taken away. */
  single: Schema.Boolean,
  files: Schema.Array(WorkflowDefinitionFile),
  /** What is wrong between files, such as one workflow defined in two of them. */
  problems: Schema.Array(WorkflowDefinitionProblem),
  ...WorkflowDefinitionState.fields,
});
export type WorkflowDefinitionFiles = typeof WorkflowDefinitionFiles.Type;

export const WorkflowDefinitionGetInput = Schema.Struct({});
/** A file by its name in the folder. Saving a name that is not there yet makes the file. */
export const WorkflowDefinitionSaveInput = Schema.Struct({
  name: Schema.String,
  source: Schema.String,
});
export const WorkflowDefinitionDeleteInput = Schema.Struct({ name: Schema.String });
export const WorkflowDefinitionChangeResult = Schema.Struct({
  /** The file was written or deleted. */
  changed: Schema.Boolean,
  /** Empty when the change is what runs now. With `changed`, why it does not run yet. */
  problems: Schema.Array(WorkflowDefinitionProblem),
});
export type WorkflowDefinitionChangeResult = typeof WorkflowDefinitionChangeResult.Type;

/**
 * What waits on a person that the list leaves out: it holds only the newest runs paused or with a
 * question open. `WorkflowCounts` counts them all.
 */
export const WorkflowRunsUnlisted = Schema.Struct({
  runs: Schema.Number,
  questions: Schema.Number,
});
export type WorkflowRunsUnlisted = typeof WorkflowRunsUnlisted.Type;

export const WorkflowRunsSnapshot = Schema.Struct({
  workflows: Schema.Array(WorkflowSummary),
  /** In a list, a large `result` is cut to its first line; the run alone has all of it. */
  runs: Schema.Array(WorkflowRun),
  questions: Schema.Array(WorkflowQuestion),
  definition: Schema.optional(WorkflowDefinitionState),
  /** Absent when the list leaves nothing out. */
  unlisted: Schema.optional(WorkflowRunsUnlisted),
});

/** How much is going on, for a badge that must not cost a list of runs to keep current. */
export const WorkflowCounts = Schema.Struct({
  /** Open questions and paused runs: what waits on a person. */
  needsYou: Schema.Number,
  /** Runs that have not ended. */
  active: Schema.Number,
  /** Runs there have ever been, so a client knows whether workflows are in use at all. */
  total: Schema.Number,
});
export type WorkflowCounts = typeof WorkflowCounts.Type;
export type WorkflowRunsSnapshot = typeof WorkflowRunsSnapshot.Type;

/** What changed in the runs list since the last frame a watcher was sent. */
export const WorkflowRunsChange = Schema.TaggedStruct("changed", {
  /** Runs new to the list or different from what was last sent. */
  runs: Schema.Array(WorkflowRun),
  /** Runs that left the list. */
  removed: Schema.Array(Schema.String),
  /** Questions newly asked or different from what was last sent. */
  questions: Schema.Array(WorkflowQuestion),
  /** Questions no longer open, by run and question name. */
  closed: Schema.Array(Schema.Struct({ runId: Schema.String, name: Schema.String })),
  /** What the list leaves out now. Absent when it leaves nothing out. */
  unlisted: Schema.optional(WorkflowRunsUnlisted),
});

/**
 * A frame of `workflows.subscribe`: the whole list, or with `changes` asked for, what changed
 * since the last frame. A server older than `changes` ignores it and sends whole lists.
 */
export const WorkflowRunsUpdate = Schema.Union([WorkflowRunsSnapshot, WorkflowRunsChange]);
export type WorkflowRunsUpdate = typeof WorkflowRunsUpdate.Type;

/** The list once `update` is applied, in the order the server lists runs: newest first. */
export function applyWorkflowRunsUpdate(
  snapshot: WorkflowRunsSnapshot | undefined,
  update: WorkflowRunsUpdate,
): WorkflowRunsSnapshot {
  if (!("_tag" in update)) return update;
  const { unlisted: _, ...base } = snapshot ?? { workflows: [], runs: [], questions: [] };
  // Stable sorts, so entries of the same moment keep the order they were sent in.
  const runs = merged(base.runs, update.runs, update.removed, (run) => run.runId).sort(
    (left, right) =>
      left.startedAt === right.startedAt ? 0 : left.startedAt < right.startedAt ? 1 : -1,
  );
  const questions = merged(
    base.questions,
    update.questions,
    update.closed.map(workflowQuestionKey),
    workflowQuestionKey,
  ).sort(
    (left, right) =>
      // As the server orders them, so a question added later sits where a whole list puts it.
      byText(left.askedAt, right.askedAt) ||
      byText(left.runId, right.runId) ||
      byText(left.name, right.name),
  );
  return {
    ...base,
    runs,
    questions,
    ...(update.unlisted === undefined ? {} : { unlisted: update.unlisted }),
  };
}

const byText = (left: string, right: string) => (left === right ? 0 : left < right ? -1 : 1);

/** What names an open question: one run asks one question of a name at a time. */
export const workflowQuestionKey = (question: { readonly runId: string; readonly name: string }) =>
  JSON.stringify([question.runId, question.name]);

/** `held` with `changed` put in place of their earlier versions and `gone` left out. */
function merged<A>(
  held: ReadonlyArray<A>,
  changed: ReadonlyArray<A>,
  gone: ReadonlyArray<string>,
  key: (entry: A) => string,
): Array<A> {
  const fresh = new Map(changed.map((entry) => [key(entry), entry]));
  const left = new Set(gone);
  const kept = held.flatMap((entry) => {
    const id = key(entry);
    if (left.has(id)) return [];
    const next = fresh.get(id);
    fresh.delete(id);
    return [next ?? entry];
  });
  return [...fresh.values(), ...kept];
}

export const WorkflowRunsSubscribeInput = Schema.Struct({
  /** Send what changed after the first list instead of the whole list every time. */
  changes: Schema.optionalKey(Schema.Boolean),
});

export const WorkflowRunGetInput = Schema.Struct({ runId: Schema.String });

/**
 * Runs whose subject is at the web address `subject`, or is the `issue` or `pullRequest` given:
 * a listing and an item's own view do not always write one item's address the same way.
 */
export const WorkflowRunsAboutInput = Schema.Struct({
  subject: Schema.String,
  issue: Schema.optionalKey(IssueRef),
  pullRequest: Schema.optionalKey(PullRequestRef),
});
export type WorkflowRunsAboutInput = typeof WorkflowRunsAboutInput.Type;
/** Those runs, newest first and 500 at most, with the questions they have open. */
export const WorkflowRunsAbout = Schema.Struct({
  runs: Schema.Array(WorkflowRun),
  questions: Schema.Array(WorkflowQuestion),
});
export type WorkflowRunsAbout = typeof WorkflowRunsAbout.Type;

/**
 * Something a run touched: an issue, a pull request, or a kind added later. `kind` is open, so a
 * client shows a kind it does not know by its title and `url`. `key` is the thing's identity in
 * its kind; `address` is whatever that kind needs to open it.
 */
export const WorkflowRunReference = Schema.Struct({
  ...WorkflowRunSubject.fields,
  /** A word for where it stands, such as `open`, `merged` or `closed`. */
  state: Schema.NullOr(Schema.String),
  /** The steps that touched it, in the order they first did. */
  steps: Schema.Array(Schema.String),
  origin: Schema.Literals(["trigger", "step"]),
});
export type WorkflowRunReference = typeof WorkflowRunReference.Type;

/**
 * The kinds of reference runs record today. `address` is an `IssueRef`, a `PullRequestRef`,
 * `{ threadId }` or `{ url }`.
 */
export const WorkflowReferenceKind = {
  issue: "issue",
  pullRequest: "pullRequest",
  thread: "thread",
  url: "url",
} as const;
export const WorkflowIssueAddress = IssueRef;
export const WorkflowPullRequestAddress = PullRequestRef;

/** One run with its steps, in the order they started, and what it touched. */
export const WorkflowRunDetail = Schema.Struct({
  run: WorkflowRun,
  steps: Schema.Array(WorkflowStep),
  references: Schema.Array(WorkflowRunReference),
  /** The questions it has open, for a run the list leaves out. Absent from an older server. */
  questions: Schema.optional(Schema.Array(WorkflowQuestion)),
  /** Summaries of the runs it directly invoked, including runs the list leaves out. */
  children: Schema.optional(Schema.Array(WorkflowRun)),
});
export type WorkflowRunDetail = typeof WorkflowRunDetail.Type;

/**
 * A person's answer to a `WorkflowQuestion`: one of its choices and, if they gave one, why. It names
 * the question's `asking`, and is refused unless that asking is the one open.
 */
export const WorkflowAnswerInput = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  asking: Schema.String,
  choice: Schema.String,
  reason: Schema.optional(Schema.String),
  /** The phone's, over what it showed: see `WorkflowQuestion.signed`. */
  signature: Schema.optional(PhoneSignature),
  /** The time that the phone signed with it. */
  signedAt: Schema.optional(PhoneSignedAt),
});

export const WorkflowRunResumeInput = Schema.Struct({ runId: Schema.String });

/**
 * A run of a registered workflow, started by a person. A second start with the same key is the
 * same run. Without `payload`, the run is given `{}`.
 */
export const WorkflowRunStartInput = Schema.Struct({
  workflow: Schema.String,
  payload: Schema.optionalKey(Schema.Json),
  idempotencyKey: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
});
export type WorkflowRunStartInput = typeof WorkflowRunStartInput.Type;
export const WorkflowRunStartResult = Schema.Struct({ runId: Schema.String });

export const WorkflowRunCancelInput = Schema.Struct({
  runId: Schema.String,
  reason: Schema.optional(Schema.String),
});

export class WorkflowRequestError extends Schema.TaggedError<WorkflowRequestError>()(
  "WorkflowRequestError",
  { message: Schema.String },
) {}
