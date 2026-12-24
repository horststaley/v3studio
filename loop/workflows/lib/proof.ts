// What may go to Aristotle and how a proof reads: the files a proof can take, the text that is
// never sent, the prompt, the PR's comment and the lines the run shows. Pure, for the proof steps.
import type { Property, Result } from "./aristotle.ts";

/** Sources Aristotle verifies: C, C++, Rust and Verilog. A change with none has nothing to prove. */
const SOURCES = /\.(c|cc|cpp|cxx|c\+\+|rs|v|sv)$/i;
/** Headers, which go with the sources. */
const HEADERS = /\.(h|hh|hpp|hxx|h\+\+|ipp|inl|tpp|vh|svh)$/i;
/** Build files a proof may need beside them. */
const BUILD =
  /(^|\/)(Cargo\.toml|Cargo\.lock|build\.rs|rust-toolchain(\.toml)?|Makefile|makefile|GNUmakefile|[^/]+\.mk|CMakeLists\.txt|[^/]+\.cmake|meson\.build|compile_flags\.txt|aristotle\.f|aristotle\.toml)$/;

/** Names that hold a credential, whatever their content. */
const CREDENTIAL_NAMES =
  /(^|\/)(\.env[^/]*|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]+\.(pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc|ovpn))$|(^|\/)\.(ssh|aws|gnupg|docker|kube|git)\//i;

/** Text shaped like a secret, by kind: the kind is said, the text never. */
const SECRETS: ReadonlyArray<readonly [string, RegExp]> = [
  ["a private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/g],
  ["a GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["an Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["an OpenAI key", /\bsk-(?!ant-)(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g],
  ["an AWS key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["a Google key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["an Aristotle key", /\barstl_[A-Za-z0-9_-]{8,}/g],
  ["a Stripe key", /\b[rs]k_live_[0-9A-Za-z]{16,}/g],
  ["a JSON web token", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g],
];

/** The kinds of secret `text` holds, each once. */
export const secretsIn = (text: string) =>
  SECRETS.flatMap(([kind, pattern]) => (new RegExp(pattern.source).test(text) ? [kind] : []));

/** `text` with anything shaped like a secret taken out. */
export const scrub = (text: string) =>
  SECRETS.reduce((left, [, pattern]) => left.replace(pattern, "[removed]"), text);

/** The most a proof sends. */
export const LIMITS = { files: 50, bytes: 5 * 1024 * 1024 } as const;

/** Whether a PR that changes `changed` has any code Aristotle verifies. */
export const provable = (changed: ReadonlyArray<string>) =>
  changed.some((path) => SOURCES.test(path) || HEADERS.test(path));

/**
 * Why each path can't be sent, by name: one outside the repo, of a kind Aristotle doesn't take, or
 * named like a credential. Also, none of `files` the PR changes, no source at all, or too many.
 */
export const pathProblems = (
  files: ReadonlyArray<string>,
  context: ReadonlyArray<string>,
  changed: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const all = [...files, ...context];
  const problems = all.flatMap((path) => {
    const parts = path.split("/");
    if (
      path === "" ||
      path.startsWith("/") ||
      path.includes("\\") ||
      parts.some((part) => part === "" || part === "." || part === "..") ||
      // A name the apps or the CLI could show as something else.
      /[\x00-\x1f\x7f]/.test(path)
    ) {
      return [`${JSON.stringify(path)}: not a path inside the repo`];
    }
    if (CREDENTIAL_NAMES.test(path)) return [`${path}: named like a file that holds a credential`];
    if (!SOURCES.test(path) && !HEADERS.test(path) && !BUILD.test(path)) {
      return [`${path}: not C, C++, Rust or Verilog, nor a build file they need`];
    }
    return [];
  });
  const twice = all.filter((path, index) => all.indexOf(path) !== index);
  return [
    ...problems,
    ...[...new Set(twice)].map((path) => `${path}: named twice`),
    ...(files.some((path) => changed.includes(path))
      ? []
      : ["none of the files to prove is one this pull request changes"]),
    ...(all.some((path) => SOURCES.test(path))
      ? []
      : ["no C, C++, Rust or Verilog source among them"]),
    ...(all.length > LIMITS.files ? [`${all.length} files, more than ${LIMITS.files}`] : []),
  ];
};

/** Why a fetched file can't be sent, by name and kind, never by its text. */
export const contentProblems = (path: string, content: string) =>
  secretsIn(content).map((kind) => `${path}: holds text shaped like ${kind}`);

/** What the builder offers to prove, as the run checks and sends it. */
export interface Offered {
  readonly files: ReadonlyArray<string>;
  readonly context: ReadonlyArray<string>;
  readonly properties: ReadonlyArray<string>;
  readonly why: string;
}

/** The prompt Aristotle gets: the properties to prove, of which files, at which commit, and why. */
export const proofPrompt = (
  at: {
    readonly repo: string;
    readonly pr: number;
    readonly head: string;
    readonly ticket: string;
  },
  offered: Offered,
) =>
  [
    `Prove these properties of ${offered.files.join(", ")}, as they are at commit ${at.head} of ${at.repo} (pull request #${at.pr}, for ${at.ticket}).`,
    offered.context.length === 0
      ? ""
      : `These files come with them unchanged, for what the code needs: ${offered.context.join(", ")}.`,
    "",
    ...offered.properties.map((property, index) => `${index + 1}. ${property}`),
    "",
    `Why: ${offered.why}`,
    "",
    "State the assumptions each result depends on. Where a property's wording is unclear, ask rather than guess.",
  ]
    .filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
    .join("\n");

const ofOutcome = (result: Result, outcome: Property["outcome"]) =>
  result.properties.filter((property) => property.outcome === outcome);

const count = (number: number, one: string, many: string) =>
  `${number} ${number === 1 ? one : many}`;

/** The properties Aristotle refuted, as points for the builder, like a reviewer's. */
export const refutedPoints = (result: Result) =>
  ofOutcome(result, "refuted").map((property) => ({
    summary: `The property ${property.name} doesn't hold${property.why === "" ? "" : `: ${property.why}`}`,
  }));

/** How a run ended, in a line: what the merge question and the step's outcome say. */
export const resultLine = (result: Result) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const open = result.properties.length - proved - refuted;
  const ended =
    result.status === "COMPLETE"
      ? ""
      : ` The run ended ${result.status.toLowerCase().replaceAll("_", " ")}.`;
  return `Aristotle proved ${proved}, refuted ${refuted} and left ${open} unresolved of ${count(result.properties.length, "property", "properties")}.${ended}`;
};

/** Each list on the PR's comment keeps to this many properties, and each why to this long. */
const LISTED = { properties: 25, why: 300 };

/** A list that keeps the comment well under GitHub's 65,536 characters, however long the run. */
const listed = (properties: ReadonlyArray<Property>, withWhy: boolean) => {
  if (properties.length === 0) return "None.";
  const why = (property: Property) => {
    const said = property.why.replace(/\s+/g, " ");
    return said.length > LISTED.why ? `${said.slice(0, LISTED.why - 1)}…` : said;
  };
  const shown = properties
    .slice(0, LISTED.properties)
    .map(
      (property) =>
        `- ${property.name}${withWhy && property.why !== "" ? `: ${why(property)}` : ""}`,
    );
  const more = properties.length - shown.length;
  return [...shown, ...(more > 0 ? [`- and ${more} more, on Aristotle`] : [])].join("\n");
};

const fenced = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
};

/** The PR's comment on a run's result: what was proved, refuted and left open, and on what terms. */
export const resultComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string> },
  result: Result,
) =>
  [
    `Aristotle checked ${at.files.join(", ")} at ${at.head}. ${resultLine(result)}`,
    "",
    "**Proved**, under the assumptions in Aristotle's summary below:",
    listed(ofOutcome(result, "proved"), false),
    "",
    "**Refuted**:",
    listed(ofOutcome(result, "refuted"), true),
    "",
    "**Unresolved**, so not verified:",
    listed(
      result.properties.filter(
        (property) => property.outcome !== "proved" && property.outcome !== "refuted",
      ),
      true,
    ),
    "",
    "Nothing beyond these properties was verified. A proof isn't a merge requirement.",
    ...(result.url === null ? [] : ["", `The run on Aristotle: ${result.url}`]),
    ...(result.summary === ""
      ? []
      : ["", "Aristotle's summary, with its assumptions and limits:", "", fenced(result.summary)]),
  ].join("\n");

