// The ticket run's decisions, as plain functions of what its steps read.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { Ci, Finding, Pull, Verdict } from "./schemas.ts";

/** The status the warden posts, which only its GitHub App may post on a gated repo. */
export const GATE_CONTEXT = "loop/gate";
// GitHub keeps a status's description to this length; the warden clips its own to it.
const GATE_DESCRIPTION_MAX = 120;

/**
 * The branch a ticket's builder works on: the loop names it, never the agent. Its key to read,
 * and a digest of the whole ticket, since two scopes of one project can share a key. A ticket
 * started again gets a branch of its own, so it never touches what its earlier run pushed.
 */
export const branchOf = (
  ticket: {
    readonly tracker: string;
    readonly host: string;
    readonly scope: string;
    readonly key: string;
  },
  attempt = 1,
) => {
  const readable = ticket.key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([ticket.tracker, ticket.host, ticket.scope, ticket.key]))
    .digest("hex")
    .slice(0, 8);
  return `loop/${readable}-${digest}${attempt === 1 ? "" : `-${attempt}`}`;
};

/** The branches of a ticket's first `runs` runs. */
export const branchesOf = (ticket: Parameters<typeof branchOf>[0], runs: number) =>
  Array.from({ length: runs }, (_, n) => branchOf(ticket, n + 1));

/**
 * Whether a picked-up ticket moves to `started`: only forward, so not from that state, the done
 * state, a closed one, one the tracker's workflow lists after it, or one it doesn't list. Never
 * to a closed state. A `started` the list lacks is the tracker's to refuse.
 */
export const movesToStarted = (
  ticket: {
    readonly state: { readonly category: string; readonly name: string };
    readonly states: ReadonlyArray<{ readonly category: string; readonly name: string }>;
  },
  started: string,
  done: string,
) => {
  const { state, states } = ticket;
  if (state.category === "closed" || state.name === started || state.name === done) return false;
  const from = states.findIndex((listed) => listed.name === state.name);
  const to = states.findIndex((listed) => listed.name === started);
  if (from === -1 || states[to]?.category === "closed") return false;
  return to === -1 || from < to;
};

/** `owner/repo#n`, as the warden names a PR. */
export const prName = (repo: string, number: number) => `${repo}#${number}`;

/**
 * Why `pull` isn't the run's own PR: from the branch the loop named, in the project's repo, into
 * its base. Undefined when it is.
 */
export const notOurs = (
  pull: Pull,
  want: { readonly repo: string; readonly branch: string; readonly base: string },
): string | undefined => {
  if (pull.headRepo === null || pull.headRepo.toLowerCase() !== want.repo.toLowerCase()) {
    return `${prName(want.repo, pull.number)}'s branch isn't in ${want.repo}`;
  }
  if (pull.headRef !== want.branch) {
    return `${prName(want.repo, pull.number)} is from ${pull.headRef}, not ${want.branch}`;
  }
  if (pull.base !== want.base) {
    return `${prName(want.repo, pull.number)} merges into ${pull.base}, not ${want.base}`;
  }
  return undefined;
};

export interface CheckRun {
  /** For a GitHub Actions job, the job's id too. */
  readonly id?: number;
  readonly app?: { readonly slug?: string } | null;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}
export interface CommitStatus {
  readonly context: string;
  readonly state: string;
  readonly description?: string | null;
  readonly target_url?: string | null;
}

/** A PR's label that asks one of the owner's machines for the check it names: see `loop/checks`. */
const ASKS_CHECK = /^loop-check:([A-Za-z0-9][A-Za-z0-9 ._-]{0,37})$/;

// Any other conclusion, `stale` or one GitHub adds later among them, is a failure.
const PASSED = new Set(["success", "neutral", "skipped"]);
const runFailed = (run: CheckRun) =>
  run.status === "completed" && !PASSED.has(run.conclusion ?? "");
const statusFailed = (status: CommitStatus) =>
  status.context !== GATE_CONTEXT && (status.state === "failure" || status.state === "error");

/** Each failed check, with the GitHub Actions job whose log says why, or null when it is none. */
export const failedJobs = (
  runs: ReadonlyArray<CheckRun>,
  statuses: ReadonlyArray<CommitStatus>,
): ReadonlyArray<{ readonly name: string; readonly job: number | null }> => [
  ...runs.filter(runFailed).map((run) => ({
    name: run.name,
    job: run.app?.slug === "github-actions" ? (run.id ?? null) : null,
  })),
  ...statuses.filter(statusFailed).map((status) => ({ name: status.context, job: null })),
];

/**
 * Where CI stands from a head's check runs and the latest status of each context. Anything still
 * running is pending, so the failures sent back are all of them. `loop/gate` is the warden's, not
 * CI's. A head with nothing listed yet is pending: checks take a moment to appear after a push.
 * So is a check that one of the PR's `labels` asks for, until its machine has posted something.
 */
