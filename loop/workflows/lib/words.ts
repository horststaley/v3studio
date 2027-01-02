// How the ticket run's steps read in the apps and `workflow show`. Display alone: a step's name,
// which replays and the warden key on, never changes for any of this.
import { answersTo, inline, point, written, type SendBack, type TicketChange } from "./briefs.ts";
import { named } from "./decide.ts";
import type { Message } from "./messages.ts";
import type { Look } from "./ticketChange.ts";
import type {
  Answer,
  CheckPictures,
  Ci,
  Fixed,
  Gate,
  Landed,
  PicturesCheck,
  Pull,
  Verdict,
} from "./schemas.ts";

type Model = { readonly model: string };

// What a person calls a model, by the family its id names.
const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/opus/i, "Opus"],
  [/sonnet/i, "Sonnet"],
  [/haiku/i, "Haiku"],
  [/fable/i, "Fable"],
  [/deepseek/i, "DeepSeek"],
  [/kimi/i, "Kimi"],
  [/glm/i, "GLM"],
  [/gemini/i, "Gemini"],
  [/qwen/i, "Qwen"],
  [/grok/i, "Grok"],
  [/gpt|codex/i, "GPT"],
];

const family = (model: Model | undefined) =>
  model === undefined ? undefined : FAMILIES.find(([pattern]) => pattern.test(model.model))?.[1];

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What the builder or the planner is called: its model's family, else what it does. */
export const agentWord = (model: Model | undefined, otherwise: string) =>
  family(model) ?? otherwise;

/** What a ticket started again did about its earlier runs' open pull requests, `left`. */
export const earlierOutcome = (
  left:
    | { readonly outcome: "done"; readonly value: ReadonlyArray<number> }
    | { readonly outcome: "failed"; readonly reason: string },
) =>
  left.outcome === "failed"
    ? `Couldn't say on the earlier pull request that this run builds the ticket again: ${left.reason}`
    : left.value.length === 0
      ? "No earlier pull request is open"
      : `Left ${left.value.map((number) => `pull request #${number}`).join(" and ")} open, and said there that this run builds the ticket again`;

/**
 * What each reviewer is called, by name: its number, with its model beside it, by its family when
 * no other reviewer shares it, else by the last part of its id.
 */
export const reviewerWords = (
  reviewers: ReadonlyArray<{ readonly name: string; readonly model: Model }>,
): ReadonlyMap<string, string> => {
  const families = reviewers.map((reviewer) => family(reviewer.model));
  return new Map(
    reviewers.map((reviewer, index) => {
      const own = families[index];
      const shared = own === undefined || families.filter((other) => other === own).length > 1;
      const model = shared ? (reviewer.model.model.split("/").at(-1) ?? "") : own;
      return [reviewer.name, `Reviewer ${index + 1} (${model})`];
    }),
  );
};

/** What a person need not follow: shown in the apps only among all the steps, unless it fails. */
export const kept = { bookkeeping: true } as const;
/** A step that notes where the run is, so a restart picks up there. */
export const saved = { title: "Saved its place", ...kept } as const;

export const round = (number: number) => `Round ${number}`;

export const count = (number: number, one: string, many: string) =>
  `${number} ${number === 1 ? one : many}`;

/** Millionths of a dollar as dollars, never rounded: "$0.05", "$0.00025". */
export const dollars = (micros: number) =>
  `$${Math.floor(micros / 1_000_000).toLocaleString("en-US")}.${`${micros % 1_000_000}`.padStart(6, "0").replace(/0{1,4}$/, "")}`;

/** Seconds in the largest unit they fill evenly: "1 hour", "90 minutes". */
export const lasting = (seconds: number) =>
  seconds % 3600 === 0
    ? count(seconds / 3600, "hour", "hours")
    : seconds % 60 === 0
      ? count(seconds / 60, "minute", "minutes")
      : count(seconds, "second", "seconds");

/**
 * A reviewer's verdict on `head`, as the line under its step: what the round takes from it, as
 * `afterReviews` does, so a verdict on another commit is never read as this one's.
 */