/** The PR's comment on a run Aristotle may have started without the head's files. */
export const olderComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string>; readonly ticket: string },
  why: string,
) =>
  [
    `${at.ticket}'s proof didn't reach ${at.files.join(", ")} at ${at.head}: ${why}.`,
    "",
    "Aristotle may have run on its project's older files instead, which uses credits, but nothing it finds there is a proof of this head, and the merge question doesn't count it as one. The loop leaves that run as it is, and sends nothing more without a new yes.",
  ].join("\n");

// How the proof steps read in the apps, as `words.ts` has the rest.

export const offerTitle = (who: string) => `${who} is looking for something to prove`;
export const offerTask = (pr: number, head: string) =>
  `Say whether part of pull request #${pr} at ${head.slice(0, 7)} is worth proving`;
export const offerOutcome =
  (who: string) =>
  (offer: {
    readonly worth: boolean;
    readonly why: string;
    readonly properties: ReadonlyArray<string>;
    readonly files: ReadonlyArray<string>;
  }) =>
    offer.worth
      ? {
          text: `${who} offered ${count(offer.properties.length, "property", "properties")} of ${offer.files.join(", ")} to prove`,
          points: offer.properties,
        }
      : `${who} found nothing worth proving: ${offer.why}`;

export const answerTitle = (who: string) => `${who} is answering Aristotle`;
export const answerOutcome = (who: string) => (reply: { readonly decision: "answer" | "owner" }) =>
  reply.decision === "answer" ? `${who} answered` : `${who} left it to you`;

export const replyOutcome = (sent: string) =>
  sent === "answered"
    ? "Sent the answer"
    : sent === "closed"
      ? "Aristotle took no answer to it any more"
      : sent === "unsure"
        ? "The answer may not have reached Aristotle"
        : sent === "unsent"
          ? "Not sent: Aristotle couldn't take it"
          : "Not sent: it held text shaped like a secret";

export const watchOutcome = (watched: { readonly state: string }) =>
  watched.state === "asked"
    ? "Aristotle asked something"
    : watched.state === "ended"
      ? "Aristotle's run ended"
      : "Aristotle is still working";
