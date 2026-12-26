// The review report for an upstream sync: what the sync adds that could send data somewhere, for a person to
// judge item by item. The checks in privacy-check.ts catch what was removed coming back; this shows what's new.
import {
  INVENTORY_PATH,
  NATIVE_MANIFEST,
  hostUses,
  hostsIn,
  isReservedHost,
  isShippedSource,
  lockfilePackages,
  patchedDependencies,
  workspaceManifests,
  type SourceTree,
} from "./privacy-check.ts";

// pnpm's patches to dependencies, wherever patchedDependencies keeps them.
const PATCH_FILE = /\.patch$/;

export interface AddedLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** A path git wrote in C-style quotes, such as `"b/caf\303\251 \"x\".ts"`. */
function unquoteGitPath(quoted: string): string {
  const bytes: Array<number> = [];
  const escapes: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
  const encoder = new TextEncoder();
  for (let i = 1; i < quoted.length - 1; i++) {
    const char = quoted[i]!;
    if (char !== "\\") {
      bytes.push(...encoder.encode(char));
      continue;
    }
    const next = quoted[++i]!;
    const octal = /^[0-7]{3}/.exec(quoted.slice(i, i + 3))?.[0];
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8));
      i += 2;
    } else bytes.push(escapes[next] ?? next.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The lines `git diff -U0` adds (`+`) or removes (`-`), with their line numbers in the new or old file. */
function diffLines(diff: string, sign: "+" | "-"): Array<AddedLine> {
  const lines: Array<AddedLine> = [];
  const header = `${sign.repeat(3)} `;
  let path: string | undefined;
  let line = 0;
  // A `+++`/`---` line is a file's header only before its first hunk: inside one, `+++ i;` is an added `++ i;`.
  let inHeader = false;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      inHeader = true;
      path = undefined;
    } else if (inHeader && text.startsWith(header)) {
      // Git ends a name that has a space with a tab, and quotes one with special characters.
      const name = text.slice(4).replace(/\t$/, "");
      const unquoted = name.startsWith('"') ? unquoteGitPath(name) : name;
      path = unquoted === "/dev/null" ? undefined : unquoted.replace(/^[ab]\//, "");
    } else if (text.startsWith("@@")) {
      inHeader = false;
      line = Number((sign === "+" ? /\+(\d+)/ : /-(\d+)/).exec(text)?.[1] ?? 0);
    } else if (!inHeader && text.startsWith(sign) && path !== undefined) {
      lines.push({ path, line, text: text.slice(1) });
      line++;
    }
  }
  return lines;
}

/** The lines `git diff -U0` adds, with their line numbers in the new file. */
export const addedLines = (diff: string) => diffLines(diff, "+");

