// The ticket workflow on a test V3 Studio: the server's own loader and engine on a throwaway
// database, stub agents that return recorded results, and stand-ins for the warden on its
// socket, GitHub's API and the ticket tracker.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { IssueDetail } from "@t3tools/contracts/issue";
import type { WorkflowRunReference, WorkflowStep } from "@t3tools/contracts/workflow";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import WorkflowsMigration from "../../../apps/server/src/persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../../../apps/server/src/persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunIndexesMigration from "../../../apps/server/src/persistence/Migrations/114_WorkflowRunIndexes.ts";
import WorkflowRunTagsMigration from "../../../apps/server/src/persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../../../apps/server/src/persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../../../apps/server/src/persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../../../apps/server/src/persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../../../apps/server/src/persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../../../apps/server/src/persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunReferenceLookupMigration from "../../../apps/server/src/persistence/Migrations/125_WorkflowRunReferenceLookup.ts";
import WorkflowRunResultPreviewsMigration from "../../../apps/server/src/persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../../../apps/server/src/persistence/Migrations/182_WorkflowStepMessage.ts";
import { WorkflowAgents } from "../../../apps/server/src/workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../../apps/server/src/workflows/WorkflowEngine.ts";
import {
  type Issue,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "../../../apps/server/src/workflows/WorkflowForge.ts";
import {
  type PicturesKept,
  type PicturesSeen,
  WorkflowPictures,
} from "../../../apps/server/src/workflows/WorkflowPictures.ts";
import { loadDefinitions } from "../../../apps/server/src/workflows/WorkflowRuntime.ts";
import * as keys from "../lib/keys.ts";
import type { WakeEvent } from "../lib/wakes.ts";
import { type ActionsJob, branchOf } from "../lib/decide.ts";
import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import type { WorkflowRun } from "../../../apps/server/src/workflows/WorkflowStore.ts";

const HERE = import.meta.dirname;
const TICKET = NodePath.join(HERE, "..", "ticket.ts");
export const REPO = "owner/repo";
export const OWNER_SESSION = "owner-phone";
export const GATE_APP = "loop-gate[bot]";

/** A commit id made from a word, so a test can name its heads. */
export const sha = (word: string) => NodeCrypto.createHash("sha1").update(word).digest("hex");

/** Where the repo's `main` is. */
export const BASE = sha("main");

/** One agent turn the run asked for, as the stub saw it. */
export interface Turn {
  readonly key: string;
  readonly step: string;
  readonly role: string | undefined;
  readonly thread: string | undefined;
  readonly threadId: string;
  readonly environment: string | undefined;
  readonly model: string | undefined;
  readonly workspace: unknown;
  readonly prompt: string;
  /** Only for the second ticket's. */
  readonly ticket?: string;
}

export interface PullState {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  head: string;
  headRef: string;
  headRepo: string;
  base: string;
  /** Conflicts with its base, until the next push. */
  conflicted?: boolean;
  /** A check that its base requires, which GitHub holds the merge for until it passed there. */
  requires?: string;
  /** Its description. */
  body?: string;
  draft?: boolean;
  labels?: ReadonlyArray<string>;
}

interface StatusState {
  readonly context: string;
  readonly state: string;
  readonly description: string | null;
  readonly target_url?: string;
  readonly creator: { readonly login: string };
}

/** One run of a workflow on GitHub Actions; its jobs' logs are in `GitHubState.logs`, by their ids. */
export interface ActionsRun {
  readonly id: number;
  readonly attempt?: number;
  readonly event: string;
  readonly branch: string;
  readonly head: string;
  readonly done?: boolean;
  readonly at: number;
  /** When this try of it started, and when it last changed, where not with `at`. */
  readonly started?: number | undefined;
  readonly changed?: number;
  readonly title?: string;
  readonly jobs: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
    readonly conclusion: string;
    readonly steps: ReadonlyArray<{ readonly name: string; readonly conclusion: string | null }>;
  }>;
}

/** GitHub as the stand-in holds it. */
export class GitHubState {
  readonly pulls = new Map<number, PullState>();
  /** Check runs by commit. A commit not here has one passing run. */
  readonly checks = new Map<
    string,
    Array<{
      name: string;
      status: string;
      conclusion: string | null;
      id?: number;
      app?: { slug: string };
    }>
  >();
  /** Each GitHub Actions job's log by the job's id; one not here is gone. */
  readonly logs = new Map<number, string>();
  /** Whether the App may read GitHub Actions; GitHub refuses it a token to, when it may not. */
  readsActions = true;
  /** Statuses by commit, newest first. */
  readonly statuses = new Map<string, Array<StatusState>>();
  readonly comments = new Map<number, Array<{ body: string }>>();
  readonly merges: Array<{ number: number; sha: string; method: string }> = [];
  readonly calls: Array<string> = [];
  /** Each PR taken out of draft, in order. */
  readonly readies: Array<number> = [];
  /** GitHub's reason for refusing to take a PR out of draft; it doesn't refuse when unset. */
  refuseReady: string | undefined;
  /** What happens on GitHub once a PR leaves draft. */
  afterReady: ((number: number) => void) | undefined;
  /** A reason GitHub refuses every merge for, such as a branch rule; none when unset. */
  refuseMerge: string | undefined;
  /** Whether a PR that conflicts still shows the checks it had before its base moved. */
  keepsChecks = false;
  /** For so many more reads, a commit's checks are still running, and block its merge. */
  readonly running = new Map<string, number>();
  /** Commits with a workflow run that isn't done, whether or not a job of it has a check yet. */
  readonly unfinished = new Set<string>();
  /** For so many more reads of a PR, GitHub hasn't worked out yet whether it conflicts. */
  readonly unknown = new Map<number, number>();
  /** What happens on GitHub after each read of a commit's check runs. */
  afterChecksRead: ((commit: string) => void) | undefined;
  /** The repo's name as GitHub has it, where the settings spell it in another case. */
  named: string = REPO;
  /** Whether the repo was renamed or moved: GitHub then only points from the old name to the new. */
  moved = false;
  /** The paths the PR changes. */
  changed: Array<string> = ["a.ts"];
  /** Whether GitHub leaves files out of a commit's list of them, as of a very large repository. */
  cutTree = false;
  /** The branches at the base commit. */
  bases: Array<string> = ["main"];
  /** Each file's text, the same at every commit. */
  readonly files = new Map<string, string>();
  /** Commits that no branch has, by their ids: a check's page. */
  readonly pages = new Map<
    string,
    { readonly message: string; readonly files: Readonly<Record<string, string>> }
  >();
  /** The commit each read of a file's text asked for, so a test can check it read the right one. */
  readonly refs: Array<string> = [];
  /** Whether GitHub fails (502) a read of a file's text at a commit. */
  failsFile: ((ref: string) => boolean) | undefined;
  /** Each workflow file's runs on GitHub Actions, newest first, and whether GitHub still starts it. */
  readonly workflows = new Map<string, { state: string; runs: Array<ActionsRun> }>();
  /** The jobs of a run of GitHub Actions, for one that a job is looked up in. */
  readonly jobs: Array<ReadonlyArray<ActionsJob>> = [];
  /** The repository's labels. */
  repoLabels: Array<string> = [];
  /** Each label put on a PR or taken off it, in order; one already on, or not on, is none. */
  readonly labelled: Array<string> = [];
  /** What GitHub starts for a label put on a PR, before it answers. */
  onLabel: ((pull: PullState, label: string) => unknown) | undefined;

  /** The builder's push: the PR's branch moves to `head`. */
  push(number: number, head: string) {
    const pull = this.pulls.get(number);
    if (pull !== undefined) Object.assign(pull, { head, conflicted: false });
  }

  status(commit: string, status: StatusState) {
    this.statuses.set(commit, [status, ...(this.statuses.get(commit) ?? [])]);
  }
}

export interface GateRequest {
  readonly run: string;
  readonly pr: string;
  readonly head: string;
}

/** The warden as the stand-in answers it. */
export interface WardenScript {
  /** Whether a permit lets the workflow pick up the repo's tickets. */
  permitted: boolean;
  /** The gate's decision; an allowed gate posts `loop/gate` as the warden does. */
  gate: (request: GateRequest) => {
    readonly allow: boolean;
    readonly reasons: ReadonlyArray<string>;
    readonly unlisted_device?: true;
  };
  /** What happens on GitHub once an allowed gate has posted. */
  afterGate?: (request: GateRequest, world: World) => void;
  holds: Array<unknown>;
}

/** A new text of the ticket. */
export interface Rewrite {
  readonly title?: string;
  readonly body: string;
  /** Made in the tracker alone. */
  readonly edit?: true;
}

