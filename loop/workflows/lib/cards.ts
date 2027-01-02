// Every question the loop asks the owner. The apps show a question's title, its choices and
// `data.body`; for a merge or a permit the warden takes an answer as consent only to a body in
// its exact format, so explanations go in the title and the choices, never the body. An answer
// counts only with the asking it answers, which the server stamps on it.

import type { WorkflowMergeChange } from "@t3tools/contracts/workflow";

import type { Pause, Short } from "./aristotle.ts";
import { spelled, written } from "./briefs.ts";
import { type Differs, type Purpose, shortOf, startOf } from "./proof.ts";

/** The kinds of question, as a workflow's `asks` lists them. */
export const ASKS = {
  pickup: "Pick up a ticket",
  permit: "Allow a policy",
  merge: "Merge a pull request",
  stuck: "Reviews not settling",
  refused: "Not merged",
  lastChecks: "Last checks missing",
  prove: "Prove part of a pull request",
  proofQuestion: "Answer Aristotle",
  proofLate: "Proof still running",
  proofPaused: "Proof paused",
  proofLost: "Proof not found",
  proofNotStarted: "Proof not started",
} as const;

/** The name of the run's `asking`th merge question for `head`: the warden reads the newest. */
export const mergeQuestion = (head: string, asking = 1) =>
  asking === 1 ? `merge/${head}` : `merge/${head}/${asking}`;

// The web app renders a body as Markdown and an older phone app drops `**`, `__` and backticks, so
// the warden takes a merge body only of these, with `_` only between two letters or digits.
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

type Given = Option.Option<{
  readonly choice: string;
  readonly reason?: string;
  readonly asking?: string;
  readonly answeredBy?: string;
  readonly answeredBySession?: string;
  readonly answeredAt?: string;
}>;

/** What the owner typed with an answer, and when they gave it. */
export interface OwnWords {
  readonly text: string;
  readonly at?: string | undefined;
}

/**
 * What the owner typed with an answer, or undefined when no app they signed in to sent it: the
 * CLI, an MCP client or a thread records no session, so what they typed is no one's instruction.
 */
const ownWords = (answer: Given): OwnWords | undefined => {
  if (Option.isNone(answer)) return undefined;
  const { reason, answeredBySession: session, answeredAt: at } = answer.value;
  return typeof session === "string" && session !== "" && reason !== undefined
    ? { text: reason.trim(), at }
    : undefined;
};

/** What V3 Studio calls the device an answer came from, cut short, if it says. */
const deviceOf = (answer: Given) => {
  const label = Option.isNone(answer) ? undefined : answer.value.answeredBy?.trim();
  return label === undefined || label === "" ? undefined : cut(label, 60);
};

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
  readonly section?: string | { readonly text: string; readonly stopped?: string };
}

export const cut = (text: string, max: number) =>
  text.length <= max ? text : `${startOf(text, max - 1)}…`;

/**
 * A file's name on a card. `pathProblems` lets through no name with a backtick or an unseen
 * character, but a run under way may hold one it checked before that rule.
 */
