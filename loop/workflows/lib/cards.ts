// Every question the loop asks the owner. The apps show a question's title, its choices and
// `data.body`; for a merge or a permit the warden takes an answer as consent only to a body in
// its exact format, so explanations go in the title and the choices, never the body. An answer
// counts only with the asking it answers, which the server stamps on it.

/** The kinds of question, as a workflow's `asks` lists them. */
export const ASKS = {
  pickup: "Pick up a ticket",
  permit: "Allow a policy",
  merge: "Merge a pull request",
  stuck: "Out of review rounds",
  refused: "Not merged",
} as const;

/** The name the warden reads a run's merge question for `head` under. */
export const mergeQuestion = (head: string) => `merge/${head}`;

// The web app renders a body as Markdown and the phone drops `**`, `__` and backticks, so the
// warden takes a merge body only of these, with `_` only between two letters or digits.
const showable = (text: string) =>
  /^[A-Za-z0-9 ./#_-]+$/.test(text) && !/(^|[^A-Za-z0-9])_|_([^A-Za-z0-9]|$)/.test(text);

/**
 * The merge question's body, exactly as the warden requires it: `Merge <owner/repo#n> into <base>
 * at <head>`. Undefined when the apps could show it as other text, so the warden would refuse it.
 */
export const mergeBody = (pr: string, base: string, head: string) => {
  const body = `Merge ${pr} into ${base} at ${head}`;
  return /^[0-9a-f]{40}$/.test(head) && showable(body) ? body : undefined;
};

/**
 * A permit question's body, exactly as the warden requires it: the policy verbatim in a `cedar`
 * block. Undefined for a policy no block shows whole and as written: one with a backtick, `**`
 * or `__`, or anything but printable ASCII, tabs and newlines.
 */
export const permitBody = (policy: string) =>
  /^[\x20-\x7e\t\n]*$/.test(policy) && !/[`]|\*\*|__/.test(policy)
    ? `\`\`\`cedar\n${policy}\n\`\`\``
    : undefined;

/** The permit that lets the workflow pick up every ticket of `repo` without asking. */
export const pickupPolicy = (workflow: string, repo: string) =>
  `permit (\n  principal == Loop::Agent::"${workflow}",\n  action == Loop::Action::"run_workflow",\n  resource == Loop::Repo::"${repo.toLowerCase()}"\n);`;

/** The answer's choice, or undefined when no one answered or the answer names no asking. */
const chosen = <C extends string>(
  answer: Option.Option<{ readonly choice: C; readonly asking?: string }>,
): C | undefined =>
  Option.isSome(answer) && typeof answer.value.asking === "string" && answer.value.asking !== ""
    ? answer.value.choice
    : undefined;

/** How a question's step reads beside it in the apps: never part of what it asks. */
export interface AskLabel {
  readonly title?: string;
  readonly group?: string;
}

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** Whether to pick a ticket up: `build`, `always` (and ask for the permit), or `decline`. */
export const pickup = (
  name: string,
  asked: {
    readonly ticket: string;
    readonly title: string;
    readonly repo: string;
    readonly plan: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "pickup",
      ...(label === undefined ? {} : { label }),
      title: cut(`Pick up ${asked.ticket}, ${asked.title}?`, 200),
      choices: [
        { value: "Build", description: `Build it in ${asked.repo} and open a PR.` },
        {
          value: "Build always",
          description: `Build it, and ask for a permit so the loop picks up ${asked.repo}'s tickets without asking.`,
        },
        { value: "Decline", description: "Leave the ticket; the run stops." },
      ],
      data: { ticket: asked.ticket, repo: asked.repo, body: asked.plan },
      timeout: asked.timeout,
    }),
    (answer) => {
      const choice = chosen(answer);
      return choice === "Build" ? "build" : choice === "Build always" ? "always" : "decline";
    },
  );

/**
 * Asks the owner to approve `policy`, which the warden then adds. `permit` for `Permit`,
 * `decline` otherwise, `unaskable` when no body the warden takes can show the policy.
 */
export const permit = (
  name: string,
  asked: { readonly title: string; readonly policy: string; readonly timeout: Duration.Input },
  label?: AskLabel,
) => {
  const body = permitBody(asked.policy);
  if (body === undefined) return Effect.succeed("unaskable" as const);
  return Effect.map(
    T3.ask(name, {
      kind: "permit",
      ...(label === undefined ? {} : { label }),
      title: cut(asked.title, 200),
      choices: [
        {
          value: "Permit",
          description: "The warden adds this policy, which lasts until a forbid takes it back.",
        },
        { value: "Decline", description: "Add nothing." },
      ],
      data: { policy: asked.policy, body },
      timeout: asked.timeout,
    }),
    (answer) => (chosen(answer) === "Permit" ? ("permit" as const) : ("decline" as const)),
  );
};

/**
 * The merge question for one head, under the name the warden reads. `merge` for the owner's
 * `Merge`, `hold` otherwise, `unaskable` when no body the warden takes can name the PR. The apps
 * show the run's pictures on it, each marked when taken at a commit other than `head`.
 */
export const merge = (
  asked: {
    readonly pr: string;
    readonly base: string;
    readonly head: string;
    readonly ticket: string;
    readonly why: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const body = mergeBody(asked.pr, asked.base, asked.head);
  if (body === undefined) return Effect.succeed("unaskable" as const);
  return Effect.map(
    T3.ask(mergeQuestion(asked.head), {
      kind: "merge",
      ...(label === undefined ? {} : { label }),
      title: cut(`Merge ${asked.ticket}'s PR? ${asked.why}`, 200),
      choices: [
        {
          value: "Merge",
          description:
            "CI passed and both reviewers approved this head. Merge it once the gate passes.",
        },
        { value: "Hold", description: "Don't merge it; the run stops." },
      ],
      data: {
        pr: asked.pr,
        base: asked.base,
        head: asked.head,
        body,
        pictures: { at: asked.head },
      },
      timeout: asked.timeout,
    }),
    (answer) => (chosen(answer) === "Merge" ? ("merge" as const) : ("hold" as const)),
  );
};

/** The review rounds ran out. True to give it as many again. */
export const stuck = (
  name: string,
  asked: {
    readonly ticket: string;
    readonly rounds: number;
    readonly last: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "stuck",
      ...(label === undefined ? {} : { label }),
      title: cut(`${asked.ticket} hasn't passed review in ${asked.rounds} rounds. Go on?`, 200),
      choices: [
        { value: "More rounds", description: `Give it ${asked.rounds} more rounds.` },
        { value: "Stop", description: "The run stops, and the PR stays open." },
      ],
      data: { body: asked.last },
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === "More rounds",
  );

/** The gate or the merge refused. True to gate again. */
export const refused = (
  name: string,
  asked: { readonly ticket: string; readonly why: string; readonly timeout: Duration.Input },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "refused",
      ...(label === undefined ? {} : { label }),
      title: cut(`${asked.ticket}'s PR wasn't merged. Try again?`, 200),
      choices: [
        {
          value: "Gate again",
          description: "Ask the warden's gate again, then merge if it passes.",
        },
        { value: "Stop", description: "The run stops, and the PR stays open." },
      ],
      data: { body: asked.why },
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === "Gate again",
  );
