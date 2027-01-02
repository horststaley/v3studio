// What may go to Aristotle and how a proof reads: the files a proof can take, the text that is
// never sent, the prompt, the PR's comment and the lines the run shows. Pure, for the proof steps.
import type { Cost, Property, Refutation, Result, Short, Standing, Stands } from "./aristotle.ts";
import { quoted, spelled, written } from "./briefs.ts";
import type {
  ProofChecked,
  ProofFar,
  ProofMissing,
  ProofProgress,
  ProofReady,
  ProofReply,
} from "./schemas.ts";
import { count, REFUTED_LISTED } from "./words.ts";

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

/** Each pattern without its `g`, so `test` keeps no position from call to call. */
const PROBES = SECRETS.map(([kind, pattern]) => [kind, new RegExp(pattern.source)] as const);

/** An answer as it goes to Aristotle: one argument holds no NUL. Scan this, not the text typed. */
export const sendable = (text: string) => text.replaceAll("\u0000", "");

/**
 * The kinds of secret `text` holds, each once. NULs are dropped first, so none can split a token
 * past the scan in a file, the prompt or an answer.
 */
export const secretsIn = (text: string) => {
  const seen = sendable(text);
  return PROBES.flatMap(([kind, probe]) => (probe.test(seen) ? [kind] : []));
};

/** `text` with anything shaped like a secret taken out, and its NULs with them. */
export const scrub = (text: string) =>
  SECRETS.reduce((left, [, pattern]) => left.replace(pattern, "[removed]"), sendable(text));

/** The most a proof sends. */
export const LIMITS = { files: 100, bytes: 5 * 1024 * 1024 } as const;

/** Whether a PR that changes `changed` has any code Aristotle verifies. */
export const provable = (changed: ReadonlyArray<string>) => changed.some(isCode);

/** Whether `path` is code Aristotle verifies, or a header of it. */
export const isCode = (path: string) => SOURCES.test(path) || HEADERS.test(path);

/** Whether `path` is of a kind Aristotle takes: code, or a build file. */
const taken = (path: string) => isCode(path) || BUILD.test(path);

/** A code folder and the Aristotle project its proofs go on in, as the project's settings name them. */
export interface FolderProject {
  /** From the repository's root; "." is all of it. */
  readonly folder: string;
  readonly id: string;
  readonly name: string;
}

/** The one of `named` whose folder holds each of `files`: the innermost, where folders nest. */
export const folderOf = (named: ReadonlyArray<FolderProject>, files: ReadonlyArray<string>) => {
  const depth = ({ folder }: FolderProject) => (folder === "." ? 0 : folder.length);
  const of = (path: string) =>
    named
      .filter(({ folder }) => folder === "." || path.startsWith(`${folder}/`))
      .toSorted((one, other) => depth(other) - depth(one))[0];
  const [first, ...others] = files.map(of);
  return others.every((one) => one?.id === first?.id) ? first : undefined;
};

/** What a project holds that isn't as at the head it is asked about, less what is `sent` anyway. */
export interface Differs {
  /** Its code and build files that read otherwise at the head: they are sent again. */
  readonly older: ReadonlyArray<string>;
  /** Its code and build files that the head doesn't have: Aristotle's own, or deleted since. */
  readonly absent: ReadonlyArray<string>;
  /** Files of the repository that aren't code, and read otherwise at the head. */
  readonly stale: ReadonlyArray<string>;
}

/**
 * Compares the files a project holds with the head's, both by path, as git names their content.
 * `barred` is code that reads otherwise at the head too, but is never sent, for its name.
 */
export const differing = (
  held: Readonly<Record<string, string>>,
  head: Readonly<Record<string, string>>,
  sent: ReadonlyArray<string>,
): Differs & { readonly barred: ReadonlyArray<string> } => {
  const paths = Object.keys(held)
    .filter((path) => !sent.includes(path))
    .toSorted();
  const barred = (path: string) => taken(path) && CREDENTIAL_NAMES.test(path);
  const changed = paths.filter((path) => Object.hasOwn(head, path) && head[path] !== held[path]);
  return {
    older: changed.filter((path) => taken(path) && !barred(path)),
    absent: paths.filter((path) => taken(path) && !Object.hasOwn(head, path)),
    stale: changed.filter((path) => !taken(path)),
    barred: changed.filter(barred),
  };
};

const HOST = /(?:https?:\/\/)?[\w.-]*(?:aristotle|harmonic)[\w-]*\.[\w.-]+(?:\/[^\s)>\]"'`]*)?/gi;
/** A name that ends as a site's does, unlike a file such as `aristotle.toml`. */
const SITE = /\.(?:ai|app|com|dev|fun|io|net|org)\.?$/i;
const UUID = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi;
/** `text` for a public page: without Aristotle's links, or an id of its projects, tasks and the like. */
export const nameless = (text: string) =>
  text
    .replace(HOST, (found) =>
      /^https?:/i.test(found) || found.includes("/") || SITE.test(found) ? "[removed]" : found,
    )
    .replace(UUID, "[removed]");

/** Why a path can't be sent, whatever its kind: one outside the repo, or named like a credential. */
const nameProblem = (path: string) => {
  const parts = path.split("/");
  if (
    path === "" ||
    path.startsWith("/") ||
    path.includes("\\") ||
    parts.some((part) => part === "" || part === "." || part === "..") ||
    // A name the apps or the CLI could show as something else.
    /[\x00-\x1f\x7f]/.test(path)
  ) {
    return `${JSON.stringify(path)}: not a path inside the repo`;
  }
  if (path.includes("`") || spelled(path) !== path) {
    return `${JSON.stringify(path)}: a name the cards can't show as written`;
  }
  if (CREDENTIAL_NAMES.test(path) || secretsIn(path).length > 0) {
    return `${scrub(path)}: named like a file that holds a credential`;
  }
  return undefined;
};

/** Whether the only thing that keeps `path` from going is its kind, as a document's. */
const otherKind = (path: string) => nameProblem(path) === undefined && !taken(path);

/** `offered` without the files that are only of a kind Aristotle doesn't take, which `left` names. */
export const withoutOthers = (offered: Offered): Offered => {
  const left = [...new Set([...offered.files, ...offered.context].filter(otherKind))];
  if (left.length === 0) return offered;
  const goes = (path: string) => !left.includes(path);
  return {
    ...offered,
    files: offered.files.filter(goes),
    context: offered.context.filter(goes),
    left,
  };
};

/** The files to prove as the builder is told them: those that go, or all where none does. */
export const toldFiles = (files: ReadonlyArray<string>) => {
  const go = files.filter((path) => !otherKind(path));
  return (go.length === 0 ? files : go).map(scrub);
};

/**
 * Why each path can't be sent, by name: one outside the repo, of a kind Aristotle doesn't take, or
 * named like a credential. Also, none of `files` the PR changes, no source at all, or too many.
 * `changed` is null where the ticket names the files, whatever the PR changes. Those `left` out
 * still count towards the most a list may name.
 */