type OwnerAnswer =
  | string
  | {
      readonly choice: string;
      readonly reason?: string;
      readonly unsigned?: true;
      readonly from?: { readonly label: string; readonly sessionId: string };
    }
  | null
  | undefined;

export interface Scenario {
  /** What each agent turn returns, and does to GitHub. */
  readonly agent: (turn: Turn, world: World) => unknown;
  /** Why a turn's agent dies, returning nothing, as its provider says; undefined where it doesn't. */
  readonly dies?: (turn: Turn) => string | undefined;
  /** What a turn's agent takes its time over: it returns once this is settled. At once by default. */
  readonly finishes?: (turn: Turn, world: World) => Promise<unknown> | undefined;
  /** Told the run's steps every few milliseconds, so that a test can act at any point of the run. */
  readonly sees?: (steps: ReadonlyArray<WorkflowStep>, world: World) => void;
  /** The worktree the server made for a turn's thread, once its agent ran; none by default. */
  readonly worktree?: (turn: Turn) => string | undefined;
  /**
   * The owner's answer to each question, by name, with a reason where the choice needs one;
   * undefined is a question the test didn't expect, and null one left open, which is put again after
   * a restart. `unsigned` is sent as the CLI sends it, from no signed-in app, and `from` names
   * another app than the owner's. A promise is an answer that comes later.
   */
  readonly answer: (
    name: string,
    world: World,
    ticket: string,
  ) => OwnerAnswer | Promise<OwnerAnswer>;
  /**
   * What the project's dispatcher sends the run once it is at `at`: an agent step as it starts, a
   * question before it is answered, a wait by its name, or `reading` as it reads its ticket.
   */
  readonly tells?: (
    at: string,
  ) => { readonly text: string; readonly beforeMerge?: true } | undefined;
  /**
   * How the ticket changes once the run is at `at`, as for `tells`: each text in turn, put in the
   * tracker, and approved by the owner unless it is an `edit`. `gate/<head>` is once the gate allowed
   * that head. Its news is in `World.news`.
   */
  readonly rewrites?: (at: string) => ReadonlyArray<Rewrite> | undefined;
  readonly warden?: Partial<WardenScript>;
  /** Changes to the project's entry. */
  readonly project?: Record<string, unknown>;
  /** The open tickets the tracker lists. */
  readonly listed?: ReadonlyArray<Issue>;
  /**
   * Started by two sweeps, not directly. `"retried"`: the second is due when the first was, as the
   * first's step tried again would be.
   */
  readonly sweep?: boolean | "retried";
  /** The owner's Yes to the ticket's text, as a dispatcher's proposal keeps it. */
  readonly approved?: {
    readonly title: string;
    readonly body: string;
    /** The ticket it was given for; the run's own by default. */
    readonly url?: string;
  };
  /** Which of the ticket's runs it is, as a dispatcher starts it again; the first by default. */
  readonly attempt?: number;
  /** More project entries beside `example`, each over the example's fields. */
  readonly projects?: Record<string, Record<string, unknown>>;
  /** Ticket run keys whose ended runs the engine has pruned. */
  readonly pruned?: ReadonlyArray<string>;
  /** Tracker states the tracker refuses to move the ticket to. */
  readonly refuses?: ReadonlyArray<string>;
  /** Tracker states whose first move goes through but whose reply is lost. */
  readonly losesReply?: ReadonlyArray<string>;
  /**
   * Started under the workflow file `from`; the server restarts onto `ticket.ts` once the run
   * first waits at the question `at`, as an update that lands while a run is in flight. Where
   * `at` is an agent step the run paused at, the run is resumed there after the restart.
   */
  readonly upgrade?: { readonly from: string; readonly at: string };
  /** The run's pictures and the steps shown them, as the server would have them; none if unset. */
  readonly pictures?: (world: World) => PicturesSeen;
  /**
   * The server restarts onto the same file once `when` holds of the fake Aristotle, whatever the
   * run is doing. It's checked each time the fake's state changes. With `from`, it ran that
   * workflow file until then, as before an update. The run of `beside` goes on over it too. With
   * `at`, it restarts once that holds of the run's steps.
   */
  readonly restart?: {
    readonly when?: (fake: FakeAristotle, world: World) => boolean;
    readonly at?: (steps: ReadonlyArray<WorkflowStep>, world: World) => boolean;
    readonly from?: string;
  };
  /**
   * Another ticket of the project, whose run starts with the first's. Its agents' turns and its
   * questions come with its key as `ticket`; `World.second` is how its run ended. One of the two that
   * pauses is resumed once the other's ended.
   */
  readonly beside?: Issue;
  /** Sets GitHub up before the run starts. */
  readonly github?: (state: GitHubState) => void;
  /** What the fake Aristotle does with each task, in the order they're made. */
  readonly aristotle?: {
    readonly script: ReadonlyArray<FakeTask>;
    /** The first submit makes its project, then its reply is lost (exit 7). */
    readonly loseSubmit?: boolean;
    /** The first continue goes in, then its reply is lost (exit 7). */
    readonly loseContinue?: boolean | "theirs";
    /**
     * An account whose new projects are conversation projects: `new` makes one at each submit,
     * and `move` makes an older project with tasks one at its next continue.
     */
    readonly conversation?: "new" | "move";
    /** An older server, which starts a continue's task without its folder (exit 3). */
    readonly oldServer?: boolean;
    /** A lookup by name is rate limited (exit 6), or refused by a proxy (exit 4). */
    readonly lookupLimited?: boolean;
    readonly lookupBlocked?: boolean;
    /** ...only once this many were answered. */
    readonly blockedAfterLookups?: number;
    /** A project shows, by its name and in the list, only from this lookup on. */
    readonly showsAtLookup?: number;
    /** So many first submits never arrive, and their replies are lost (exit 7). */
    readonly dropSubmits?: number;
    /** A submit's project keeps the name Aristotle gave it, as when the CLI is cut off. */
    readonly unnamed?: boolean;
    /** A submit's project is archived right after it is made. */
    readonly archivesNew?: boolean;
    /**
     * So many first sends are refused for credits (exit 6), the organization's or the `member`'s
     * budget; `again` what the CLI had repeated a request after.
     */
    readonly outOfCredits?: {
      readonly sends: number;
      readonly scope?: "member";
      readonly again?: string;
    };
    /** The first send is refused by a proxy (exit 4), once the CLI repeated a request after this. */
    readonly proxiedAfter?: string;
    /** The first send by this command goes in, and the CLI's read after it is refused (exit 4). */
    readonly blockedAfter?: "submit" | "continue";
    /** The last proof's project is gone by the time of a continue (exit 4). */
    readonly goneProject?: boolean;
    /** No uploaded file reads back, as if none arrived. */
    readonly dropUploads?: boolean;
    /**
     * How each `download` goes, the last for every later one too: the project's files as `sent` or
     * as they were `before`, or no answer, `refused` by a proxy, rate `limited` or `cut` off.
     */
    readonly downloads?: ReadonlyArray<"sent" | "before" | "refused" | "limited" | "cut">;
    /** The CLI's dry run finds nothing it would send (exit 2). */
    readonly dryRunRefused?: boolean;
    /** Every send is refused before anything runs, for this reason (exit 6). */
    readonly refusesSends?: string;
    /** ...once this many went in, here and for `outOfCredits`. */
    readonly refusesAfter?: number;
    /** A conversation project's first watch after a continue still shows its last run. */
    readonly staleFirstWatch?: boolean;
    /** ...or shows its last run at every watch, its time never moving. */
    readonly staleAlways?: boolean;
    /** `properties` is rate limited from this call of it on (exit 6). */
    readonly propertiesLimitedFrom?: number;
    /** The projects its login has before the run, as other tickets and the owner left them. */
    readonly projects?: ReadonlyArray<FakeProject>;
    /** All of it happened months before the run, not just now. */
    readonly longAgo?: boolean;
    /** How many projects `list` gives a page; as many as it is asked for by default. */
    readonly pageSize?: number;
    /** The archive of a whole project isn't given (exit 1). */
    readonly archives?: "refused";
    /**
     * What each read of the balance gives, the last for every later one too: the credits left, only
     * whether any are, as for a login that isn't an admin's, or no answer. Plenty by default.
     */
    readonly credits?: ReadonlyArray<number | "out_of_credits" | "low" | "disabled" | "unread">;
    /**
     * Every look at a task that waits for nothing is rate limited, or can't read its properties; or
     * only the one at its questions is rate limited.
     */
    readonly looks?: "limited" | "unread" | "unasked";
  };
}