export const verdictOutcome = (who: string, head: string) => (verdict: Verdict) => {
  if (verdict.head !== head) return `${who} reviewed another commit, which counts as changes`;
  const { asks, small } = named(verdict);
  const beside = count(small.length, "small point that doesn't", "small points that don't");
  const saw = verdict.saw === undefined ? [] : [`In the pictures: ${verdict.saw}`];
  const said = (text: string, points: ReadonlyArray<string>) =>
    points.length + saw.length === 0 ? text : { text, points: [...points, ...saw] };
  if (verdict.verdict === "approve") {
    return said(
      small.length === 0 ? `${who} approved` : `${who} approved, with ${beside} hold the merge`,
      small.map(point),
    );
  }
  if (asks.length === 0) return said(`${who} asked for changes without naming any`, []);
  return said(
    `${who} asked for ${count(asks.length, "change", "changes")}${small.length === 0 ? "" : `, and named ${beside} hold the merge`}`,
    [...asks.map(point), ...small.map((one) => `Small: ${point(one)}`)],
  );
};

type Ticket = { readonly displayKey: string; readonly title: string };

/** What the planner was asked to do, as its step's sheet shows it. */
export const planTask = (ticket: Ticket) =>
  `Plan the work for ${ticket.displayKey}: ${ticket.title}`;

/** What the builder was asked to do. */
export const buildTask = (ticket: Ticket) => `Build ${ticket.displayKey}: ${ticket.title}`;

/** What a reviewer was asked to do: which commit, in which round. */
export const reviewTask = (pr: number, head: string, round: number) =>
  `Review commit ${head.slice(0, 7)} of pull request #${pr}, round ${round}`;

/**
 * What a reviewer's step says while the others take their turn after it: which of `reviewers`,
 * from the one at `at`, still wait for it.
 */
export const reviewsWaiting = (
  reviewers: ReadonlyArray<{ readonly name: string }>,
  at: number,
  who: (reviewer: string) => string,
) =>
  reviewers
    .slice(at + 1)
    .map(({ name }) => ({ title: who(name), note: `Waits for reviewer ${at + 1}` }));

/** What a round's reviews, which run at once, are called together. */
export const reviewsTogether = (reviews: number, tests = false) =>
  !tests
    ? count(reviews, "review", "reviews")
    : `${reviews === 1 ? "A review" : `${reviews} reviews`} while the tests run`;

/** Who a refuted property's point is from, as the builder reads it. */
export const ARISTOTLE = "Aristotle";
const refutations = (why: SendBack) =>
  why.kind === "review" && why.findings.every((finding) => finding.reviewer === ARISTOTLE);

/** The most refuted properties the builder gets as a point each: one more point counts the rest. */
export const REFUTED_LISTED = 25;

/** What a builder sent back was asked to fix: the reviewers' points, by who made each. */
export const fixTask = (why: SendBack, who: (reviewer: string) => string) =>
  why.kind === "ci"
    ? { text: "Make the failing CI checks pass", points: why.failing }
    : why.kind === "conflict"
      ? `Merge ${why.base} into the branch and resolve the conflict`
      : why.kind === "owner"
        ? { text: "Change what you sent it back for", points: [why.reason] }
        : why.kind === "messages"
          ? "Fix what the project's dispatcher asked for before the merge"
          : {
              text:
                refutations(why) && why.checks === undefined
                  ? `Fix what Aristotle refuted (${why.findings.length > REFUTED_LISTED ? `more than ${REFUTED_LISTED} properties` : count(why.findings.length, "property", "properties")})`
                  : `Fix what the reviewers found (${count(why.findings.length, "point", "points")})${why.checks === undefined ? "" : " and make the failing tests pass"}`,
              points: [
                ...why.findings.map((finding) => `${who(finding.reviewer)}: ${point(finding)}`),
                ...(why.checks?.failing ?? []),
              ],
            };

const ANSWERED = {
  fixed: "Fixed",
  rejected: "Not a real problem",
  blocked: "It can't settle this from its box",
};
const answerWords = (answer: Answer | undefined) =>
  answer === undefined ? "No answer." : `${ANSWERED[answer.answer]}. ${answer.reason}`;

// The points the server keeps under a step's outcome.
const POINTS_SHOWN = 12;

/**
 * What a builder sent back did, from `before`, the head it was sent back from: for findings, the
 * builder's answer to each, after the finding whole, which the apps open with a tap.
 */