export const ciOf = (
  head: string,
  runs: ReadonlyArray<CheckRun>,
  statuses: ReadonlyArray<CommitStatus>,
  labels: ReadonlyArray<string> = [],
): Ci => {
  const counted = statuses.filter((status) => status.context !== GATE_CONTEXT);
  const waiting = [
    ...counted
      .filter((status) => status.state === "pending")
      .map(({ context, description }) => (description ? `${context}: ${description}` : context)),
    ...labels
      .flatMap((label) => ASKS_CHECK.exec(label)?.[1] ?? [])
      .filter((name) => !counted.some((status) => status.context === name))
      .map((name) => `${name}: Asked for, and not taken up yet`),
  ];
  const pending = runs.some((run) => run.status !== "completed") || waiting.length > 0;
  const failing = [
    ...runs.filter(runFailed).map((run) => `${run.name}: ${run.conclusion}`),
    ...counted.filter(statusFailed).map((status) => {
      const more = [status.description, status.target_url].filter(Boolean).join(", ");
      return `${status.context}: ${status.state}${more === "" ? "" : ` (${more})`}`;
    }),
  ];
  const nothing = runs.length === 0 && counted.length === 0;
  const state = pending || nothing ? "pending" : failing.length > 0 ? "failing" : "passing";
  return { head, state, failing, ...(waiting.length > 0 ? { waiting } : {}) };
};

export type AfterReviews =
  | { readonly kind: "approved" }
  | { readonly kind: "moved" }
  | { readonly kind: "closed" }
  | { readonly kind: "changes"; readonly findings: ReadonlyArray<Finding & { reviewer: string }> };

/** Whether a reviewer found nothing that holds the merge, on `head` itself. */
export const approves = (head: string, verdict: Verdict) =>
  verdict.verdict === "approve" && verdict.head === head;

/**
 * What a verdict asks to change, and the points beside that, which hold nothing. One that asks for
 * changes and names only small points asks for those.
 */
export const named = ({ verdict, findings, small = [] }: Verdict) =>
  verdict === "approve"
    ? { asks: [], small: [...findings, ...small] }
    : findings.length === 0
      ? { asks: small, small: [] }
      : { asks: findings, small };

/**
 * What a round's reviews of `head` add up to, with the PR as it is now. A head that moved while
 * they read is reviewed again, never merged on an older head's verdicts. A verdict on another
 * head than the one asked about approves nothing.
 */
export const afterReviews = (
  head: string,
  now: Pull,
  verdicts: ReadonlyArray<{ readonly reviewer: string; readonly verdict: Verdict }>,
): AfterReviews => {
  if (now.state !== "open") return { kind: "closed" };
  if (now.head !== head) return { kind: "moved" };
  if (verdicts.every(({ verdict }) => approves(head, verdict))) {
    return { kind: "approved" };
  }
  const findings = verdicts.flatMap(({ reviewer, verdict }) => {
    if (verdict.head !== head) {
      return [{ reviewer, summary: `reviewed ${verdict.head}, not ${head}; review again` }];
    }
    if (verdict.verdict === "approve") return [];
    const { asks } = named(verdict);
    return asks.length === 0
      ? [{ reviewer, summary: "asked for changes without naming any" }]
      : asks.map((finding) => ({ ...finding, reviewer }));
  });
  return { kind: "changes", findings };
};

/**
 * Where a round on `head` stands: what to do next, from CI as just read and the verdicts so far.
 * Only `passed` goes on to a proof, the merge question or the gate. A finding goes to the builder
 * at once. A head that failed gets no review. One that failed a check while others still run gets
 * its first, which is told so, and then no further one.
 */
export type RoundStands =
  | "closed"
  | "moved"
  | "changes"
  | "conflict"
  | "failing"
  | "review"
  | "wait"
  | "passed";

export const roundStands = (
  head: string,
  ci: Ci,
  verdicts: ReadonlyArray<{ readonly verdict: Verdict }>,
  reviewers: number,
): RoundStands => {
  if (ci.state === "closed") return "closed";
  if (ci.head !== head) return "moved";
  if (verdicts.some(({ verdict }) => !approves(head, verdict))) return "changes";
  if (ci.state === "conflict" || ci.state === "failing") return ci.state;
  const all = verdicts.length >= reviewers;
  if (verdicts.length === 0 || (!all && ci.failing.length === 0)) return "review";
  return all && ci.state === "passing" ? "passed" : "wait";
};

/** The description the warden's `loop/gate` status has when it gated this PR in this run. */
export const gateDescription = (gated: {
  readonly seq: number;
  readonly pr: string;
  readonly base: string;
  readonly run: string;
}) => `warden record ${gated.seq}: ${gated.pr} into ${gated.base}, run ${gated.run}`;

export interface GateStatus {
  readonly context: string;
  readonly state: string;
  readonly description: string | null;
  readonly creator: string | null;
}

