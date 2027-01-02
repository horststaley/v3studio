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

/** The name of a check on one of the owner's machines: see `loop/checks`. */
export const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,37}$/;
/** What a PR's label that asks for such a check starts with, before its name. */
export const ASKS_CHECK = "loop-check:";

/** Whether a check waits for the PR's label, which no one but the builder puts on. */
const wantsLabel = ({ context, state, description }: CommitStatus) =>
  state === "pending" && description?.startsWith(`Add the label ${ASKS_CHECK}${context}`) === true;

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
 * Where CI stands from a head's check runs and the latest status of each context. Pending while
 * anything runs, so all its failures go back at once, and before anything is listed. `loop/gate`
 * isn't CI's. A check that `labels` ask for, or `always` answers every PR, is waited for.
 */
export const ciOf = (
  head: string,
  runs: ReadonlyArray<CheckRun>,
  statuses: ReadonlyArray<CommitStatus>,
  /** Undefined when they weren't read. */
  labels?: ReadonlyArray<string>,
  always?: string,
): Ci => {
  const counted = statuses.filter((status) => status.context !== GATE_CONTEXT);
  const asked = (labels ?? [])
    .filter((label) => label.startsWith(ASKS_CHECK))
    .map((label) => label.slice(ASKS_CHECK.length))
    .filter((name) => CHECK_NAME.test(name));
  const unlabelled = counted.filter(
    (status) => labels !== undefined && wantsLabel(status) && !asked.includes(status.context),
  );
  const untaken = (name: string) => `${name}: Asked for, and not taken up yet`;
  const said = ({ context, description }: CommitStatus) =>
    description ? `${context}: ${description}` : context;
  const unheard = (name: string) => !counted.some((status) => status.context === name);
  const waiting = [
    ...counted
      .filter((status) => status.state === "pending" && !unlabelled.includes(status))
      .map((status) =>
        wantsLabel(status) && labels !== undefined ? untaken(status.context) : said(status),
      ),
    ...asked.filter(unheard).map(untaken),
    ...(always === undefined || asked.includes(always) || !unheard(always)
      ? []
      : [`${always}: No answer from its machine yet`]),
  ];
  const pending = runs.some((run) => run.status !== "completed") || waiting.length > 0;
  const failing = [
    ...runs.filter(runFailed).map((run) => `${run.name}: ${run.conclusion}`),
    ...unlabelled.map(said),
    ...counted.filter(statusFailed).map((status) => {
      const more = [status.description, status.target_url].filter(Boolean).join(", ");
      return `${status.context}: ${status.state}${more === "" ? "" : ` (${more})`}`;
    }),
  ];
  const nothing = runs.length === 0 && counted.length === 0;
  const state = pending || nothing ? "pending" : failing.length > 0 ? "failing" : "passing";
  return { head, state, failing, ...(waiting.length > 0 ? { waiting } : {}) };
};

/**
 * Where check `name` stands on a head, as the warden's gate counts it: every one of that name, the
 * latest in each suite, has to succeed, and a skipped one never did.
 */
export const lastCheckOf = (
  name: string,
  runs: ReadonlyArray<CheckRun>,
  statuses: ReadonlyArray<CommitStatus>,
) => {
  const all = [
    ...runs
      .filter((run) => run.name === name)
      .map((run) =>
        run.status !== "completed"
          ? "running"
          : run.conclusion === "success"
            ? "passed"
            : runFailed(run)
              ? "failed"
              : "skipped",
      ),
    ...statuses
      .filter((status) => status.context === name)
      .map(({ state }) =>
        state === "pending" ? "running" : state === "success" ? "passed" : "failed",
      ),
  ];
  return (
    (["running", "failed", "skipped", "passed"] as const).find((one) => all.includes(one)) ??
    "absent"
  );
};

export interface ActionsJob {
  readonly id: number;
  readonly conclusion: string | null;
  readonly steps?: ReadonlyArray<unknown>;
}

/**
 * The jobs of the last checks' run that fault no one: when job `check`, which reports them, failed
 * only because others were cancelled before they did anything, those and itself. Else none.
 */