/** A project the fake Aristotle has from the start. */
export interface FakeProject {
  readonly id: string;
  readonly name: string;
  /** The status its one run ended at, for a run started elsewhere. */
  readonly ended?: string;
  /** Before this lookup by a name, of any project's, that run is still at work. */
  readonly endsAtLookup?: number;
  /** What else the CLI gives of that run. */
  readonly task?: Readonly<Record<string, unknown>>;
  readonly files: Readonly<Record<string, string>>;
  readonly conversation?: boolean;
  readonly readOnly?: boolean;
  readonly properties?: ReadonlyArray<FakeProperty & { readonly declaration_id: string }>;
  /** A run of someone else's, under way for its first looks at the project, which then leaves `files`. */
  readonly otherRun?: {
    readonly looks: number;
    readonly status?: string;
    readonly files?: Readonly<Record<string, string>>;
  };
  /** At this look at it, something in it has changed since the last one. */
  readonly changesAtLook?: number;
}

/** One task the fake Aristotle runs. */
export interface FakeTask {
  readonly questions?: ReadonlyArray<{
    readonly id: string;
    readonly content: string;
    readonly suggestions?: ReadonlyArray<string>;
    /** What the CLI says of it while it has no answer, `PENDING` unless given. */
    readonly state?: string;
  }>;
  /** After this many watches it goes on without the answers it still waits for. */
  readonly goesOnAfter?: number;
  /** Once watched this many times it ends, with `result`, whatever it still asks. */
  readonly endsAsking?: number;
  /** Its end closes its questions, in a conversation project too. */
  readonly closes?: boolean;
  /** Its first watch gives its questions only as the watch's time runs out. */
  readonly asksLate?: boolean;
  /** Its first this many watches each find one more question, after a moment. */
  readonly asksAnew?: number;
  /** The status it has while under way, `IN_PROGRESS` unless given. */
  readonly underWay?: string;
  /** A conversation project's proof that stops halfway to wait for its answers. */
  readonly stopsToWait?: boolean;
  /** Its questions take no answer any more. */
  readonly closed?: boolean;
  /**
   * Answers to its questions are lost or cut off after they may have gone in, or surely aren't
   * sent: rate limited, or blocked by a proxy.
   */
  readonly answers?:
    | "lost"
    | "unsent"
    | "blocked"
    | "interrupted"
    | "refusedByProxy"
    | "refused"
    | "limited";
  /** Its first this many watches find it ended, but can't read its properties. */
  readonly unreadFor?: number;
  /** How many watches show no task at first, as before Aristotle lists it. */
  readonly unlistedFor?: number;
  /** How those watches exit: 130 is a wait cut off that printed its last state. */
  readonly unlistedExit?: number;
  /** The watch that finds the CLI signed out, which pauses the loop's run. */
  readonly signedOutAt?: number;
  /** It has ended by the next look at its project, watched or not. */
  readonly endsUnwatched?: boolean;
  /** Runs on until a watch ends it; with `endOnWatch`, ends at that watch. */
  readonly hold?: boolean;
  readonly endOnWatch?: number;
  /** From this look at it on that waits for nothing, by number from 1, it has ended. */
  readonly endsAtLook?: number;
  /** ...or asks its questions. */
  readonly asksAtLook?: number;
  /** Which of those looks print nothing, and how they exit. */
  readonly lookExits?: Readonly<Record<number, number>>;
  /** How long each of them takes to answer once it has looked, in milliseconds. */
  readonly lookTakes?: number;
  /**
   * The times Aristotle pauses it, from its first look on: for so many `looks` at it, until its owner
   * continues it. The look after them finds it at work, and the next one its next pause.
   */
  readonly pauses?: ReadonlyArray<{
    readonly looks: number;
    readonly summary: string;
    readonly scope?: "organization" | "member";
    /** How many looks at first find its properties unread. */
    readonly unreadFor?: number;
    /** The looks that print nothing, by number from 1, and how they exit. */
    readonly exits?: Readonly<Record<number, number>>;
    readonly properties: ReadonlyArray<FakeProperty>;
  }>;
  /** How many watches come before the first of them; none unless set. */
  readonly pausesAfter?: number;
  /** The properties its project holds from each watch on, the first watch's first. */
  readonly progress?: ReadonlyArray<ReadonlyArray<FakeProperty>>;
  readonly result?: {
    readonly status: string;
    readonly summary: string;
    readonly properties: ReadonlyArray<FakeProperty>;
    /** Whose credits a `PAUSED` one ran out of. */
    readonly scope?: "organization" | "member";
  };
}

interface FakeProperty {
  readonly name: string;
  readonly outcome: string;
  readonly evidence_message?: string;
  /** What it states, and the file it is about, which only its declaration says. */
  readonly states?: string;
  readonly at?: string;
}

/** The fake Aristotle's state: what was sent to it, and every call. */
export interface FakeAristotle {
  readonly key: string;
  readonly calls: ReadonlyArray<ReadonlyArray<string>>;
  readonly envs: ReadonlyArray<ReadonlyArray<string>>;
  readonly authed: ReadonlyArray<boolean>;
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly conversation: boolean;
    /** The project's properties as they stand, every run's. */
    readonly properties?: ReadonlyArray<{
      readonly declaration_id: string;
      readonly name: string;
      readonly outcome: string;
    }>;
    /** The project's files as they stand. */
    readonly files: Readonly<Record<string, string>>;
    readonly tasks: ReadonlyArray<{
      readonly id: string;
      /** The project's files when it started. */
      readonly files: Readonly<Record<string, string>>;
      readonly prompt: string;
      readonly answers: Readonly<Record<string, string>>;
      readonly watches: number;
      /** How many looks at it waited for nothing. */
      readonly looks?: number;
      readonly ended: boolean;
      /** How many looks found it in the pause it is in, and how many pauses are over. */
      readonly pausedLooks?: number;
      readonly pausesOver?: number;
      /** An answer set it going again after it ended. */
      readonly again?: boolean;
      /** When it last changed, as the CLI gives it. */
      readonly updated: string;
    }>;
  }>;
}

/** The key the fake Aristotle's login holds, which nothing the run keeps may show. */
// Built from parts, so no whole key shape is in the source.
export const ARISTOTLE_KEY = ["arstl", "fake", "key", "never", "shown", "0".repeat(10)].join("_");

export interface World {
  readonly github: GitHubState;
  readonly warden: WardenScript;
  readonly wardenRequests: Array<Record<string, unknown>>;
  readonly turns: Array<Turn>;
  /** Each step an agent was started for, every time, a replay's too. */
  readonly agentStarts: Array<string>;
  readonly ticketComments: Array<string>;
  /** The ticket's body as the tracker holds it now; a test may edit it mid-run. */
  ticketBody: string;
  ticketTitle: string;
  /** What waits for the project's dispatcher at the run's end, when a scenario rewrites the ticket. */
  news: ReadonlyArray<WakeEvent>;
  /** The ticket's moves, the run's and any a test makes; it starts in Todo. */
  readonly ticketStates: Array<string>;
  /** Moves the tracker refused. */
  readonly refusedMoves: Array<string>;
  readonly answered: Array<{
    readonly name: string;
    readonly choice: string;
    readonly request: unknown;
    /** Only for the second ticket's. */
    readonly ticket?: string;
  }>;
  /** What came of each message of `Scenario.tells`, by where the run was. */
  readonly told: Array<readonly [at: string, came: string]>;
  /** How each sweep a scenario runs ended, and what it named itself. */
  readonly sweeps: Array<Pick<WorkflowRun, "status" | "title" | "detail">>;
  /** The fake Aristotle as it stands; undefined without one. */
  readonly aristotle: () => FakeAristotle | undefined;
  /** Changes the ticket, as a scenario's `rewrites` has it, once the gate allowed this head. */
  gated?: (head: string) => Promise<void>;
  /** Whether the server of `Scenario.restart` has gone, so the one after it runs. */
  restarted?: true;
  /** How the run of `Scenario.beside` ended. */
  second?: Ended;
  /** The pictures a step kept among the run's, each time. */
  readonly brought: Array<PicturesKept & { readonly step: string }>;
  /** The run as it paused: at `upgrade.at`, before the restart, or beside another ticket's. */
  paused?: Ended;
}

export const issue: Issue = {
  tracker: "linear",
  host: "linear.app",
  scope: "team",
  key: "GEN-89",
  displayKey: "GEN-89",
  title: "Add a thing",
  url: "https://linear.app/team/issue/GEN-89",
  author: null,
  state: { category: "open", name: "Todo" },
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [{ name: "loop", color: null }],
  commentCount: 0,
  projectId: "project-1",
  projectTitle: "Example",
} as unknown as Issue;

/** The branch the loop names for `issue`. */
export const BRANCH = branchOf(issue);

