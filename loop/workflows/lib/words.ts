// How the ticket run's steps read in the apps and `workflow show`. Display alone: a step's name,
// which replays and the warden key on, never changes for any of this.
import { answersTo, inline, point, type SendBack } from "./briefs.ts";
import type {
  Answer,
  Ci,
  Finding,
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

/** What the builder or the dispatcher is called: its model's family, else what it does. */
export const agentWord = (model: Model | undefined, otherwise: string) =>
  family(model) ?? otherwise;

/**
 * What each reviewer is called, by name: its model's family when no other reviewer shares it,
 * else its own name from the settings.
 */
export const reviewerWords = (
  reviewers: ReadonlyArray<{ readonly name: string; readonly model: Model }>,
): ReadonlyMap<string, string> => {
  const families = reviewers.map((reviewer) => family(reviewer.model));
  return new Map(
    reviewers.map((reviewer, index) => {
      const own = families[index];
      const shared = own === undefined || families.filter((other) => other === own).length > 1;
      return [reviewer.name, shared ? capitalized(reviewer.name) : own];
    }),
  );
};

export const round = (number: number) => `Round ${number}`;

export const count = (number: number, one: string, many: string) =>
  `${number} ${number === 1 ? one : many}`;

/**
 * A reviewer's verdict on `head`, as the line under its step: what the round takes from it, as
 * `afterReviews` does, so a verdict on another commit is never read as this one's.
 */
export const verdictOutcome = (who: string, head: string) => (verdict: Verdict) =>
  verdict.head !== head
    ? `${who} reviewed another commit, which counts as changes`
    : verdict.verdict === "approve"
      ? verdict.findings.length === 0
        ? `${who} approved`
        : {
            text: `${who} approved, with ${count(verdict.findings.length, "small point that doesn't", "small points that don't")} hold the merge`,
            points: verdict.findings.map(point),
          }
      : verdict.findings.length === 0
        ? `${who} asked for changes without naming any`
        : {
            text: `${who} asked for ${count(verdict.findings.length, "change", "changes")}`,
            points: verdict.findings.map(point),
          };

type Ticket = { readonly displayKey: string; readonly title: string };

/** What the dispatcher was asked to do, as its step's sheet shows it. */
export const planTask = (ticket: Ticket) =>
  `Plan the work for ${ticket.displayKey}: ${ticket.title}`;

/** What the builder was asked to do. */
export const buildTask = (ticket: Ticket) => `Build ${ticket.displayKey}: ${ticket.title}`;

/** What a reviewer was asked to do: which commit, in which round. */
export const reviewTask = (pr: number, head: string, round: number) =>
  `Review commit ${head.slice(0, 7)} of pull request #${pr}, round ${round}`;

/** What a round's reviews, which run at once, are called together. */
export const reviewsTogether = (reviews: number) => count(reviews, "review", "reviews");

/** What a builder sent back was asked to fix: the reviewers' points, by who made each. */
export const fixTask = (why: SendBack, who: (reviewer: string) => string) =>
  why.kind === "ci"
    ? { text: "Make the failing CI checks pass", points: why.failing }
    : why.kind === "conflict"
      ? `Merge ${why.base} into the branch and resolve the conflict`
      : {
          text: `Fix what the reviewers found (${count(why.findings.length, "point", "points")})`,
          points: why.findings.map((finding) => `${who(finding.reviewer)}: ${point(finding)}`),
        };

const answerWords = (answer: Answer | undefined) =>
  answer === undefined
    ? "no answer."
    : `${answer.answer === "fixed" ? "fixed" : "not a real problem"}. ${answer.reason}`;

const BRIEFLY = 32;
// The points the server keeps under a step's outcome.
const POINTS_SHOWN = 12;

/** A finding by its first few words, cut at a word's end: its step's task lists it in full. */
const briefly = (finding: Finding) => {
  const words = finding.summary.split(/\s+/).filter((word) => word !== "");
  const first = words[0] ?? "";
  let kept = first.slice(0, BRIEFLY);
  let count = 1;
  while (count < words.length && kept.length + 1 + words[count]!.length <= BRIEFLY) {
    kept += ` ${words[count]}`;
    count++;
  }
  const cut = count < words.length || first.length > BRIEFLY;
  return cut ? `“${kept.replace(/[,;:.]+$/, "")}…”` : `“${kept}”`;
};

/**
 * What a builder sent back did, from `before`, the head it was sent back from: for findings, the
 * builder's answer to each, under a short name for the finding the step's task lists above.
 */
export const fixOutcome =
  (builder: string, why: SendBack, before: string, who: (reviewer: string) => string) =>
  (fixed: Fixed) => {
    const pushed = fixed.head === before ? `${builder} pushed nothing` : `${builder} pushed a fix`;
    if (why.kind !== "review" || fixed.answers === undefined) return pushed;
    const answers = answersTo(why.findings, fixed.answers);
    const points = why.findings.map(
      (finding, index) =>
        `${who(finding.reviewer)}, ${briefly(finding)}: ${answerWords(answers[index])}`,
    );
    const more = points.length - (POINTS_SHOWN - 1);
    return {
      text: `${pushed} and answered ${count(answers.filter((answer) => answer !== undefined).length, "point", "points")}`,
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
      : `${who} is fixing ${why.findings.length === 1 ? "it" : "them"}`;

export const ciOutcome = (base: string) => (ci: Ci) =>
  ci.state === "passing"
    ? "CI passed"
    : ci.state === "failing"
      ? { text: "CI failed", points: ci.failing }
      : ci.state === "closed"
        ? "The pull request was closed"
        : ci.state === "conflict"
          ? `The pull request conflicts with ${base}`
          : "CI is still running";

export const gateOutcome = (gated: Gate) =>
  gated.allow ? "The gate passed" : { text: "The gate refused", points: gated.reasons };

/** Whether the head's screens were seen, with a line for each reviewer. */
export const picturesOutcome = (checked: PicturesCheck) =>
  checked.moved
    ? "A new commit came in before the screens were checked"
    : checked.hold !== null
      ? { text: checked.hold, points: checked.points }
      : checked.points.length === 0
        ? "It changes no screen"
        : { text: "A reviewer who can read images looked at the screens", points: checked.points };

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
export const stuckBody = (pending: "fix" | "moved" | undefined, last: string) =>
  last === "" || pending === undefined
    ? last
    : `${pending === "fix" ? "Before the latest fix" : "Before the newest commit"}:\n\n${last}`;

/** How many points each round that asked for changes raised, oldest first: "round 3: 7, round 4: 8". */
const perRound = (tally: ReadonlyArray<{ readonly round: number; readonly points: number }>) =>
  tally.map((one) => `round ${one.round}: ${one.points}`).join(", ");

/** What the question asked when the points stop falling shows: the counts, then the points. */
export const unsettledBody = (
  tally: ReadonlyArray<{ readonly round: number; readonly points: number }>,
  latest: string,
) =>
  `The reviewers' points aren't getting fewer. Points by round: ${perRound(tally)}.\n\nThe latest, which go to the builder next:\n\n${latest}`;

/** The merge choice's line on the points an approval named, which the question's body can't hold. */
export const smallPoints = (points: number) =>
  points === 0
    ? ""
    : `The reviewers named ${count(points, "small point that doesn't", "small points that don't")} hold the merge: see the round and the PR's Known limits.`;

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