export const fixOutcome =
  (builder: string, why: SendBack, before: string, who: (reviewer: string) => string) =>
  (fixed: Fixed) => {
    const pushed = fixed.head === before ? `${builder} pushed nothing` : `${builder} pushed a fix`;
    if (why.kind === "owner") {
      return { text: `${pushed} for what you sent back`, points: [`You asked: “${why.reason}”`] };
    }
    if (why.kind !== "review" || fixed.answers === undefined) return pushed;
    const answers = answersTo(why.findings, fixed.answers);
    const points = why.findings.map(
      (finding, index) =>
        `${who(finding.reviewer)}: “${point(finding)}” ${answerWords(answers[index])}`,
    );
    const more = points.length - (POINTS_SHOWN - 1);
    const answered = answers.filter((answer) => answer !== undefined).length;
    return {
      text: `${pushed} and answered ${refutations(why) && why.findings.length <= REFUTED_LISTED ? count(answered, "refuted property", "refuted properties") : count(answered, "point", "points")}`,
      points:
        points.length <= POINTS_SHOWN
          ? points
          : [
              ...points.slice(0, POINTS_SHOWN - 1),
              `${count(more, "more point", "more points")}: the next round's reviewers get each with its answer`,
            ],
    };
  };

/** What a builder sent back does while it works. */
export const fixTitle = (who: string, why: SendBack) =>
  why.kind === "ci"
    ? `${who} is fixing CI`
    : why.kind === "conflict"
      ? `${who} is resolving the conflict with ${why.base}`
      : why.kind === "owner"
        ? `${who} is changing what you sent back`
        : why.kind === "messages"
          ? `${who} is fixing what the dispatcher asked for`
          : `${who} is fixing ${why.findings.length === 1 ? "it" : "them"}${why.checks === undefined ? "" : " and the failing tests"}`;

/** What a builder step was given of its dispatcher's messages, each to open whole; none, nothing. */
export const messagesOutcome = (messages: ReadonlyArray<Message>) =>
  messages.length === 0
    ? undefined
    : {
        text: `Gave the builder ${count(messages.length, "message", "messages")} from the project's dispatcher, an agent`,
        points: messages.map((message) =>
          message.beforeMerge ? `To fix before the merge: ${message.text}` : message.text,
        ),
      };

/**
 * What a look for a change to the ticket found, if anything. One found at the merge, `merge`, has
 * the version there reviewed again, also when the owner approved its merge.
 */
export const lookOutcome =
  (
    changeOf: (now: NonNullable<Look["changed"]>) => TicketChange,
    merge?: { readonly approved: boolean },
  ) =>
  (found: Look) => {
    if (found.changed === null) {
      return found.edited
        ? "The ticket was edited without your Yes, so the run keeps the text it has and told the project's dispatcher"
        : undefined;
    }
    const { title, text } = changeOf(found.changed);
    return {
      text:
        merge === undefined
          ? "The ticket changed"
          : `The ticket changed, so this version is reviewed once more${merge.approved ? " before your merge" : ""}`,
      points: [
        ...(title === undefined ? [] : [`Its title was “${title.was}”, and is now “${title.now}”`]),
        ...(text === undefined
          ? []
          : [
              ...(text.was.trim() === "" ? [] : [`It said: “${text.was}”`]),
              text.now.trim() === ""
                ? "It no longer says that"
                : `${text.was.trim() === "" ? "It now also says" : "It says now"}: “${text.now}”`,
            ]),
        ...(found.edited
          ? ["It was edited after your Yes: the run doesn't take that, and told the dispatcher"]
          : []),
      ],
    };
  };

/** The wait between two looks at CI: what a machine of the owner's says it waits for, if one does. */
export const ciWait = (ci: Ci) =>
  ci.waiting === undefined ? "Waiting for CI" : ci.waiting.join("; ");

export const ciOutcome = (base: string) => (ci: Ci) =>
  ci.state === "passing"
    ? "CI passed"
    : ci.state === "failing"
      ? {
          text: "CI failed",
          points: [
            ...ci.failing,
            ...(ci.logs ?? []).flatMap((log) =>
              "why" in log ? [`The builder gets no log of ${log.name}: ${log.why}`] : [],
            ),
          ],
        }
      : ci.state === "closed"
        ? "The pull request was closed"
        : ci.state === "conflict"
          ? `The pull request conflicts with ${base}`
          : ci.waiting === undefined
            ? "CI is still running"
            : { text: "CI is still running", points: [...ci.waiting] };

/** What the run waits for once GitHub cancelled the last checks' jobs before they began. */
export const LAST_CANCELLED =
  "GitHub cancelled the last checks before they did anything: start them again there, with “Re-run failed jobs”";

/** The project's last checks, which one row of a run's page holds. */
export const LAST_CHECKS = { text: "Last checks", stopped: "Stopped at the last checks" } as const;