export const MIGRATIONS = WorkflowsMigration.pipe(
  Effect.andThen(WorkflowSkippedRunsMigration),
  Effect.andThen(WorkflowRunIndexesMigration),
  Effect.andThen(WorkflowRunTagsMigration),
  Effect.andThen(WorkflowMailSenderMigration),
  Effect.andThen(WorkflowPoolsMigration),
  Effect.andThen(WorkflowRunSubjectMigration),
  Effect.andThen(WorkflowOpenedRunReceiptsMigration),
  Effect.andThen(WorkflowRunTagIndexMigration),
  Effect.andThen(WorkflowRunReferenceLookupMigration),
  Effect.andThen(WorkflowRunResultPreviewsMigration),
  Effect.andThen(WorkflowStepMessageMigration),
);

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });

const readBody = (request: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => resolve(body));
  });

const verifyJwt = (jwt: string, publicKey: NodeCrypto.KeyObject) => {
  const [head, claims, signature] = jwt.split(".");
  if (head === undefined || claims === undefined || signature === undefined) return false;
  return NodeCrypto.verify(
    "RSA-SHA256",
    Buffer.from(`${head}.${claims}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
};

/** GitHub's REST API, as much of it as the run uses, for one repo. */
const gitHubServer = (state: GitHubState, publicKey: NodeCrypto.KeyObject) =>
  NodeHttp.createServer(async (request, response) => {
    const body = await readBody(request);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = `${request.method} ${url.pathname}`;
    state.calls.push(route);
    const send = (status: number, json: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(json));
    };
    const auth = request.headers.authorization ?? "";
    if (route === "POST /app/installations/42/access_tokens") {
      const asked = JSON.parse(body) as {
        repositories: Array<string>;
        permissions: Record<string, string>;
      };
      if (
        !verifyJwt(auth.replace(/^Bearer /, ""), publicKey) ||
        asked.repositories.join() !== "repo"
      ) {
        return send(401, { message: "Bad credentials" });
      }
      const forLogs = asked.permissions["actions"] !== undefined;
      if (forLogs && !state.readsActions) {
        return send(422, { message: "The permissions requested are not granted." });
      }
      return send(201, {
        token: forLogs ? "ghs_logs" : "ghs_test",
        expires_at: "2099-01-01T00:00:00Z",
      });
    }
    // Where GitHub keeps logs: another host in truth, which must never be sent the token.
    const kept = /^\/storage\/(\d+)$/.exec(url.pathname);
    if (kept !== null) {
      if (auth !== "") return send(400, { message: "A token was sent to the log's storage" });
      response.writeHead(200, { "content-type": "text/plain" });
      return response.end(state.logs.get(Number(kept[1])));
    }
    const job = /^\/repos\/owner\/repo\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname);
    if (job !== null) {
      if (auth !== "Bearer ghs_logs") return send(403, { message: "Resource not accessible" });
      if (!state.logs.has(Number(job[1]))) return send(404, { message: "Not Found" });
      response.writeHead(302, { location: `http://${request.headers.host}/storage/${job[1]}` });
      return response.end();
    }
    const actions = /^\/repos\/owner\/repo\/actions\/(.+)$/.exec(url.pathname)?.[1];
    if (actions !== undefined) {
      if (auth !== "Bearer ghs_logs") return send(403, { message: "Resource not accessible" });
      const shown = (run: ActionsRun) => ({
        id: run.id,
        run_attempt: run.attempt ?? 1,
        event: run.event,
        status: run.done === false ? "in_progress" : "completed",
        head_branch: run.branch,
        head_sha: run.head,
        display_title: run.title ?? "Aristotle nightly",
        html_url: `https://github.test/${REPO}/actions/runs/${run.id}`,
        created_at: new Date(run.at).toISOString(),
        run_started_at: new Date(run.started ?? run.at).toISOString(),
        updated_at: new Date((run.changed ?? run.at) + 60_000).toISOString(),
        repository: { full_name: REPO },
      });
      const looked = /^jobs\/(\d+)$/.exec(actions);
      const inRun = state.jobs.findIndex((jobs) =>
        jobs.some(({ id }) => id === Number(looked?.[1])),
      );
      if (looked !== null && inRun !== -1) return send(200, { run_id: 9000 + inRun });
      const ofRun = state.jobs[Number(/^runs\/(\d+)\/jobs$/.exec(actions)?.[1]) - 9000];
      if (ofRun !== undefined) return send(200, { total_count: ofRun.length, jobs: ofRun });
      const file = /^workflows\/([^/]+)(\/runs)?$/.exec(actions);
      const found = state.workflows.get(file?.[1] ?? "");
      if (found !== undefined) {
        return send(
          200,
          file?.[2] === undefined
            ? { state: found.state }
            : { workflow_runs: found.runs.map(shown) },
        );
      }
      const at = /^runs\/(\d+)\/attempts\/(\d+)(\/jobs)?$/.exec(actions);
      const run = [...state.workflows.values()]
        .flatMap(({ runs }) => runs)
        .find((one) => one.id === Number(at?.[1]) && (one.attempt ?? 1) === Number(at?.[2]));
      if (run === undefined) return send(404, { message: "Not Found" });
      return send(200, at?.[3] === undefined ? shown(run) : { jobs: run.jobs });
    }
    if (auth !== "Bearer ghs_test") return send(401, { message: "Bad credentials" });
    if (route === "POST /graphql") {
      const asked = JSON.parse(body) as { query: string; variables: { id: string } };
      const pull = [...state.pulls.values()].find(
        (each) => `PR_${each.number}` === asked.variables.id,
      );
      if (!asked.query.includes("markPullRequestReadyForReview") || pull === undefined)
        return send(200, { data: null, errors: [{ type: "NOT_FOUND", message: "Not found" }] });
      if (state.refuseReady !== undefined) {
        return send(200, {
          data: { markPullRequestReadyForReview: null },
          errors: [{ type: "FORBIDDEN", message: state.refuseReady }],
        });
      }
      pull.draft = false;
      state.readies.push(pull.number);
      state.afterReady?.(pull.number);
      return send(200, {
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }
    const prefix = `/repos/${REPO}`;
    if (!url.pathname.startsWith(prefix)) return send(404, { message: "Not Found" });
    if (state.moved) return send(301, { message: "Moved Permanently" });
    const path = url.pathname.slice(prefix.length);
    if (path === "/pulls" && request.method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");
      // Newest first and 100 a page, as the client asks.
      const from = url.searchParams.get("head");
      const listed = [...state.pulls.values()]
        .filter((pull) => from === null || from === `${REPO.split("/")[0]}:${pull.headRef}`)
        .toSorted((a, b) => b.number - a.number)
        .slice((page - 1) * 100, page * 100);
      // A listed PR has no `merged`, only when it was.
      return send(
        200,
        listed.map((pull) => ({
          number: pull.number,
          state: pull.state,
          merged_at: pull.merged ? "2026-12-16T00:00:00Z" : null,
          html_url: `https://github.com/${REPO}/pull/${pull.number}`,
          head: { sha: pull.head, ref: pull.headRef, repo: { full_name: pull.headRepo } },
          base: { ref: pull.base, repo: { full_name: state.named } },
        })),
      );
    }
    let match = /^\/pulls\/(\d+)$/.exec(path);
    if (match !== null && request.method === "GET") {
      const pull = state.pulls.get(Number(match[1]));
      if (pull === undefined) return send(404, { message: "Not Found" });
      const unknown = state.unknown.get(pull.number) ?? 0;
      if (unknown > 0) state.unknown.set(pull.number, unknown - 1);
      const blocked =
        pull.requires !== undefined &&
        !(state.checks.get(pull.head) ?? []).some(
          ({ name, conclusion }) => name === pull.requires && conclusion === "success",
        );
      return send(200, {
        number: pull.number,
        node_id: `PR_${pull.number}`,
        state: pull.state,
        draft: pull.draft === true,
        merged: pull.merged,
        merged_at: pull.merged ? "2026-12-16T00:00:00Z" : null,
        merge_commit_sha: pull.merged ? sha(`merged ${pull.head}`) : null,
        mergeable_state:
          unknown > 0
            ? "unknown"
            : pull.conflicted === true
              ? "dirty"
              : blocked
                ? "blocked"
                : "clean",
        body: pull.body ?? null,
        labels: (pull.labels ?? []).map((name) => ({ name })),
        html_url: `https://github.com/${REPO}/pull/${pull.number}`,
        head: { sha: pull.head, ref: pull.headRef, repo: { full_name: pull.headRepo } },
        base: { ref: pull.base },
      });
    }
    if (match !== null && request.method === "PATCH") {
      const pull = state.pulls.get(Number(match[1]));
      if (pull === undefined) return send(404, { message: "Not Found" });
      pull.body = (JSON.parse(body) as { body: string }).body;
      return send(200, {});
    }
    match = /^\/pulls\/(\d+)\/merge$/.exec(path);
    if (match !== null && request.method === "PUT") {
      const pull = state.pulls.get(Number(match[1]));
      const asked = JSON.parse(body) as { sha: string; merge_method: string };
      if (pull === undefined) return send(404, { message: "Not Found" });
      if (pull.merged || pull.state !== "open" || pull.conflicted === true)
        return send(405, { message: "Pull Request is not mergeable" });
      if (pull.draft === true) return send(405, { message: "Pull Request is still a draft" });
      if (asked.sha !== pull.head) return send(409, { message: "Head branch was modified." });
      if (state.refuseMerge !== undefined) return send(405, { message: state.refuseMerge });
      if ((state.running.get(pull.head) ?? 0) > 0)
        return send(405, { message: 'Required status check "Test" is in progress.' });
      pull.merged = true;
      pull.state = "closed";
      state.merges.push({ number: pull.number, sha: asked.sha, method: asked.merge_method });
      return send(200, { sha: sha(`merged ${pull.head}`), merged: true });
    }
    match = /^\/commits\/([0-9a-f]{40})\/check-suites$/.exec(path);
    if (match !== null) {
      const going = state.unfinished.has(match[1]!) || (state.running.get(match[1]!) ?? 0) > 0;
      const suites = [
        { status: going ? "in_progress" : "completed", app: { slug: "github-actions" } },
        // An app that never ran a check leaves one that stays queued.
        { status: "queued", app: { slug: "another-app" } },
      ];
      return send(200, { total_count: suites.length, check_suites: suites });
    }
    match = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
    if (match !== null) {
      const commit = match[1]!;
      // GitHub runs no CI for a PR that conflicts with its base.
      const conflicted = [...state.pulls.values()].some(
        (pull) => pull.head === commit && pull.state === "open" && pull.conflicted === true,
      );
      const running = state.running.get(commit) ?? 0;
      if (running > 0) state.running.set(commit, running - 1);
      const runs =
        conflicted && !state.keepsChecks
          ? []
          : running > 0
            ? [{ name: "Test", status: "in_progress", conclusion: null }]
            : (state.checks.get(commit) ?? [
                { name: "Test", status: "completed", conclusion: "success" },
              ]);
      state.afterChecksRead?.(commit);
      return send(200, { total_count: runs.length, check_runs: runs });
    }
    match = /^\/commits\/([0-9a-f]{40})\/status$/.exec(path);
    if (match !== null) {
      const latest = new Map<string, StatusState>();
      for (const status of state.statuses.get(match[1]!) ?? []) {
        if (!latest.has(status.context)) latest.set(status.context, status);
      }
      return send(200, { total_count: latest.size, statuses: [...latest.values()] });
    }
    match = /^\/commits\/([0-9a-f]{40})\/statuses$/.exec(path);
    if (match !== null) return send(200, state.statuses.get(match[1]!) ?? []);
    match = /^\/pulls\/(\d+)\/files$/.exec(path);
    if (match !== null) {
      // 100 a page, as the client asks; GitHub lists no more than 3,000.
      const page = Number(url.searchParams.get("page") ?? "1");
      return send(
        200,
        state.changed
          .slice(0, 3000)
          .slice((page - 1) * 100, page * 100)
          .map((filename) => ({ filename, status: "modified" })),
      );
    }
    const branch = state.bases.find((name) => path === `/git/ref/heads/${name}`);
    if (branch !== undefined) {
      return send(200, { ref: `refs/heads/${branch}`, object: { type: "commit", sha: BASE } });
    }
    match = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path);
    if (match !== null) {
      const page = state.pages.get(match[1]!);
      return page === undefined
        ? send(404, { message: "Not Found" })
        : send(200, { message: page.message });
    }
    match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(path);
    if (match !== null) {
      const text = [...state.pages.values()]
        .flatMap((page) => Object.entries(page.files))
        .find(([name]) => sha(name) === match![1])?.[1];
      return text === undefined
        ? send(404, { message: "Not Found" })
        : send(200, { encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    match = /^\/git\/trees\/([^/]+)$/.exec(path);
    const page = state.pages.get(match?.[1] ?? "");
    if (page !== undefined) {
      const tree = Object.keys(page.files).map((name) => ({ path: name, sha: sha(name) }));
      return send(200, { truncated: false, tree });
    }
    if (match !== null) {
      const blob = (text: string) =>
        NodeCrypto.createHash("sha1")
          .update(`blob ${Buffer.byteLength(text)}\0`)
          .update(text)
          .digest("hex");
      return send(200, {
        truncated: state.cutTree,
        tree: [...state.files].map(([name, text]) => ({
          path: name,
          mode: "100644",
          type: "blob",
          sha: blob(text),
        })),
      });
    }
    match = /^\/contents\/(.+)$/.exec(path);
    if (match !== null) {
      const file = state.files.get(decodeURIComponent(match[1]!));
      state.refs.push(url.searchParams.get("ref") ?? "");
      if (state.failsFile?.(url.searchParams.get("ref") ?? "") === true) {
        return send(502, { message: "Server Error" });
      }
      if (file === undefined || !/^[0-9a-f]{40}$/.test(url.searchParams.get("ref") ?? "")) {
        return send(404, { message: "Not Found" });
      }
      if (file.length > 1_000_000) {
        return send(403, {
          message: "This API returns blobs up to 1 MB in size.",
          errors: [{ resource: "Blob", field: "data", code: "too_large" }],
        });
      }
      return send(200, {
        type: "file",
        encoding: "base64",
        content: Buffer.from(file).toString("base64"),
      });
    }
    if (path === "/labels") {
      const page = Number(url.searchParams.get("page") ?? "1");
      return send(
        200,
        state.repoLabels.slice((page - 1) * 100, page * 100).map((name) => ({ name })),
      );
    }
    match = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(path);
    if (match !== null) {
      const pull = state.pulls.get(Number(match[1]));
      if (pull === undefined) return send(404, { message: "Not Found" });
      const on = pull.labels ?? [];
      if (request.method === "DELETE") {
        const label = decodeURIComponent(match[2]!);
        if (!on.includes(label)) return send(404, { message: "Label does not exist" });
        pull.labels = on.filter((one) => one !== label);
        state.labelled.push(`off ${label}`);
      } else {
        for (const label of (JSON.parse(body) as { labels: Array<string> }).labels) {
          if (on.includes(label)) continue;
          pull.labels = [...(pull.labels ?? []), label];
          state.labelled.push(`on ${label}`);
          await state.onLabel?.(pull, label);
        }
      }
      return send(200, []);
    }
    match = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (match !== null) {
      const number = Number(match[1]);
      const comments = state.comments.get(number) ?? [];
      if (request.method === "GET")
        return send(200, url.searchParams.get("page") === "1" ? comments : []);
      comments.push({ body: (JSON.parse(body) as { body: string }).body });
      state.comments.set(number, comments);
      return send(201, {});
    }
    return send(404, { message: "Not Found" });
  });

/** GitHub's stand-in alone, listening, with the App config that reaches it. */
export const fakeGitHub = async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-github-"));
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = NodePath.join(folder, "app.pem");
  NodeFS.writeFileSync(keyFile, privateKey.export({ type: "pkcs1", format: "pem" }), {
    mode: 0o600,
  });
  const state = new GitHubState();
  const server = gitHubServer(state, publicKey);
  const port = await listen(server);
  return {
    state,
    config: {
      api: `http://127.0.0.1:${port}`,
      app: { client_id: "Iv-test", private_key: keyFile, installation: 42 },
      gate_app: GATE_APP,
    },
    close: () => {
      server.close();
      NodeFS.rmSync(folder, { recursive: true, force: true });
    },
  };
};

/** The warden on its socket: one JSON line in, one JSON line out. */
const wardenServer = (world: World) =>
  NodeNet.createServer((socket) => {
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\n");
      if (end === -1) return;
      const request = JSON.parse(received.slice(0, end)) as Record<string, unknown>;
      world.wardenRequests.push(request);
      const seq = world.wardenRequests.length;
      const reply = (decision: "allow" | "deny", reasons: ReadonlyArray<string>, extra = {}) =>
        socket.end(
          `${JSON.stringify({ decision, reasons, policy_version: "test", seq, ...extra })}\n`,
        );
      switch (request["op"]) {
        case "check":
          return world.warden.permitted
            ? reply("allow", ["permit test"])
            : reply("deny", ["no permit"]);
        case "permit":
          return reply("allow", ["added"]);
        case "holds":
          return reply("allow", [], { holds: world.warden.holds });
        case "gate": {
          const gate = request as unknown as GateRequest;
          const decided = world.warden.gate(gate);
          if (!decided.allow) {
            const { unlisted_device } = decided;
            return reply("deny", decided.reasons, unlisted_device ? { unlisted_device } : {});
          }
          const number = Number(gate.pr.split("#")[1]);
          world.github.status(gate.head, {
            context: "loop/gate",
            state: "success",
            description: `warden record ${seq}: ${gate.pr} into ${world.github.pulls.get(number)?.base}, run ${gate.run}`,
            creator: { login: GATE_APP },
          });
          world.warden.afterGate?.(gate, world);
          return void (world.gated?.(gate.head) ?? Promise.resolve()).then(() =>
            reply("allow", decided.reasons),
          );
        }
        default:
          return reply("deny", ["unknown op"]);
      }
    });
  });

/** The tracker's workflow, in its order. */
const TICKET_STATES = [
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "open", name: "In Review" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
] as const;

const ticketDetail = (world: World) => {
  const name = world.ticketStates.at(-1) ?? "Todo";
  return {
    ...issue,
    state: TICKET_STATES.find((state) => state.name === name) ?? { category: "open", name },
    // As Linear's address, which ends in the title's words, so a new title changes it.
    url:
      world.ticketTitle === issue.title
        ? issue.url
        : `${issue.url}/${world.ticketTitle.toLowerCase().replaceAll(" ", "-")}`,
    title: world.ticketTitle,
    body: world.ticketBody,
    writable: true,
    states: TICKET_STATES,
    comments: world.ticketComments.map((body, index) => ({
      id: `c${index}`,
      author: null,
      body,
      createdAt: "2026-12-16T00:00:00.000Z",
      url: null,
    })),
  } as unknown as IssueDetail;
};

/** The run's journaled steps and its end, once it has ended or stopped to ask nothing more. */
export interface Ended {
  readonly run: WorkflowRun;
  readonly steps: ReadonlyArray<WorkflowStep>;
  /** What the run touched, and which steps did. */
  readonly references: ReadonlyArray<WorkflowRunReference>;
  /** What each run kept of its proofs for the project's dispatcher. */
  readonly proofs: ReadonlyArray<unknown>;
}

// The words settingsWords.test.ts keeps off the loop's settings page.
const INSIDE = /\b(warden|gates?|gated|sweeps?|prox(y|ies))\b/i;

/** Fails a test whose run shows, without all its steps, one only its author has a name for. */
export const plainSteps = (
  steps: ReadonlyArray<Pick<WorkflowStep, "name" | "kind" | "title" | "bookkeeping">>,
) => {
  const inside = steps.filter(
    (step) => step.bookkeeping !== true && step.title !== undefined && INSIDE.test(step.title),
  );
  if (inside.length > 0) {
    throw new Error(
      `Steps in the loop's own words: ${inside.map((step) => step.title).join(", ")}`,
    );
  }
  const unnamed = steps.filter(
    // A wait for a time or for a place in a pool has the app's words.
    (step) =>
      step.bookkeeping !== true &&
      step.title === undefined &&
      !["sleep", "queue"].includes(step.kind),
  );
  if (unnamed.length > 0) {
    throw new Error(`Steps with no plain words: ${unnamed.map((step) => step.name).join(", ")}`);
  }
};

export const ENDED: ReadonlyArray<WorkflowRun["status"]> = [
  "completed",
  "stopped",
  "skipped",
  "cancelled",
  "paused",
];
const QUESTION =
  /^(pickup|permit\/pickup|merge\/[0-9a-f]{40}(\/\d+)?|stuck\/\d+|unsettled\/\d+|blocked\/\d+|unchanged\/\d+|refused\/\d+\/\d+|last\/\d+\/card(\/\d+)?|(proof\/\d+|spec)\/(ask(\/\d+)?|lost|absent(\/\d+)?|late\/\d+|paused\/\d+|owner\/\d+|look(\/\d+)?(\/again\/\d+)?\/late))$/;

let lifetimes = 0;

/** Two sweeps, which start the one ticket run between them: its id. */
const sweepTwice = Effect.fn("test.sweepTwice")(function* (
  workflows: Workflows.Workflows["Service"],
  world: World,
  retried: boolean,
) {
  let due: string | undefined;
  for (const key of ["sweep-1", "sweep-2"]) {
    // Each sweep is due when it starts, as its trigger's would be.
    due = retried && due !== undefined ? due : DateTime.formatIso(yield* DateTime.now);
    const { runId } = yield* workflows.start(
      "loop-sweep",
      { scheduledAt: due },
      { idempotencyKey: key },
    );
    const swept = yield* workflows
      .waitFor(runId, (run) => ENDED.includes(run.status))
      .pipe(Effect.timeout("30 seconds"));
    world.sweeps.push({ status: swept.status, title: swept.title, detail: swept.detail });
    // A sweep that begins no run and is refused none had nothing to do.
    if (swept.status !== "completed" && swept.status !== "skipped") {
      return yield* Effect.die(new Error(`The sweep ended ${swept.status}: ${swept.detail}`));
    }
  }
  const tickets = (yield* workflows.list()).filter((run) => run.workflow === "loop-ticket");
  if (tickets.length !== 1) {
    return yield* Effect.die(
      new Error(`The sweeps started ${tickets.length} ticket runs, not one.`),
    );
  }
  return tickets[0]!.runId;
});

/**
 * Puts the fake Aristotle in `folder`: a launcher `aristotle` for its script, and the login folder
 * `aristotle-login` it keeps its state in, with the key `aristotle login` would have stored.
 */
export const installAristotle = (folder: string, aristotle: NonNullable<Scenario["aristotle"]>) => {
  const login = NodePath.join(folder, "aristotle-login");
  const fakeState = NodePath.join(login, "fake.json");
  const cli = NodePath.join(folder, "aristotle");
  NodeFS.mkdirSync(NodePath.join(login, "aristotle"), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(login, "aristotle", "credentials.json"),
    JSON.stringify({ api_key: ARISTOTLE_KEY }),
    { mode: 0o600 },
  );
  NodeFS.writeFileSync(
    fakeState,
    JSON.stringify({
      key: ARISTOTLE_KEY,
      ...aristotle,
      projects: (aristotle.projects ?? []).map((project) => ({ tasks: [], ...project })),
      calls: [],
      envs: [],
      authed: [],
    }),
  );
  NodeFS.writeFileSync(
    cli,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(NodePath.join(HERE, "fake-aristotle.mjs"))} "$@"\n`,
    { mode: 0o700 },
  );
  return {
    config: { cli, config: login },
    /** Its state, or nothing once its folder is gone. */
    read: () =>
      NodeFS.existsSync(fakeState)
        ? (JSON.parse(NodeFS.readFileSync(fakeState, "utf8")) as FakeAristotle)
        : undefined,
  };
};

/**
 * Runs the scenario's ticket from its start to its end on a fresh server, answering each question
 * as the scenario says, and returns the world and how the run ended.
 */
export const runTicket = async (scenario: Scenario) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-ticket-"));
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = NodePath.join(folder, "app.pem");
  NodeFS.writeFileSync(keyFile, privateKey.export({ type: "pkcs1", format: "pem" }), {
    mode: 0o600,
  });
  NodeFS.cpSync(NodePath.join(HERE, "..", "briefs.example"), NodePath.join(folder, "briefs"), {
    recursive: true,
  });

  const fake =
    scenario.aristotle === undefined ? undefined : installAristotle(folder, scenario.aristotle);
  let lastFake: FakeAristotle | undefined;
  const world: World = {
    github: new GitHubState(),
    warden: {
      permitted: true,
      gate: () => ({ allow: true, reasons: ["round 1's 2 reviews approve it"] }),
      holds: [],
      ...scenario.warden,
    },
    wardenRequests: [],
    turns: [],
    told: [],
    sweeps: [],
    agentStarts: [],
    ticketComments: [],
    ticketBody: "Please add the thing.",
    ticketTitle: issue.title,
    news: [],
    ticketStates: [],
    refusedMoves: [],
    answered: [],
    brought: [],
    aristotle: () => {
      // Read while the run's folder is there, and kept for after.
      lastFake = fake?.read() ?? lastFake;
      return lastFake;
    },
  };
  scenario.github?.(world.github);
  const github = gitHubServer(world.github, publicKey);
  const warden = wardenServer(world);
  const [githubPort, wardenPort] = await Promise.all([listen(github), listen(warden)]);
  const example = JSON.parse(
    NodeFS.readFileSync(NodePath.join(HERE, "..", "projects.example.json"), "utf8"),
  ) as {
    projects: { example: Record<string, unknown> };
  };
  const settings = {
    ...(fake === undefined ? {} : { aristotle: fake.config }),
    warden: { port: wardenPort },
    github: {
      api: `http://127.0.0.1:${githubPort}`,
      app: { client_id: "Iv-test", private_key: keyFile, installation: 42 },
      gate_app: GATE_APP,
    },
    projects: {
      example: {
        ...example.projects.example,
        // The example names screens; a test that wants them sets them.
        pictures: undefined,
        project: "project-1",
        repo: REPO,
        briefs: NodePath.join(folder, "briefs"),
        timeouts: { dispatch: "1 hour", build: "1 hour", review: "1 hour", question: "1 day" },
        checkout: undefined,
        worktrees: undefined,
        ...scenario.project,
      },
      ...Object.fromEntries(
        Object.entries(scenario.projects ?? {}).map(([name, entry]) => [
          name,
          {
            ...example.projects.example,
            pictures: undefined,
            project: "project-1",
            repo: REPO,
            briefs: NodePath.join(folder, "briefs"),
            checkout: undefined,
            worktrees: undefined,
            ...entry,
          },
        ]),
      ),
    },
  };
  NodeFS.writeFileSync(NodePath.join(folder, "projects.json"), JSON.stringify(settings));
  process.env["LOOP_PROJECTS"] = NodePath.join(folder, "projects.json");

  /** The second ticket's key, by its run. */
  const runOf = new Map<string, string>();
  const outputs = new Map<string, unknown>();
  const worktrees = new Map<string, string>();
  const deaths = new Map<string, string>();
  const finishing = new Map<string, Promise<unknown> | undefined>();
  const agents = WorkflowAgents.of({
    start: Effect.fn("test.agents.start")(function* (input) {
      const threadId = input.thread ?? `thread-${input.key}`;
      world.agentStarts.push(input.origin.step);
      yield* tell(input.origin.runId, input.origin.step);
      if (!outputs.has(input.key)) {
        const beside = runOf.get(input.origin.runId);
        const turn: Turn = {
          key: input.key,
          step: input.origin.step,
          role: input.origin.role,
          thread: input.thread,
          threadId,
          environment: input.environment,
          model: input.model?.model,
          workspace: input.launch?.workspace,
          prompt: input.prompt,
          ...(beside === undefined ? {} : { ticket: beside }),
        };
        world.turns.push(turn);
        const death = scenario.dies?.(turn);
        if (death !== undefined) deaths.set(input.key, death);
        outputs.set(input.key, death === undefined ? scenario.agent(turn, world) : undefined);
        finishing.set(input.key, scenario.finishes?.(turn, world));
        const worktree = scenario.worktree?.(turn);
        if (worktree !== undefined) worktrees.set(input.key, worktree);
      }
      return yield* Effect.succeed({ threadId, turnId: input.key });
    }),
    result: Effect.fn("test.agents.result")(function* (turn) {
      yield* Effect.promise(async () => finishing.get(turn.turnId));
      const death = deaths.get(turn.turnId);
      if (death !== undefined) return { ending: "failed" as const, detail: death, reply: "" };
      const worktree = worktrees.get(turn.turnId);
      return yield* Effect.succeed({
        ending: "completed" as const,
        detail: "",
        reply: "",
        output: outputs.get(turn.turnId) as never,
        ...(worktree === undefined ? {} : { worktree }),
      });
    }),
    interrupt: Effect.fn("test.agents.interrupt")(function* () {
      return yield* Effect.succeed("ended" as const);
    }),
  });
  let server: Workflows.Workflows["Service"] | undefined;
  /** The run being driven. */
  let driven: string | undefined;
  const toldAt = new Set<string>();
  const rewrittenAt = new Set<string>();
  let yeses = 0;
  /** Changes the ticket as `scenario.rewrites` has it for `at`, once. */
  const rewrite = Effect.fn("test.rewrite")(function* (at: string) {
    const texts = rewrittenAt.has(at) ? undefined : scenario.rewrites?.(at);
    if (texts === undefined || server === undefined) return;
    rewrittenAt.add(at);
    for (const { title, body, edit } of texts) {
      world.ticketTitle = title ?? world.ticketTitle;
      world.ticketBody = body;
      if (edit === true) continue;
      const { url } = ticketDetail(world);
      const now = yield* DateTime.now;
      yield* Effect.orDie(
        server.storeSet(keys.dispatcherApproval("example", issue), {
          url,
          title: world.ticketTitle,
          body,
          sessionId: OWNER_SESSION,
          // Beside the answers' own times, and never the same twice.
          at: DateTime.formatIso(DateTime.add(now, { milliseconds: yeses++ })),
        }),
      );
    }
  });
  if (scenario.rewrites !== undefined) {
    world.gated = (head) => Effect.runPromise(rewrite(`gate/${head}`));
  }
  /** Sends what `scenario.tells` has for `at`, once. */
  const tell = Effect.fn("test.tell")(function* (runId: string, at: string) {
    yield* rewrite(at);
    const message = toldAt.has(at) ? undefined : scenario.tells?.(at);
    if (message === undefined || server === undefined) return;
    toldAt.add(at);
    const came = yield* Effect.orDie(
      server.keepMessage(runId, { text: message.text, beforeMerge: message.beforeMerge === true }),
    );
    world.told.push([at, came]);
  });
  const lostReplies = new Set<string>();
  const forge = WorkflowForge.of({
    ...unavailable,
    issues: {
      ...unavailable.issues,
      list: () => Effect.succeed(scenario.listed ?? []),
      read: (of) =>
        Effect.gen(function* () {
          if (driven !== undefined) yield* tell(driven, "reading");
          const { beside: second } = scenario;
          const detail = ticketDetail(world);
          return second === undefined || !("key" in of) || of.key !== second.key
            ? detail
            : { ...detail, ...second };
        }),
      comment: (_, body) => Effect.sync(() => void world.ticketComments.push(body)),
      setState: (_, name) =>
        Effect.suspend(() => {
          if (scenario.refuses?.includes(name)) {
            world.refusedMoves.push(name);
            return Effect.fail(new WorkflowForgeError({ reason: `The tracker refused ${name}.` }));
          }
          world.ticketStates.push(name);
          if (!scenario.losesReply?.includes(name) || lostReplies.has(name)) return Effect.void;
          lostReplies.add(name);
          return Effect.fail(new WorkflowForgeError({ reason: `The reply to ${name} was lost.` }));
        }),
    },
  });
  const database = NodeSqliteClient.layer({ filename: NodePath.join(folder, "state.sqlite") });

  const program = Effect.gen(function* () {
    yield* Effect.provide(MIGRATIONS, database);
    yield* Effect.provide(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const key of scenario.pruned ?? []) {
          yield* sql`INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key) VALUES ('loop-ticket', ${key})`;
        }
      }),
      database,
    );
    const pictureChanges = yield* PubSub.unbounded<string>();
    const pictures =
      scenario.pictures === undefined
        ? Layer.empty
        : Layer.mock(WorkflowPictures)({
            seen: () => Effect.sync(() => scenario.pictures!(world)),
            keep: (_, step, given) =>
              Effect.sync(() => {
                world.brought.push({ ...given, step });
                return given.pictures.length;
              }),
            changes: pictureChanges,
          });
    /** A server whose workflows are the file `module`'s. */
    const serve = (module: string) =>
      Effect.map(Effect.orDie(loadDefinitions(module, ++lifetimes)), (loaded) =>
        WorkflowEngine.layer(loaded).pipe(
          Layer.provide(Layer.succeed(WorkflowAgents, agents)),
          Layer.provide(pictures),
          Layer.provide(Layer.succeed(WorkflowForge, forge)),
          Layer.provide(database),
          Layer.provide(PlatformCrypto.layer),
          Layer.orDie,
        ),
      );
    const askedOf = new Map<string, Set<string>>();
    /** Waits until `when` holds of the run's steps. `watch` tells of none while they change fast. */
    const stepsSeen = (
      workflows: Workflows.Workflows["Service"],
      runId: string,
      when: (steps: ReadonlyArray<WorkflowStep>) => boolean,
    ) =>
      Effect.gen(function* () {
        while (!when((yield* workflows.get(runId)).steps)) yield* Effect.sleep("10 millis");
      }).pipe(Effect.ignore);
    /** Answers the run's questions until it ends, or, with `until`, until it waits there. */
    const drive = Effect.fn("test.drive")(function* (
      workflows: Workflows.Workflows["Service"],
      runId: string,
      until?: string,
    ) {
      server = workflows;
      const ticket = runOf.get(runId);
      driven = ticket === undefined ? runId : driven;
      const asked = askedOf.get(runId) ?? new Set<string>();
      askedOf.set(runId, asked);
      const left = new Set<string>();
      // A short sleep leaves the run running, so its step is looked for at each change.
      if (scenario.tells !== undefined) {
        yield* workflows.watch.pipe(
          Stream.runForEach(() =>
            Effect.gen(function* () {
              const { steps } = yield* workflows.get(runId);
              for (const step of steps) {
                if (step.kind === "sleep" && step.status === "running") {
                  yield* tell(runId, step.name);
                }
              }
            }),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      }
      const { sees } = scenario;
      if (sees !== undefined && ticket === undefined) {
        yield* Effect.forkScoped(
          stepsSeen(workflows, runId, (steps) => {
            sees(steps, world);
            return false;
          }),
        );
      }
      for (;;) {
        const run = yield* workflows
          .waitFor(
            runId,
            (now) =>
              ENDED.includes(now.status) ||
              (now.status === "waiting" &&
                now.detail !== null &&
                (now.detail === until ||
                  (!toldAt.has(now.detail) && scenario.tells?.(now.detail) !== undefined) ||
                  (QUESTION.test(now.detail) && !asked.has(now.detail) && !left.has(now.detail)))),
          )
          .pipe(Effect.timeout("60 seconds"));
        const read = yield* workflows.get(runId);
        if (ENDED.includes(run.status)) {
          if (scenario.rewrites !== undefined) {
            const [watched] = yield* workflows.stored(keys.dispatcherWatched("example"));
            const { queue } = watched!.value as unknown as {
              readonly queue: ReadonlyArray<{ readonly event: World["news"][number] }>;
            };
            world.news = queue.map(({ event }) => event);
          }
          const proofs = (yield* workflows.stored("loop/proofs/")).map(({ value }) => value);
          return { run, steps: read.steps, references: read.references, proofs } as Ended;
        }
        const name = run.detail!;
        yield* tell(runId, name);
        if (name === until) return undefined;
        if (!QUESTION.test(name)) continue;
        const question = read.questions.find((open) => open.name === name);
        const given = yield* Effect.promise(async () =>
          scenario.answer(name, world, ticket ?? issue.displayKey),
        );
        if (given === null) {
          left.add(name);
          continue;
        }
        if (question === undefined || given === undefined) {
          return yield* Effect.die(
            new Error(`The run asked ${name}, which the test didn't expect.`),
          );
        }
        asked.add(name);
        const { unsigned, from, ...answer } = typeof given === "string" ? { choice: given } : given;
        world.answered.push({
          name,
          choice: answer.choice,
          request: question.request,
          ...(ticket === undefined ? {} : { ticket }),
        });
        yield* workflows.answer(
          runId,
          name,
          { ...answer, asking: question.asking ?? "" },
          unsigned === true ? undefined : (from ?? { label: "test", sessionId: OWNER_SESSION }),
        );
      }
    });
    const startRun = Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      if (scenario.approved !== undefined) {
        yield* workflows.storeSet(keys.dispatcherApproval("example", issue), {
          url: issue.url,
          ...scenario.approved,
          sessionId: OWNER_SESSION,
          at: "2026-12-16T00:00:00.000Z",
        });
      }
      if (scenario.rewrites !== undefined) {
        // As the watcher's first look leaves it, with no run going yet.
        yield* workflows.storeSet(keys.dispatcherWatched("example"), {
          project: issue.projectId,
          generation: 0,
          told: [],
          going: [],
          sent: [],
          idle: false,
          checked: 0,
          looked: 0,
          next: 1,
          queue: [],
          delivered: 0,
          batch: null,
        });
      }
      return scenario.sweep
        ? yield* sweepTwice(workflows, world, scenario.sweep === "retried")
        : (yield* workflows.start(
            "loop-ticket",
            {
              project: "example",
              issue,
              ...(scenario.attempt === undefined ? {} : { attempt: scenario.attempt }),
            },
            { idempotencyKey: "ticket-under-test" },
          )).runId;
    });
    const upgrade = scenario.upgrade;
    const restart = scenario.restart;
    /** Waits until `when` holds of the fake's state, woken by each change to its folder. */
    const until = (when: (fake: FakeAristotle, world: World) => boolean) =>
      Effect.callback<void>((resume) => {
        const check = () => {
          const fake = world.aristotle();
          if (fake !== undefined && when(fake, world)) {
            watcher.close();
            resume(Effect.void);
          }
        };
        const watcher = NodeFS.watch(fake!.config.config, check);
        check();
        return Effect.sync(() => watcher.close());
      });
    /** Starts the run of `beside`, or finds it where it started before a restart. */
    const startBeside = Effect.fn("test.startBeside")(function* (
      workflows: Workflows.Workflows["Service"],
      second: Issue,
    ) {
      const { runId: other } = yield* workflows.start(
        "loop-ticket",
        { project: "example", issue: second },
        { idempotencyKey: "second-ticket" },
      );
      runOf.set(other, second.displayKey);
      return other;
    });
    const runId =
      restart !== undefined
        ? yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const workflows = yield* Workflows.Workflows;
                const started = yield* startRun;
                if (scenario.beside !== undefined) {
                  const other = yield* startBeside(workflows, scenario.beside);
                  yield* Effect.forkScoped(drive(workflows, other));
                }
                const first = yield* Effect.raceFirst(
                  Effect.map(drive(workflows, started), (ended) => ended ?? null),
                  Effect.as(
                    restart.at === undefined
                      ? until(restart.when ?? (() => false))
                      : stepsSeen(workflows, started, (steps) => restart.at!(steps, world)),
                    undefined,
                  ),
                );
                if (first !== undefined) {
                  return yield* Effect.die(
                    new Error(
                      `The run ended ${first?.run.status} before the restart: ${first?.run.detail}`,
                    ),
                  );
                }
                return started;
              }),
              yield* serve(restart.from ?? TICKET),
            ),
          )
        : upgrade === undefined
          ? undefined
          : yield* Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const started = yield* startRun;
                  const ended = yield* drive(yield* Workflows.Workflows, started, upgrade.at);
                  if (ended !== undefined) {
                    if (
                      ended.run.status !== "paused" ||
                      ended.run.detail?.startsWith(`${upgrade.at}: `) !== true
                    ) {
                      return yield* Effect.die(
                        new Error(
                          `The run ended ${ended.run.status} before it waited at ${upgrade.at}.`,
                        ),
                      );
                    }
                    world.paused = ended;
                  }
                  return started;
                }),
                yield* serve(upgrade.from),
              ),
            );
    if (restart !== undefined) world.restarted = true;
    return yield* Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          if (world.paused !== undefined) yield* workflows.resume(world.paused.run.runId);
          const { beside: second } = scenario;
          if (second === undefined) {
            return (yield* drive(workflows, runId ?? (yield* startRun)))!;
          }
          const other = yield* startBeside(workflows, second);
          const first = runId ?? (yield* startRun);
          const [ended, also] = yield* Effect.all(
            [drive(workflows, first), drive(workflows, other)],
            { concurrency: 2 },
          );
          const goOn = Effect.fn("test.goOn")(function* (at: string, came: Ended) {
            if (came.run.status !== "paused") return came;
            world.paused = came;
            yield* workflows.resume(at);
            return (yield* drive(workflows, at))!;
          });
          world.second = yield* goOn(other, also!);
          return yield* goOn(first, ended!);
        }),
        yield* serve(TICKET),
      ),
    );
  });
  try {
    const ended = await Effect.runPromise(Effect.provide(program, NodeServices.layer));
    // An older workflow file named its steps as it did then.
    if (scenario.upgrade === undefined && scenario.restart?.from === undefined) {
      plainSteps(ended.steps);
    }
    return { world, ...ended };
  } finally {
    world.aristotle();
    github.close();
    warden.close();
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};

/** A builder that pushes `head` to the run's branch and opens, or updates, PR 7 from it. */
export const builds = (world: World, turn: Turn, head: string) => {
  const existing = world.github.pulls.get(7);
  if (existing === undefined) {
    world.github.pulls.set(7, {
      number: 7,
      state: "open",
      merged: false,
      head,
      headRef: BRANCH,
      headRepo: REPO,
      base: "main",
    });
  } else {
    world.github.push(7, head);
  }
  return { pr: 7, head };
};

export const dispatches = () => ({
  decision: "build",
  plan: "Add the thing with a test.",
  reason: "The ticket is clear.",
});

/** A reviewer's verdict on the PR's head as it is now. */
export const reviews = (world: World, turn: Turn, verdict: "approve" | "changes") => ({
  verdict,
  head: world.github.pulls.get(7)!.head,
  findings:
    verdict === "approve"
      ? []
      : [{ summary: `${turn.step} found a problem`, file: "a.ts", line: 1 }],
});