export const pathProblems = (
  files: ReadonlyArray<string>,
  context: ReadonlyArray<string>,
  changed: ReadonlyArray<string> | null,
  older: ReadonlyArray<string> = [],
  left: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const all = [...files, ...context, ...older];
  const named = all.length + left.length;
  const problems = all.flatMap((path) => {
    const problem = nameProblem(path);
    if (problem !== undefined) return [problem];
    return taken(path) ? [] : [`${path}: not C, C++, Rust or Verilog, nor a build file they need`];
  });
  const twice = all.filter((path, index) => all.indexOf(path) !== index);
  return [
    ...problems,
    ...[...new Set(twice)].map((path) => `${path}: named twice`),
    ...(files.length === 0
      ? ["none of the files to prove is code Aristotle takes"]
      : [
          ...(changed === null || files.some((path) => changed.includes(path))
            ? []
            : ["none of the files to prove is one this pull request changes"]),
          ...(all.some((path) => SOURCES.test(path))
            ? []
            : ["no C, C++, Rust or Verilog source among them"]),
        ]),
    ...(named > LIMITS.files ? [`${named} files, more than ${LIMITS.files}`] : []),
  ];
};

/** Why a fetched file can't be sent, by name and kind, never by its text. */
export const contentProblems = (path: string, content: string) =>
  secretsIn(content).map((kind) => `${path}: holds text shaped like ${kind}`);