/** What a look at a version that waits for its last checks came to. */
export const lastChecksOutcome = (base: string) => (ci: Ci) =>
  ci.last === "passed" && ci.state === "passing"
    ? "The last checks passed"
    : ci.last === "failed" && ci.state === "failing"
      ? { text: "The last checks failed", points: ci.failing }
      : ci.last === "cancelled" && ci.state === "pending"
        ? LAST_CANCELLED
        : ci.state === "passing" || ci.state === "pending"
          ? "The last checks haven't passed yet"
          : ciOutcome(base)(ci);

/** The wait between two looks at them. */
export const lastChecksWait = (ci: Ci) =>
  ci.last === "cancelled" ? LAST_CANCELLED : "Waiting for the last checks";

/**
 * What the card asks about a version with no word of its last checks, `asked` naming them: why, and
 * what asking again does. Checks that still run can be its others, before the last ones are asked for.
 */
export const lastChecksMissing = (
  ci: Ci,
  asked: { readonly label: string; readonly check: string },
) => {
  const check = `“${asked.check}”`;
  const ends = "Nothing merges without them.";
  const waits = "It waits as long again.";
  const title = "last checks didn't come through. Ask for them again?";
  if (ci.last === "cancelled") {
    return {
      title,
      why: `GitHub cancelled the last checks before they did anything, and nobody started them again. On GitHub, open the check ${check} of the pull request and press “Re-run failed jobs”. ${ends}`,
      again: `Start them again on GitHub first. ${waits}`,
    };
  }
  if (ci.last === "skipped") {
    return {
      title,
      why: `On this version, GitHub has a check ${check} that was skipped or ended as neutral. That doesn't count as passed, even beside one that did. See on GitHub why it ended so, and run it again there. ${ends}`,
      again: "Run it again on GitHub first. Then the run looks at it anew.",
    };
  }
  if (ci.state === "pending") {
    return {
      title: "checks are still running. Wait for them again?",
      why: `The checks of this version are still running after all the looks that the project's settings allow. ${ends}`,
      again: waits,
    };
  }
  return {
    title,
    why: `The label “${asked.label}” is on the pull request, and the check ${check} never appeared on this version. See that a workflow in the repository starts at that label, and that its last job has that name. ${ends}`,
    again: `The label comes off and goes on again. ${waits}`,
  };
};

/** The tests as they run beside a review: what they came to, if they ended before it did. */
export const testsOutcome = (read: {
  readonly outcome: string;
  readonly value?: Pick<Ci, "state" | "failing"> | null;
}) =>
  read.value?.state === "passing"
    ? "The tests passed"
    : read.value?.state === "failing"
      ? { text: "The tests failed", points: read.value.failing }
      : undefined;

/** The card for points the builder can't settle from its box: each, and why it can't. */
export const blockedBody = (
  points: ReadonlyArray<{ readonly point: string; readonly why: string }>,
) =>
  points
    .map(
      ({ point: asked, why }) =>
        `A reviewer asked for:\n\n${written(asked)}\n\nWhy the builder can't do it:\n\n${written(why)}`,
    )
    .join("\n\n");

// What stops a merge, by the warden's condition, as a refusal reads in words.
const CONDITIONS = {
  head: "the pull request moved past this commit or closed",
  checks: "its checks, a hold or the branch's rules stop it",
  reviews: "not every reviewer approved this commit",
  merge: "no rule lets it merge",
} as const;
type Condition = keyof typeof CONDITIONS;

/**
 * The warden's gate reply as its four lines, `<condition>: holds|refused, <why>`, or null when it
 * gave something else, such as a read that failed before it could decide.
 */
const conditionsOf = (reasons: ReadonlyArray<string>) => {
  const read = new Map<Condition, string | null>();
  for (const reason of reasons) {
    const line = /^(head|checks|reviews|merge): (holds|refused), ([\s\S]*)$/.exec(reason);
    if (line === null) return null;
    read.set(line[1] as Condition, line[2] === "holds" ? null : line[3]!);
  }
  return read.size === Object.keys(CONDITIONS).length ? read : null;
};

/** The reasons of the forbids a refused merge names, `forbid <policy>: <reason>`, each once. */
const ruleReasons = (why: string) => [
  ...new Set(
    why.split("; ").flatMap((part) => {
      const reason = /^forbid \S+: ([\s\S]+)$/.exec(part)?.[1]?.trim();
      return reason === undefined || reason === "" ? [] : [`The rule says: ${reason}`];
    }),
  ),
];

