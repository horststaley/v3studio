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

/** Names that hold a credential, whatever their content: a file's, or any folder's on its path. */
const CREDENTIAL_NAMES =
  /(^|\/)(\.env[^/]*|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]+\.(pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc|ovpn))(\/|$)|(^|\/)\.(ssh|aws|gnupg|docker|kube|git)\//i;

/** Text shaped like a secret, by kind: the kind is said, the text never. */
const SECRETS: ReadonlyArray<readonly [string, RegExp]> = [
  // The whole block, to its end line or the text's end, so `scrub` leaves none of the key.
  [
    "a private key",
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----|$)/g,
  ],
  ["a GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  [
    "a GitLab token",
    /\b(gl(pat|dt|rtr|rt|ptt|cbt|ffct|ft|imt|agent|soat|oas|jsrt|wt|hcat)-[A-Za-z0-9_-]{20,}|_gitlab_session=[0-9a-f]{32,})/g,
  ],
  ["an Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["an OpenAI key", /\bsk-(?!ant-)(proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g],
  ["an AWS key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["a Slack token", /\b(xox[abcdeposr]|xapp)-[A-Za-z0-9%-]{10,}/g],
  ["a Google key", /\b(AIza[0-9A-Za-z_-]{35}|GOCSPX-[0-9A-Za-z_-]{20,})/g],
  ["an Aristotle key", /\barstl_[A-Za-z0-9_-]{8,}/g],
  ["a Stripe key", /\b([rs]k_live_[0-9A-Za-z]{16,}|whsec_[0-9A-Za-z]{24,})/g],
  ["a JSON web token", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g],
];

/** An answer as it goes to Aristotle: one argument holds no NUL. Scan this, not the text typed. */
export const sendable = (text: string) => text.replaceAll("\u0000", "");

/**
 * The kinds of secret `text` holds, each once. NULs are dropped first, so none can split a token
 * past the scan in a file, the prompt or an answer.
 */
export const secretsIn = (text: string) =>
  SECRETS.flatMap(([kind, pattern]) =>
    new RegExp(pattern.source).test(sendable(text)) ? [kind] : [],
  );

/** `text` with anything shaped like a secret taken out, and its NULs with them. */
export const scrub = (text: string) =>
  SECRETS.reduce((left, [, pattern]) => left.replace(pattern, "[removed]"), sendable(text));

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
  continued = false,
) =>
  [
    ...(continued
      ? [
          "This continues the project's earlier proof, with the files changed since. Check every property the project already holds against these files again: update or withdraw each one that no longer holds as stated.",
          "",
        ]
      : []),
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

/**
 * The properties Aristotle refuted, as points for the builder, like a reviewer's: as many as the
 * comment lists. `carried` are those first refuted at a head the PR moved past, which this proof
 * may not have checked again.
 */
export const refutedPoints = (result: Result, carried: ReadonlySet<string> = new Set()) => {
  const refuted = ofOutcome(result, "refuted");
  const more = refuted.length - LISTED.properties;
  return [
    ...refuted.slice(0, LISTED.properties).map((property) => ({
      summary: `The property ${property.name} doesn't hold${property.why === "" ? "" : `: ${property.why}`}${carried.has(property.id) ? ". Aristotle first refuted it at an earlier head the pull request moved past, so this may come from that head" : ""}`,
    })),
    ...(more > 0
      ? [
          {
            summary: `Aristotle refuted ${count(more, "more property", "more properties")}, on Aristotle`,
          },
        ]
      : []),
  ];
};

/**
 * A run's result, split for a continued project, whose properties are the whole project's:
 * `properties`, this proof's, and `earlier`, those that read as before it, which may be results
 * on an earlier version of the code that Aristotle didn't check again.
 */
export interface View extends Result {
  readonly earlier?: ReadonlyArray<Property>;
}

/**
 * Splits a continued project's result by its properties as they stood before the send: one that
 * is new, reads otherwise, or that the run's events say it changed, is this proof's.
 */
export const since = (
  result: Result,
  before: ReadonlyArray<{ readonly id: string; readonly mark: string }>,
  changed: ReadonlyArray<string>,
): View => {
  const marks = new Map(before.map((property) => [property.id, property.mark]));
  const fresh = (property: Property) =>
    property.id === "" || marks.get(property.id) !== property.mark || changed.includes(property.id);
  return {
    ...result,
    properties: result.properties.filter(fresh),
    earlier: result.properties.filter((property) => !fresh(property)),
  };
};

/** "3 proved, 1 refuted and 1 unresolved", leaving out what's none. */
const tally = (properties: ReadonlyArray<Property>) => {
  const proved = properties.filter((property) => property.outcome === "proved").length;
  const refuted = properties.filter((property) => property.outcome === "refuted").length;
  const parts = [
    ...(proved > 0 ? [`${proved} proved`] : []),
    ...(refuted > 0 ? [`${refuted} refuted`] : []),
    ...(properties.length - proved - refuted > 0
      ? [`${properties.length - proved - refuted} unresolved`]
      : []),
  ];
  return parts.length <= 1
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
};

/** How a run ended, in a line: what the merge question and the step's outcome say. */
export const resultLine = (result: View) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const open = result.properties.length - proved - refuted;
  const earlier = result.earlier ?? [];
  const before =
    earlier.length === 0 ? "" : ` ${tally(earlier)} maybe on an earlier version of the code.`;
  const ended =
    result.status === "COMPLETE"
      ? ""
      : ` The run ended ${result.status.toLowerCase().replaceAll("_", " ")}.`;
  return `Aristotle proved ${proved}, refuted ${refuted} and left ${open} unresolved of ${count(result.properties.length, "property", "properties")}.${before}${ended}`;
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

/** A list of properties with what each came to, kept to the same size as `listed`. */
const listedWith = (properties: ReadonlyArray<Property>) => {
  const shown = properties
    .slice(0, LISTED.properties)
    .map((property) => `- ${property.name}: ${property.outcome.replace("_", " ")}`);
  const more = properties.length - shown.length;
  return [...shown, ...(more > 0 ? [`- and ${more} more, on Aristotle`] : [])].join("\n");
};

const fenced = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
};