export const neverBegan = (
  check: number,
  jobs: ReadonlyArray<ActionsJob>,
): ReadonlyArray<number> => {
  const idle = (job: ActionsJob) =>
    job.conclusion === "cancelled" && (job.steps ?? []).length === 0;
  const unpassed = jobs.filter((job) => !PASSED.has(job.conclusion ?? ""));
  const others = unpassed.filter((job) => job.id !== check);
  return others.every(idle) && unpassed.some(idle) ? unpassed.map((job) => job.id) : [];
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
  now: Pick<Pull, "state" | "head">,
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
/** The same when the project's check has a page of the head. */
const phoneLine = (
  check: { readonly name: string; readonly differ: number; readonly kept: number },
  seen: boolean,
) =>
  check.differ === 0
    ? `This changes the phone app, and no picture of the ${check.name} looks different.`
    : check.kept === 0
      ? `This changes the phone app, and the ${check.name}'s pictures are only on its page.`
      : `This changes the phone app: see the ${check.name}'s pictures below.${seen ? "" : " No reviewer set to look at pictures saw them."}`;
export const NO_PICTURES_LINE = "It changes a screen, and no one took a picture of it.";
export const NOT_LOOKED_LINE =
  "It changes a screen, and no reviewer set to look at pictures saw them.";

const matches = (file: string, globs: ReadonlyArray<string>) =>
  globs.some((glob) => NodePath.posix.matchesGlob(file, glob));

/**
 * Which steps were shown the pictures that the run's agents took, and which those that step
 * `brought` has from the project's check: having seen the one says nothing of the other, nor of those that
 * the check took of an earlier head.
 */
export const whoSaw = (
  seen: {
    readonly viewed: ReadonlyArray<string>;
    readonly shown: ReadonlyArray<{ readonly step: string; readonly of: string }>;
  },
  brought: string,
) => {
  const isCheck = (step: string) => /^pictures\/\d+\/check$/.test(step);
  const check = seen.shown.filter(({ of }) => of === brought).map(({ step }) => step);
  const checks = seen.shown.filter(({ of }) => isCheck(of)).map(({ step }) => step);
  const others = seen.shown.filter(({ of }) => !isCheck(of)).map(({ step }) => step);
  return { check, agents: seen.viewed.filter((by) => !checks.includes(by) || others.includes(by)) };
};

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
  /** How many its agents took. The check's don't count: they show no screen of `paths`. */
  readonly pictures: number;
  /** The steps that were shown those. */
  readonly viewed: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<string>;
  /** The reviewers set to look at pictures. */
  readonly seeing: ReadonlyArray<string>;
  readonly round: number;
  readonly who: (reviewer: string) => string;
  /** What the project's check that takes pictures has of the head, when it has a page of it. */
  readonly check?:
    | {
        readonly name: string;
        readonly differ: number;
        readonly kept: number;
        /** The steps that were shown its pictures. */
        readonly viewed: ReadonlyArray<string>;
      }
    | undefined;
}): { readonly hold: string | null; readonly points: ReadonlyArray<string> } => {
  const phone = input.files.some((file) => matches(file, input.phone));
  const screens = !input.complete || input.files.some((file) => matches(file, input.paths));
  if (!phone && !screens) return { hold: null, points: [] };
  const { check } = input;
  const among = (steps: ReadonlyArray<string> | undefined) => (reviewer: string) =>
    steps?.some((step) =>
      [`review/${input.round}/${reviewer}`, `pictures/${input.round}/check/${reviewer}`].includes(
        step,
      ),
    ) === true;
  const looked = among(input.viewed);
  const lookedAtCheck = among(check?.viewed);
  const points = input.reviewers.map((reviewer) => {
    const who = input.who(reviewer);
    if (!input.seeing.includes(reviewer)) {
      return `${who} isn't set to look at pictures`;
    }
    return looked(reviewer)
      ? `${who} looked at the pictures`
      : lookedAtCheck(reviewer)
        ? `${who} looked only at the ${check?.name}'s pictures`
        : `${who} didn't look at the pictures`;
  });
  const seeing = input.reviewers.filter((reviewer) => input.seeing.includes(reviewer));
  const seen = seeing.some(looked);
  const lines = [
    ...(phone
      ? [check === undefined ? PHONE_LINE : phoneLine(check, seeing.some(lookedAtCheck))]
      : []),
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