/** A check as the warden names it, `<name> is <state>` or `<name> hasn't run`, in words. */
const checkWords = (part: string) => {
  const unrun = /^(.+) hasn't run(?: from app \d+)?$/.exec(part);
  if (unrun !== null) return `the check “${unrun[1]}” hasn't run`;
  // A check run's `<status>/<conclusion>`, or a commit status's state: "no check is required,
  // so none can say the head is green" names no check.
  const state = /^(.+) is ([a-z_]+\/[a-z_]+|pending|failure|error|success)$/.exec(part);
  if (state === null) return null;
  const [status, conclusion] = state[2]!.split("/");
  const how =
    conclusion === undefined
      ? status === "pending"
        ? "is still running"
        : "failed"
      : status !== "completed"
        ? "is still running"
        : conclusion === "cancelled"
          ? "was cancelled"
          : conclusion === "skipped" || conclusion === "neutral" || conclusion === "stale"
            ? "didn't pass"
            : "failed";
  return `the check “${state[1]}” ${how}`;
};

/** The checks a refusal names, each in words, or null when it names something else too. */
const checksOf = (why: string) => {
  const each = why.split("; ").map(checkWords);
  return each.every((words) => words !== null) ? (each as ReadonlyArray<string>) : null;
};

const approvedBy = (reviewers: number) =>
  reviewers === 1
    ? "the reviewer approved"
    : reviewers === 2
      ? "both reviewers approved"
      : `all ${reviewers} reviewers approved`;

/**
 * What the gate came to. `asked` is whether the owner was already asked to merge this commit:
 * until then a refusal on the merge alone is the yes the run asks for next, not a problem.
 */
export const gateOutcome = (asked: boolean, reviewers: number) => (gated: Gate) => {
  if (gated.allow) return "Cleared to merge";
  if (gated.unlisted === true) {
    return "Not merged: your answer came from a device V3 Studio doesn't take merges from";
  }
  const read = conditionsOf(gated.reasons);
  if (read === null) return "Not merged: the server couldn't check it";
  const merge = read.get("merge") ?? null;
  const rules = merge === null ? [] : ruleReasons(merge);
  const refused = [...read].flatMap(([name, why]) => (why === null ? [] : [{ name, why }]));
  if (refused.length === 1 && refused[0]!.name === "merge" && !asked) {
    return {
      text: "Needs your yes to merge",
      points: [...rules, `Checks passed and ${approvedBy(reviewers)} this commit`],
    };
  }
  const reads = refused.flatMap(({ name, why }) => {
    if (name === "checks") return checksOf(why) ?? [CONDITIONS.checks];
    if (name === "merge" && rules.length > 0) return ["a rule refuses the merge"];
    return [CONDITIONS[name]];
  });
  return reads.length === 1
    ? { text: `Not merged: ${reads[0]}`, points: rules }
    : {
        text: `Not merged: ${count(reads.length, "thing stops", "things stop")} it`,
        points: [...reads.map(capitalized), ...rules],
      };
};

/**
 * Why the gate refused, in words, for the question that asks to gate again and the detail of a
 * run stopped on it. The owner was asked by then, so no refusal reads as the yes it waits for.
 */
export const gateRefusal = (gated: Gate) => {
  // A reply that isn't the four lines, such as a read that failed, is the warden's own words.
  if (conditionsOf(gated.reasons) === null) return gated.reasons.join("; ");
  const read = gateOutcome(true, 0)(gated);
  const [text, points] = typeof read === "string" ? [read, []] : [read.text, read.points];
  return [text.replace(/^Not merged: /, ""), ...points].join(". ");
};

/** Why the merge question is asked again: `device` is what V3 Studio calls the one it was answered on. */
export const unlistedDevice = (device: string | undefined) =>
  `Your answer came from ${device === undefined ? "a device" : `“${device}”, a device`} V3 Studio doesn't take merges from. Answer on one it knows, such as your iPhone.`;

/** Whether the head's screens were seen, with a line for each reviewer. */
export const picturesOutcome = (checked: PicturesCheck) =>
  checked.moved
    ? "A new commit came in before the screens were checked"
    : checked.hold !== null
      ? { text: checked.hold, points: checked.points }
      : checked.points.length === 0
        ? "It changes no screen"
        : { text: "A reviewer looked at the pictures of its screens", points: checked.points };

