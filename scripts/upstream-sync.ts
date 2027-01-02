#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintainer script; synchronous Node APIs keep it small.
// Merges upstream t3code into the fork, then prints the sync PR's report. See docs/operations/07_upstream-sync.md.
//
//   node scripts/upstream-sync.ts merge [<commit>]   fetch upstream's main and merge it (or <commit>) into the working
//                                                    tree from the upstream commit the fork last took in, dropping what
//                                                    the fork keeps out; no commit yet, and none of upstream's history
//   node scripts/upstream-sync.ts report [<base>]    after the sync commit: the report against <base> (default:
//                                                    where the branch leaves origin/main), then the privacy checks
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { addedLines } from "./lib/privacy-report.ts";
import {
  KEPT_OUT,
  KEPT_OUT_CANDIDATE,
  KEPT_OUT_MENTION_EXEMPT,
  SYNC_SUBJECT,
  UPSTREAM_BRANCH,
  UPSTREAM_COMMIT_FILE,
  UPSTREAM_URL,
  branchProblems,
  conflicts,
  continuedLine,
  identityLines,
  keptOut,
  mentionsKeptOut,
  startsAsAllowed,
  syncMessage,
  syncSection,
  unlinked,
} from "./lib/upstream-sync.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const WORKFLOWS = ".github/workflows";

function run(command: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
}

function git(...args: ReadonlyArray<string>): string {
  const result = run("git", args);
  if (result.status !== 0) {
    console.error(`git ${args.join(" ")} failed:\n${result.stderr}`);
    process.exit(1);
  }
  return result.stdout.trim();
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The upstream commit `commit`'s tree took in: the recorded one, or for the first sync, the fork point. */
function syncedUpstream(commit: string, upstream: string): string {
  const recorded = run("git", ["show", `${commit}:${UPSTREAM_COMMIT_FILE}`]);
  return recorded.status === 0 ? recorded.stdout.trim() : git("merge-base", commit, upstream);
}

/** Git's own merge of `upstream` into `ours` from `base`: its tree, and the conflicts it leaves. */
function mergeTree(base: string, ours: string, upstream: string) {
  const result = run("git", [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    `--merge-base=${base}`,
    ours,
    upstream,
  ]);
  if (result.status !== 0 && result.status !== 1) fail(`git merge-tree failed:\n${result.stderr}`);
  return { tree: result.stdout.split("\n")[0]!, output: result.stdout };
}

// A file's text at a revision, untrimmed, so its line numbers stay as `git grep` gives them.
function blob(object: string): string {
  const result = run("git", ["cat-file", "blob", object]);
  if (result.status !== 0) fail(`git cat-file failed:\n${result.stderr}`);
  return result.stdout;
}

/**
 * Lines that would build or ship what the fork keeps out, as `path:line: text`: in `revision`'s tree, or without one,
 * in the working tree.
 */
function keptOutMentions(revision?: string): Array<string> {
  const exempt = KEPT_OUT_MENTION_EXEMPT.map((path) => `:!${path}`);
  const at = revision === undefined ? [] : [revision];
  const result = run("git", [
    "grep",
    "-n",
    "-I",
    "-E",
    KEPT_OUT_CANDIDATE,
    ...at,
    "--",
    ".",
    ...exempt,
  ]);
  if (result.status !== 0 && result.status !== 1) fail(`git grep failed:\n${result.stderr}`);
  const files = new Map<string, Array<string>>();
  const linesOf = (path: string) => {
    let lines = files.get(path);
    if (lines === undefined) {
      const text =
        revision === undefined
          ? NodeFS.readFileSync(NodePath.join(root, path), "utf8")
          : blob(`${revision}:${path}`);
      lines = text.split("\n");
      files.set(path, lines);
    }
    return lines;
  };
  return result.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (revision === undefined ? line : line.slice(revision.length + 1)))
    .filter((line) => {
      const [, path = "", number = "", text = ""] = /^(.*?):(\d+):(.*)$/s.exec(line) ?? [];
      return mentionsKeptOut(
        text.endsWith("\\") ? continuedLine(linesOf(path), Number(number) - 1) : text,
      );
    });
}

/** The commits in `range` that are upstream's own: reachable from `upstream`. */
function upstreamIn(range: string, upstream: string): Set<string> {
  const own = new Set(git("rev-list", range, "--not", upstream).split("\n"));
  return new Set(
    git("rev-list", range)
      .split("\n")
      .filter((commit) => commit !== "" && !own.has(commit)),
  );
}