const TOO_BIG = "the files are too big";
/** What the merge question says for each problem, which it tells by how that one reads. */
const PLAIN: ReadonlyArray<readonly [RegExp, string]> = [
  [/^the prompt: holds text shaped like /, "what it asks looks like it holds a key"],
  [
    /: (named like a file that holds a credential|holds text shaped like [^:]+)$/,
    "a file looks like it holds a key",
  ],
  [/: (not a path inside the repo|no such file at \w+)$/, "a file isn't in the repository"],
  [/: a name the cards can't show as written$/, "a file's name can't be shown as written"],
  [/: named twice$/, "a file is named twice"],
  [/: (not text|not a file GitHub gives whole)$/, "a file can't be read as text"],
  [/: larger than the 1 MB GitHub's contents API gives$/, TOO_BIG],
  [/^\d+ bytes in all, more than \d+$/, TOO_BIG],
  [/^\d+ files, more than \d+$/, "there are too many files"],
  [/^none of the files to prove is code/, "none of the files to prove is code Aristotle takes"],
  [/^no C, C\+\+, Rust or Verilog source among them$/, "there is no source file among them"],
];

/** Why a list was refused, in plain words that name no file, each reason once. */
export const plainly = (problems: ReadonlyArray<string>) =>
  listing([
    ...new Set(
      problems.map(
        (problem) =>
          PLAIN.find(([pattern]) => pattern.test(problem))?.[1] ??
          "some files couldn't go to Aristotle",
      ),
    ),
  ]);

/** What the builder offers to prove, as the run checks and sends it. */
export interface Offered {
  readonly files: ReadonlyArray<string>;
  readonly context: ReadonlyArray<string>;
  readonly properties: ReadonlyArray<string>;
  readonly why: string;
  /** Files it named that stay out, as `withoutOthers` found; absent when none does. */
  readonly left?: ReadonlyArray<string>;
}

/** What a run on Aristotle is for: the `proof` of a PR's head, or the `spec` run before the build. */
export type Purpose = "proof" | "spec";

const CONTINUED = {
  /** The ticket's own project, whose every file goes again. */
  own: "This continues the project's earlier run, with the files changed since. Check every property the project already holds against these files again: update or withdraw each one that no longer holds as stated.",
  /** One the settings name, which holds other tickets' proofs of other files too. */
  named:
    "This continues a project that holds what earlier runs found of the same code. Where one of its properties is about a file sent now, check it again: update or withdraw each one that no longer holds as stated. Leave its other properties as they are.",
};

/** The prompt Aristotle gets: the properties to prove, of which files, at which commit, and why. */
export const proofPrompt = (
  at: {
    readonly repo: string;
    /** Absent before there is one. */
    readonly pr?: number | undefined;
    readonly head: string;
    readonly ticket: string;
  },
  offered: Offered,
  continued: false | "own" | "named" = false,
  differs: Differs = { older: [], absent: [], stale: [] },
) => {
  const { files, context, properties, why, left = [] } = offered;
  return [
    ...(continued === false ? [] : [CONTINUED[continued], ""]),
    at.pr === undefined
      ? `State these properties of ${files.join(", ")} formally, as they are at commit ${at.head} of ${at.repo}, before the change for ${at.ticket} is built, and prove or refute each. Leave the code as it is: where it breaks a property, refute the property with a case that shows it.`
      : `Prove these properties of ${files.join(", ")}, as they are at commit ${at.head} of ${at.repo} (pull request #${at.pr}, for ${at.ticket}).`,
    context.length === 0
      ? ""
      : `These files come with them${at.pr === undefined ? "" : " unchanged"}, for what the code needs: ${context.join(", ")}.`,
    left.length === 0
      ? ""
      : `These were named too but not sent, as they aren't code you take: ${left.join(", ")}. A property may still name one. That is no mistake: go by what the property itself says.`,
    differs.older.length === 0
      ? ""
      : `The project held other versions of these files, which are sent again as they are at that commit: ${differs.older.join(", ")}.`,
    differs.absent.length === 0
      ? ""
      : `The project also holds these, which aren't in the repository at that commit. Unless you wrote them yourself, leave them out of what you check: ${differs.absent.join(", ")}.`,
    "",
    ...properties.map((property, index) => `${index + 1}. ${property}`),
    "",
    ...(why === "" ? [] : [`Why: ${why}`, ""]),
    "State the assumptions each result depends on. Where a property's wording is unclear, ask rather than guess.",
  ]
    .filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
    .join("\n");
};

const ofOutcome = (result: Result, outcome: Property["outcome"]) =>
  result.properties.filter((property) => property.outcome === outcome);

/**
 * How properties stand, as every line with counts says it: what is refuted first, since a row cuts
 * a long line, and no zeros. `before` are those an earlier proof refuted and `unchecked` its others,
 * which this proof hasn't checked again.
 */
export const counted = (stand: {
  readonly refuted: number;
  readonly unresolved: number;
  readonly proved: number;
  readonly open?: number;
  readonly before?: number;
  readonly unchecked?: number;
  /** Questions Aristotle asked and got no answer to. */
  readonly left?: number;
}) => {
  const { refuted, unresolved, proved, open = 0, before = 0, unchecked = 0, left = 0 } = stand;
  return [
    [refuted, "refuted"],
    [before, "refuted earlier"],
    [unresolved, "unresolved"],
    [proved, "proved"],
    [open, "still open"],
    [unchecked, "not checked again"],
    [left, left === 1 ? "question unanswered" : "questions unanswered"],
  ]
    .flatMap(([number, how]) => (number === 0 ? [] : [`${number} ${how}`]))
    .join(", ");
};

/** `counted` for how a run ended, with the `left` questions where they're to be said. */
const countedResult = (result: View, left = 0) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const unresolved = result.properties.length - proved - refuted;
  const earlier = result.earlier ?? [];
  const before = earlier.filter((property) => property.outcome === "refuted").length;
  const unchecked = earlier.length - before;
  const said = counted({ refuted, unresolved, proved, before, unchecked, left });
  return result.properties.length + earlier.length > 0
    ? said
    : ["no property has a result", said].filter((part) => part !== "").join(", ");
};

/**
 * The properties Aristotle refuted, as points for the builder, like a reviewer's: as many as the
 * comment lists. `carried` are those first refuted at a head the PR moved past, which this proof
 * may not have checked again. The builder may quote them on the pull request, so they are `nameless`.
 */
export const refutedPoints = (result: Result, carried: ReadonlySet<string> = new Set()) => {
  const refuted = ofOutcome(result, "refuted");
  const more = refuted.length - LISTED.properties;
  return [
    ...refuted.slice(0, LISTED.properties).map((property) => ({
      summary: `${nameless(`The property ${property.name} doesn't hold${property.why === "" ? "" : `: ${property.why}`}`)}${carried.has(property.id) ? ". Aristotle first refuted it at an earlier head the pull request moved past, so this may come from that head" : ""}`,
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
  /** Set where the project's files may not all be the head's, and why. */
  readonly uncounted?: string;
  /** How much code its project holds that the head doesn't have. */
  readonly absent?: number;
}

/** What a proof's record keeps of its result: its own properties, and why they don't count if so. */
export const found = ({ earlier: _, absent: __, ...result }: View) => result;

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

/** "a, b and c". */
export const listing = (parts: ReadonlyArray<string>) =>
  parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** "3 proved, 1 refuted and 1 unresolved", leaving out what's none. */
const tally = (properties: ReadonlyArray<Property>) => {
  const proved = properties.filter((property) => property.outcome === "proved").length;
  const refuted = properties.filter((property) => property.outcome === "refuted").length;
  return listing([
    ...(proved > 0 ? [`${proved} proved`] : []),
    ...(refuted > 0 ? [`${refuted} refuted`] : []),
    ...(properties.length - proved - refuted > 0
      ? [`${properties.length - proved - refuted} unresolved`]
      : []),
  ]);
};

/** How far a run got, as the owner's cards say it, less the `earlier` properties. */
const farAs = (when: string, proved: number, refuted: number, open: number, earlier: number) =>
  `${when}: ${proved} proved, ${refuted} refuted and ${open} still open.${
    earlier === 0
      ? ""
      : ` Not counted: ${count(earlier, "other property", "other properties")} the project held before, which ${earlier === 1 ? "reads" : "read"} as ${earlier === 1 ? "it" : "they"} did.`
  }`;

/** How far a paused run got, as the owner's card about it says. */
export const farLine = (result: View) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const open = result.properties.length - proved - refuted;
  return farAs("So far", proved, refuted, open, result.earlier?.length ?? 0);
};

/** How a run that didn't complete ended, in the words of its status. */
const endedAs = (status: string) =>
  status === "PAUSED"
    ? "stopped before its end, paused"
    : `ended ${status.toLowerCase().replaceAll("_", " ")}`;

/** What a proof asked and got no answer to, by number, after how it ended. */
const unanswered = (result: View) => {
  const left = result.left?.length ?? 0;
  return left === 0 ? "" : ` It asked ${count(left, "question", "questions")} nobody answered.`;
};

/** How a run ended, in a line: what the PR's comment opens with. */
export const resultLine = (result: View) => {
  const proved = ofOutcome(result, "proved").length;
  const refuted = ofOutcome(result, "refuted").length;
  const open = result.properties.length - proved - refuted;
  const earlier = result.earlier ?? [];
  const before =
    earlier.length === 0 ? "" : ` ${tally(earlier)} maybe on an earlier version of the code.`;
  const ended = result.status === "COMPLETE" ? "" : ` The run ${endedAs(result.status)}.`;
  return `Aristotle proved ${proved}, refuted ${refuted} and left ${open} unresolved of ${count(result.properties.length, "property", "properties")}.${before}${ended}${unanswered(result)}`;
};

/** Each list on the PR's comment keeps to this many properties, and each why to this long. */
const LISTED = { properties: REFUTED_LISTED, why: 300 };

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

/** GitHub takes a comment of at most 65,536 characters, its marker included. */
const COMMENT_MAX = 60_000;
const capped = (text: string) => {
  const body = nameless(text);
  return body.length <= COMMENT_MAX
    ? body
    : `${body.slice(0, COMMENT_MAX - 80)}\n\n(Cut here: GitHub takes no longer comment.)`;
};

/**
 * The result in the merge question's title, which is cut at 200 characters: how the run ended
 * first, then the counts, and what may be on an earlier version, with no list of names.
 */
export const mergeLine = (result: View) => {
  const ended = result.status === "COMPLETE" ? "" : `run ${endedAs(result.status)}; `;
  return result.uncounted === undefined
    ? `Aristotle: ${ended}${countedResult(result)}.${unanswered(result)}`
    : `No proof of this version, as its Aristotle project may hold other versions of some files. Aristotle found there: ${ended}${countedResult(result)}.${unanswered(result)}`;
};

/** The PR's comment on a run's result: what was proved, refuted and left open, and on what terms. */
export const resultComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string> },
  result: View,
) =>
  capped(
    [
      result.uncounted === undefined
        ? `Aristotle checked ${at.files.join(", ")} at ${at.head}. ${resultLine(result)}`
        : `This is no proof of ${at.head}. Aristotle was sent ${at.files.join(", ")} at that commit, but the other files in its project may not all be at that commit: ${result.uncounted}. ${resultLine(result)}`,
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
      ...((result.absent ?? 0) === 0
        ? []
        : [
            `The project also holds ${count(result.absent ?? 0, "source file", "source files")} this commit doesn't have, which Aristotle was told to leave out.`,
            "",
          ]),
      "Nothing beyond these properties was verified. A proof isn't a merge requirement.",
      ...(result.summary === ""
        ? []
        : [
            "",
            "Aristotle's summary, with its assumptions and limits:",
            "",
            quoted(result.summary),
          ]),
    ].join("\n"),
  );

/**
 * What a proof not of its head ran on: its project's `older` files, whatever reached a `new`
 * project, or `unread` when Aristotle never said what the project holds.
 */
export type RanOn = "older" | "new" | "unread";

/** What the merge question says of such a proof. */
export const olderLine = (on: RanOn) =>
  on === "unread"
    ? "No proof: Aristotle didn't say whether it has this head's files, and the run may have used credits."
    : on === "new"
      ? "No proof of this head: Aristotle's new project doesn't show its files, and the run may have used credits."
      : "No proof of this head: Aristotle ran on its project's older files, which may have used credits.";

/** ...and its step. */
export const olderOutcome = (on: RanOn) =>
  on === "unread"
    ? "Aristotle didn't say whether it has this head's files, and it may have used credits"
    : on === "new"
      ? "Aristotle's new project doesn't show this head's files, and it may have used credits"
      : "Aristotle ran on its project's older files, which may have used credits";

interface Turn {
  readonly run: string;
  readonly ticket: string;
  /** Another run sent its own into the project since this one's turn began. */
  readonly overtaken?: boolean | undefined;
}

/**
 * Who came for a turn in an Aristotle project, once `self` has it: first in the list. A run paused
 * in its turn stays in it, as it takes the turn back when it goes on.
 */
export const turnTaken = (there: ReadonlyArray<Turn>, self: Turn): ReadonlyArray<Turn> => [
  self,
  ...there.filter(({ run }) => run !== self.run),
];

/** ...and once the run `sender` sends into it: what another left there is no longer all there is. */
export const turnSent = (there: ReadonlyArray<Turn>, sender: string): ReadonlyArray<Turn> =>
  there.map(({ run, ticket }) =>
    run === sender ? { run, ticket } : { run, ticket, overtaken: true },
  );

/** ...and once that send was surely refused: each of `there` as it was marked before, in `were`. */
export const turnUnsent = (
  there: ReadonlyArray<Turn>,
  were: ReadonlyArray<Turn>,
): ReadonlyArray<Turn> =>
  there.map(
    ({ run, ticket }) =>
      were.find((turn) => turn.run === run && turn.overtaken === true) ?? { run, ticket },
  );

/** Whether a run on Aristotle no longer followed still worked when it last looked. */
export const standsLine = (stands: Stands) =>
  stands === "working"
    ? "That run was still working at the last look."
    : stands === "ended"
      ? "That run had ended by the last look."
      : stands === "paused"
        ? "That run was paused on Aristotle at the last look."
        : "Aristotle didn't say whether that run is still working.";

/** What the check of a head's files on Aristotle came to. */
export const confirmedOutcome = (missing: typeof ProofMissing.Type) =>
  missing === null
    ? "Aristotle has them"
    : typeof missing === "string"
      ? { text: "Aristotle doesn't show them", points: [missing] }
      : {
          text: missing.unread
            ? "Aristotle didn't say whether it has them"
            : "Aristotle doesn't show them",
          points: [missing.why, standsLine(missing.stands)],
        };

/** The PR's comment on a run Aristotle may have started without the head's files. */
export const olderComment = (
  at: { readonly head: string; readonly files: ReadonlyArray<string>; readonly ticket: string },
  why: string,
  on: RanOn = "older",
) =>
  capped(
    [
      `${at.ticket}'s proof ${on === "unread" ? "can't be confirmed to have reached" : "didn't reach"} ${at.files.join(", ")} at ${at.head}: ${why}.`,
      "",
      `Aristotle may have run on ${on === "older" ? "its project's older files" : on === "new" ? "what reached its new project" : "other files"} instead, which uses credits, but nothing it finds there is a proof of this head, and the merge question doesn't count it as one. The loop leaves that run as it is, and sends nothing more without a new yes.`,
    ].join("\n"),
  );

// How the proof steps read in the apps, as `words.ts` has the rest.

export const offerTitle = (who: string) => `${who} is looking for something to prove`;
export const offerTask = (pr: number, head: string) =>
  `Say whether part of pull request #${pr} at ${head.slice(0, 7)} is worth proving`;
/** What the builder offered, scrubbed: its own words, before the check of what would be sent. */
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
          text: `${who} offered ${count(offer.properties.length, "property", "properties")} of ${scrub(offer.files.join(", "))} to prove`,
          points: inFull(offer.properties.map(scrub), POINTS),
        }
      : `${who} found nothing worth proving: ${scrub(offer.why)}`;

// The points the server keeps under a line, and the characters of each.
const POINTS = 12;
const POINT = 2_000;
/** The most of a question or a file list a row's one line holds. */
const LINE = 110;

/** The first `max` characters of `text`, or one less than cut an emoji in two. */
export const startOf = (text: string, max: number) =>
  text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

const clipped = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${startOf(line, max - 1).trimEnd()}…`;
};

/** The first few of `files`, and how many more: "src/a.c, src/b.c and 3 more files". */
const filesLine = (files: ReadonlyArray<string>) => {
  let shown = files.length;
  while (shown > 1 && files.slice(0, shown).join(", ").length > LINE) shown--;
  const more = files.length - shown;
  const named = files.slice(0, shown);
  return listing(more === 0 ? named : [...named, count(more, "more file", "more files")]);
};

/** What each kind of run is called in the apps. */
const NOUN: Readonly<Record<Purpose, string>> = { proof: "proof", spec: "check" };

/**
 * What the proof's steps are together, as its one row reads until its result, and once a step
 * failed and the proof isn't followed any more. "Stopped" goes first where the files are long.
 */
export const provingSection = (files: ReadonlyArray<string>, purpose: Purpose = "proof") => {
  const what = `Aristotle's ${NOUN[purpose]} of ${filesLine(files)}`;
  const stopped = `${what} stopped`;
  return {
    text: clipped(
      `Aristotle is ${purpose === "spec" ? "checking" : "proving"} ${filesLine(files)}`,
      120,
    ),
    stopped: stopped.length <= 120 ? stopped : clipped(`Stopped: ${what}`, 120),
  };
};