export const named = (path: string) =>
  spelled(path).replace(
    /[`\t\n\r]/g,
    (found) => `<U+${found.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );

/** Paths in a sentence of a card's body, as inline code. */
export const paths = (names: ReadonlyArray<string>) =>
  names.map((name) => `\`${named(name)}\``).join(", ");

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
      title: cut(`Pick up ${asked.ticket}, ${spelled(asked.title)}?`, 200),
      choices: [
        { value: "Build", description: `Build it in ${asked.repo} and open a PR.` },
        {
          value: "Build always",
          description: `Build it, and ask for a permit so the loop picks up ${asked.repo}'s tickets without asking.`,
        },
        { value: "Decline", description: "Leave the ticket; the run stops." },
      ],
      data: { ticket: asked.ticket, repo: asked.repo, body: written(asked.plan) },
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
 * A question's `data.advice`: the button that a dispatcher's advice under it goes on. `note` is for
 * the dispatcher, which reads the question as data and could take `choice` for the card's own advice.
 */
const adviceGoesOn = (choice: string) => ({
  choice,
  note: "This only names the button that a dispatcher's advice is sent with. The card itself recommends none of its choices.",
});

/** The most a merge question's title holds of its ticket's, which leaves room for why it asks. */
const TICKET_TITLE = 80;

/**
 * The merge question's title, which names the change, then why it asks when there is more to say
 * than that; and what its yes approves, which gives `why` whole when the title has no room for all
 * of it: the proof's counts come last there.
 */
export const mergeWords = (asked: {
  readonly ticket: string;
  readonly title: string;
  readonly why: string;
  readonly note?: string;
  readonly lastChecks?: boolean;
}) => {
  // Why there's no proof may name a file as an agent did.
  const why = spelled(asked.why);
  // The question's own mark ends it, not one the ticket's title ends with.
  const change = cut(spelled(asked.title.replace(/[\s.?!]+$/, "")), TICKET_TITLE);
  const whole = `Merge ${asked.ticket}, ${change}? ${why}`.trimEnd();
  const title = cut(whole, 200);
  return {
    title,
    approves: [
      `${asked.lastChecks === true ? "CI and the last checks passed, and every reviewer approved." : "CI passed and every reviewer approved."} Merges exactly this version.`,
      asked.note ?? "",
      title === whole ? "" : why,
    ]
      .filter((part) => part !== "")
      .join(" "),
  };
};

const SEND_BACK = "Send it back";

/** What the owner said to a merge question. */
export type MergeSaid =
  /** `device` is what V3 Studio calls the one it was answered on. */
  | { readonly merge: true; readonly device: string | undefined }
  | "hold"
  /** Sent back, but from no app the owner signed in to: it doesn't count. */
  | "unsigned"
  /** No body the warden takes can name the PR, so nothing was asked. */
  | "unaskable"
  /** `sentBack` is what to change, in the owner's own words. */
  | { readonly sentBack: OwnWords };

/**
 * The merge question for one head, under the name the warden reads, which takes no answer but
 * `Merge` as a yes to that head. The apps show the run's pictures on it, each marked when taken
 * at a commit other than `head`, and let the dispatcher's advice go as the reason to send it back.
 * `change` is for the owner to read: the warden takes the body alone as what they agreed to.
 */
export const merge = (
  asked: {
    readonly pr: string;
    readonly base: string;
    readonly head: string;
    /** Which asking about `head` this is, from 1. */
    readonly asking: number;
    readonly ticket: string;
    /** The ticket's title. */
    readonly title: string;
    /** Why it's asked, when that is more than the owner's answer being due. */
    readonly why: string;
    readonly change: WorkflowMergeChange;
    /** More on what was approved, which the title, cut short, could lose. */
    readonly note?: string;
    /** Whether the project has last checks, which this version then passed. */
    readonly lastChecks?: boolean;
    /** Pages to look at first, such as the proof's. */
    readonly links?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const body = mergeBody(asked.pr, asked.base, asked.head);
  if (body === undefined) return Effect.succeed<MergeSaid>("unaskable");
  const words = mergeWords(asked);
  return Effect.map(
    T3.ask(mergeQuestion(asked.head, asked.asking), {
      kind: "merge",
      ...(label === undefined ? {} : { label }),
      title: words.title,
      choices: [
        { value: "Merge", description: words.approves },
        { value: "Hold", description: "Don't merge it; the run stops." },
        {
          value: SEND_BACK,
          description: "Type what to change. Then everything is checked again.",
          requireReason: true,
        },
      ],
      data: {
        pr: asked.pr,
        base: asked.base,
        head: asked.head,
        body,
        pictures: { at: asked.head },
        change: asked.change,
        advice: adviceGoesOn(SEND_BACK),
      },
      links: asked.links ?? [],
      timeout: asked.timeout,
    }),
    (answer): MergeSaid => {
      const choice = chosen(answer);
      if (choice === "Merge") return { merge: true, device: deviceOf(answer) };
      if (choice !== SEND_BACK) return "hold";
      const sentBack = ownWords(answer);
      return sentBack === undefined ? "unsigned" : { sentBack };
    },
  );
};

/** What the owner said to a run whose reviews don't settle. */
export type GoOn =
  /** `unanswered` when the question timed out or was withdrawn, not answered `Stop`. */
  | { readonly kind: "stop"; readonly unanswered?: true }
  /** `instruction` is the owner's own words; `dropped` an instruction no signed-in app sent. */
  | { readonly kind: "go"; readonly instruction?: OwnWords; readonly dropped?: true };

const INSTRUCT = "Go on with an instruction";

const goOn = (answer: Given): GoOn => {
  const choice = chosen(answer);
  if (choice === undefined) return { kind: "stop", unanswered: true };
  if (choice === "Stop") return { kind: "stop" };
  if (choice !== INSTRUCT) return { kind: "go" };
  const instruction = ownWords(answer);
  return instruction === undefined ? { kind: "go", dropped: true } : { kind: "go", instruction };
};

/**
 * Whether a run whose reviews don't settle goes on, when its rounds run out or its points stop
 * falling: to go on, `go`; to go on with an instruction the builder and every reviewer get in
 * every later round; or to stop.
 */
export const stuck = (
  name: string,
  asked: {
    readonly title: string;
    readonly go: string;
    /** What going on does. */
    readonly goes: string;
    readonly body: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "stuck",
      label: {
        ...label,
        outcome: (answer) => {
          const said = goOn(answer);
          return said.kind === "stop"
            ? undefined
            : said.dropped === true
              ? "Went on. The instruction came from no signed-in app, so no agent gets it"
              : said.instruction === undefined
                ? undefined
                : "Went on with your instruction, which every later round gets";
        },
      },
      title: cut(asked.title, 200),
      choices: [
        { value: asked.go, description: asked.goes },
        {
          value: INSTRUCT,
          description: `${asked.goes} Type an instruction, such as what to leave out or how to settle a disagreement: the builder and every reviewer get it in every later round, as your own words.`,
          requireReason: true,
        },
        { value: "Stop", description: "The run stops, and the PR stays open." },
      ],
      // The dispatcher's advice under it goes, as the card shows it, as the owner's instruction.
      data: { body: asked.body, advice: adviceGoesOn(INSTRUCT) },
      timeout: asked.timeout,
    }),
    goOn,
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

/** The last checks didn't come through in the project's wait. True to ask for them again. */
export const lastChecks = (
  name: string,
  asked: {
    readonly ticket: string;
    /** What is asked of the ticket's checks. */
    readonly title: string;
    readonly why: string;
    /** What asking again does. */
    readonly again: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "lastChecks",
      ...(label === undefined ? {} : { label }),
      title: cut(`${asked.ticket}'s ${asked.title}`, 200),
      choices: [
        { value: "Ask again", description: asked.again },
        { value: "Stop", description: "The run stops, and the PR stays open." },
      ],
      data: { body: asked.why },
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === "Ask again",
  );

/** What a ticket's run goes on to after a proof, and after a check before the build. */
const NEXT: Readonly<Record<Purpose, string>> = { proof: "merge", spec: "build" };
const NOUN: Readonly<Record<Purpose, string>> = { proof: "proof", spec: "check before the build" };

const bullets = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");

// A project's files that differ can be many: a card names this many of a kind.
const NAMED = 20;
export const some = (names: ReadonlyArray<string>, list = paths) =>
  names.length <= NAMED
    ? list(names)
    : `${list(names.slice(0, NAMED))} and ${names.length - NAMED} more`;

/** How a project's files differ, why others may too, and what Aristotle's CLI `said` of that. */
type Unsure = Differs & {
  readonly unsure: string | null;
  readonly said?: string | undefined;
};

/** What of the project a proof continues isn't as at the version asked about, a line each. */
const differs = (project: Unsure) => [
  ...(project.unsure === null
    ? []
    : [
        `The project's other files may not all be as they are at this version: ${spelled(project.unsure)}${project.said === undefined ? "" : ` (${spelled(project.said)})`}. You can still run it, but its result won't count for this version.`,
      ]),
  ...(project.older.length === 0
    ? []
    : [`Also sent, as the project holds other versions of them: ${some(project.older)}.`]),
  ...(project.absent.length === 0
    ? []
    : [
        `The project also holds code that isn't in the repository at this version, Aristotle's own or deleted since: ${some(project.absent)}. Aristotle is told to leave out what it didn't write itself.`,
      ]),
  ...(project.stale.length === 0
    ? []
    : [
        `The project keeps its own versions of these, as they aren't code Aristotle takes: ${some(project.stale)}.`,
      ]),
];

/**
 * Whether to have Aristotle prove what the builder offered or the ticket asks for, or check code
 * before the build (`spec`): true for its first choice.
 */
export const prove = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    /** Absent before there is one. */
    readonly pr?: string | undefined;
    readonly head: string;
    readonly files: ReadonlyArray<string>;
    readonly context: ReadonlyArray<string>;
    /** Files named with them that aren't sent, for their kind. */
    readonly left?: ReadonlyArray<string> | undefined;
    readonly properties: ReadonlyArray<string>;
    /** Empty where the ticket asks for it. */
    readonly why: string;
    /** Whether it continues the last proof's project or starts a new one, and why. */
    readonly project: string;
    /** For a project the settings name: what it holds that differs, and its page. */
    readonly differs?: Unsure | undefined;
    readonly url?: string | null | undefined;
    /** Aristotle says there are no credits left. */
    readonly broke?: boolean | undefined;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const spec = asked.purpose === "spec";
  const yes = spec ? "Check it" : "Prove it";
  return Effect.map(
    T3.ask(name, {
      kind: "prove",
      ...(label === undefined ? {} : { label }),
      // Credits first: the title is cut at 200 characters, and the body names every file.
      title: cut(
        `Use Aristotle credits to ${spec ? "check" : "prove"} ${asked.files.length === 1 ? named(asked.files[0]!) : `${asked.files.length} files`} for ${asked.ticket}${spec ? " before the build" : ""}?`,
        200,
      ),
      choices: [
        {
          value: yes,
          description: `Send these files, as they are at commit ${asked.head.slice(0, 7)}, to Aristotle, which uses its credits, and wait for ${spec ? "what it finds. The builder gets that" : "the proof"}.`,
        },
        {
          value: "Skip",
          description: spec
            ? "Send nothing, and build without it."
            : "Send nothing, and ask no more for this run.",
        },
      ],
      data: {
        ticket: asked.ticket,
        ...(asked.pr === undefined ? {} : { pr: asked.pr }),
        head: asked.head,
        body: [
          ...(asked.broke === true
            ? [
                "Your organization has no Aristotle credits left, so Aristotle may refuse this or pause it until you add some.",
                "",
              ]
            : []),
          `To ${spec ? "check" : "prove"}, in ${paths(asked.files)}:`,
          written(bullets(asked.properties)),
          ...(asked.context.length === 0
            ? []
            : ["", `Sent with them${spec ? "" : ", unchanged"}: ${paths(asked.context)}.`]),
          ...(asked.left === undefined
            ? []
            : ["", `Left out, as Aristotle takes only code and build files: ${some(asked.left)}.`]),
          "",
          ...(asked.why === "" ? [`${asked.ticket} asks for this.`] : ["Why:", written(asked.why)]),
          "",
          asked.project,
          ...(asked.differs === undefined ? [] : differs(asked.differs)).flatMap((line) => [
            "",
            line,
          ]),
        ].join("\n"),
      },
      ...(typeof asked.url === "string"
        ? { links: [{ label: "The project on Aristotle", url: asked.url }] }
        : {}),
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === yes,
  );
};

/** An answer to whether to wait on, or undefined where there is none. */
const waitsOn = (answer: Given) => {
  const choice = chosen(answer);
  return choice === undefined ? undefined : choice === "Wait on";
};

/** What a run came to that went on past a card about waiting, answered so or not at all. */
export const WENT_ON = {
  busy: "Went on without sending anything",
  late: (purpose: Purpose) =>
    `Went on without the ${NOUN[purpose]}, which keeps running and may use more credits`,
};

/** Why the loop takes a card about waiting back, as the run's history says it. */
export const noWait = (purpose: Purpose) => ({
  over: "The other run is over",
  ended: `The ${NOUN[purpose]} finished`,
  paused: `Aristotle paused the ${NOUN[purpose]}`,
  asked: `Aristotle asked something about the ${NOUN[purpose]}`,
});

/**
 * Another run still goes in the project a proof is to continue: true to wait on for it. Like
 * `proofLate`, undefined when no one answered, or the card was taken back.
 */
export const proofBusy = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    /** The project's name on Aristotle. */
    readonly project: string;
    /** It waits there for its owner. */
    readonly paused: boolean;
    readonly url: string | null;
    readonly waited: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const project = spelled(asked.project).replaceAll("`", "'");
  return Effect.map(
    T3.ask(name, {
      kind: "proofLate",
      label: {
        ...label,
        outcome: (answer) => {
          const choice = chosen(answer);
          return choice === undefined
            ? undefined
            : choice === "Wait on"
              ? `Waiting up to ${asked.waited} more for the other run`
              : WENT_ON.busy;
        },
      },
      title: cut(
        `Another run still ${asked.paused ? "waits for you" : "goes"} in the Aristotle project “${cut(project, 60)}”. Wait on, for ${asked.ticket}?`,
        200,
      ),
      choices: [
        { value: "Wait on", description: `Wait up to ${asked.waited} more for it to end.` },
        {
          value: "Go on without it",
          description: `Send nothing for ${asked.ticket}, and go on to the ${NEXT[asked.purpose]}.`,
        },
      ],
      data: {
        ticket: asked.ticket,
        body: `${
          asked.paused
            ? "That run is paused on Aristotle, where only you can continue or stop it."
            : "One run goes in an Aristotle project at a time, whoever started it."
        } This card goes away once that run is over.`,
      },
      ...(asked.url === null
        ? {}
        : { links: [{ label: "The project on Aristotle", url: asked.url }] }),
      timeout: asked.timeout,
    }),
    waitsOn,
  );
};

/**
 * A design decision Aristotle asked about that the ticket leaves open: the text the owner chose,
 * or typed, or undefined when no one answered.
 */
export const proofQuestion = (
  name: string,
  asked: {
    readonly ticket: string;
    readonly question: string;
    readonly suggestions: ReadonlyArray<string>;
    readonly recommendation: string;
    readonly why: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel & {
    /** What it came to, from the text that answers it, or undefined when no one did. */
    readonly outcome?: (answer: string | undefined) => {
      readonly text: string;
      readonly points: ReadonlyArray<string>;
    };
  },
) => {
  const offered = [
    ...(asked.recommendation.trim() === "" ? [] : [asked.recommendation]),
    ...asked.suggestions.filter((suggestion) => suggestion !== asked.recommendation),
  ].slice(0, 4);
  const values = offered.map((_, index) =>
    index === 0 && asked.recommendation.trim() !== "" ? "Recommended" : `Choice ${index + 1}`,
  );
  const saying = (
    answer: Option.Option<{
      readonly choice: string;
      readonly reason?: string;
      readonly asking?: string;
    }>,
  ) => {
    const choice = chosen(answer);
    if (choice === undefined || Option.isNone(answer)) return undefined;
    if (choice === "Answer") return answer.value.reason;
    return offered[values.indexOf(choice)];
  };
  const outcome = label?.outcome;
  return Effect.map(
    T3.ask(name, {
      kind: "proofQuestion",
      label: {
        ...label,
        outcome: outcome === undefined ? () => undefined : (answer) => outcome(saying(answer)),
      },
      title: cut(
        `Aristotle asks about ${asked.ticket}: ${spelled(asked.question.replace(/\s+/g, " "))}`,
        200,
      ),
      choices: [
        ...offered.map((text, index) => ({ value: values[index]!, description: spelled(text) })),
        { value: "Answer", description: "Type your own answer.", requireReason: true },
      ],
      data: {
        ticket: asked.ticket,
        body: `${written(asked.question)}\n\nWhy it's yours:\n${written(asked.why)}`,
      },
      timeout: asked.timeout,
    }),
    saying,
  );
};

/**
 * The proof ran past the wait: true to wait on, false to go on without it. Undefined when no one
 * answered, or the card was taken back.
 */
export const proofLate = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    readonly waited: string;
    /** How far it is, where Aristotle gave its numbers. */
    readonly far: string | undefined;
    readonly url: string | null;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "proofLate",
      label: {
        ...label,
        outcome: (answer) => {
          const choice = chosen(answer);
          return choice === undefined
            ? undefined
            : choice === "Wait on"
              ? `Waiting up to ${asked.waited} more for the ${NOUN[asked.purpose]}`
              : WENT_ON.late(asked.purpose);
        },
      },
      title: cut(
        `Aristotle hasn't finished ${asked.ticket}'s ${NOUN[asked.purpose]} in ${asked.waited}. Wait on?`,
        200,
      ),
      choices: [
        { value: "Wait on", description: `Wait up to ${asked.waited} more.` },
        {
          value: "Go on without it",
          description: `Go on to the ${NEXT[asked.purpose]} without the result. The run keeps going on Aristotle.`,
        },
      ],
      data: {
        ticket: asked.ticket,
        body: [
          asked.far ?? "How far it is couldn't be read.",
          "",
          "The numbers can stand still for hours and then jump.",
          "",
          `This card goes away once the ${NOUN[asked.purpose]} finishes, pauses or asks something.`,
        ].join("\n"),
      },
      ...(asked.url === null ? {} : { links: [{ label: "The run on Aristotle", url: asked.url }] }),
      timeout: asked.timeout,
    }),
    waitsOn,
  );

/** Why a proof is paused, as its card's title says it, and then its body. */
const PAUSED: Readonly<Record<NonNullable<Pause>, readonly [string, string]>> = {
  credits: [": the credits were used up", "Your organization's Aristotle credits were used up."],
  budget: [
    ": your monthly credits are used up",
    "You reached your monthly budget of Aristotle credits. An admin of your organization can raise it, or you get a new budget next month.",
  ],
  "check-in": [
    " at a credit check-in",
    "It stopped at a credit check-in, where Aristotle asks you before it uses more credits.",
  ],
};
const WAIT = "Go on waiting";

/**
 * Aristotle paused the proof, which only the owner can continue, on its page: `wait` for that, or go
 * on `without` what is still open. Undefined when no one answered, or the card was taken back.
 */
export const proofPaused = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    readonly why: Pause;
    /** Whether there are credits now, if Aristotle said and they can be what it waits for. */
    readonly credits: "some" | "none" | null;
    /** How far it got, or null when that couldn't be read. */
    readonly far: string | null;
    readonly url: string | null;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const noun = NOUN[asked.purpose];
  const [short, why] =
    asked.why === null ? ["", "Aristotle doesn't say why it paused."] : PAUSED[asked.why];
  const said = (answer: Given) => {
    const choice = chosen(answer);
    return choice === undefined ? undefined : choice === WAIT ? "wait" : "without";
  };
  const how =
    asked.why === "budget"
      ? "continue it on Aristotle's page once you have budget again"
      : asked.credits === "some"
        ? "continue it on Aristotle's page: there are credits now"
        : "add credits if needed, then continue it on Aristotle's page";
  return Effect.map(
    T3.ask(name, {
      kind: "proofPaused",
      label: {
        ...label,
        outcome: (answer) => {
          const choice = said(answer);
          return choice === undefined
            ? undefined
            : choice === "wait"
              ? `Waiting for the ${noun}, which goes on once you continue it on Aristotle`
              : `Went on without the rest of the ${noun}`;
        },
      },
      title: cut(`Aristotle paused ${asked.ticket}'s ${noun}${short}. Go on waiting for it?`, 200),
      choices: [
        {
          value: WAIT,
          description:
            "Wait for as long as it stays paused. To give up later, cancel the run on Aristotle's page.",
        },
        {
          value: "Go on without the rest",
          // The apps cut it after two lines, some 110 characters.
          description: `Go on to the ${NEXT[asked.purpose]} ${asked.far === null ? "without" : "with"} what it found. Continuing the run later uses credits, but its result isn't read.`,
        },
      ],
      data: {
        ticket: asked.ticket,
        body: [
          `${why} Aristotle keeps what it did.`,
          "",
          asked.far ?? "How far it got couldn't be read.",
          "",
          `To let it finish, ${how}. This card goes away once it works again.`,
        ].join("\n"),
      },
      ...(asked.url === null ? {} : { links: [{ label: "The run on Aristotle", url: asked.url }] }),
      timeout: asked.timeout,
    }),
    said,
  );
};

/** A proof that surely didn't start: true to send it once more. */
export const proofNotStarted = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    /** Whose credits ran out, if that is why. */
    readonly short: Short | undefined;
    /** What Aristotle's CLI said of the send, if it said anything. */
    readonly said: string | undefined;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) => {
  const { short, said } = asked;
  return Effect.map(
    T3.ask(name, {
      kind: "proofNotStarted",
      label: {
        ...label,
        outcome: (answer) =>
          chosen(answer) === "Try again"
            ? "Trying once more"
            : `Went on without the ${NOUN[asked.purpose]}, which never started`,
      },
      title: cut(
        `${asked.ticket}'s ${NOUN[asked.purpose]} didn't start${short === undefined ? "" : `: ${shortOf(short)}`}. Try again?`,
        200,
      ),
      choices: [
        {
          value: "Try again",
          description:
            "Send it once more. This one never started, so that can't start a second run.",
        },
        {
          value: "Go on without it",
          description: `Send nothing more and go on to the ${NEXT[asked.purpose]}.`,
        },
      ],
      data: {
        ticket: asked.ticket,
        // Nobody else can add credits or raise the budget.
        ...(short === undefined ? {} : { onlyYou: true }),
        body:
          short === "organization"
            ? "Add credits on Aristotle before you try again. Nothing ran, so nothing was charged."
            : short === "member"
              ? "An admin of your organization on Aristotle can raise that budget, and it starts anew each month. Nothing ran, so nothing was charged."
              : `Aristotle answered that it has no such project, so nothing ran and nothing was charged.${said === undefined ? "" : `\n\nThe send failed with:\n${written(said)}`}`,
      },
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === "Try again",
  );
};

/** A proof's start may have gone through, but Aristotle doesn't show it: true to send it again. */
export const proofLost = (
  name: string,
  asked: {
    readonly purpose: Purpose;
    readonly ticket: string;
    /** Where on Aristotle to look for it. */
    readonly look: string;
    readonly timeout: Duration.Input;
  },
  label?: AskLabel,
) =>
  Effect.map(
    T3.ask(name, {
      kind: "proofLost",
      label: {
        ...label,
        outcome: (answer) =>
          chosen(answer) === "Send again"
            ? "Sending it once more"
            : `Went on without the ${NOUN[asked.purpose]}, which may have started and used credits`,
      },
      title: cut(
        `${asked.ticket}'s ${NOUN[asked.purpose]} may have started, but Aristotle doesn't show it. Send it again?`,
        200,
      ),
      choices: [
        {
          value: "Send again",
          description:
            "Send it once more, to a new project, which may start a second run and use its credits too.",
        },
        {
          value: "Go on without it",
          description: `Send nothing more and go on to the ${NEXT[asked.purpose]}.`,
        },
      ],
      data: {
        ticket: asked.ticket,
        body: `${asked.look} before you answer.`,
      },
      timeout: asked.timeout,
    }),
    (answer) => chosen(answer) === "Send again",
  );
