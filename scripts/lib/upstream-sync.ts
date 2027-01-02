// What an upstream sync's report says beyond the privacy check's: which upstream commits it brings, where the merge
// conflicted, what the fork keeps out that came back, which branch commits GitHub would link to upstream, which
// workflows would start on their own, and where upstream's own app identity comes back in.
import type { AddedLine } from "./privacy-report.ts";

export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
export const UPSTREAM_BRANCH = "main";
/**
 * The upstream commit the fork's tree last took in. A sync commits upstream's changes as one fork commit, without
 * upstream's history, so this is the next sync's merge base.
 */
export const UPSTREAM_COMMIT_FILE = ".github/upstream-commit";
/** The subject every sync commit starts with, so `report` can find it among main's own. */
export const SYNC_SUBJECT = "Sync upstream t3code";

export const syncMessage = (commit: string) => `${SYNC_SUBJECT} ${UPSTREAM_BRANCH} at ${commit}`;

/** The keys of a workflow's top-level `on:`, as Fork CI's Workflows job reads them. */
export function workflowTriggers(text: string): Array<string> {
  const triggers: Array<string> = [];
  let inBlock = false;
  for (const line of text.split("\n")) {
    const inline = /^on:[ \t]*(.*)$/.exec(line);
    if (inline !== null) {
      inBlock = true;
      const value = inline[1]!.replace(/[ \t]*#.*/, "");
      if (value !== "") triggers.push(value);
    } else if (inBlock && /^[^ #]/.test(line)) inBlock = false;
    else if (inBlock && /^ {2}[^ #]/.test(line)) triggers.push(line.trim().replace(/:.*/, ""));
  }
  return triggers;
}

/** Whether a workflow starts only by hand (or when another workflow calls it). */
export function startsByHandOnly(text: string): boolean {
  const triggers = workflowTriggers(text);
  return (
    triggers.length > 0 &&
    triggers.every((trigger) => trigger === "workflow_dispatch" || trigger === "workflow_call")
  );
}

/**
 * Whether the workflow file `name` starts only as the fork lets it, which Fork CI's Workflows job checks too. Marking a
 * pull request ready starts the simulator build, the one workflow beside Fork CI that an event starts.
 */
export function startsAsAllowed(name: string, text: string): boolean {
  const ready = "\n  pull_request:\n    types: [ready_for_review]\n";
  return startsByHandOnly(name === "simulator-build.yml" ? text.replace(ready, "\n") : text);
}

// Upstream's app ids, URL scheme, home folder, Electron profiles, service names and release-channel app names: the
// fork has its own (packages/shared/src/brand.ts).
const UPSTREAM_IDENTITY: ReadonlyArray<RegExp> = [
  /\bcom\.t3tools\b/i,
  /\bt3code(?:-[a-z]+)?:\/\//,
  /["'`]t3code(?:-v\d+)?["'`]/,
  /(?<![\w.-])\.t3(?=[\\/"'`]|$)/,
  /\bt3code[.-](?:service|server)\b/,
  /T3 Code \((?:Alpha|Beta|Dev|Nightly)\)/,
];

// The lockfile names packages, `.repos` holds upstream sources for reference, and the test is this check's own cases.
const NOT_IDENTITY = [/^pnpm-lock\.yaml$/, /^\.repos\//, /^scripts\/lib\/upstream-sync\.test\.ts$/];

/** Added lines that name upstream's identity where the fork uses its own. */
export function identityLines(lines: ReadonlyArray<AddedLine>): Array<AddedLine> {
  return lines.filter(
    ({ path, text }) =>
      !NOT_IDENTITY.some((re) => re.test(path)) && UPSTREAM_IDENTITY.some((re) => re.test(text)),
  );
}

/**
 * Upstream code the fork leaves out at the owner's choice, beyond what the privacy check guards: every sync drops it
 * again. Why each is out: docs/operations/07_upstream-sync.md (sites, AUR and app-link files under GEN-15; the relay
 * and its workflows under GEN-33; the Nitro app, its TestFlight workflow and build-number script under GEN-54; the
 * Alchemy state key under GEN-129). */
export const KEPT_OUT: ReadonlyArray<string> = [
  "apps/docs",
  "apps/marketing",
  "packaging/aur",
  ".github/workflows/publish-aur.yml",
  "scripts/aur-release.test.ts",
  "apps/web/public/.well-known",
  "infra/relay",
  "infra/state-key",
  ".github/workflows/deploy-relay.yml",
  ".github/workflows/relay-preview.yml",
  ".github/workflows/relay-preview-cleanup.yml",
  ".github/workflows/desktop-macos-preview.yml",
  ".github/workflows/desktop-macos-preview-publish.yml",
  "apps/mobile-nitro",
  ".github/workflows/mobile-nitro-cd.yml",
  ".github/scripts/asc-next-build-number.mjs",
  ".github/scripts/asc-next-build-number.test.mjs",
];
// The kept-out packages, files and folders, and the docs, marketing, Nitro, relay and state-key paths from the root (after a
// character no path holds, or pnpm's `-C`), ended by a character no name continues with or by pnpm's `...`; and the
// Nitro packages only the Nitro app uses (`nitro-ui-core`, ..., `nitro-hermes`, `nitro-mmkv`, `nitro-networking`). It reads words whose brace lists are expanded, so a
// brace left in one is part of a name (`apps/docs{x}` is another folder).
const KEPT_OUT_MENTION = new RegExp(
  "(@t3tools/(docs|marketing|mobile-nitro|state-key)|packaging/aur|t3code-relay)([^A-Za-z0-9_.{}-]|\\.\\.\\.|$)|copy-docs\\.mjs|" +
    "(publish-aur|deploy-relay|relay-preview(-cleanup)?|desktop-macos-preview(-publish)?|mobile-nitro-cd)\\.yml|" +
    "asc-next-build-number\\.|(^|[^A-Za-z0-9_-])nitro-(ui-[a-z]|hermes|mmkv|networking)|" +
    "apple-app-site-association\\.json|assetlinks\\.json|public/\\.well-known([^A-Za-z0-9_.{}-]|$)|" +
    "(^|[^A-Za-z0-9_./{}-]|-C)(\\./)?(apps/(docs|marketing|mobile-nitro)|infra/(relay|state-key))([^A-Za-z0-9_.{}-]|\\.\\.\\.|$)",
);

/**
 * A `git grep -E` pattern for every line `mentionsKeptOut` could count: one that names the kept-out code, holds a brace
 * list or sequence, or a `\` escape, any of which can put a name together (`apps/{d,}ocs`, `apps/do{c..c}s`,
 * `apps/d\ocs`).
 */
export const KEPT_OUT_CANDIDATE =
  "docs|marketing|aur|relay|state-key|macos-preview|nitro|asc-next-build-number|well-known|assetlinks|apple-app-site-association|\\{.*(,|\\.\\.).*\\}|\\\\";

// Bash's brace expansion (its braces.c), for one word: no quoting or command substitution, which the check reads through.

// From `at`, the index of the first `satisfy` at this level, or -1. A `\` escapes the character after it, `${` opens no
// list, a `}` closes one only after a `,` (or a `..` sequence) at its level, and a word's leading `{}` is text.
function gobble(text: string, at: number, satisfy: string): number {
  let level = 0;
  let commas = satisfy === "}" ? 0 : 1;
  for (let i = at; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "$" && text[i + 1] === "{") {
      i++;
      level++;
      continue;
    }
    if (char === satisfy && level === 0 && commas > 0) {
      if (!(char === "{" && i === 0 && text[1] === "}")) return i;
      continue;
    }
    if (char === "{") level++;
    else if (char === "}" && level > 0) level--;
    else if (
      satisfy === "}" &&
      level === 0 &&
      (char === "," || (text.startsWith("..", i) && text[i + 2] !== "}"))
    )
      commas++;
  }
  return -1;
}

const INTEGER = /^[-+]?\d+$/;

// The most words one brace list may make; a word that would make more is left as it is.
const MOST_WORDS = 4096;

interface Budget {
  over: boolean;
}

// Bash's integers: 64 bits, and a number past them makes no sequence.
const LARGEST = 2n ** 63n;
const integer = (text: string) => {
  if (!INTEGER.test(text)) return undefined;
  const value = BigInt(text);
  return value >= -LARGEST && value < LARGEST ? value : undefined;
};

// A `{a..e..2}` or `{1..10}` sequence's words, or undefined when `amble` isn't one.
function sequence(amble: string, budget: Budget): Array<string> | undefined {
  const match = /^([^.]*)\.\.(.*?)(?:\.\.([-+]?\d+))?$/.exec(amble);
  if (match === null) return undefined;
  const [, from = "", to = "", by = "1"] = match;
  const letters = /^[A-Za-z]$/.test(from) && /^[A-Za-z]$/.test(to);
  const start = letters ? BigInt(from.charCodeAt(0)) : integer(from);
  const end = letters ? BigInt(to.charCodeAt(0)) : integer(to);
  const stride = integer(by);
  if (start === undefined || end === undefined || stride === undefined) return undefined;
  const step = (stride < 0n ? -stride : stride) || 1n;
  // Bash's mkseq makes none for a rising step of -2^63, which it can't negate, a span past its bounds (it crashes on
  // `{0..-9223372036854775808}`), or more than 2^31 - 3 steps.
  if (stride === -LARGEST && start < end) return undefined;
  if ((start > 0n && end < start - LARGEST + 3n) || (start < 0n && end > start + LARGEST - 3n))
    return undefined;
  const span = start < end ? end - start : start - end;
  if (span >= LARGEST || span / step > 2147483644n) return undefined;
  const padded = !letters && (/^-?0\d/.test(from) || /^-?0\d/.test(to));
  const width = padded ? Math.max(from.length, to.length) : 0;
  const words: Array<string> = [];
  for (let at = start; start <= end ? at <= end : at >= end; at += start <= end ? step : -step) {
    if (words.length >= MOST_WORDS) {
      budget.over = true;
      return [];
    }
    if (letters) words.push(String.fromCharCode(Number(at)));
    else {
      const digits = String(at < 0n ? -at : at).padStart(width - (at < 0n ? 1 : 0), "0");
      words.push(at < 0n ? `-${digits}` : digits);
    }
  }
  return words;
}

function expand(text: string, budget: Budget): Array<string> {
  if (budget.over) return [];
  let open = -1;
  for (let at = 0; at < text.length; at++) {
    const found = gobble(text, at, "{");
    if (found === -1) break;
    if (gobble(text, found + 1, "}") !== -1) {
      open = found;
      break;
    }
    at = found;
  }
  if (open === -1) return [text];
  const close = gobble(text, open + 1, "}");
  const amble = text.slice(open + 1, close);
  const postamble = text.slice(close + 1);
  let items: Array<string>;
  if (!/^(?:\\.|[^\\,])*,/.test(amble)) {
    const words = sequence(amble, budget);
    if (words !== undefined) items = words;
    else if (postamble !== "") items = [text.slice(open, close + 1)];
    else return [text];
  } else {
    items = [];
    for (let start = 0; ;) {
      const comma = gobble(amble, start, ",");
      items.push(...expand(amble.slice(start, comma === -1 ? undefined : comma), budget));
      if (comma === -1) break;
      start = comma + 1;
    }
  }
  const rest = postamble === "" ? [""] : expand(postamble, budget);
  // Each step makes no more words than the whole word does, so this caps the whole.
  if (items.length * rest.length > MOST_WORDS) budget.over = true;
  if (budget.over) return [];
  const preamble = text.slice(0, open);
  return items.flatMap((item) => rest.map((after) => preamble + item + after));
}

/**
 * `word` with its shell brace lists and sequences expanded as bash does: `a{b,{c,d}}e` is `abe`, `ace` and `ade`, and
 * braces with no comma stay. A word that would expand to more than 4,096 words is returned as it is.
 */
export function expandBraces(word: string): Array<string> {
  const budget = { over: false };
  const words = expand(word, budget);
  return budget.over ? [word] : words;
}

/**
 * Whether `text` would build or ship the kept-out code again: one of its words, with any brace lists expanded and its
 * `\` escapes removed, names a kept-out package, file or folder. `/repo/apps/docs`, `apps/{web,docs}-site` and
 * `@t3tools/marketing-kit` don't. A name put together by a variable or by quotes (`$dir/docs`, `apps/d"oc"s`) isn't
 * seen: no check of the text alone can follow those.
 */
export const mentionsKeptOut = (text: string) =>
  text
    .split(/\s+/)
    .some((word) =>
      expandBraces(word).some((each) => KEPT_OUT_MENTION.test(each.replace(/\\(.)/g, "$1"))),
    );

/**
 * Line `index` of `lines` with the lines that a `\` ending it continues onto joined, as bash joins them: a command can
 * split a name there (`cd apps/market\` then `ing`). Every line of such a command but the last ends in a `\`, so the
 * candidate search finds where each one starts.
 */
export function continuedLine(lines: ReadonlyArray<string>, index: number): string {
  let text = lines[index] ?? "";
  for (let next = index + 1; /(^|[^\\])(\\\\)*\\$/.test(text) && next < lines.length; next++)
    text = text.slice(0, -1) + lines[next];
  return text;
}

/** `text` with each `#` kept apart from a digit after it, so GitHub links none of it to an issue or PR. */
export const unlinked = (text: string) => text.replace(/#(?=\d)/g, "# ");

/**
 * Where naming the kept-out code is no sign of it: upstream sources kept for reference, this tool and its doc, and
 * files that name the marketing app's or the relay's paths only to describe them (the agents' guide, the privacy audit,
 * the privacy check, its tests and docs, and the MCP evals' sample commands).
 */
export const KEPT_OUT_MENTION_EXEMPT: ReadonlyArray<string> = [
  ".repos",
  "AGENTS.md",
  "docs/privacy/outbound-connections.md",
  "scripts/lib/privacy-check.test.ts",
  "scripts/lib/upstream-sync.ts",
  "scripts/lib/upstream-sync.test.ts",
  "docs/operations/07_upstream-sync.md",
  "docs/operations/02_connect-setup.md",
  "docs/internals/06_t3-connect.md",
  "docs/operations/06_upstream-sync-privacy-review.md",
  "scripts/lib/privacy-check.ts",
  "evals/mcp-tool-use/cases/secrets.ndjson",
  "evals/mcp-tool-use/secret-grading.test.ts",
];

/** The paths among `paths` that the fork keeps out. */
export function keptOut(paths: ReadonlyArray<string>): Array<string> {
  return paths.filter((path) => KEPT_OUT.some((out) => path === out || path.startsWith(`${out}/`)));
}

export interface BranchProblem {
  readonly commit: string;
  readonly problem: string;
}

/**
 * Commits on a sync branch that would bring upstream into the fork's history or link to upstream's pages, from
 * `git log --format=%H%x00%P%x00%B%x1e` output. A merge carries upstream's commits, whose messages name upstream's
 * PRs; GitHub links any `#n` the fork doesn't have to upstream's, and a squash merge reuses the messages.
 */
export function branchProblems(
  log: string,
  upstreamCommits: ReadonlySet<string>,
): Array<BranchProblem> {
  return log.split("\x1e").flatMap((entry) => {
    const [commit = "", parents = "", message = ""] = entry.trim().split("\0");
    if (commit === "") return [];
    const problems: Array<BranchProblem> = [];
    if (upstreamCommits.has(commit)) problems.push({ commit, problem: "upstream's own commit" });
    else if (parents.split(" ").length > 1) problems.push({ commit, problem: "a merge" });
    if (/#\d/.test(message)) problems.push({ commit, problem: "its message has a `#` number" });
    return problems;
  });
}

export interface Conflict {
  readonly path: string;
  readonly kind: string;
}

/**
 * The conflicted files in `git merge-tree --write-tree --no-messages` output: the tree, then one line per stage of
 * each conflicted file (`<mode> <object> <stage>\t<path>`). Stage 1 is the common base, 2 the fork, 3 upstream.
 */
export function conflicts(mergeTreeOutput: string): Array<Conflict> {
  const stages = new Map<string, Set<string>>();
  for (const line of mergeTreeOutput.split("\n").slice(1)) {
    const match = /^\d+ [0-9a-f]+ ([123])\t(.+)$/.exec(line);
    if (match === null) continue;
    const seen = stages.get(match[2]!) ?? new Set<string>();
    seen.add(match[1]!);
    stages.set(match[2]!, seen);
  }
  return [...stages].map(([path, seen]) => ({
    path,
    kind: !seen.has("1")
      ? "added on both sides"
      : !seen.has("2")
        ? "deleted by the fork, changed upstream"
        : !seen.has("3")
          ? "changed by the fork, deleted upstream"
          : "changed on both sides",
  }));
}

export interface SyncSummary {
  readonly sync: string;
  readonly parent: string;
  readonly previous: string;
  readonly upstream: string;
  readonly commits: number;
  readonly conflicts: ReadonlyArray<Conflict>;
  /** Kept-out paths in the tree, and lines that mention them (`path:line: text`). */
  readonly keptOut: ReadonlyArray<string>;
  readonly branch: ReadonlyArray<BranchProblem>;
  readonly workflows: ReadonlyArray<string>;
  readonly identity: ReadonlyArray<AddedLine>;
}

const clip = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}...` : text);
// In a code span, where GitHub links no `@name` or `#n`, and with `#` kept apart from digits as well, so a line naming
// one of upstream's PRs doesn't link to it even where the span breaks.
const plain = (text: string) => `\`${unlinked(clip(text.trim()).replaceAll("`", "'"))}\``;

/** The sync's part of the PR description, ahead of the privacy report. */
export function syncSection(summary: SyncSummary): string {
  const out = [
    "## Upstream sync",
    "",
    `Brings in upstream t3code's \`${UPSTREAM_BRANCH}\` at ${summary.upstream}: ${summary.commits} commits since ${summary.previous}, the upstream commit the fork had. Sync commit: ${summary.sync}.`,
    "",
  ];
  out.push("### Conflicts", "");
  if (summary.conflicts.length === 0) out.push("None.");
  else {
    out.push(
      `Each one's resolution, against git's own merge with its conflict markers: \`git diff "$(git merge-tree --write-tree --merge-base=${summary.previous.slice(0, 12)} ${summary.parent.slice(0, 12)} ${summary.upstream.slice(0, 12)} | head -1)" ${summary.sync.slice(0, 12)} -- <path>\`. Say how you resolved each.`,
      "",
    );
    for (const { path, kind } of summary.conflicts) out.push(`- \`${path}\` (${kind}):`);
  }
  out.push("", "### What the fork keeps out", "");
  if (summary.keptOut.length === 0)
    out.push(`None back: ${KEPT_OUT.map((path) => `\`${path}\``).join(", ")} stay out.`);
  else {
    out.push("Remove these again (docs/operations/07_upstream-sync.md, Resolving conflicts):", "");
    for (const found of summary.keptOut) out.push(`- ${plain(found)}`);
  }
  out.push("", "### Commits on the branch", "");
  if (summary.branch.length === 0)
    out.push("Each is the fork's own, with one parent and no `#` number in its message.");
  else
    for (const { commit, problem } of summary.branch)
      out.push(`- ${commit.slice(0, 12)}: ${problem}. Rewrite the branch before pushing it.`);
  out.push("", "### Workflows that start on their own", "");
  if (summary.workflows.length === 0) out.push("None: upstream's workflows all start by hand.");
  else
    for (const path of summary.workflows)
      out.push(`- \`${path}\`: set its \`on:\` to \`workflow_dispatch\``);
  out.push("", "### Upstream's identity in added lines", "");
  if (summary.identity.length === 0) out.push("None.");
  else {
    out.push(
      "Upstream's app ids, URL scheme, home folder, Electron profile, service or app names, where the fork has its own. Say for each why it stays, or use the fork's.",
      "",
    );
    for (const { path, line, text } of summary.identity)
      out.push(`- \`${path}:${line}\`: ${plain(text)}`);
  }
  return `${out.join("\n")}\n\n`;
}