/** What Aristotle is asked to prove: the files, and each property, which opens with a tap. */
export const proveTask = (offered: Offered, purpose: Purpose = "proof") => {
  const { files, context, properties } = offered;
  const lists = (most: number) => [
    // One short path is on the row already.
    ...(files.join().length > LINE || files.length > 1
      ? inPoints(`${files.length > 1 ? "The files" : "The file"}: ${files.join(", ")}`, most)
      : []),
    ...(context.length > 0
      ? inPoints(
          `Sent with them${purpose === "spec" ? "" : ", unchanged"}: ${context.join(", ")}`,
          most,
        )
      : []),
  ];
  const text = `${purpose === "spec" ? "Check" : "Prove"} ${count(properties.length, "property", "properties")} of ${filesLine(files)}`;
  // The lists take what room they need, unless a property would be cut for them.
  for (let most = POINTS - 1; most > 1; most--) {
    const about = lists(most);
    const whole = wholeIn(properties, POINTS - about.length);
    if (whole !== undefined) return { text, points: [...whole, ...about] };
  }
  const about = lists(2);
  return { text, points: [...inFull(properties, POINTS - about.length), ...about] };
};

/** That credits ran out, as a clause: whose, and nothing of what Aristotle called them. */
export const shortOf = (short: Short) =>
  short === "member"
    ? "the loop's Aristotle login used up its monthly credit budget"
    : "Aristotle had no credits left";

/**
 * One try to start a proof, or to find it started: `settled` when nothing looks for it after this,
 * and `again` for a second send, as the first may have started it.
 */
export interface Try {
  readonly settled: boolean;
  readonly again: boolean;
}

/**
 * Whether and how a proof started. A `refused` one surely sent nothing. One that is `absent` may
 * still show until the try is `settled`.
 */
export const startedOutcome =
  (files: ReadonlyArray<string>, purpose: Purpose, { settled, again }: Try) =>
  (
    started:
      | {
          readonly state: "started";
          readonly files: { readonly kind: string; readonly why?: string };
        }
      | { readonly state: "changed" }
      | { readonly state: "refused"; readonly why: string; readonly short?: Short | undefined }
      | {
          readonly state: "absent";
          readonly said?: string | undefined;
          readonly short?: Short | undefined;
        }
      | { readonly state: "unknown"; readonly said?: string | undefined },
  ) => {
    const never = started.state === "absent" && settled;
    const first = again ? ["The first send may still have started it, and used credits."] : [];
    const short =
      "short" in started && started.short !== undefined ? `: ${shortOf(started.short)}` : "";
    return started.state === "changed"
      ? "Nothing sent: the Aristotle project changed since it was looked at, so it's looked at again"
      : started.state === "started"
        ? started.files.kind === "older"
          ? {
              text: "Aristotle started it without this head's files, and it may have used credits",
              points: [started.files.why ?? ""],
            }
          : `Aristotle started the ${NOUN[purpose]} of ${filesLine(files)}`
        : started.state === "refused"
          ? {
              text: `${again ? "The second send" : "Aristotle"} didn't start it${short}`,
              points: [started.why, "Nothing was sent this time, so it used no credits.", ...first],
            }
          : {
              text: never
                ? again
                  ? `Aristotle has no project of the second send, which didn't start it${short}`
                  : `Aristotle has no such project, so it didn't start${short}`
                : started.state === "absent"
                  ? "Aristotle doesn't show it yet, so it's looked for again"
                  : "Aristotle doesn't show whether it started",
              points: [
                ...(started.said === undefined ? [] : [`The send failed with: ${started.said}`]),
                ...(never
                  ? [`Nothing ran${again ? " this time" : ""}, so it used no credits.`, ...first]
                  : ["If it did start, it may have used credits."]),
              ],
            };
  };