const NETWORK_CALL =
  /\bfetch\(|\bnew (WebSocket|EventSource|XMLHttpRequest)\b|\bSocket\.(layerWebSocket|makeWebSocket)\w*\(|\bsendBeacon\(|\b(Node)?([Nn]et|[Tt]ls|[Hh]ttps?|[Hh]ttp2|[Dd]gram|[Dd]ns)\.(request|get|fetch|connect|createConnection|createSocket|resolve\w*|lookup)\(|\bnew (Node)?[Nn]et\.Socket\b|\b[Uu]ndici\.(request|stream|pipeline|connect|upgrade)\(|\bsession\.fetch\(|\bHttpClient\b|\bHttpClientRequest\.\w+\(|\b\w*[Hh]ttpClient\.(get|post|put|patch|del|delete|head|options|execute)\(|\b(download|upload)\w*Async\(|\bcreateDownloadResumable\(|\bURLSession\b|\bHttpURLConnection\b|\bOkHttp|\breqwest::|\bcurl\s+-|\bwget\b|\bWebClient\b|\.Download(File|String|Data)\w*\(|\bStart-BitsTransfer\b|\bInvoke-(WebRequest|RestMethod)\b/;
// Names a file takes from undici or Node's networking modules (`import { get as httpGet } from "node:https"`).
const NETWORK_IMPORT =
  /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:undici|(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?))["']|\{([^}]*)\}\s*=\s*(?:await\s+)?(?:require|import)\(\s*["'](?:undici|(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?))["']/g;
const NETWORK_CALL_NAME =
  /^\s*(request|get|fetch|stream|pipeline|connect|upgrade|createConnection|createSocket|lookup|resolve\w*)(?:\s*(?:as|:)\s*(\w+))?\s*$/;
const TELEMETRY_WORD =
  /telemetry|analytics|tracking|\btracker|beacon|crash.?report|sentry|posthog|statsig|amplitude|mixpanel|segment\.io|otlp|opentelemetry|metrics?\b|\bingest\b|phone.?home|usage.?(data|event)|device.?id|install.?id|fingerprint/i;
const ENV_READ =
  /process\.env\??\.([A-Z][A-Z0-9_]+)|process\.env\[["']([A-Z][A-Z0-9_]+)["']\]|Config\.\w+\((?:[^"'()]*,\s*)?["']([A-Z][A-Z0-9_]+)["']|import\.meta\.env\??\.([A-Z][A-Z0-9_]+)|\b(?:env|environment|\w*Env)\??\.([A-Z][A-Z0-9_]+)|\b(?:env|environment|\w*Env)\[["']([A-Z][A-Z0-9_]+)["']\]|\bConfig\.\w+\(([A-Z][A-Z0-9_]+)\)|\b\w+\(["']([A-Z][A-Z0-9]*_[A-Z0-9_]+)["']/g;
// Shell's `${NAME:-default}` and `$NAME`, and PowerShell's `$env:NAME`, only in those scripts: in JS, `${NAME}`
// is a template, and in PowerShell `$NAME` is an ordinary variable.
const SH_ENV_READ = /\$\{([A-Z][A-Z0-9_]+)(?::?[-=+?][^}]*)?\}|(?<![\w$])\$([A-Z][A-Z0-9_]+)\b/g;
const PS_ENV_READ = /\$env:([A-Za-z_][A-Za-z0-9_]*)/g;
// `const { A, B: b, C = "x" } = process.env`, and the same from import.meta.env or an `env` object.
const ENV_DESTRUCTURE =
  /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env|env|environment|\w*Env)\b/g;
// `Config.schema(\n  Kind,\n  "NAME",\n)` and `readFlag(\n  "T3CODE_NAME",\n)`, as the formatter wraps them.
const WRAPPED_ENV_READ =
  /\bConfig\.\w+\(\s*(?:(?:[^"'()]|\([^()]*\))*?,\s*)?["']([A-Z][A-Z0-9_]+)["']|\b\w+\(\s*\n\s*["']([A-Z][A-Z0-9]*_[A-Z0-9_]+)["']/g;
const ENV_DESTRUCTURE_END =
  /^[^{]*\}\s*=\s*(?:process\.env|import\.meta\.env|env|environment|\w*Env)\b/;

/** The environment variables `text`, a line of `path`, reads. */
function envNames(text: string, path: string): Array<string> {
  const script = /\.(sh|bash)$/.test(path)
    ? SH_ENV_READ
    : /\.(ps1|psm1)$/.test(path)
      ? PS_ENV_READ
      : undefined;
  return [
    ...Array.from(text.matchAll(ENV_READ), (match) => match.slice(1).find(Boolean)!),
    ...(script ? Array.from(text.matchAll(script), (match) => match.slice(1).find(Boolean)!) : []),
    ...destructured(text).map(({ name }) => name),
  ];
}

/** The names `text` destructures from an environment object, with the index of the `{` each is in. */
function destructured(text: string): Array<{ name: string; index: number }> {
  return Array.from(text.matchAll(ENV_DESTRUCTURE)).flatMap((match) =>
    match[1]!
      .split(",")
      .map((name) => name.trim().split(/[:=\s]/)[0]!)
      .filter((name) => /^[A-Z][A-Z0-9_]+$/.test(name))
      .map((name) => ({ name, index: match.index })),
  );
}

function allowedBuilds(workspace: string): Set<string> {
  // The block runs to the next top-level key; entries may be indented any amount, with blank lines between.
  const block = /^allowBuilds:\n((?:[ \t]+.*\n|[ \t]*\n|#.*\n)*)/m.exec(workspace)?.[1] ?? "";
  return new Set(
    Array.from(
      block.matchAll(/^[ \t]+(?:'([^']+)'|"([^"]+)"|([^\s:'"#]+)):\s*true\s*(#.*)?$/gm),
      (match) => match[1] ?? match[2] ?? match[3]!,
    ),
  );
}

/** Each workspace's direct dependencies, keyed by manifest and name, so one added to another workspace is new. */
function directDependencies(
  read: (path: string) => string | undefined,
  paths: ReadonlyArray<string>,
) {
  const edges = new Map<string, { readonly name: string; readonly where: string }>();
  for (const path of workspaceManifests(paths, read("pnpm-workspace.yaml") ?? "")) {
    const manifest = JSON.parse(read(path) ?? "{}");
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
      "devDependencies",
    ]) {
      for (const name of Object.keys(manifest[field] ?? {})) {
        const key = `${path}\0${name}`;
        if (!edges.has(key)) edges.set(key, { name, where: `${path} ${field}` });
      }
    }
  }
  return edges;
}

/** `text` as a Markdown code span; its own backticks become quotes. */
const code = (text: string) => `\`${text.replaceAll("`", "'")}\``;

const clip = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
};

export interface ReportInput {
  readonly root: string;
  readonly since: string;
  readonly tree: SourceTree;
  readonly git: (args: ReadonlyArray<string>) => string;
}

export function syncReport({ since, tree, git: run }: ReportInput): string {
  // Paths as written, not octal-quoted, in every command below.
  const git = (args: ReadonlyArray<string>) => run(["-c", "core.quotePath=false", ...args]);
  const base = git(["rev-parse", "--verify", `${since}^{commit}`]).trim();
  const basePaths = git(["ls-tree", "-r", "-z", "--name-only", base]).split("\0").filter(Boolean);
  const baseFiles = new Set(basePaths);
  const readBase = (path: string) => {
    if (!baseFiles.has(path)) return undefined;
    const text = git(["show", `${base}:${path}`]);
    return text.includes("\0") ? undefined : text;
  };

  // Fixed prefixes: the reader below expects `b/`, whatever the user's diff.noprefix says.
  const diff = git([
    "diff",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
    "--",
  ]);
  // `git diff` leaves out files git doesn't track yet: every line of those is new.
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean);
  const added = [
    ...addedLines(diff),
    ...untracked.flatMap((path) =>
      (tree.read(path) ?? "").split("\n").map((text, index) => ({ path, line: index + 1, text })),
    ),
  ];
  const shippedAdded = added.filter((entry) => isShippedSource(entry.path));
  const out: Array<string> = [];
  const section = (title: string, intro: string, items: ReadonlyArray<string>) => {
    out.push(`### ${title} (${items.length})`, "", intro, "");
    out.push(...(items.length > 0 ? items : ["None."]), "");
  };
  // Quoted code and package names go in code spans, where GitHub links no `@name` or `#n`.
  const item = (entry: AddedLine) =>
    `- [ ] \`${entry.path}:${entry.line}\` ${code(clip(entry.text))}`;

  out.push(`## Privacy review: ${base.slice(0, 12)} to the working tree`, "");

  // Hosts named in shipped source now that weren't at the base.
  const baseHosts = new Set<string>();
  let urlLines = "";
  try {
    urlLines = git([
      "grep",
      "--no-color",
      "-I",
      "-i",
      "-o",
      "-E",
      "[a-z][a-z0-9+.-]*://([^/@[:space:]\"'`]*@)?([a-z0-9_.-]*\\$(\\{[^}]*\\}|(env:)?[a-z0-9_]+)[a-z0-9_-]*\\.)*[a-z0-9.-]+|[\"'`(=][ \t]*//([^/@[:space:]\"'`]*@)?([a-z0-9_.-]*\\$(\\{[^}]*\\}|(env:)?[a-z0-9_]+)[a-z0-9_-]*\\.)*[a-z0-9.-]+|[\"'`][a-z0-9.-]+\\.[a-z]+(:[0-9]+)?[\"'`/]|[\"'`][0-9]{1,3}(\\.[0-9]{1,3}){3}(:[0-9]+)?[\"'`/]|([a-z][a-z0-9+.-]*:|[\"'`(=][ \t]*)//([^/@[:space:]\"'`]*@)?\\[[0-9a-f:.]+\\]|[\"'`]\\[?[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}(\\.[0-9]{1,3}){0,3}\\]?(:[0-9]+)?[\"'`/]",
      base,
      "--",
    ]);
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if ((error as { status?: number }).status !== 1) throw error;
  }
  for (const line of urlLines.split("\n")) {
    const [, path, ...rest] = line.split(":");
    if (path !== undefined && isShippedSource(path))
      for (const host of hostsIn(rest.join(":"))) baseHosts.add(host);
  }
  const inventory = JSON.parse(tree.read(INVENTORY_PATH) ?? '{"hosts":{}}');
  const newHosts = [...hostUses(tree)]
    .filter(([host]) => !baseHosts.has(host) && !isReservedHost(host))
    .map(([host, uses]) => {
      const entry = inventory.hosts[host];
      const listed =
        entry === undefined
          ? "not listed yet"
          : "audit" in entry
            ? `listed: ${entry.audit.join(", ")}`
            : `listed: not contacted (${entry.notContacted})`;
      return `- [ ] **${host}** (${listed}): ${uses
        .slice(0, 3)
        .map((use) => `\`${use.path}:${use.line}\``)
        .join(", ")}${uses.length > 3 ? `, and ${uses.length - 3} more` : ""}`;
    });
  section(
    "New hosts",
    `Hosts shipped source names that it didn't before. For each: does the app connect to it, when, and with what? List it in \`${INVENTORY_PATH}\`, and add or extend the audit entry for a host it connects to.`,
    newHosts,
  );

  const importedCalls = new Map<string, RegExp | undefined>();
  const callsImported = (entry: AddedLine) => {
    if (!importedCalls.has(entry.path)) {
      const names = Array.from((tree.read(entry.path) ?? "").matchAll(NETWORK_IMPORT), (match) =>
        (match[1] ?? match[2])!.split(",").flatMap((part) => {
          const named = NETWORK_CALL_NAME.exec(part);
          return named ? [named[2] ?? named[1]!] : [];
        }),
      ).flat();
      importedCalls.set(
        entry.path,
        names.length > 0 ? new RegExp(`(?<![\\w.])(${names.join("|")})\\(`) : undefined,
      );
    }
    return importedCalls.get(entry.path)?.test(entry.text) ?? false;
  };
  section(
    "New network calls",
    "Added lines in shipped source that open a connection. A host the code builds at run time doesn't show above; say where each goes.",
    shippedAdded.filter((entry) => NETWORK_CALL.test(entry.text) || callsImported(entry)).map(item),
  );

  section(
    "Telemetry words",
    "Added lines that mention telemetry, analytics, metrics, crash reports, tracking or identifiers. Most are harmless; say which are.",
    shippedAdded.filter((entry) => TELEMETRY_WORD.test(entry.text)).map(item),
  );

  // A name on a removed line too was moved, not added.
  const removedLines = diffLines(diff, "-");
  const shippedRemoved = removedLines.filter((entry) => isShippedSource(entry.path));
  const seenEnv = new Set([
    ...shippedRemoved.flatMap((entry) => envNames(entry.text, entry.path)),
    // A destructuring that spans lines.
    ...destructured(shippedRemoved.map((entry) => entry.text).join("\n")).map(({ name }) => name),
  ]);
  const envItems: Array<string> = [];
  const addEnv = (name: string, entry: AddedLine) => {
    if (seenEnv.has(name)) return;
    seenEnv.add(name);
    envItems.push(`- [ ] **${name}** \`${entry.path}:${entry.line}\``);
  };
  for (const entry of shippedAdded) {
    for (const name of envNames(entry.text, entry.path)) addEnv(name, entry);
  }
  // A destructuring or a Config call the formatter wrapped: read each run of consecutive added lines as one text.
  for (let start = 0; start < shippedAdded.length;) {
    let end = start + 1;
    while (
      end < shippedAdded.length &&
      shippedAdded[end]!.path === shippedAdded[start]!.path &&
      shippedAdded[end]!.line === shippedAdded[end - 1]!.line + 1
    )
      end++;
    const run = shippedAdded.slice(start, end);
    // With the three lines before it, so a new name in a call that was already there counts.
    const before = (tree.read(run[0]!.path) ?? "")
      .split("\n")
      .slice(Math.max(0, run[0]!.line - 4), run[0]!.line - 1)
      .map((line) => `${line}\n`)
      .join("");
    const text = before + run.map((entry) => entry.text).join("\n");
    const reads = [
      ...destructured(text),
      ...Array.from(text.matchAll(WRAPPED_ENV_READ), (match) => {
        const name = (match[1] ?? match[2])!;
        return { name, index: match.index + match[0].lastIndexOf(name) };
      }),
    ];
    for (const { name, index } of reads)
      if (index >= before.length)
        addEnv(name, run[text.slice(before.length, index).split("\n").length - 1]!);
    start = end;
  }
  // A member added to a destructuring that was already there: the lines after it close it from the environment.
  for (const entry of shippedAdded) {
    const member = /^\s*([A-Z][A-Z0-9_]+)\s*(?::\s*\w+)?\s*(?:=\s*[^,]*)?,?\s*$/.exec(
      entry.text,
    )?.[1];
    if (member === undefined) continue;
    const following = (tree.read(entry.path) ?? "").split("\n").slice(entry.line, entry.line + 50);
    const close = following.find((line) => line.includes("}") || line.includes("{"));
    if (close !== undefined && ENV_DESTRUCTURE_END.test(close)) addEnv(member, entry);
  }
  section(
    "New environment variables read",
    "A new switch can turn a connection on, or name where it goes. Note what each does and its default.",
    envItems,
  );

  const lockBefore = lockfilePackages(readBase("pnpm-lock.yaml") ?? "");
  const lockAfter = lockfilePackages(tree.read("pnpm-lock.yaml") ?? "");
  const directBefore = directDependencies(readBase, basePaths);
  const directAfter = directDependencies(tree.read, tree.paths);
  const depItems: Array<string> = [];
  for (const [key, { name, where }] of directAfter) {
    if (!directBefore.has(key)) depItems.push(`- [ ] **${code(name)}** added to ${where}`);
  }
  const directNames = new Set([...directAfter.values()].map(({ name }) => name));
  const transitive: Array<string> = [];
  for (const [name, versions] of lockAfter) {
    if (!lockBefore.has(name) && !directNames.has(name))
      transitive.push(code(`${name}@${[...versions].join(", ")}`));
  }
  if (transitive.length > 0)
    depItems.push(`- [ ] New packages they bring in: ${transitive.join(", ")}`);
  const removed = [...lockBefore.keys()].filter((name) => !lockAfter.has(name));
  if (removed.length > 0) depItems.push(`- Removed packages: ${removed.map(code).join(", ")}`);
  const buildsBefore = allowedBuilds(readBase("pnpm-workspace.yaml") ?? "");
  for (const name of allowedBuilds(tree.read("pnpm-workspace.yaml") ?? "")) {
    if (!buildsBefore.has(name))
      depItems.push(`- [ ] **${code(name)}** may now run its install script (\`allowBuilds\`)`);
  }
  // The native modules and crates declare their own dependencies, outside pnpm's lockfile.
  for (const entry of added) {
    if (
      NATIVE_MANIFEST.test(entry.path) &&
      entry.text.trim() !== "" &&
      !/^\s*(\/\/|#)/.test(entry.text)
    )
      depItems.push(item(entry));
  }
  // A patch changes what a dependency does. Its own added lines (`+…`) that it didn't have before:
  // those that connect, mention telemetry or name a host each get a line, the rest a count per file.
  const patchAdds = (lines: ReadonlyArray<AddedLine>) =>
    lines.filter((entry) => PATCH_FILE.test(entry.path) && /^\+(?!\+\+ )/.test(entry.text));
  const patchBefore = new Set(patchAdds(removedLines).map((entry) => entry.text.trim()));
  const patchCounts = new Map<string, number>();
  for (const entry of patchAdds(added)) {
    const text = entry.text.slice(1);
    if (text.trim() === "" || patchBefore.has(entry.text.trim())) continue;
    if (
      NETWORK_CALL.test(text) ||
      TELEMETRY_WORD.test(text) ||
      hostsIn(text).some((host) => !isReservedHost(host))
    )
      depItems.push(item(entry));
    else patchCounts.set(entry.path, (patchCounts.get(entry.path) ?? 0) + 1);
  }
  for (const [path, count] of patchCounts)
    depItems.push(
      `- [ ] \`${path}\` adds ${count} more line${count === 1 ? "" : "s"} to its package`,
    );
  const patchedBefore = patchedDependencies(readBase("pnpm-workspace.yaml") ?? "");
  for (const [spec, file] of patchedDependencies(tree.read("pnpm-workspace.yaml") ?? "")) {
    if (patchedBefore.get(spec) !== file)
      depItems.push(`- [ ] **${code(spec)}** patched with \`${file}\` (\`patchedDependencies\`)`);
  }
  section(
    "Dependencies",
    "What each new package is for, and whether it reports usage or errors, checks for updates or loads anything remote by itself.",
    depItems,
  );

  const checkFiles = new Set([
    INVENTORY_PATH,
    "docs/privacy/outbound-connections.md",
    "docs/operations/06_upstream-sync-privacy-review.md",
    "scripts/privacy-check.ts",
    "scripts/lib/privacy-check.ts",
    "scripts/lib/privacy-check.test.ts",
    "scripts/lib/privacy-report.ts",
    ".github/workflows/fork-ci.yml",
  ]);
  const checkItems = git(["diff", "--name-only", "--no-renames", base, "--"])
    .split("\n")
    .filter((path) => checkFiles.has(path))
    .map((path) => `- [ ] \`${path}\``);
  // The documented local command; root package.json changes for many other reasons.
  const command = (text: string | undefined) =>
    JSON.parse(text ?? "{}").scripts?.["privacy:check"] as string | undefined;
  const commandBefore = command(readBase("package.json"));
  const commandAfter = command(tree.read("package.json"));
  if (commandAfter !== commandBefore) {
    checkItems.push(
      `- [ ] \`package.json\` \`privacy:check\`: ${commandBefore === undefined ? "none" : `\`${commandBefore}\``} to ${commandAfter === undefined ? "none" : `\`${commandAfter}\``}`,
    );
  }
  section(
    "Checks changed",
    "The sync changed, or deleted, the checks, their lists or the CI that runs them. Say why for each.",
    checkItems,
  );
  return `${out.join("\n")}\n`;
}