/**
 * What's on disk where `path` would go: `path` itself, or a file (not a folder) at one of its parent folders, which
 * the merge would have to replace with a folder. Undefined when nothing is in the way.
 */
function inTheWay(path: string): string | undefined {
  const parts = path.split("/");
  for (let end = 1; end <= parts.length; end++) {
    const prefix = parts.slice(0, end).join("/");
    const stat = NodeFS.lstatSync(NodePath.join(root, prefix), { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (end === parts.length || !stat.isDirectory()) return prefix;
  }
  return undefined;
}

function merge(target: string | undefined) {
  if (git("rev-parse", "--abbrev-ref", "HEAD") === "main")
    fail("Run the sync on a branch from main, not on main.");
  if (git("status", "--porcelain", "--untracked-files=no") !== "")
    fail("Commit or set aside your changes first: the merge needs a clean tree.");
  let commit = target;
  if (commit === undefined) {
    // By URL, not as a remote: worktrees share the main checkout's config.
    git("fetch", "--no-tags", UPSTREAM_URL, UPSTREAM_BRANCH);
    commit = "FETCH_HEAD";
  }
  const upstream = git("rev-parse", "--verify", `${commit}^{commit}`);
  const previous = syncedUpstream("HEAD", upstream);
  if (run("git", ["merge-base", "--is-ancestor", previous, upstream]).status !== 0)
    fail(`${upstream} doesn't descend from ${previous}, the upstream commit the fork has.`);
  const count = git("rev-list", "--count", `${previous}..${upstream}`);
  console.log(
    `Upstream ${upstream}: ${count} commits since ${previous}, the upstream commit the fork has.`,
  );
  if (count === "0") return;
  // Upstream's history stays out of the fork: its messages name upstream's PRs, which GitHub links from here.
  const { tree, output } = mergeTree(previous, "HEAD", upstream);
  // read-tree --reset -u writes over any file git doesn't track where the merge has one at that path, or where it
  // needs a folder, an ignored file included, so look on disk rather than at what `git status` would show.
  const tracked = new Set(git("ls-files", "-z").split("\0"));
  const clash = new Set<string>();
  for (const path of git("ls-tree", "-r", "-z", "--name-only", tree).split("\0")) {
    if (path === "" || tracked.has(path)) continue;
    const found = inTheWay(path);
    if (found !== undefined && !tracked.has(found)) clash.add(found);
  }
  // The record is written below, and the first sync's merged tree doesn't have it yet.
  if (!tracked.has(UPSTREAM_COMMIT_FILE)) {
    const found = inTheWay(UPSTREAM_COMMIT_FILE);
    if (found !== undefined && !tracked.has(found)) clash.add(found);
  }
  if (clash.size > 0)
    fail(
      `The merge would write over these files git doesn't track (untracked or ignored); move them first:\n${[...clash].join("\n")}`,
    );
  git("read-tree", "--reset", "-u", tree);
  const found = conflicts(output);
  if (found.length > 0) {
    // Back to the stages a merge leaves, so git status and git add work as in any merge.
    const stages = output
      .split("\n")
      .slice(1)
      .filter((line) => /^\d+ [0-9a-f]+ [123]\t/.test(line));
    const unstaged = found.map(({ path }) => `0 ${"0".repeat(40)}\t${path}`);
    const update = NodeChildProcess.spawnSync("git", ["update-index", "--index-info"], {
      cwd: root,
      input: [...unstaged, ...stages].join("\n") + "\n",
      encoding: "utf8",
    });
    if (update.status !== 0) fail(`git update-index failed:\n${update.stderr}`);
  }
  const back = keptOut(git("ls-files", "--deduplicate", "--", ...KEPT_OUT).split("\n"));
  if (back.length > 0) {
    git("rm", "-r", "-q", "-f", "--ignore-unmatch", "--", ...KEPT_OUT);
    console.log(`\nKept out again: ${back.length} file(s) under ${KEPT_OUT.join(", ")}.`);
  }
  const unresolved = found.filter(({ path }) => keptOut([path]).length === 0);
  if (unresolved.length > 0)
    console.log(
      `\nConflicts:\n${unresolved.map(({ path, kind }) => `${path} (${kind})`).join("\n")}`,
    );
  const mentions = keptOutMentions();
  if (mentions.length > 0)
    console.log(`\nTake these out too, with the build steps they're in:\n${mentions.join("\n")}`);
  NodeFS.writeFileSync(NodePath.join(root, UPSTREAM_COMMIT_FILE), `${upstream}\n`);
  git("add", UPSTREAM_COMMIT_FILE);
  console.log(
    "\nResolve each conflict so every removal stays removed, every opt-out stays set and the fork keeps its own\n" +
      "identity; set any workflow that starts on its own to workflow_dispatch. Then commit, and run\n" +
      `\`node scripts/upstream-sync.ts report\`:\n\n  git commit -m "${syncMessage(upstream)}"`,
  );
}

function report(base: string | undefined) {
  const from = base ?? git("merge-base", "HEAD", "origin/main");
  const sync = git("log", "--first-parent", "--format=%H %s", `${from}..HEAD`)
    .split("\n")
    .map((line) => line.split(" "))
    .find(([, ...subject]) => subject.join(" ").startsWith(SYNC_SUBJECT))?.[0];
  if (sync === undefined)
    fail(`No "${SYNC_SUBJECT}" commit in ${from}..HEAD: run merge, then commit.`);
  const parent = git("rev-parse", `${sync}^`);
  const upstream = git("show", `${sync}:${UPSTREAM_COMMIT_FILE}`);
  const previous = syncedUpstream(parent, upstream);
  // A fix after the sync commit that drops or changes the record would make the next sync merge from the wrong base.
  const recorded = run("git", ["show", `HEAD:${UPSTREAM_COMMIT_FILE}`]);
  const record = recorded.status === 0 ? recorded.stdout.trim() : undefined;
  const workflows = NodeFS.readdirSync(NodePath.join(root, WORKFLOWS))
    .filter((name) => name !== "fork-ci.yml")
    .filter(
      (name) =>
        !startsAsAllowed(name, NodeFS.readFileSync(NodePath.join(root, WORKFLOWS, name), "utf8")),
    )
    .map((name) => `${WORKFLOWS}/${name}`);
  const summary = {
    sync,
    parent,
    previous,
    upstream,
    commits: Number(git("rev-list", "--count", `${previous}..${upstream}`)),
    conflicts: conflicts(mergeTree(previous, parent, upstream).output),
    keptOut: [
      ...keptOut(git("ls-files", "--deduplicate", "--", ...KEPT_OUT).split("\n")),
      ...keptOutMentions("HEAD"),
    ],
    branch: branchProblems(
      git("log", "--format=%H%x00%P%x00%B%x1e", `${from}..HEAD`),
      upstreamIn(`${from}..HEAD`, upstream),
    ),
    workflows,
    identity: identityLines(
      addedLines(git("diff", "-U0", "--no-color", "--no-renames", from, "HEAD")),
    ),
  };
  process.stdout.write(unlinked(syncSection(summary)));
  // The whole report goes into the PR, so no `#n` in it may link either.
  const privacy = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(root, "scripts/privacy-check.ts"), "--since", from],
    {
      cwd: root,
      stdio: ["inherit", "pipe", "inherit"],
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 1024,
    },
  );
  process.stdout.write(unlinked(privacy.stdout ?? ""));
  if (workflows.length > 0)
    console.error(`\n${workflows.length} workflow(s) start on their own: see above.`);
  if (summary.keptOut.length > 0)
    console.error(
      `\n${summary.keptOut.length} kept-out file(s) or mention(s) came back: see above.`,
    );
  if (summary.branch.length > 0)
    console.error(`\n${summary.branch.length} problem(s) with the branch's commits: see above.`);
  if (record !== upstream)
    console.error(
      `\n${UPSTREAM_COMMIT_FILE} at HEAD is ${record === undefined ? "missing" : record}, not ${upstream}, the sync commit's: restore it.`,
    );
  const failed =
    record !== upstream ||
    workflows.length > 0 ||
    summary.keptOut.length > 0 ||
    summary.branch.length > 0 ||
    privacy.status !== 0;
  process.exitCode = failed ? 1 : 0;
}

const [command, arg, ...rest] = process.argv.slice(2);
if (rest.length > 0 || (command !== "merge" && command !== "report"))
  fail("Usage: upstream-sync.ts merge [<commit>] | report [<base>]");
if (command === "merge") merge(arg);
else report(arg);