type Marks = ReadonlyArray<{ readonly id: string; readonly mark: string }>;

/** Those of `listed` that are new since `than`, or read otherwise. */
const changedFrom = (listed: ReadonlyArray<Standing>, than: Marks) => {
  const marks = new Map(than.map((property) => [property.id, property.mark]));
  return listed.filter(
    (property) => property.id === "" || marks.get(property.id) !== property.mark,
  );
};

/** What tells a property apart from look to look. */
const idOf = ({ id, name }: { readonly id: string; readonly name: string }) => id || name;

/** A property as it is known by from look to look. */
interface Known {
  readonly id: string;
  readonly name: string;
}

/**
 * Those of `known` that `listed` doesn't have as refuted any more, and how each reads now. One whose
 * status this doesn't know may be refuted still.
 */
const takenBack = (known: ReadonlyArray<Known>, listed: ReadonlyArray<Standing>) => {
  const now = new Map(listed.map((property) => [idOf(property), property.outcome]));
  return known.flatMap(({ id, name }) => {
    const outcome = now.get(id) ?? null;
    return outcome === "refuted" || outcome === "unknown" ? [] : [{ id, name, now: outcome }];
  });
};

/** The most refuted properties one message has: it is kept in the store until it is read. */
const TOLD = 50;

/**
 * What a look at a run under way found that its dispatcher wasn't `told`: what it refuted since the
 * project `stood` as it did before the run, `more` of them than it gives, and what it takes back;
 * undefined for neither.
 */
export const refutedNews = (
  told: ReadonlyArray<Known>,
  listed: ReadonlyArray<Standing>,
  stood: Marks,
) => {
  const known = new Set(told.map(({ id }) => id));
  const found = changedFrom(listed, stood).flatMap((property) =>
    property.refutation === undefined || known.has(idOf(property))
      ? []
      : [{ id: idOf(property), name: property.name, ...property.refutation }],
  );
  const back = takenBack(told, listed);
  if (found.length + back.length === 0) return undefined;
  const gone = new Set(back.map(({ id }) => id));
  return {
    found: found.slice(0, TOLD),
    more: Math.max(0, found.length - TOLD),
    back,
    told: [
      ...told.filter(({ id }) => !gone.has(id)),
      ...found.map(({ id, name }) => ({ id, name })),
    ],
  };
};

/** How many refuted properties a look keeps whole: as many as fit beside the counts and the claim. */
const WHOLE = POINTS - 2;

/**
 * How far a proof is, from how its project's properties stand, as `since` splits a result. `before`
 * may leave out some that count as this proof's; `stood` has them all, so none it didn't change
 * gives the time of a change. `last` is how far it was at the look before.
 */
export const progressOf = (
  listed: ReadonlyArray<Standing>,
  before: Marks,
  at: string,
  stood = before,
  last?: ProofProgress,
  cost?: Cost | null,
): ProofProgress => {
  const own = changedFrom(listed, before);
  const changed = changedFrom(listed, stood);
  const standing = (of: ReadonlyArray<Standing>, outcome: Property["outcome"]) =>
    of.filter((property) => property.outcome === outcome).length;
  const stand = (outcome: Property["outcome"]) => standing(own, outcome);
  const [proved, refuted, unresolved] = [stand("proved"), stand("refuted"), stand("unresolved")];
  const seen = (last?.refutations ?? []).filter(({ carried }) => carried === undefined);
  const places = new Map(seen.map(({ id }, index) => [id, index]));
  const order = (property: Standing) =>
    changed.includes(property) ? (places.get(idOf(property)) ?? -1) : seen.length;
  const timeOf = (updated: string | null) => (updated === null ? 0 : Date.parse(updated));
  const refutations = own
    .filter(({ outcome }) => outcome === "refuted")
    // Those of one look by when Aristotle last changed them, which only sorts them.
    .toSorted(
      (one, other) => order(one) - order(other) || timeOf(other.updated) - timeOf(one.updated),
    )
    .map((property, index) => ({
      id: idOf(property),
      name: property.name,
      ...(changed.includes(property) ? {} : { carried: true as const }),
      ...(index < WHOLE && property.refutation !== undefined ? { says: property.refutation } : {}),
    }));
  return {
    proved,
    refuted,
    unresolved,
    open: own.length - proved - refuted - unresolved,
    earlier: listed.length - own.length,
    earlierRefuted: standing(listed, "refuted") - refuted,
    changed: changed.reduce<string | null>(
      (last, { updated }) =>
        updated !== null && (last === null || updated > last) ? updated : last,
      null,
    ),
    at,
    refutations,
    back: takenBack([...(last?.refutations ?? []), ...(last?.back ?? [])], listed),
    others: own
      .filter(({ outcome }) => outcome !== "refuted")
      .map(({ name, outcome }) => ({ name, outcome })),
    ...(cost === undefined ? {} : { cost }),
  };
};

/**
 * How far a proof is after `look`, from how far it `had` come. Numbers the look couldn't read stay as
 * they last were, with their time, beside the cost it read, or their own where it read none. With
 * numbers of its own it says too where it couldn't read the cost, as an older one would seem to be
 * of that time.
 */
export const later = (had: ProofFar, look: ProofFar): ProofFar => {
  const progress = look.progress ?? had.progress;
  if (look.cost === undefined) return { progress, cost: had.cost };
  return {
    cost: look.cost ?? had.cost ?? null,
    progress: progress && { ...progress, cost: look.cost ?? progress.cost ?? null },
  };
};

/** How many small credits Aristotle's site shows as one. */
const SMALL = 10_000;
const creditsOf = ({ credits }: Cost) => {
  const whole = Math.round(credits / SMALL);
  return credits < SMALL
    ? "less than 1 credit"
    : `${whole.toLocaleString("en-US")} ${whole === 1 ? "credit" : "credits"}`;
};

/** What a run has cost so far, in a sentence; null is a cost that couldn't be read. */
export const costLine = (cost: Cost | null) =>
  cost === null
    ? "What Aristotle's run has cost so far couldn't be read."
    : cost.of === "run"
      ? `Aristotle's run has cost ${creditsOf(cost)} so far.`
      : `The runs in its Aristotle project have cost ${creditsOf(cost)} so far, and this one's share can't be told.`;