/** What came of looking for the pictures that the project's check, `name`, took of a head. */
export const checkPicturesOutcome = (name: string, base: string) => (read: CheckPictures) =>
  read.url === null
    ? `No pictures from the ${name}${read.why === null ? "" : `: ${read.why}`}`
    : read.differ === 0
      ? `No picture of the ${name} looks different from ${base}'s`
      : `Brought ${read.kept === read.differ ? "" : `${read.kept} of `}the ${count(read.differ, "picture", "pictures")} of the ${name} that ${read.differ === 1 ? "differs" : "differ"} from ${base}'s or ${read.differ === 1 ? "has" : "have"} none to compare with`;

export const landedOutcome = (number: number, base: string) => (landed: Landed) => {
  switch (landed.outcome) {
    case "merged":
      return `Merged pull request #${number}`;
    case "moved":
      return "A new commit came in before the merge";
    case "closed":
      return "The pull request was closed";
    case "conflict":
      return `The pull request conflicts with ${base}`;
    case "ticket":
      return "Not merged: the ticket changed";
    case "last":
      return "Not merged: the last checks don't stand as passed any more";
    case "checks":
      return "GitHub is waiting for checks on the commit";
    case "refused":
      return `Not merged: ${landed.why}`;
  }
};

/** A read of the PR after its reviews, which says so only when a new commit came in. */
export const headOutcome = (head: string) => (now: Pull) =>
  now.head === head ? undefined : `A new commit, ${now.head.slice(0, 7)}, came in during review`;

/**
 * What the question at the end of the rounds follows, so it never reads as worse than it is, in
 * few enough words for a phone's row.
 */
export const stuckTitle = (pending: "fix" | "moved" | undefined) =>
  pending === "fix"
    ? "Latest fix not reviewed yet"
    : pending === "moved"
      ? "Newest commit not reviewed yet"
      : "Out of review rounds";

/** What the question at the end of the rounds shows: the last points, under when they came. */
export const stuckBody = (pending: "fix" | "moved" | undefined, last: string) => {
  if (last === "") return "";
  const when =
    pending === "fix"
      ? "Before the latest fix:\n\n"
      : pending === "moved"
        ? "Before the newest commit:\n\n"
        : "";
  return `${when}${written(last)}`;
};

/** How many points each round that asked for changes raised, oldest first: "round 3: 7, round 4: 8". */
const perRound = (tally: ReadonlyArray<{ readonly round: number; readonly points: number }>) =>
  tally.map((one) => `round ${one.round}: ${one.points}`).join(", ");

/** What the question asked when the points stop falling shows: the counts, then the points. */
export const unsettledBody = (
  tally: ReadonlyArray<{ readonly round: number; readonly points: number }>,
  latest: string,
) =>
  `The reviewers' points aren't getting fewer. Points by round: ${perRound(tally)}.\n\nThe latest, which go to the builder next:\n\n${written(latest)}`;

/** The merge choice's line on the points an approval named, which the question's body can't hold. */
export const smallPoints = (points: number) =>
  points === 0
    ? ""
    : `The reviewers named ${count(points, "small point that doesn't", "small points that don't")} hold the merge: the pull request's description lists ${points === 1 ? "it" : "them"}.`;

/** What the merge choice says beside what it merges, `changed` when the ticket did in the run. */
export const mergeNote = (points: number, changed: boolean) =>
  [
    changed
      ? "You changed the ticket during the run: this version was reviewed against the new text."
      : "",
    smallPoints(points),
  ]
    .filter((line) => line !== "")
    .join(" ");

const LIMITS_SHOWN = 30;
const LIMIT_LENGTH = 500;

/**
 * The PR description's Known limits lines for the points the approvals of `head` named, each as
 * inline code, so none mentions anyone or links anything.
 */
export const knownLimits = (head: string, points: ReadonlyArray<string>) => {
  const clip = (text: string) => {
    const characters = [...text];
    return characters.length <= LIMIT_LENGTH
      ? text
      : `${characters.slice(0, LIMIT_LENGTH - 1).join("")}…`;
  };
  const more = points.length - LIMITS_SHOWN;
  return [
    `Points the reviewers named in approving ${head.slice(0, 7)}, which don't hold the merge:`,
    "",
    // No point may hold a comment's start, which the block's own marks are.
    ...points
      .slice(0, LIMITS_SHOWN)
      .map((one) => `- ${inline(clip(one.replaceAll("<!--", "<! --")))}`),
    ...(more > 0 ? [`- ${count(more, "more point", "more points")}, on the run's page`] : []),
  ].join("\n");
};