/**
 * Why the head's `loop/gate` doesn't let this PR merge, from the head's statuses, newest first.
 * The status is the commit's, so GitHub shows it on any PR at that head: only the newest one
 * counts, it must be the warden App's success, and it must name exactly this PR, its base and
 * this run's gate record. Undefined when it lets it merge.
 */
export const gateStatusProblem = (
  statuses: ReadonlyArray<GateStatus>,
  gated: {
    readonly seq: number;
    readonly pr: string;
    readonly base: string;
    readonly run: string;
    readonly app: string;
  },
): string | undefined => {
  const want = gateDescription(gated);
  // The warden counts characters, as Rust's `char_indices` does, not UTF-16 units.
  if ([...want].length > GATE_DESCRIPTION_MAX) {
    return `the warden clips its ${GATE_CONTEXT} description past ${GATE_DESCRIPTION_MAX} characters, so it can't name this PR and run in full`;
  }
  const newest = statuses.find((status) => status.context === GATE_CONTEXT);
  if (newest === undefined) return `the head has no ${GATE_CONTEXT} status`;
  if (newest.creator !== gated.app) {
    return `the head's newest ${GATE_CONTEXT} is from ${newest.creator ?? "no one"}, not ${gated.app}`;
  }
  if (newest.state !== "success") return `the head's newest ${GATE_CONTEXT} is ${newest.state}`;
  if (newest.description !== want) {
    return `the head's newest ${GATE_CONTEXT} says "${newest.description ?? ""}", not "${want}"`;
  }
  return undefined;
};

/** Why a change's screens weren't seen, as one line the merge question carries. */
export const PHONE_LINE =
  "This changes the phone app, which no box can run: no one has seen it on a phone.";
export const NO_PICTURES_LINE = "It changes a screen, and no one took a picture of it.";
export const NOT_LOOKED_LINE =
  "It changes a screen, and no reviewer set to look at pictures saw them.";

const matches = (file: string, globs: ReadonlyArray<string>) =>
  globs.some((glob) => NodePath.posix.matchesGlob(file, glob));

/**
 * Whether the owner is asked about the head's screens before the gate, and why: when it changes a
 * phone app's path, or a screen's path and the run has no pictures or no reviewer of this round
 * set to look at pictures was shown them. A list of files GitHub cut short counts as changing a
 * screen. Each reviewer gets a line saying whether it looked.
 */
export const picturesHold = (input: {
  readonly files: ReadonlyArray<string>;
  readonly complete: boolean;
  readonly paths: ReadonlyArray<string>;
  readonly phone: ReadonlyArray<string>;
  readonly pictures: number;
  readonly viewed: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<string>;
  /** The reviewers set to look at pictures. */
  readonly seeing: ReadonlyArray<string>;
  readonly round: number;
  readonly who: (reviewer: string) => string;
}): { readonly hold: string | null; readonly points: ReadonlyArray<string> } => {
  const phone = input.files.some((file) => matches(file, input.phone));
  const screens = !input.complete || input.files.some((file) => matches(file, input.paths));
  if (!phone && !screens) return { hold: null, points: [] };
  const looked = (name: string) => input.viewed.includes(`review/${input.round}/${name}`);
  const points = input.reviewers.map((reviewer) => {
    const who = input.who(reviewer);
    if (!input.seeing.includes(reviewer)) {
      return `${who} isn't set to look at pictures`;
    }
    return looked(reviewer)
      ? `${who} looked at the pictures`
      : `${who} didn't look at the pictures`;
  });
  const seen = input.reviewers.some(
    (reviewer) => input.seeing.includes(reviewer) && looked(reviewer),
  );
  const lines = [
    ...(phone ? [PHONE_LINE] : []),
    ...(!screens ? [] : input.pictures === 0 ? [NO_PICTURES_LINE] : seen ? [] : [NOT_LOOKED_LINE]),
  ];
  return { hold: lines.length === 0 ? null : lines.join(" "), points };
};

/** The round from which a run whose points don't fall asks the owner, and how many to wait after. */
export const ASK_FROM = 5;
export const ASK_AGAIN = 5;

/**
 * Whether round `round`, whose reviews just asked for changes, asks the owner whether to go on:
 * from `ASK_FROM` on, when the last three rounds that asked for changes didn't each raise fewer
 * points than the one before, and `ASK_AGAIN` rounds after the run last asked, in `asked`, if it did.
 */
export const asksSooner = (
  round: number,
  tally: ReadonlyArray<{ readonly points: number }>,
  asked: number | undefined,
) => {
  if (round < ASK_FROM || (asked !== undefined && round < asked + ASK_AGAIN)) return false;
  if (tally.length < 3) return false;
  const [first, second, third] = tally.slice(-3).map((one) => one.points);
  return !(first! > second! && second! > third!);
};