/** An ISO time as a person reads it, with its day when that isn't `beside`'s. */
const clock = (iso: string, beside: string) => {
  const time = `${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === beside.slice(0, 10) ? time : `${iso.slice(0, 10)}, ${time}`;
};

/** "2 hours 5 minutes": the two largest parts of a time. */
const lasting = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  const parts = [
    [Math.floor(minutes / 1440), "day", "days"],
    [Math.floor(minutes / 60) % 24, "hour", "hours"],
    [minutes % 60, "minute", "minutes"],
  ] as const;
  const first = parts.findIndex(([number]) => number > 0);
  return first === -1
    ? "less than a minute"
    : parts
        .slice(first, first + 2)
        .flatMap(([number, one, many]) => (number === 0 ? [] : [count(number, one, many)]))
        .join(" ");
};

/**
 * An ISO time with its day, as "on Jan 1 at 7:40 AM" in the project's `zone`. Without one it is the
 * server's own, which is then named, as is UTC: the owner's clock may show another time.
 */
const dayTime = (iso: string, zone: string | undefined) => {
  const say = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options })
      .format(Date.parse(iso))
      .replaceAll("\u202f", " ");
  const named = zone === undefined || /^(Etc\/)?UTC$/i.test(zone);
  return `on ${say({ month: "short", day: "numeric" })} at ${say({
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    ...(named ? { timeZoneName: "short" } : {}),
  })}`;
};

/** Aristotle's words in quotes that nothing in them closes. */
const inQuotes = (text: string) =>
  `“${text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[“”„‟]/g, '"')}”`;

/** How a property stands, in a word or two; null for one that is no longer listed. */
export const standingWord = (outcome: Property["outcome"] | null) =>
  outcome === null
    ? "no longer listed"
    : outcome === "proved" || outcome === "refuted" || outcome === "unresolved"
      ? outcome
      : "still open";

/** Quoted words as the end of a sentence, which their own full stop may be already. */
const ended = (quotes: string) => (/[.!?…]”$/.test(quotes) ? quotes : `${quotes}.`);

/** What is wrong comes first, as the apps show a point's first lines. */
const refutedPoint = (
  name: string,
  { states, why, at, paths, morePaths }: Refutation,
  carried: boolean,
) =>
  [
    `${carried ? "Refuted by an earlier run" : "Refuted so far"}: ${ended(inQuotes(states === "" ? name : states))}`,
    why === "" ? "No counterexample given." : `Counterexample: ${ended(inQuotes(why))}`,
    ...(paths.length === 0
      ? []
      : [
          `Files that show it: ${paths.map(inQuotes).join(", ")}${morePaths === 0 ? "" : ` and ${morePaths} more`}.`,
        ]),
    ...(states === "" ? [] : [`Its name: ${ended(inQuotes(name))}`]),
    ...(at === null ? [] : [`In the file: ${ended(inQuotes(at))}`]),
  ].join(" ");

/** What tells one an earlier run refuted from this run's own, after its name. */
const byWhom = (carried: true | undefined) => (carried ? " (by an earlier run)" : "");

/**
 * What a run under way refuted, in at most `room` points: each whole while it fits, the newest first,
 * and the rest by name; then what it took back, and what such a claim is worth.
 */
const refutedSoFar = (progress: ProofProgress, room: number): ReadonlyArray<string> => {
  const { refutations = [], back = [] } = progress;
  const claim =
    refutations.length === 0
      ? []
      : [
          "This is what Aristotle says. It checks that only when the run ends: until then it can be looked into, but passes, fails and stops nothing.",
        ];
  const after = claim.length + (back.length === 0 ? 0 : 1);
  const points: Array<string> = [];
  let shown = 0;
  for (const { name, says, carried } of refutations) {
    if (says === undefined) break;
    const next = inPoints(refutedPoint(name, says, carried === true), 2);
    const rest = shown + 1 < refutations.length ? 1 : 0;
    if (points.length + next.length + rest > room - after) break;
    points.push(...next);
    shown++;
  }
  const rest = refutations
    .slice(shown)
    .map(({ name, carried }) => `${inQuotes(name)}${byWhom(carried)}`);
  const lead = shown === 0 ? "Refuted so far" : "Also refuted";
  points.push(...named(lead, rest, room - after - points.length));
  const taken = named(
    "Aristotle took back that it refuted",
    back.map(({ name, now }) => `${inQuotes(name)} (now ${standingWord(now)})`),
    room - claim.length - points.length,
  );
  return [...points, ...taken, ...claim];
};

/**
 * How far a run under way was when the loop last looked, as the card that asks whether to wait on
 * says it. `alone` is what a look gave of the cost without the numbers: null where it couldn't be
 * read, and undefined where no look asked for it, of which nothing is said.
 */
export const farNow = (
  progress: ProofProgress | undefined,
  zone: string | undefined,
  alone?: Cost | null,
) => {
  if (progress === undefined)
    return alone === null
      ? "How far it is and what it has cost so far couldn't be read."
      : `How far it is couldn't be read.${alone === undefined ? "" : ` ${costLine(alone)}`}`;
  const { proved, refuted, unresolved, open, earlier, changed, at, cost } = progress;
  const costs = cost === undefined ? "" : ` ${costLine(cost)}`;
  // With its day: the card stays as it was asked, and can be read days later.
  const when = `O${dayTime(at, zone).slice(1)}`;
  return proved + refuted + unresolved + open === 0
    ? `${when}, Aristotle listed no property of this run yet.${costs}`
    : `${farAs(when, proved, refuted, unresolved + open, earlier)}${changed === null ? "" : ` The numbers last changed ${dayTime(changed, zone)}.`}${costs}`;
};

/**
 * What a run under way refuted, as that card names it: the newest first, by what it states, and as
 * it is written, since a card's text is markdown.
 */
export const refutedNow = (progress: ProofProgress | undefined) => {
  const { refutations = [] } = progress ?? {};
  if (refutations.length === 0) return undefined;
  const shown = refutations
    .slice(0, 3)
    .map(
      ({ name, says, carried }) =>
        `- ${inQuotes(clipped(says?.states || name, 200))}${byWhom(carried)}`,
    );
  const more = refutations.length - shown.length;
  return [
    "Refuted so far, as Aristotle says:",
    written(shown.join("\n")),
    `${more === 0 ? "" : `And ${more} more. `}Aristotle checks that only when the run ends.`,
  ].join("\n");
};

/** The most of a step's title the server keeps. */
const ROW = 120;
/** The wait's row while it runs: how far the proof was when the run last looked. */
export const waitingTitle = (progress: ProofProgress | undefined, alone?: Cost | null) => {
  const before = progress?.earlierRefuted ?? 0;
  const said =
    progress === undefined
      ? ""
      : counted({ ...progress, before, unchecked: progress.earlier - before });
  const cost = progress === undefined ? alone : progress.cost;
  const costs =
    cost === undefined || cost === null
      ? ""
      : `, ${creditsOf(cost)} ${cost.of === "run" ? "so far" : "spent in its project"}`;
  // The cost stays where a row is full, and the last counts give way: the sheet has them all.
  const counts = said.split(", ");
  while (counts.length > 1 && `Aristotle: ${counts.join(", ")}${costs}`.length > ROW) counts.pop();
  return `${said === "" ? "Waiting for Aristotle" : `Aristotle: ${counts.join(", ")}`}${costs}`;
};

/**
 * What the wait's sheet says while it runs: the last numbers Aristotle gave, with their time,
 * which stay as they are while it doesn't answer. `began` is when the proof started, if kept.
 */