/** GitHub takes a comment of at most 65,536 characters, its marker included. */
const COMMENT_MAX = 60_000;
const capped = (body: string) =>
  body.length <= COMMENT_MAX
    ? body
    : `${body.slice(0, COMMENT_MAX - 80)}\n\n(Cut here: GitHub takes no longer comment.)`;

/**
 * The result in the merge question's title, which is cut at 200 characters: how the run ended
 * first, then the counts, and what may be on an earlier version, with no list of names.
 */
export const mergeLine = (result: View) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const open = result.properties.length - proved - refuted;
  const earlier = result.earlier ?? [];
  const earlierRefuted = earlier.filter((property) => property.outcome === "refuted").length;
  const ended =
    result.status === "COMPLETE"
      ? ""
      : `run ended ${result.status.toLowerCase().replaceAll("_", " ")}; `;
  const before =
    earlier.length === 0
      ? ""
      : `; ${earlier.length} more maybe on an earlier version${earlierRefuted === 0 ? "" : `, ${earlierRefuted} of them refuted`}`;
  return `Aristotle: ${ended}${proved} proved, ${refuted} refuted, ${open} unresolved${before}.`;
};

/** The PR's comment on a run's result: what was proved, refuted and left open, and on what terms. */
export const resultComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string> },
  result: View,
) =>
  capped(
    [
      `Aristotle checked ${at.files.join(", ")} at ${at.head}. ${resultLine(result)}`,
      ...(result.earlier === undefined
        ? []
        : [
            "",
            "This proof continued the Aristotle project of an earlier one, whose properties stay in it. The proved, refuted and unresolved lists below hold only those that are new or read otherwise since this proof was sent.",
          ]),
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
      ...((result.earlier ?? []).length === 0
        ? []
        : [
            "**Maybe on an earlier version of the code**: these read as they did before this proof, so Aristotle may not have checked them again at this commit:",
            listedWith(result.earlier ?? []),
            "",
          ]),
      "Nothing beyond these properties was verified. A proof isn't a merge requirement.",
      ...(result.url === null ? [] : ["", `The run on Aristotle: ${result.url}`]),
      ...(result.summary === ""
        ? []
        : [
            "",
            "Aristotle's summary, with its assumptions and limits:",
            "",
            fenced(result.summary),
          ]),
    ].join("\n"),
  );

/** The PR's comment on a run Aristotle may have started without the head's files. */
export const olderComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string>; readonly ticket: string },
  why: string,
  fresh = false,
) =>
  capped(
    [
      `${at.ticket}'s proof didn't reach ${at.files.join(", ")} at ${at.head}: ${why}.`,
      "",
      `Aristotle may have run on ${fresh ? "what reached its new project" : "its project's older files"} instead, which uses credits, but nothing it finds there is a proof of this head, and the merge question doesn't count it as one. The loop leaves that run as it is, and sends nothing more without a new yes.`,
    ].join("\n"),
  );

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