export const waitingTask = (
  files: ReadonlyArray<string>,
  progress: ProofProgress | undefined,
  began: string | undefined,
  purpose: Purpose = "proof",
  alone?: Cost | null,
) => {
  const text = `Wait for Aristotle's ${NOUN[purpose]} of ${filesLine(files)}`;
  if (progress === undefined) {
    const costs = alone === undefined ? [] : [costLine(alone)];
    return { text, points: ["No numbers from Aristotle yet.", ...costs] };
  }
  const { proved, refuted, unresolved, open, earlier, earlierRefuted = 0 } = progress;
  const { changed, at, cost, others = [] } = progress;
  const total = proved + refuted + unresolved + open;
  const ran = began === undefined ? NaN : Date.parse(at) - Date.parse(began);
  const spent = [
    ...(ran >= 0 ? [`By then the run had taken ${lasting(ran)}.`] : []),
    ...(cost === undefined ? [] : [costLine(cost)]),
  ].join(" ");
  const numbers =
    total === 0
      ? `At ${clock(at, at)}, Aristotle listed no property of this run yet.`
      : `At ${clock(at, at)}, of ${count(total, "property", "properties")}: ${counted({ refuted, unresolved, proved, open })}.`;
  const facts = [
    ...(spent === "" ? [] : [spent]),
    ...(changed === null ? [] : [`The numbers last changed at ${clock(changed, at)}.`]),
    ...(earlier === 0
      ? []
      : [
          `Not counted: ${count(earlier, "other property", "other properties")} of the project, as an earlier run left ${earlier === 1 ? "it" : "them"}${earlierRefuted === 0 ? "" : `, ${earlierRefuted} refuted`}.`,
        ]),
  ];
  const room = POINTS - 1 - facts.length;
  const found = refutedSoFar(progress, others.length === 0 ? room : room - 1);
  const rest = named(
    "Its other properties",
    others.map(({ name, outcome }) => `${inQuotes(name)} (${standingWord(outcome)})`),
    room - found.length,
  );
  return { text, points: [numbers, ...found, ...facts, ...rest] };
};

export const watchOutcome = (watched: { readonly state: string }) =>
  watched.state === "asked"
    ? "Aristotle asked something"
    : watched.state === "ended"
      ? "Aristotle's run ended"
      : watched.state === "paused"
        ? "Aristotle paused the run"
        : watched.state === "overtaken"
          ? "Another ticket's run went into its Aristotle project while this one was paused, so what this one found can't be told apart"
          : "Aristotle is still working";

/**
 * `text` as at most `most` points, since the server cuts one that is longer: each but the first
 * starts with "…", and the last ends with it if even they don't hold it all.
 */
const inPoints = (text: string, most: number): ReadonlyArray<string> => {
  const points: Array<string> = [];
  let rest = text.replace(/\s+/g, " ").trim();
  while (rest !== "") {
    const lead = points.length === 0 ? "" : "…";
    if (lead.length + rest.length <= POINT) return [...points, `${lead}${rest}`];
    if (points.length === most - 1) return [...points, `${lead}${clipped(rest, POINT - 1)}`];
    // At the last space, unless that leaves much of the point empty.
    const space = rest.lastIndexOf(" ", POINT - 1);
    const point = startOf(rest, space > POINT - 200 ? space : POINT - 1);
    points.push(`${lead}${point}`);
    rest = rest.slice(point.length).trimStart();
  }
  return points;
};

/**
 * Each property whole in at most `room` points: one each, and where they don't fit, the last ones
 * share points. Undefined when `room` points don't hold them.
 */
const wholeIn = (
  properties: ReadonlyArray<string>,
  room: number,
): ReadonlyArray<string> | undefined => {
  for (let own = Math.min(properties.length, room); own >= 0; own--) {
    const rest = properties.slice(own).join("; ");
    const shared = own === 0 || rest === "" ? rest : `Also: ${rest}`;
    const points = [...properties.slice(0, own), shared].flatMap((text) =>
      inPoints(text, room + 1),
    );
    if (points.length <= room) return points;
  }
  return undefined;
};

/** `wholeIn`, or as much of them as `room` points hold, the last of which then ends with "…". */
const inFull = (properties: ReadonlyArray<string>, room: number) =>
  wholeIn(properties, room) ?? inPoints(properties.join("; "), room);

/** A question and its answer as one entry. Who answered comes first, as a row cuts a long line. */
const asking = (question: string, who: string, points: ReadonlyArray<string>) => ({
  text: `${who} answered Aristotle: “${clipped(question, LINE)}”`,
  points: [
    ...inPoints(`Aristotle asked: ${question}`, 3),
    // The answer, then its reason if it has one.
    ...points.flatMap((point, index) => inPoints(scrub(point), index === 0 ? 6 : 3)),
  ],
});

export const answerTitle = (who: string) => `${who} is answering Aristotle`;

/** Whether the builder's reply answers it: an empty answer is none, and the owner is asked. */
export const answers = (reply: ProofReply) =>
  reply.decision === "answer" && sendable(reply.answer).trim() !== "";

/** What the builder made of `question`: its answer, or that the owner is asked instead. */
export const answerOutcome = (who: string, question: string) => (reply: ProofReply) =>
  answers(reply)
    ? asking(question, who, [
        `${/builder/i.test(who) ? who : `${who}, the builder,`} answered: ${reply.answer}`,
        ...(reply.why.trim() === "" ? [] : [`Why: ${reply.why}`]),
      ])
    : `${who} left it to you`;

/** What the owner made of `question`: the text they chose or typed, or none. */
export const ownerOutcome = (question: string, answer: string | undefined) =>
  answer === undefined || sendable(answer).trim() === ""
    ? asking(question, "No one", [
        "No one answered here. Aristotle may go on without an answer, and leave what depends on it unresolved.",
      ])
    : asking(question, "You", [`You, the owner, answered: ${answer}`]);

/** Why what Aristotle refuted at `head` didn't go back to the builder, if the PR changed since. */
export const refutedLater = (
  pull: { readonly state: "open" | "closed" | "merged"; readonly head: string },
  head: string,
) =>
  pull.state !== "open"
    ? `The pull request was ${pull.state} meanwhile, so what Aristotle refuted didn't go back to the builder`
    : pull.head !== head
      ? "The pull request moved on, so what Aristotle refuted didn't go back to the builder"
      : undefined;

/** What the check of the offer found, whose paths and kinds are named as the builder gave them. */
export const checkedOutcome = (read: typeof ProofChecked.Type) => {
  const { left = [] } = read;
  const names = left.join(", ");
  const kind = `which ${left.length === 1 ? "isn't" : "aren't"} code Aristotle takes`;
  if (read.state === "refused") {
    return {
      text: "Some files can't go to Aristotle",
      points: [
        ...read.problems.map(scrub),
        ...(left.length === 0 ? [] : inPoints(`Left out: ${names}, ${kind}`, 2)),
      ],
    };
  }
  if (left.length === 0) return "Nothing among them that can't go";
  return {
    text: `Left out ${filesLine(left)}, ${kind}`,
    // One short path is on the row already.
    points: names.length > LINE || left.length > 1 ? inPoints(names, 2) : [],
  };
};

/** How sending an answer went; `answered` needs no line of its own. */
export const replyOutcome = (question: string) => (sent: string) => {
  const about = `“${clipped(question, LINE)}”`;
  switch (sent) {
    case "answered":
      return "Sent the answer";
    case "closed":
      return `Aristotle had stopped waiting for the answer to ${about}`;
    case "unsure":
      return `Aristotle may not have got the answer to ${about}`;
    case "unsent":
      return `Aristotle couldn't be sent the answer to ${about}`;
    case "ended":
      return `Not sent, as the run had ended: the answer to ${about}`;
    case "paused":
      return `Not sent, as the run is paused: the answer to ${about}`;
    default:
      return `Not sent, as it held text shaped like a secret: the answer to ${about}`;
  }
};

/**
 * How a run that didn't simply complete ended, by its status: what its row starts with, what the
 * row adds after the counts, and the whole of it.
 */
const EARLY: Readonly<Record<string, readonly [string, string, string]>> = {
  COMPLETE_WITH_ERRORS: [
    "Ended with errors",
    "",
    "Aristotle finished with errors, so what it left open may be for that.",
  ],
  OUT_OF_BUDGET: [
    "Stopped early",
    " (out of budget)",
    "It stopped early: the run's budget or your credits ran out.",
  ],
  FAILED: [
    "Stopped early",
    " (the run failed)",
    "It stopped early: the run failed on Aristotle's side.",
  ],
  CANCELED: [
    "Stopped early",
    " (cancelled)",
    "It stopped early: someone cancelled the run on Aristotle.",
  ],
  PAUSED: [
    "Stopped early",
    " (paused)",
    "It stopped early: the run is paused on Aristotle, where only you can continue it.",
  ],
};
/** Aristotle's names for why a property has no result, as `aristotlelib` has them, in words. */
const UNRESOLVED: ReadonlyMap<string, string> = new Map([
  ["OUT_OF_BUDGET", "the budget ran out first"],
  ["SYSTEM_ERROR", "an error on Aristotle's side"],
  ["PROOF_CHECK_FAILED", "its proof didn't hold up when Aristotle checked it"],
  ["INCOMPLETE", "it was still open when the run ended"],
  ["CANCELED", "the run was cancelled first"],
  ["STATEMENT_CHECK_FAILED", "Aristotle couldn't state it in a form that checks"],
  ["UNKNOWN", ""],
]);
const whyOf = (property: Property) => UNRESOLVED.get(property.why) ?? property.why;

/** `names` in at most `most` points: as many as those hold, and then how many more. */
const named = (lead: string, names: ReadonlyArray<string>, most: number): ReadonlyArray<string> => {
  if (names.length === 0) return [];
  let shown = 0;
  for (let length = lead.length; shown < names.length && length < most * POINT; shown++) {
    length += names[shown]!.length + 2;
  }
  for (; ; shown--) {
    const more = names.length - shown;
    const rest = more === 0 ? "" : ` and ${more} more, on Aristotle`;
    const points = inPoints(`${lead}: ${names.slice(0, shown).join(", ")}${rest}`, most + 1);
    if (points.length <= most || shown === 0) return points.slice(0, most);
  }
};

/**
 * Each of the properties with its status in at most `room` points: refuted, unresolved, proved.
 * Those past the first few share points by name, where not all have room for one of their own.
 */
const propertyPoints = (result: Result, room: number): ReadonlyArray<string> => {
  const refuted = ofOutcome(result, "refuted");
  const proved = ofOutcome(result, "proved");
  const open = result.properties.filter(
    (property) => property.outcome !== "proved" && property.outcome !== "refuted",
  );
  const each = [
    ...refuted.map((property) => ({
      name: property.name,
      kind: "refuted",
      says: `Refuted: ${property.name}. ${property.why === "" ? "Aristotle didn't say what it found; its page may." : `Aristotle found: ${property.why}`}`,
    })),
    ...open.map((property) => {
      const why = whyOf(property);
      const says = `Unresolved: ${property.name}${why === "" ? "" : `. Why: ${why}`}`;
      return { name: property.name, kind: "unresolved", says };
    }),
    ...proved.map(({ name }) => ({ name, kind: "proved", says: `Proved: ${name}` })),
  ];
  /** The groups of those after the first `own`, by name alone. */
  const groups = (own: number) =>
    ["refuted", "unresolved", "proved"].flatMap((kind) => {
      const names = each.slice(own).flatMap((one) => (one.kind === kind ? [one.name] : []));
      const also = each.slice(0, own).some((one) => one.kind === kind);
      const lead = also ? `Also ${kind}` : `${kind[0]!.toUpperCase()}${kind.slice(1)}`;
      return names.length === 0 ? [] : [{ lead, names }];
    });
  // What Aristotle found of the first refuted ones is never given up for the names of others.
  const kept = Math.min(refuted.length, room - 3);
  for (let own = Math.min(each.length, room); own >= kept; own--) {
    const points = [
      ...each.slice(0, own).flatMap(({ says }) => inPoints(says, room + 1)),
      ...groups(own).flatMap(({ lead, names }) =>
        inPoints(`${lead}: ${names.join(", ")}`, room + 1),
      ),
    ];
    if (points.length <= room) return points;
  }
  const points = each.slice(0, kept).flatMap(({ says }) => inPoints(says, 1));
  for (const [index, { lead, names }] of groups(kept).entries()) {
    const after = groups(kept).length - index - 1;
    points.push(...named(lead, names, room - points.length - after));
  }
  return points;
};

/**
 * How a run ended, as its step reads: the counts, then why it stopped early and whether it may
 * have used credits, each property with its status, what it asked and got no answer to, and
 * Aristotle's own summary.
 */
export const resultOutcome = (result: View) => {
  const early = EARLY[result.status];
  const earlier = result.earlier ?? [];
  const before = early === undefined ? [] : [`${early[2]} It may have used credits.`];
  const summary =
    result.summary.trim() === ""
      ? []
      : inPoints(
          `Aristotle's summary, with the assumptions its proofs rest on: ${result.summary}`,
          4,
        );
  const asked = (result.left ?? []).map((question) => `Not answered: ${question}`);
  const uncounted =
    result.uncounted === undefined
      ? []
      : [
          `The other files in its Aristotle project may not all be this version's: ${result.uncounted}.`,
        ];
  const all = POINTS - uncounted.length - before.length - summary.length;
  // Two points at least for the questions, and more where the properties leave them.
  const room = all - Math.min(2, inFull(asked, 2).length);
  const own = propertyPoints(result, room - (earlier.length === 0 ? 0 : 1));
  const unchecked = named(
    "Not checked again, so maybe on an earlier version of the code",
    earlier.map(
      (property) =>
        `${property.name} (${property.outcome === "proved" || property.outcome === "refuted" ? property.outcome : "unresolved"})`,
    ),
    room - own.length,
  );
  return {
    text: `${result.uncounted === undefined ? "" : "Not counted for this version. "}${early?.[0] ?? "Aristotle"}: ${countedResult(result, asked.length)}${early?.[1] ?? ""}`,
    points: [
      ...uncounted,
      ...before,
      ...own,
      ...unchecked,
      ...inFull(asked, all - own.length - unchecked.length),
      ...summary,
    ],
  };
};

/** What a look at the Aristotle project the settings name came to; nothing to say of one that's ready. */
export const lookedOutcome = (name: string) => (now: ProofReady) => {
  switch (now.state) {
    case "ready":
      return undefined;
    case "busy":
      return now.paused
        ? `A run in the Aristotle project “${name}” is paused there, where only you can continue or stop it. This one waits for that`
        : `Another run is going in the Aristotle project “${name}”. This one waits for it to end`;
    case "refused":
      return {
        text: `Some files of the Aristotle project “${name}” can't be sent again`,
        points: now.problems.map(scrub),
      };
    default:
      return {
        text: `Couldn't look at the Aristotle project “${name}”`,
        points: [now.why],
      };
  }
};
