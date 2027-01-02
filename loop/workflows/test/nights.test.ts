// Aristotle's nightly reviews end to end: the workflow file the docs keep, against stand-ins for `gh`
// and the CLI's image, and V3 Studio's reading of what it left on a fake GitHub and a fake Aristotle.
// No real run, key or credit.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import "./globals.ts";
import * as keys from "../lib/keys.ts";
import {
  cameOf,
  compared,
  HOURS_MOST,
  type Known,
  lookedAt,
  openAt,
  settle,
  toldOf,
} from "../lib/night.ts";
import { endsOf, FILE, folderIn, type Job, projectName } from "../lib/nightFile.ts";
import { wakes, world } from "./dispatcher-harness.ts";
import { type FakeProject, fakeGitHub, installAristotle, REPO, sha } from "./harness.ts";

const DOCS = NodePath.join(import.meta.dirname, "../../../docs/operations/10_aristotle-nightly.md");
const WORKFLOW = /```yaml\n([\s\S]*?)```/.exec(NodeFS.readFileSync(DOCS, "utf8"))![1]!;
const FINDS = "Find what changed since the last night that reviewed";
/** Its name in the file before nights went on from any that reviewed. */
const FOUND = "Find what changed since the last night that passed";
const WAITS = "Check that no earlier night is still going on Aristotle";
const COUNTS = "Count this night as reviewed";
const DOWNLOADS = "Download the CLI";
const REVIEWS = "Review the changed code";
const LINK = "https://aristotle.test/projects/p-7";
const EVIDENCE = "head = 8 writes data[8]";
/** What a night says of code it left, in the owner's words. */
const PASSED_OVER =
  "Code that a night doesn't finish is not reviewed again unless it changes or someone starts a run by hand";

const folders: Array<string> = [];
const scratch = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-night-"));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  delete process.env["LOOP_TEST_NIGHT_AGAIN"];
  delete process.env["LOOP_TEST_NIGHT_GOING"];
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

/** The script of the workflow file's step `name`, as GitHub runs it. */
const scriptOf = (name: string) => {
  const lines = WORKFLOW.split("\n");
  const from = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  const run = lines.findIndex((line, at) => at > from && line.trim() === "run: |");
  const indent = " ".repeat(/^ */.exec(lines[run]!)![0].length + 2);
  const end = lines.findIndex((line, at) => at > run && line !== "" && !line.startsWith(indent));
  return lines
    .slice(run + 1, end === -1 ? undefined : end)
    .map((line) => line.slice(indent.length))
    .join("\n");
};

/** What a step runs with in `folder`, where `bin` has the stand-ins. */
const within = (folder: string, env: Readonly<Record<string, string>>) => ({
  cwd: folder,
  env: {
    PATH: `${NodePath.join(folder, "bin")}:/usr/local/bin:/usr/bin:/bin`,
    HOME: folder,
    GITHUB_REPOSITORY: REPO,
    GITHUB_OUTPUT: NodePath.join(folder, "output"),
    ...env,
  },
});
/** Runs that step in `folder`, as GitHub's own shell does. */
const runs = (name: string, folder: string, env: Readonly<Record<string, string>>) => {
  const output = NodePath.join(folder, "output");
  NodeFS.writeFileSync(output, "");
  const ran = NodeChildProcess.spawnSync("bash", ["-e", "-c", scriptOf(name)], {
    encoding: "utf8",
    ...within(folder, env),
  });
  return {
    code: ran.status,
    public: `${ran.stdout}${ran.stderr}`,
    output: NodeFS.readFileSync(output, "utf8").trim(),
  };
};
const program = (folder: string, name: string, script: string) => {
  NodeFS.mkdirSync(NodePath.join(folder, "bin"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "bin", name), `#!/bin/sh\n${script}`, { mode: 0o755 });
};

describe("how a night finds what changed", () => {
  interface Past {
    readonly at: "first" | "second" | "third" | "gone";
    readonly conclusion: string;
    readonly title?: string;
    /** When it was made; days apart by default, all after the second commit. */
    readonly on?: string;
    /**
     * What each of its tries came to: it passed, or counted as a review though red, or neither, or passed
     * and didn't count, as its project has no name to find it by.
     */
    readonly tries?: ReadonlyArray<"passed" | "counted" | "none" | "unnamed">;
    /** From the file before nights went on from any that reviewed, without the step that counts one. */
    readonly old?: true;
  }
  /** A repository of three commits, the first two days old, and the step's run on the last one. */
  const find = (
    past: ReadonlyArray<Past>,
    event = "schedule",
    { since = "", young = false, attempt = "1", adds = undefined as Buffer | undefined } = {},
  ) => {
    const folder = scratch();
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    const commits: Record<string, string> = { gone: "0".repeat(40) };
    // The last one is of just now.
    for (const [name, date] of [
      ["first", "2026-01-01T00:00:00Z"],
      ["second", "2026-01-02T00:00:00Z"],
      ["third", undefined],
    ] as const) {
      const dates =
        date === undefined || young ? {} : { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
      NodeChildProcess.execFileSync(
        "git",
        [
          "-c",
          "user.name=A",
          "-c",
          "user.email=a@b.test",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          name,
        ],
        { cwd: folder, env: { ...process.env, ...dates } },
      );
      commits[name] = git("rev-parse", "HEAD");
    }
    if (adds !== undefined) {
      NodeFS.writeFileSync(Buffer.concat([Buffer.from(`${folder}/`), adds]), "");
      git("add", "-A");
      git(
        "-c",
        "user.name=A",
        "-c",
        "user.email=a@b.test",
        "commit",
        "-q",
        "--amend",
        "-m",
        "third",
      );
      commits["third"] = git("rev-parse", "HEAD");
    }
    // One that no branch has.
    commits["aside"] = git(
      "-c",
      "user.name=A",
      "-c",
      "user.email=a@b.test",
      "commit-tree",
      "-m",
      "aside",
      "HEAD^{tree}",
    );
    const listed = past.map((one, index) => {
      const { at, conclusion, on, tries, old, title = "Aristotle nightly" } = one;
      const createdAt = on ?? new Date(Date.UTC(2026, 0, 9) - index * 86_400_000).toISOString();
      const jobs = (tries ?? [conclusion === "success" ? "passed" : "none"]).map((one, at) => ({
        name: "review",
        run_attempt: at + 1,
        conclusion: one === "passed" || one === "unnamed" ? "success" : "failure",
        steps: [
          {
            name: REVIEWS,
            conclusion: one === "passed" || one === "unnamed" ? "success" : "failure",
          },
          ...(old
            ? []
            : [
                {
                  name: COUNTS,
                  conclusion: one === "none" || one === "unnamed" ? "skipped" : "success",
                },
              ]),
        ],
      }));
      NodeFS.writeFileSync(NodePath.join(folder, `jobs-${index}.json`), JSON.stringify({ jobs }));
      return {
        databaseId: index,
        conclusion,
        headSha: commits[at],
        url: `https://github.test/runs/${index}`,
        createdAt,
        displayTitle: title,
      };
    });
    NodeFS.writeFileSync(NodePath.join(folder, "runs.json"), JSON.stringify(listed));
    // As `gh run list` does: the runs of that status, through the `--jq` it is given.
    program(
      folder,
      "gh",
      `status=; jq=; of=
if [ "$1" = api ]; then of=\${2#*/actions/runs/}; of=\${of%%/*}; fi
while [ $# -gt 0 ]; do
  case "$1" in --status) status=$2; shift ;; --jq) jq=$2; shift ;; esac
  shift
done
if [ -n "$of" ]; then exec /usr/bin/jq -r "$jq" "jobs-$of.json"; fi
/usr/bin/jq -c --arg s "$status" 'map(select(if $s == "" then true elif $s == "completed" then .conclusion != "" else .conclusion == $s end))' runs.json | /usr/bin/jq -r "$jq"
`,
    );
    const ran = runs(FINDS, folder, {
      GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/${FILE}@refs/heads/main`,
      GITHUB_REF_NAME: "main",
      GITHUB_EVENT_NAME: event,
      GITHUB_RUN_ATTEMPT: attempt,
      GITHUB_SHA: commits["third"]!,
      SINCE: since === "" ? "" : commits[since]!,
    });
    const [key, value] = ran.output.split("=");
    const name = Object.entries(commits).find(([, commit]) => commit === value)?.[0];
    return { ...ran, found: ran.output === "" ? null : `${key}=${name ?? value}` };
  };
  const passed = (at: Past["at"]): Past => ({ at, conclusion: "success" });
  /** One that started no review, or whose review broke off. */
  const failed = (at: Past["at"]): Past => ({ at, conclusion: "failure" });
  /** One that refuted a property, or whose run was still going when its job ended. */
  const counted = (at: Past["at"]): Past => ({ ...failed(at), tries: ["counted"] });
  /** As `gh` lists one that hasn't ended. */
  const going = (at: Past["at"]): Past => ({ at, conclusion: "" });
  const chosen: Past = {
    at: "second",
    conclusion: "success",
    title: "Aristotle nightly from a chosen commit",
  };

  it.each([
    ["the last night that passed", [passed("second")], "base=second"],
    [
      "it too while this night is listed, still going",
      [going("third"), passed("second")],
      "base=second",
    ],
    [
      "one that found a fault, or whose run was still going",
      [failed("second"), counted("second"), passed("first")],
      "base=second",
    ],
    [
      "the last that reviewed, past later ones that didn't",
      [failed("second"), passed("first")],
      "base=first",
    ],
    ["the day before the first night, when none has reviewed", [failed("second")], "base=second"],
    [
      "the line of the first night's commit then, not a later one with an older date",
      [failed("first")],
      "base=first",
    ],
    [
      "a night of which any try reviewed",
      [{ ...failed("second"), tries: ["counted", "none"] }, passed("first")],
      "base=second",
    ],
    [
      "the last that counted, past a green one that didn't",
      [{ ...passed("third"), tries: ["unnamed"] }, passed("second")],
      "base=second",
    ],
    [
      "that day also once later nights failed, so what the first one found stays in",
      [failed("second"), { ...failed("second"), on: "2026-01-02T12:00:00Z" }],
      "base=first",
    ],
    [
      "the day before the first night, when main was rewritten without the last that reviewed",
      [counted("gone")],
      "base=second",
    ],
    [
      "the last that main still holds, when it was rewritten since",
      [counted("gone"), counted("first")],
      "base=first",
    ],
    ["no review from a chosen commit", [chosen, passed("first")], "base=first"],
    [
      "an older file's night with no code to review, after one from a chosen commit that failed",
      [
        { ...passed("second"), old: true },
        { ...chosen, at: "first", conclusion: "failure", old: true },
      ],
      "base=second",
    ],
    ["nothing, with no commit since one that passed", [passed("third")], "skip=true"],
    [
      "nothing, with no commit since one that passed before a later try of it didn't review",
      [{ ...failed("third"), tries: ["passed", "none"] }],
      "skip=true",
    ],
  ] as const)("compares with %s", (_, past, found) => {
    const ran = find(past);
    expect([ran.code, ran.found]).toEqual([0, found]);
  });

  it("reviews its commit again when GitHub runs it again", () => {
    const again = find([passed("third"), passed("second")], "schedule", { attempt: "2" });
    expect([again.code, again.found]).toEqual([0, "base=second"]);
  });

  it("stays red with no commit since one that failed, unless it is started by hand", () => {
    expect(find([failed("third"), passed("first")]).found).toBe("base=first");
    const again = find([counted("third"), passed("first")]);
    expect([again.code, again.found]).toEqual([1, null]);
    expect(again.public).toMatch(/No new commits since \S+ failed\./);
    const later = { ...counted("third"), tries: ["passed", "counted"] } as const;
    expect(find([later]).public).toMatch(/No new commits since \S+ failed\./);
    expect(find([counted("third"), passed("first")], "workflow_dispatch").found).toBe("base=first");
    expect(find([passed("third")], "workflow_dispatch", { since: "second" }).found).toBe(
      "base=second",
    );
  });

  it.each([
    [
      "a commit that isn't in main's history",
      [],
      { since: "aside" },
      "isn't in the history of main.",
    ],
    [
      "no night yet and no commit older than a day",
      [],
      { young: true },
      "No commit is older than ",
    ],
    [
      "no night that reviewed in as many runs as it lists",
      Array.from({ length: 1000 }, () => failed("gone")),
      {},
      "No night that reviewed is among the newest 1000 runs.",
    ],
    [
      "a changed file whose name isn't UTF-8",
      [passed("second")],
      { adds: Buffer.from([0x61, 0xff]) },
      "has a name that isn't UTF-8",
    ],
    [
      "a file with a line break in its name",
      [passed("second")],
      { adds: Buffer.from("a\nProject name: b.c") },
      "has a line break in its name",
    ],
  ])("is red, and says so, with %s", (_, past, given, says) => {
    const ran = find(past, "workflow_dispatch", given);
    expect([ran.code, ran.found]).toEqual([1, null]);
    expect(ran.public).toContain(says);
    // As GitHub shows it, after the step's own script.
    const shown = ran.public.replaceAll("::error::", "##[error]");
    const log = `${scriptOf(FINDS)}\n${shown}##[error]Process completed with exit code 1.\n`;
    const steps = [{ name: FINDS, conclusion: "failure" }];
    const end = endsOf([{ name: "review", conclusion: "failure", steps, log }]).changed;
    expect(end.state === "unfinished" && end.why).toContain(says.replace(/\.$/, ""));
  });
});

/** A report of the CLI's. */
const report = (cases: string) =>
  `<?xml version="1.0" ?><testsuites><testsuite><properties><property name="aristotle.project_url" value="${LINK}"/></properties>${cases}</testsuite></testsuites>`;
const HELD = '<testcase name="ring_in_bounds"/>';
const FAILED = `<testcase name="ring_push"><failure message="refuted" type="refuted">Refutation evidence: ${EVIDENCE}</failure></testcase>`;
const ASKED =
  '<testcase name="Aristotle run"><error message="stopped with a question"/></testcase>';
const OPEN = '<testcase name="ring_slow"><skipped message="in progress"/></testcase>';

describe("whether an earlier night is still going", () => {
  const other = {
    name: "shop nightly 3",
    status_name: "RUNNING",
    latest_run_status: "IN_PROGRESS",
  };
  const mine = { ...other, name: `${REPO.split("/")[1]} nightly 6 try 2` };
  /** With `more` on a second page of those at work. */
  const waits = (projects: ReadonlyArray<object> | undefined, more?: ReadonlyArray<object>) => {
    const folder = scratch();
    const page = (name: string, of: object) =>
      NodeFS.writeFileSync(NodePath.join(folder, name), JSON.stringify(of));
    page("listed", { projects, pagination_key: null });
    page("first", { projects, pagination_key: more === undefined ? null : "the next" });
    page("second", { projects: more, pagination_key: null });
    program(
      folder,
      "docker",
      projects === undefined
        ? "exit 3\n"
        : `case "$*" in
  *"--status RUNNING --pagination-key the next "*) cat "${folder}/second" ;;
  *"--status RUNNING "*) cat "${folder}/first" ;;
  *) cat "${folder}/listed" ;;
esac
`,
    );
    return runs(WAITS, folder, { RUNNER_TEMP: folder, IMAGE: "image", ARISTOTLE_API_KEY: "a-key" });
  };
  const idle = { ...mine, status_name: "IDLE" };
  it.each([
    ["no night of it is", [other, { ...idle, latest_run_status: "COMPLETE" }], 0],
    ["one is at work", [other, mine], 1],
    ["one is paused", [{ ...idle, latest_run_status: "PAUSED" }], 0],
    ["one waits for its turn", [{ ...idle, latest_run_status: "QUEUED" }], 1],
    ["one is at work, past the first page", [other], 1, [mine]],
    ["none is on any page", [other], 0, [other]],
    ["Aristotle doesn't say", undefined, 1],
  ] as const)("starts a review only when it knows that none is: %s", (_, projects, code, more?) => {
    const ran = waits(projects, more);
    expect(ran.code).toBe(code);
    expect(ran.public).not.toContain("nightly 6");
    if (code === 0) return;
    const shown = ran.public.replaceAll("::error::", "##[error]");
    const steps = [
      { name: FINDS, conclusion: "success" },
      { name: WAITS, conclusion: "failure" },
      { name: REVIEWS, conclusion: "skipped" },
      { name: COUNTS, conclusion: "skipped" },
    ];
    const log = `${shown}##[error]Process completed with exit code 1.\n`;
    const end = endsOf([{ name: "review", conclusion: "failure", steps, log }]).changed;
    expect(end).toEqual({
      state: "unfinished",
      why: expect.stringMatching(/^it started no review: “.*so this one starts no review/),
    });
  });
});

/** What GitHub gives the review. */
const reviewing = (folder: string, attempt = "1") => ({
  RUNNER_TEMP: folder,
  GITHUB_WORKSPACE: folder,
  GITHUB_STEP_SUMMARY: NodePath.join(folder, "summary"),
  GITHUB_RUN_ID: "7",
  GITHUB_RUN_ATTEMPT: attempt,
  FOLDER: "loop",
  CODE: "src\n",
  PROPERTIES: "40",
  MINUTES: "180",
  IMAGE: "image",
  BASE: "abc",
  ARISTOTLE_API_KEY: "a-key",
});

/** Runs the review with a CLI that exits `code`, printing what only the owner may read, its run then `now`. */
const review = (code: number, xml?: string, prints = "", attempt = "1", now = "COMPLETE") => {
  const folder = scratch();
  const summary = NodePath.join(folder, "summary");
  NodeFS.writeFileSync(summary, "");
  if (xml !== undefined) NodeFS.writeFileSync(NodePath.join(folder, "report"), xml);
  program(
    folder,
    "docker",
    `case "$*" in
  *--dry-run*) exit 2 ;;
  *"aristotle cancel"*) echo "$@" > "${folder}/cancelled"; exit 0 ;;
  *"aristotle rename"*) echo "$@" > "${folder}/renamed"; exit ${prints.includes("no rename") ? 3 : 0} ;;
  *"aristotle show"*) echo '{"task":{"status":"${now}"}}'; exit 0 ;;
esac
echo "$@" > "${folder}/asked"
echo "Full run: ${LINK}"; echo "${EVIDENCE}. ${prints}"; echo "Error: see ${LINK}" >&2
${xml === undefined ? "" : `cat "${folder}/report" > "${folder}/aristotle/results.xml"`}
exit ${code}
`,
  );
  const ran = runs(REVIEWS, folder, reviewing(folder, attempt));
  return {
    ...ran,
    public: `${ran.public}${NodeFS.readFileSync(summary, "utf8")}${ran.output}`,
    asked: NodeFS.readFileSync(NodePath.join(folder, "asked"), "utf8"),
    cancelled: NodeFS.existsSync(NodePath.join(folder, "cancelled")),
    /** What its other calls of the CLI were given last. */
    gave: (call: "cancelled" | "renamed") =>
      NodeFS.readFileSync(NodePath.join(folder, call), "utf8"),
    // What the apps' reader makes of the job, with the line GitHub adds to a step that failed.
    end: endsOf([
      {
        name: "review",
        conclusion: ran.code === 0 ? "success" : "failure",
        steps: [
          { name: FINDS, conclusion: "success" },
          { name: REVIEWS, conclusion: ran.code === 0 ? "success" : "failure" },
          { name: COUNTS, conclusion: ran.output === "reviewed=true" ? "success" : "skipped" },
        ],
        log: `${scriptOf(FINDS)}\n${scriptOf(REVIEWS)}\n${ran.public.replace(/^::(error|notice)::/gm, "##[$1]")}${ran.code === 0 ? "" : `##[error]Process completed with exit code ${ran.code}.\n`}`,
      },
    ]).changed,
  };
};

describe("what a night's job shows", () => {
  it("is counts alone for a refuted property, with no link and no way to set it off", () => {
    const ran = review(1, report(HELD + FAILED + OPEN));
    expect(ran.public).toContain("Properties: 3. Refuted: 1. Errors: 0. No result: 1.");
    for (const kept of ["aristotle.test", "https://", "data[8]", "ring_", "a-key"]) {
      expect(ran.public).not.toContain(kept);
    }
    const counted = { all: 3, refuted: 1, errors: 0 };
    expect(ran.end).toEqual({ state: "finished", passed: false, counted, passes: true });
    expect(ran.asked).toContain(`--name ${projectName(REPO, 7, 1)} --fail-on failure`);
    expect(ran.asked).not.toMatch(/GITHUB|a-key/);
    expect(review(0, report(HELD), "", "2").asked).toContain(
      `--name ${projectName(REPO, 7, 2)} --`,
    );
  });

  it.each([
    [6, { state: "short", code: 6 }],
    [3, { state: "short", code: 3 }],
    [7, { state: "short", code: 7, why: "GitHub's job lost track of its run on Aristotle" }],
    [2, { state: "short", code: 2, why: "Aristotle's program found a mistake in its setup" }],
    // Aristotle can refuse it also once the run goes, which V3 Studio then has to find.
    [5, { state: "short", code: 5, why: "its Aristotle key is missing or was refused" }],
  ] as const)("is the exit code %i alone when it didn't finish", (code, end) => {
    const ran = review(code, undefined, "An organization admin can buy credits at", "1", "FAILED");
    expect(ran.end).toEqual(end);
    expect(ran.public).toContain(`didn't finish (exit code ${code})`);
    expect(ran.public).not.toMatch(/aristotle\.test|data\[8\]|credits/);
  });

  it.each([
    ["its time was up", 8, "IN_PROGRESS"],
    ["Aristotle was out of reach", 3, "IN_PROGRESS"],
  ])("is that the run is still going, and no counts, when %s", (_, code, now) => {
    const ran = review(code, report(HELD), "", "1", now);
    expect(ran.code).toBe(8);
    expect(ran.end).toEqual({ state: "short", code: 8, left: true, passes: true });
    expect(ran.public).toContain("still going on Aristotle, so it has no result yet");
    expect(ran.public).not.toMatch(/Refuted|finished/);
    // V3 Studio alone stops one that has begun.
    expect(ran.cancelled).toBe(false);
    expect(ran.asked).toContain("--timeout 180 --on-timeout leave");
  });

  // The CLI gives 8 for such a run too, where its last look at it failed.
  it.each([6, 8])(
    "is no review when its run still waited for its turn, which it then cancels: %i",
    (code) => {
      const ran = review(code, undefined, "", "1", "QUEUED");
      expect([ran.code, ran.cancelled, ran.output]).toEqual([6, true, ""]);
      expect(ran.end).toEqual({ state: "short", code: 6 });
    },
  );

  // As one that paused just as the job's time was up.
  it.each(["PAUSED", "FAILED"])("is no review that still goes once its run is %s", (now) => {
    const ran = review(8, undefined, "", "1", now);
    expect([ran.code, ran.cancelled, ran.output]).toEqual([3, false, ""]);
    expect(ran.public).toContain("didn't finish (exit code 3)");
    expect(ran.end).toEqual({ state: "short", code: 3 });
  });

  it("leaves no run going that has no name to find it by", () => {
    const named = (more = "") =>
      `\nRun submitted: ${LINK}\nCould not name the project "x", so it keeps the name "y 1"${more}`;
    const ran = review(8, undefined, named(), "1", "IN_PROGRESS");
    expect(ran.end).toMatchObject({ left: true, passes: true });
    expect(ran.gave("renamed")).toContain(`aristotle rename p-7 ${projectName(REPO, 7, 1)}\n`);
    expect(ran.cancelled).toBe(false);
    const gone = review(8, undefined, named("\nno rename"), "1", "IN_PROGRESS");
    expect([gone.code, gone.output]).toEqual([3, ""]);
    expect(gone.gave("cancelled")).toContain("aristotle cancel p-7\n");
    expect(gone.end).toEqual({ state: "short", code: 3 });
    // Also where Aristotle doesn't say how it stands.
    const mute = review(4, undefined, named("\nno rename"), "1", "");
    expect([mute.code, mute.output, mute.cancelled]).toEqual([4, "", true]);
    expect(gone.public).toContain("couldn't get this night's name on Aristotle, so the next night");
  });

  it.each([
    ["passed", 0, ""],
    ["found a fault", 1, ""],
    ["ended out of its sight", 7, "COMPLETE"],
  ])("counts no review that %s in a project without its name", (_, code, now) => {
    const named = `\nRun submitted: ${LINK}\nCould not name the project "x", so it keeps the name "y 1": z`;
    const ran = review(code, report(HELD), named, "1", now);
    expect([ran.code, ran.output]).toEqual([code, "reviewed=true"]);
    expect(ran.gave("renamed")).toContain(`aristotle rename p-7 ${projectName(REPO, 7, 1)}\n`);
    const lost = review(code, report(HELD), `${named}\nno rename`, "1", now);
    expect([lost.code, lost.output, lost.cancelled]).toEqual([code, "", false]);
    expect(lost.public).toContain("couldn't get this night's name on Aristotle, so the next night");
    expect(lost.public).not.toContain(projectName(REPO, 7, 1));
    expect(lost.end).not.toHaveProperty("passes");
  });

  it("takes no file's name for the CLI's own words", () => {
    const files = [
      "Project name: x/a.c",
      "Run submitted: https:/projects/p-8/a.c",
      "x, the run carries on: https:/projects/p-9/a.c",
      "by the name it was uploaded under, p-10.",
    ];
    const log = `\nVerifying 4 file(s):\n${files.map((file) => `  ${file}\n`).join("")}`;
    const ran = review(8, undefined, `${log}Could not name the project "x"`, "1", "IN_PROGRESS");
    const name = projectName(REPO, 7, 1);
    expect(ran.gave("renamed")).toContain(`aristotle rename ${name} ${name}\n`);
  });

  it("finds a run by the name it was uploaded under where the CLI lost sight of it as it began", () => {
    const sent =
      "\nNo answer. Looking for the project by the name it was uploaded under, workspace 3f9a.";
    const ran = review(7, undefined, sent, "1", "IN_PROGRESS");
    expect(ran.end).toMatchObject({ left: true, passes: true });
    expect(ran.gave("renamed")).toContain(
      `aristotle rename workspace 3f9a ${projectName(REPO, 7, 1)}\n`,
    );
    const waits = review(7, undefined, sent, "1", "QUEUED");
    expect([waits.code, waits.output]).toEqual([6, ""]);
    expect(waits.gave("cancelled")).toContain("aristotle cancel workspace 3f9a\n");
    // It found it by itself, and named it.
    const found = `${sent}\nProject name: x\nRun submitted: ${LINK}\nno rename`;
    expect(review(8, undefined, found, "1", "IN_PROGRESS").end).toMatchObject({ left: true });
  });

  it("takes the CLI's word that its run still goes where Aristotle doesn't answer", () => {
    expect(review(8, undefined, "", "1", "").end).toMatchObject({ left: true, passes: true });
  });

  it.each([3, 4, 5, 6, 7, 8])(
    "is a review that ended where the CLI lost sight of it: %i",
    (code) => {
      const ran = review(code, undefined, "", "1", "COMPLETE_WITH_ERRORS");
      const shown = code === 8 ? 3 : code;
      expect([ran.code, ran.cancelled, ran.output]).toEqual([shown, false, "reviewed=true"]);
      expect(ran.public).toContain("ended on Aristotle, but its result didn't get here");
      expect(ran.public).not.toMatch(/Properties|still going|refuted/);
      expect(ran.end).toMatchObject({ state: "short", code: shown, passes: true });
    },
  );

  it("asks for a set number of properties, of the lines that changed in the files it reviews", () => {
    const folder = scratch();
    const at = (name: string) => NodePath.join(folder, "loop/src", name);
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=A", "-c", "user.email=a@b.test", ...args],
        { cwd: folder, encoding: "utf8" },
      ).trim();
    NodeFS.mkdirSync(at(""), { recursive: true });
    git("init", "-q");
    const lines = Array.from({ length: 20 }, (_, n) => `line ${n + 1}\n`);
    const odd = "a $(touch owned) `touch owned` b.c";
    NodeFS.writeFileSync(at(odd), lines.join(""));
    NodeFS.writeFileSync(at("demo.c"), "x\n");
    git("add", ".");
    git("commit", "-qm", "one");
    const base = git("rev-parse", "HEAD");
    // One line changed, to what looks like a diff's own; two gone; two new at the end.
    const next = [lines[0], "++ other.c\n", ...lines.slice(2, 9), ...lines.slice(11), "a\n", "b\n"];
    NodeFS.writeFileSync(at(odd), next.join(""));
    NodeFS.writeFileSync(at("new.c"), "a\nb\n");
    const quoted = 'q"uo\\te.c';
    NodeFS.writeFileSync(at(quoted), "a\n");
    NodeFS.writeFileSync(at("demo.c"), "y\n");
    git("add", ".");
    git("commit", "-qm", "two");
    NodeFS.writeFileSync(
      NodePath.join(folder, "dry"),
      `Verifying 3 file(s):\n  src/${odd}\n  src/${quoted}\n  src/new.c\nDry run: no more\n`,
    );
    program(
      folder,
      "docker",
      `case "$*" in *--dry-run*) cat "${folder}/dry"; exit 0 ;; esac
for one in "$@"; do case "$one" in ARISTOTLE_INSTRUCTIONS=*) printf '%s\n' "$one" > "${folder}/asked" ;; esac; done
`,
    );
    const ran = runs(REVIEWS, folder, { ...reviewing(folder), BASE: base });
    expect(ran.code, ran.public).toBe(0);
    const asked = NodeFS.readFileSync(NodePath.join(folder, "asked"), "utf8");
    expect(asked).toContain("State at most 40 in all");
    expect(asked.slice(asked.indexOf("Changed lines:"))).toBe(
      `Changed lines:\nsrc/${odd}: 2, 9, 19-20\nsrc/${quoted}: 1\nsrc/new.c: 1-2\n`,
    );
    // A name it can't list whole would leave out the files after it, or its own lines; the last one the CLI escapes.
    const breaks = [
      "new.c\nX",
      "line\nbreak.c",
      "line\n  break.c",
      "line\n",
      "\nline.c",
      "a\u2028b.c",
    ];
    for (const broken of breaks) {
      NodeFS.writeFileSync(at(broken), "a\n");
      git("add", "loop");
      git("commit", "-qm", "three");
      const shown = broken.replace("\u2028", "\\u2028");
      for (const names of [
        ["new.c", shown, odd],
        ["new.c", odd, shown],
      ]) {
        const listed = `Verifying 3 file(s):\n${names.map((name) => `  src/${name}\n`).join("")}`;
        NodeFS.writeFileSync(NodePath.join(folder, "dry"), listed);
        runs(REVIEWS, folder, { ...reviewing(folder), BASE: base });
        const unsure = NodeFS.readFileSync(NodePath.join(folder, "asked"), "utf8");
        expect(unsure.slice(unsure.indexOf("Changed lines:"))).toBe(
          "Changed lines:\n(not known)\n",
        );
      }
      git("reset", "-q", "--hard", "HEAD~1");
    }
    expect(NodeFS.existsSync(NodePath.join(folder, "loop/owned"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(folder, "owned"))).toBe(false);
  });

  it("lists no changed lines that are more than a command can take, in any language", () => {
    const folder = scratch();
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=A", "-c", "user.email=a@b.test", ...args],
        { cwd: folder, encoding: "utf8" },
      ).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "one");
    const base = git("rev-parse", "HEAD");
    // Fewer than 60,000 characters, and more than 128 KB.
    const deep = `src/${Array.from({ length: 10 }, () => "環".repeat(80)).join("/")}`;
    NodeFS.mkdirSync(NodePath.join(folder, "loop", deep), { recursive: true });
    const files = Array.from({ length: 65 }, (_, n) => `${deep}/${n}.c`);
    for (const file of files) NodeFS.writeFileSync(NodePath.join(folder, "loop", file), "a\n");
    git("add", ".");
    git("commit", "-qm", "two");
    const listed = `Verifying 65 file(s):\n${files.map((file) => `  ${file}\n`).join("")}`;
    NodeFS.writeFileSync(NodePath.join(folder, "dry"), listed);
    program(
      folder,
      "docker",
      `case "$*" in *--dry-run*) cat "${folder}/dry"; exit 0 ;; esac
for one in "$@"; do case "$one" in ARISTOTLE_INSTRUCTIONS=*) printf '%s\n' "$one" > "${folder}/asked" ;; esac; done
`,
    );
    // As GitHub's machines have it: in it a character isn't a byte.
    const ran = runs(REVIEWS, folder, { ...reviewing(folder), BASE: base, LC_ALL: "C.UTF-8" });
    expect(ran.code, ran.public).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(folder, "asked"), "utf8")).toMatch(
      /Changed lines:\n\(too many to list\)\n$/,
    );
  });

  it.each([
    "This change touched no verifiable source file matching src. Nothing to do.",
    "This change touched only source files matching src that a --blackbox line in aristotle.f leaves out of the upload: src/a.v. Nothing to do.",
  ])("is that there was no code to review, and no counts, where the CLI says: %s", (says) => {
    const ran = review(0, report(""), `\n${says}`);
    expect([ran.code, ran.output]).toEqual([0, "reviewed=true"]);
    expect(ran.public).toContain("There was no code to review");
    expect(ran.public).not.toMatch(/Properties|finished|refuted/);
    expect(ran.end).toEqual({ state: "nothing" });
    // A review that did end well says so, whatever its run wrote.
    const other = review(0, report(HELD), says);
    expect(other.public).toContain("Properties: 1. Refuted: 0.");
    expect(other.end).toMatchObject({ state: "finished", passed: true });
  });

  it("counts a run that stopped for a decision as an error, and as no property", () => {
    const ran = review(1, report(HELD + ASKED));
    expect(ran.public).toContain("Properties: 1. Refuted: 0. Errors: 1. No result: 0.");
    const counted = { all: 1, refuted: 0, errors: 1 };
    expect(ran.end).toEqual({ state: "finished", passed: false, counted, passes: true });
  });

  it("keeps the CLI's exit code when its report can't be read", () => {
    const ran = review(1, `<testsuites>${EVIDENCE}`);
    expect(ran.code).toBe(1);
    expect(ran.end).toMatchObject({ state: "finished", passed: false, counted: null });
    expect(ran.public).not.toMatch(/Properties|Traceback|data\[8\]/);
  });

  it("cancels its run before it ends when GitHub stops it, and counts as no review", async () => {
    const folder = scratch();
    const at = (name: string) => NodePath.join(folder, name);
    for (const pipe of ["up", "killing", "go"]) NodeChildProcess.execFileSync("mkfifo", [at(pipe)]);
    // Told to leave its run when its time is up, the CLI does so when it is stopped too, and takes until `go`.
    program(
      folder,
      "docker",
      `cd "${folder}"
if [ "$1" = kill ]; then echo "$2" >> signals; echo > killing; exit 0; fi
case "$*" in
  *--dry-run*) exit 2 ;;
  *"aristotle cancel"*) echo "$@" > cancelled; exit 1 ;;
  *"aristotle rename"*) echo "$@" > renamed; exit 0 ;;
esac
echo > up; read -r _ < go
echo "Found it; the run carries on: ${LINK}"; exit 8
`,
    );
    NodeFS.writeFileSync(at("output"), "");
    const step = NodeChildProcess.spawn("bash", ["-e", "-c", scriptOf(REVIEWS)], {
      stdio: ["ignore", "pipe", "inherit"],
      ...within(folder, reviewing(folder)),
    });
    let printed = "";
    step.stdout.on("data", (chunk) => (printed += chunk));
    let over = false;
    const ended = new Promise<number | null>((resolve) =>
      step.once("close", (code) => {
        over = true;
        resolve(code);
      }),
    );
    await NodeFSP.readFile(at("up"));
    step.kill("SIGINT");
    await NodeFSP.readFile(at("killing"));
    step.kill("SIGTERM");
    await NodeFSP.writeFile(at("go"), "\n");
    expect(over).toBe(false);
    expect(await ended).toBe(130);
    // By its id, as it can be stopped before the project has its name.
    expect(NodeFS.readFileSync(at("cancelled"), "utf8")).toContain("aristotle cancel p-7\n");
    // Aristotle took no cancel, so V3 Studio has to find it.
    expect(NodeFS.readFileSync(at("renamed"), "utf8")).toContain(
      `aristotle rename p-7 ${projectName(REPO, 7, 1)}\n`,
    );
    expect(NodeFS.readFileSync(at("output"), "utf8")).not.toContain("reviewed");
    expect(NodeFS.readFileSync(at("signals"), "utf8")).toBe("--signal=INT\n");
    expect(printed).toContain("(exit code 130)");
  });

  it("says at its top, as the docs do, what no later night reviews", () => {
    const says = `${PASSED_OVER}.`;
    expect(WORKFLOW.slice(0, WORKFLOW.indexOf("name:"))).toContain(`# ${says}\n`);
    const page = NodeFS.readFileSync(DOCS, "utf8").split("```yaml")[0]!;
    expect(page.replace(/\s+/g, " ")).toContain(says);
    expect(page.replace(/\s+/g, " ")).toContain(`stops it ${HOURS_MOST} hours after it began`);
  });

  it("starts by the clock or by hand alone", () => {
    const on = /^on:\n((?: .*\n)+)/m.exec(WORKFLOW)![1]!;
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((found) => found[1])).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
  });
});

/** A property as Aristotle holds it. */
const property = (name: string, outcome: string, at = "src/ring.rs") => ({
  declaration_id: `d-${name}`,
  name,
  outcome,
  states: "push never writes past the end.",
  at,
  ...(outcome === "refuted" ? { evidence_message: `${EVIDENCE}, see ${LINK}` } : {}),
});
/** The file they are about, whose line 12 is in `push`. */
const RING = `${"\n".repeat(9)}pub fn push(ring: &mut Ring, v: u8) {\n\n    ring.data[ring.head] = v;\n}\n`;

/** How a night's job ended: the code its review exited with, or what came of the step before. */
type How =
  | number
  | "no code"
  | "left"
  | "cancelled"
  | "died"
  | "no new commits"
  | "red before"
  | "one goes on";
/** What its log says where its exit code alone doesn't tell. */
const SAYS: Partial<Record<How, string>> = {
  "red before": "No new commits since https://github.test/runs/1 failed. Run it by hand.",
  "no code": "There was no code to review in what changed, so nothing was checked.",
  left: "The review is still going on Aristotle, so it has no result yet.",
  "one goes on": "An earlier night is still going on Aristotle, so this one starts no review.",
};
interface Past {
  readonly how: How;
  readonly found?: FakeProject["properties"];
  /** How many projects have its name. */
  readonly named?: number;
  /** What they are called instead, from that name. */
  readonly called?: (name: string) => string;
  readonly title?: string;
  /** What its log counts, where not by what Aristotle holds. */
  readonly counts?: string;
  /** How its run ended on Aristotle; COMPLETE by default. */
  readonly ended?: string;
  /** How often it is looked up while that run is still at work. */
  readonly works?: number;
  /** How often it is looked up while that run still waits for its turn. */
  readonly waits?: number;
  readonly task?: FakeProject["task"];
  /** How many hours ago its run on Aristotle began; just now by default. */
  readonly began?: number;
  /** Someone starts another run there as the night's properties are listed. */
  readonly next?: true;
  /** When GitHub made it; just now by default. */
  readonly made?: number;
  /** From the workflow file before nights went on from any that reviewed. */
  readonly old?: true;
  /** GitHub doesn't give its log. */
  readonly mute?: true;
}

const hoursAgo = (now: number, hours: number) => new Date(now - hours * 3_600_000).toISOString();

/** V3 Studio with a project reviewed each night, its GitHub and its Aristotle. */
const studio = async () => {
  const github = await fakeGitHub();
  const folder = scratch();
  const aristotle = installAristotle(folder, { script: [] });
  const fake = NodePath.join(folder, "aristotle-login", "fake.json");
  github.state.files.set(
    `.github/workflows/${FILE}`,
    WORKFLOW.replace("FOLDER: .", "FOLDER: loop"),
  );
  github.state.files.set("loop/src/ring.rs", RING);
  const w = world(
    { runs: 1, wakes: 60 },
    { github: github.config, aristotle: aristotle.config, nightly: true },
  );
  interface Fake {
    projects: Array<object>;
    lookups?: number;
    lookupLimited?: boolean;
    /** Only these lookups are limited, counted from 1. */
    limitedLookups?: ReadonlyArray<number>;
    lookupBlocked?: boolean;
    refusesCancels?: number;
    stopsLate?: boolean;
    calls: ReadonlyArray<ReadonlyArray<string>>;
  }
  const change = (to: (state: Fake) => void) => {
    const state = JSON.parse(NodeFS.readFileSync(fake, "utf8"));
    to(state);
    NodeFS.writeFileSync(fake, JSON.stringify(state));
  };
  /** A night that ended on GitHub just now. */
  const night = Effect.fn("test.night")(function* (id: number, past: Past) {
    const { how, found, named = 1, called = String, title, ended = "COMPLETE", task } = past;
    const { mute, counts, old = false } = past;
    const all = github.state.workflows.get(FILE) ?? { state: "active", runs: [] };
    github.state.workflows.set(FILE, all);
    const refuted = found?.filter(({ outcome }) => outcome === "refuted").length ?? 0;
    const code = how === "left" ? 8 : typeof how === "number" ? how : undefined;
    const now = yield* Clock.currentTimeMillis;
    const green = how === 0 || how === "no code" || how === "no new commits";
    if (mute !== true)
      github.state.logs.set(
        id,
        [
          ...(SAYS[how] === undefined ? [] : [`##[${green ? "notice" : "error"}]${SAYS[how]}`]),
          ...(code !== undefined && code < 2
            ? [
                counts ??
                  `Properties: ${found?.length ?? 0}. Refuted: ${refuted}. Errors: 0. No result: 0.`,
              ]
            : []),
          ...(green ? [] : [`##[error]Process completed with exit code ${code ?? 1}.`]),
          "",
        ].join("\n"),
      );
    change(({ projects, lookups = 0 }) => {
      for (let n = 0; found !== undefined && n < named; n++) {
        projects.push({
          id: `p-${id}-${n}`,
          name: called(projectName(REPO, id, 1)),
          files: {},
          tasks: [],
          ended,
          created: hoursAgo(now, past.began ?? 0),
          ...(past.works === undefined ? {} : { endsAtLookup: lookups + past.works + 1 }),
          ...(past.waits === undefined ? {} : { startsAtLookup: lookups + past.waits + 1 }),
          ...(past.next === undefined ? {} : { nextAtList: hoursAgo(now, 0) }),
          task,
          properties: found,
        });
      }
    });
    const failed = (at: How, otherwise = "success") => (how === at ? "failure" : otherwise);
    const reviewed = how === "left" || how === "no code" || (code !== undefined && code < 2);
    const steps: Job["steps"] = [
      { name: old ? FOUND : FINDS, conclusion: failed("red before") },
      ...(old ? [] : [{ name: WAITS, conclusion: failed("one goes on") }]),
      {
        name: REVIEWS,
        conclusion:
          how === "cancelled"
            ? how
            : how !== "no code" && code === undefined
              ? "skipped"
              : green
                ? "success"
                : "failure",
      },
      ...(old ? [] : [{ name: COUNTS, conclusion: reviewed ? "success" : "skipped" }]),
    ];
    // GitHub lost its machine, so it has no end for any step.
    const shown = how === "died" ? steps.map(({ name }) => ({ name, conclusion: null })) : steps;
    const conclusion = green ? "success" : how === "cancelled" ? how : "failure";
    all.runs.unshift({
      id,
      event: "schedule",
      branch: "main",
      head: sha(`night ${id}`),
      at: past.made ?? now,
      changed: now,
      ...(title === undefined ? {} : { title }),
      jobs: [{ id, name: "review", conclusion, steps: shown }],
    });
  });
  /** The ids of the runs the CLI was told to cancel. */
  const cancels = () => {
    const { calls } = JSON.parse(NodeFS.readFileSync(fake, "utf8")) as Fake;
    return calls.filter(([name]) => name === "cancel").map((call) => call.at(-1));
  };
  return { w, github, night, change, cancels, close: github.close };
};
type Studio = Awaited<ReturnType<typeof studio>>;

/** The dispatcher's first look at the project, and the first look for nights. */
const begun = ({ w }: Studio) =>
  Effect.gen(function* () {
    yield* w.migrate;
    yield* w.serve(
      Effect.gen(function* () {
        yield* w.watch;
        yield* w.restsAt("events/2");
        expect(yield* w.nights).toEqual([]);
      }),
    );
  });
const told = ({ w }: Studio) =>
  wakes(w.turns).filter((turn) => turn.prompt.includes("The nightly review"));
/** How the newest night that was read ended, newest first. */
const ends = (runs: ReadonlyArray<{ readonly status: string; readonly detail: string | null }>) =>
  runs.map(({ status, detail }) => `${status}: ${detail}`);
const PROVED = [
  property("Ring.a", "proved"),
  property("Ring.b", "unresolved"),
  // No property, so in no count.
  { ...property("Ring.Valid", "unresolved"), declaration_type: 2 },
];
const PUSH = [property("Ring.push_in_bounds", "refuted")];

/** A watch whose last night started `hours` before `at`. */
const watchedSince = (at: number, hours: number) => {
  const last = at - hours * 3_600_000;
  return JSON.stringify({ from: at, looked: at, last, waits: last, on: true, read: [] });
};

describe("reading Aristotle's nights", () => {
  it("tells the dispatcher of a fault, and not again the next night, over a restart", async () => {
    const s = await studio();
    const last = Effect.map(s.w.nights, (runs) => ends(runs)[0]);
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 1, found: PUSH });
              expect(yield* last).toBe(
                "completed: 1 new fault. Changed code: 0 of 1 properties proved and 1 refuted",
              );
              yield* s.w.restsAt("events/3");
              expect(told(s)).toHaveLength(1);
            }),
          );
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(2, { how: "red before" });
              expect(yield* last).toMatch(/^completed: Nothing ran, as nothing has changed/);
              yield* s.night(3, { how: 1, found: PUSH });
              expect(yield* last).toMatch(/^completed: 1 fault, at a place known before\./);
              yield* s.w.watch;
              expect(told(s)).toHaveLength(1);
            }),
          );
        }),
      )
      .finally(s.close);
    const prompt = told(s)[0]?.prompt ?? "";
    expect(prompt).toContain('"Ring.push_in_bounds", at "push in loop/src/ring.rs:12"');
    expect(prompt).toContain(EVIDENCE);
    expect(prompt).not.toMatch(/Found in that function before|aristotle\.test/);
  });

  it("finds a fault's line by what it reads, as a conversation project gives no number", async () => {
    const s = await studio();
    const reads = (name: string, source_line: number | null, source_anchor: string) =>
      Object.assign(property(name, "refuted"), { source_line, source_anchor });
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              const found = [
                reads("by what it reads", null, "ring.data[ring.head] = v;"),
                // An edit moved it since Aristotle numbered it.
                reads("moved", 3, "    ring.data[ring.head] = v;"),
                // More than one line reads so, or none.
                reads("by its number", 12, ""),
                reads("nowhere", null, "ring.data[0] = v;"),
              ];
              yield* s.night(1, { how: 1, found });
              expect(yield* s.w.nights).toHaveLength(1);
              yield* s.w.watch;
            }),
          );
        }),
      )
      .finally(s.close);
    const prompt = told(s)[0]?.prompt ?? "";
    for (const name of ["by what it reads", "moved", "by its number"]) {
      expect(prompt).toContain(`"${name}", at "push in loop/src/ring.rs:12"`);
    }
    expect(prompt).toContain('"nowhere", at "loop/src/ring.rs"');
  });

  /** As the night before left it: the fault in `push`, told. */
  const known = (more: object = {}) =>
    JSON.stringify({
      // As it was kept before faults had numbers.
      newest: { made: 0, started: 0 },
      faults: {
        "loop/src/ring.rs#push Ring.push_in_bounds": {
          name: "Ring.push_in_bounds",
          place: "loop/src/ring.rs#push",
          first: "a-run",
          told: "a-run",
          ...more,
        },
      },
    });

  it("marks a fault in other words at a known function, for the dispatcher to judge", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.store(
            keys.nightFaults("example"),
            known({ toldAt: yield* Clock.currentTimeMillis }),
          );
          yield* s.w.serve(
            Effect.gen(function* () {
              // More than one event or the night's page holds.
              const many = Array.from({ length: 12 }, (_, at) =>
                property(`Ring.n${at}`, "refuted"),
              );
              yield* s.night(1, { how: 1, found: many });
              const [read] = yield* s.w.nights;
              expect(read?.detail).toMatch(/^12 faults, all at places known before\./);
              const { steps } = yield* (yield* Workflows.Workflows).get(read!.runId);
              const { points } = steps.find(({ name }) => name === "faults")!;
              expect(points).toHaveLength(12);
              expect(points?.at(-1)).toBe("And 1 more, on Aristotle");
              yield* s.w.restsAt("events/3");
            }),
          );
        }),
      )
      .finally(s.close);
    const prompt = told(s)[0]?.prompt ?? "";
    expect(prompt).toContain('Found in that function before: "Ring.push_in_bounds".');
    for (let at = 0; at < 12; at++) expect(prompt).toContain(`"Ring.n${at}"`);
  });

  it("tells all that a night out of time refuted in one message, as claims to check", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // Two places in turn, as Aristotle lists them.
              const found = Array.from({ length: 50 }, (_, at) =>
                property(`Ring.n${at}`, "refuted", at % 2 === 0 ? "src/ring.rs" : "src/other.rs"),
              );
              yield* s.night(1, { how: 8, found, ended: "CANCELED", old: true });
              expect((yield* s.w.nights)[0]?.detail).toMatch(/^50 new possible faults\./);
              yield* s.w.watch;
            }),
          );
        }),
      )
      .finally(s.close);
    expect(told(s)).toHaveLength(1);
    const prompt = told(s)[0]?.prompt ?? "";
    for (let at = 0; at < 50; at++) expect(prompt).toContain(`"Ring.n${at}"`);
    expect(prompt).toContain(
      "each is only a claim, which may be wrong. Here are the last 10 of them. Fault 41: ",
    );
    expect(prompt.lastIndexOf("loop/src/other.rs")).toBeLessThan(
      prompt.indexOf("loop/src/ring.rs"),
    );
    expect(prompt.match(/propose one ticket for each cause/g)).toHaveLength(1);
  });

  it("waits for a run that is still at work on Aristotle, longer than for no answer", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // The job ran out of time, and its cancel took a while. Without an answer it reads twice.
              yield* s.night(1, { how: 8, found: PUSH, ended: "CANCELED", works: 2, old: true });
              expect((yield* s.w.nights)[0]?.detail).toMatch(/^1 new possible fault\./);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("gives up on one only after several looks in a row without an answer", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              s.change((state) => void (state.limitedLookups = [1, 3]));
              yield* s.night(1, { how: "left", found: PUSH, works: 2 });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: 1 new fault\b/);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("reports a run that outlasted its job once it has ended, as any other", async () => {
    const s = await studio();
    const last = Effect.map(s.w.nights, (runs) => ends(runs)[0]);
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: "left", found: PROVED, works: 1, began: 2 });
              expect(yield* last).toBe(
                "completed: Nothing refuted. Changed code: 1 of 2 properties proved and 1 without a result",
              );
              // Made long ago, and begun only two hours ago: it waited for its turn.
              const now = yield* Clock.currentTimeMillis;
              const task = { started_at: hoursAgo(now, 2) };
              yield* s.night(2, { how: "left", found: PUSH, works: 1, began: 5, task });
              expect(yield* last).toBe(
                "completed: 1 new fault. Changed code: 0 of 1 properties proved and 1 refuted",
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("reports a run whose job was stopped, or which broke off once its job had ended", async () => {
    const s = await studio();
    const last = Effect.map(s.w.nights, (runs) => ends(runs)[0]);
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // Its job was stopped before it could cancel the run.
              const map = [property("Map.get", "refuted", "src/map.rs")];
              yield* s.night(1, { how: "cancelled", found: map, works: 1 });
              expect(yield* last).toMatch(/^completed: 1 new fault\./);
              yield* s.night(2, { how: "cancelled", found: PUSH, ended: "CANCELED" });
              expect(yield* last).toMatch(/not checked, as its job was stopped on GitHub$/);
              // The run broke off after its job had ended.
              yield* s.night(3, { how: "left", found: [], works: 1, ended: "FAILED" });
              expect(yield* last).toBe(
                `stopped: The night is incomplete. Changed code: not checked, as its run failed on Aristotle. It had stated nothing yet. ${PASSED_OVER}`,
              );
              yield* s.night(4, { how: "one goes on" });
              expect(yield* last).toBe(
                "stopped: The night is incomplete. Changed code: not checked, as it started no review: “An earlier night is still going on Aristotle, so this one starts no review”",
              );
              expect(s.cancels()).toEqual([]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("stops a night's run after 3 hours, and says what it left unchecked", async () => {
    const s = await studio();
    const found = [...PROVED, property("Map.get", "unresolved", "src/map.rs")];
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // It refuses the first time.
              s.change((state) => void (state.refusesCancels = 1));
              yield* s.night(1, { how: "left", found, works: 99, began: 4 });
              const [read] = yield* s.w.nights;
              expect(ends([read!])).toEqual([
                `stopped: The night is incomplete. Changed code: not checked, as V3 Studio stopped it after 3 hours. Left unchecked: 3 properties in loop/src/ring.rs and loop/src/map.rs, and any it hadn't stated yet. ${PASSED_OVER}`,
              ]);
              expect(read!.title).toMatch(/Aristotle's night of /);
              expect(s.cancels()).toEqual(["p-1-0-run", "p-1-0-run"]);
              const { steps } = yield* (yield* Workflows.Workflows).get(read!.runId);
              expect(
                steps.filter(({ name }) => name.endsWith("/stop")).map(({ outcome }) => outcome),
              ).toEqual([
                "Its run on Aristotle couldn't be stopped: Error: the server didn't take it",
                "Stopped its run on Aristotle, which had gone on for 3 hours",
              ]);
              yield* s.night(2, { how: "left", found: [...found, ...PUSH], works: 99, began: 4 });
              expect(ends(yield* s.w.nights)[0]).toMatch(
                /^stopped: 1 new possible fault\. The night is incomplete\. .*as V3 Studio stopped it after 3 hours\. Left unchecked: 3 properties/,
              );
              yield* s.w.restsAt("events/3");
            }),
          );
        }),
      )
      .finally(s.close);
    // Whole, however long.
    expect(told(s)[0]?.prompt).toMatch(
      /The night is incomplete: "Changed code: 1 refuted[^"]*Left unchecked: 3 properties in loop\/src\/ring\.rs and loop\/src\/map\.rs[^"]*starts a run by hand"\./,
    );
  });

  it("stops it after 3 hours however its job ended, and with no word from that", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              const goes = { found: PROVED, works: 99, began: 4 };
              yield* s.night(1, { how: "cancelled", ...goes });
              yield* s.night(2, { how: "died", ...goes });
              yield* s.night(3, { how: 3, mute: true, ...goes });
              const all = ends(yield* s.w.nights);
              expect(all).toHaveLength(3);
              for (const one of all) expect(one).toContain("V3 Studio stopped it after 3 hours");
              // The next night covers their code.
              expect(all.join()).not.toContain(PASSED_OVER);
              expect(s.cancels().toSorted()).toEqual(["p-1-0-run", "p-2-0-run", "p-3-0-run"]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("stops no run but a night's own, and says when it can't stop that", async () => {
    const s = await studio();
    const last = Effect.map(s.w.nights, (runs) => runs[0]!);
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // Someone went on in the night's project after it ended, a day ago.
              const task = { created_at: hoursAgo(yield* Clock.currentTimeMillis, 9) };
              yield* s.night(1, { how: "left", found: PROVED, works: 99, began: 30, task });
              expect((yield* last).detail).toContain(
                "not checked, as someone has written or started another run in its project on Aristotle since. V3 Studio can't tell that from the night's own run, so it neither reads nor stops it",
              );
              expect(s.cancels()).toEqual([]);
              s.change((state) => void (state.refusesCancels = 99));
              yield* s.night(2, { how: "left", found: PROVED, works: 99, began: 4 });
              const read = yield* last;
              expect(ends([read])).toEqual([
                `stopped: The night is incomplete. Changed code: not checked, as GitHub's job ended before its run on Aristotle did. V3 Studio couldn't stop its run on Aristotle, which may still use credits: Error: the server didn't take it. ${PASSED_OVER}`,
              ]);
              expect(read.title).toBe("example: a night's run on Aristotle can't be stopped");
              expect(new Set(s.cancels())).toEqual(new Set(["p-2-0-run"]));
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("tells no fault of a project where another run began while it was read", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 1, found: PUSH, began: 1, next: true });
              const [read] = ends(yield* s.w.nights);
              expect(read).toContain("not checked, as someone has written or started another run");
              expect(read).not.toContain("refuted");
              yield* s.w.watch;
              expect(told(s)).toEqual([]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("says that it couldn't stop one that goes on though Aristotle took each stop", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              s.change((state) => void (state.stopsLate = true));
              yield* s.night(1, { how: 5, found: PROVED, works: 99, began: 4 });
              expect(ends(yield* s.w.nights)).toEqual([
                "stopped: The night is incomplete. Changed code: not checked, as its Aristotle key is missing or was refused. V3 Studio couldn't stop its run on Aristotle, which may still use credits: Aristotle still shows it at work",
              ]);
              expect(s.cancels()).toEqual(["p-1-0-run", "p-1-0-run"]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("says that it stopped it also after a restart, and no longer that it can't once it ended", async () => {
    const s = await studio();
    const last = Effect.map(s.w.nights, (runs) => runs[0]!);
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // Cancelled between the look and the stop, as by that stop before a restart.
              const gone = { found: PROVED, ended: "CANCELED", works: 1, began: 4 };
              yield* s.night(1, { how: "left", ...gone });
              expect((yield* last).detail).toContain("as V3 Studio stopped it after 3 hours");
              // It refuses, and then the run ends by itself.
              s.change((state) => void (state.refusesCancels = 1));
              yield* s.night(2, { how: "left", found: PROVED, works: 3, began: 4 });
              const read = yield* last;
              expect(read.detail).toMatch(/^Nothing refuted\./);
              expect(s.cancels()).toEqual(["p-2-0-run"]);
              expect(read.title).toMatch(/^example: Aristotle's night of /);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("doesn't count the time a run waits for its turn, nor stop it then", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              // For longer than V3 Studio tries to stop one.
              yield* s.night(1, { how: "died", found: PUSH, began: 9, waits: 3 });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: 1 new fault\b/);
              expect(s.cancels()).toEqual([]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("stops it when it is up again, where it was down as the 3 hours ended", async () => {
    process.env["LOOP_TEST_NIGHT_GOING"] = "60000";
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.night(1, { how: "left", found: PROVED, works: 99, began: 2 });
          yield* s.w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              const look = { idempotencyKey: "a look" };
              const { runId } = yield* workflows.start(
                "loop-night-watch",
                { scheduledAt: "a look" },
                look,
              );
              yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
              const all = yield* workflows.list({ limit: 100 });
              const reading = all.find((run) => run.workflow === "loop-night")!;
              yield* workflows
                .waitFor(reading.runId, (run) => run.detail === "sleep changed/1/wait")
                .pipe(Effect.timeout("30 seconds"));
              expect(s.cancels()).toEqual([]);
              yield* s.w.minuteKept;
            }),
          );
          const created = hoursAgo(yield* Clock.currentTimeMillis, 20);
          s.change((state) => void Object.assign(state.projects[0]!, { created }));
          yield* s.w.wakeSleepers;
          yield* s.w.serve(
            Effect.gen(function* () {
              expect(ends(yield* s.w.nights)[0]).toContain("as V3 Studio stopped it after 3 hours");
              expect(s.cancels()).toEqual(["p-1-0-run"]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("keeps a fault past a night that passes, and tells it again until it is settled", async () => {
    const s = await studio();
    /** Settles faults as `t3_dispatch` does, and gives what it says. */
    const settling = (
      key: string,
      faults: ReadonlyArray<number>,
      as = "no fault",
      text = "Callers check it",
    ) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const input = { projectId: "project-1", faults, as, text };
        const { runId } = yield* workflows.start("loop-dispatcher-settle", input, {
          idempotencyKey: key,
        });
        return (yield* workflows.waitFor(runId, (run) => run.endedAt !== null)).detail;
      });
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          // Told days ago, and the message lost.
          const day = 24 * 3_600_000;
          yield* s.w.store(
            keys.nightFaults("example"),
            known({ toldAt: (yield* Clock.currentTimeMillis) - 4 * day }),
          );
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 0, found: PROVED });
              yield* s.w.nights;
              yield* s.w.restsAt("events/3");
              expect(told(s)).toHaveLength(1);
              expect(told(s)[0]?.prompt).toContain(
                'The nightly reviews of "example" found a fault that you haven\'t settled. Fault 1: "Ring.push_in_bounds", at "loop/src/ring.rs".',
              );
              const ticket = { title: "Theirs", body: "" };
              const theirs = s.w.file({ ...ticket, key: "GEN-1980", projectId: "p2" });
              expect(yield* settling("theirs", [1], "ticket", theirs)).toBe(
                "Nothing is settled: GEN-1980 isn't one of your project's tickets",
              );
              expect(yield* settling("one", [1, 4])).toBe(
                "Settled fault 1 as no fault. No open fault has the number 4",
              );
              expect(yield* settling("two", [4, 5])).toBe(
                "No open fault has any of the numbers 4 and 5",
              );
              const [kept] = yield* (yield* Workflows.Workflows).stored(
                keys.nightFaults("example"),
              );
              const { faults } = kept!.value as unknown as { faults: Record<string, object> };
              expect(Object.values(faults)).toMatchObject([{ id: 1, settled: { as: "no fault" } }]);
              // Run by hand, a night finds it again.
              yield* s.night(2, { how: 1, found: PUSH });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: 1 fault, at a place known/);
              yield* s.w.restsAt("events/4");
              expect(told(s)[1]?.prompt).toContain(
                "refuted a property of the code on the base branch that you have no open fault for.",
              );
              expect(told(s)[1]?.prompt).toContain(
                'You settled it before as "no fault: Callers check it".',
              );
              const own = s.w.file({ ...ticket, key: "GEN-1981" });
              expect(yield* settling("own", [1], "ticket", own)).toBe(
                "Settled fault 1 as a ticket",
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("tells again of a fault no one settled also while a night's run goes on", async () => {
    process.env["LOOP_TEST_NIGHT_GOING"] = "60000";
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          const toldAt = (yield* Clock.currentTimeMillis) - 4 * 24 * 3_600_000;
          yield* s.w.store(
            keys.nightFaults("example"),
            known({ toldAt, was: "turned down: Too rare" }),
          );
          yield* s.night(1, { how: "died", found: PROVED, waits: 99 });
          yield* s.w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              const look = { idempotencyKey: "a look" };
              const at = { scheduledAt: "a look" };
              const { runId } = yield* workflows.start("loop-night-watch", at, look);
              yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
              yield* s.w.restsAt("events/3");
              const all = yield* workflows.list({ limit: 100 });
              expect(all.find((run) => run.workflow === "loop-night")?.endedAt).toBeNull();
              expect(told(s)[0]?.prompt).toContain(
                'You settled it before as "turned down: Too rare".',
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("reads nights found in one look one after the other, the oldest first", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          const now = yield* Clock.currentTimeMillis;
          yield* s.w.serve(
            Effect.gen(function* () {
              // GitHub gives the newest first.
              yield* s.night(1, { how: 0, found: PROVED, made: now - 2 * 3_600_000 });
              yield* s.night(2, { how: 1, found: PUSH, made: now - 3_600_000 });
              expect(ends(yield* s.w.nights)).toEqual([
                "completed: 1 new fault. Changed code: 0 of 1 properties proved and 1 refuted",
                "completed: Nothing refuted. Changed code: 1 of 2 properties proved and 1 without a result",
              ]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  const unchecked = (why: string) =>
    `stopped: The night is incomplete. Changed code: not checked, as ${why}`;
  const paused = (why: string) =>
    unchecked(
      `its run is paused on Aristotle until you resume or cancel it, as ${why}. If you resume it, V3 Studio neither stops it nor reports it, and no night starts a review until it ends. It had stated nothing yet`,
    );
  const spent = { output_summary: "Aristotle paused: monthly credit budget reached." };
  const short = (budget_failure_reason_name: string) => ({
    how: 3,
    found: [],
    ended: "OUT_OF_BUDGET",
    task: { budget_failure_reason_name },
  });
  // A few at a time, as each night takes the engine a while.
  it.each<readonly [string, ReadonlyArray<readonly [Past, string]>]>([
    [
      "its run got no further",
      [
        [
          short("OUT_OF_CREDITS"),
          unchecked("Aristotle had no credits left for it. It had stated nothing yet"),
        ],
        [
          short("TRIAL_CREDIT_CONCURRENCY_LIMIT"),
          unchecked(
            "another of your projects was running on Aristotle, and free credits allow one at a time. It had stated nothing yet",
          ),
        ],
        [{ how: 3, found: [], ended: "PAUSED" }, paused("it stopped to ask whether to go on")],
        [
          { how: 3, found: [], ended: "PAUSED", task: spent },
          paused("its run on Aristotle used up what it may use"),
        ],
      ],
    ],
    [
      "its job says so, or its run can't be told",
      [
        [{ how: 3 }, unchecked("it didn't finish (exit code 3)")],
        [{ how: 6 }, unchecked("it didn't finish (exit code 6)")],
        [
          { how: 0, found: PROVED, named: 2 },
          unchecked(
            `Aristotle has more than one run by the name the night gave it. ${PASSED_OVER}`,
          ),
        ],
        // It stated nothing, and its project is gone.
        [
          { how: 0, counts: "Properties: 0. Refuted: 0. Errors: 0. No result: 0." },
          unchecked(
            `Aristotle shows V3 Studio no run by the name the night gave it. ${PASSED_OVER}`,
          ),
        ],
        // It started none, and its job says why.
        [{ how: 2 }, unchecked("Aristotle's program found a mistake in its setup")],
        [{ how: 5 }, unchecked("its Aristotle key is missing or was refused")],
        // Another project has its name in another case, which the CLI then shows.
        [
          { how: 1, found: PUSH, called: (name) => name.toUpperCase() },
          unchecked(
            `Aristotle shows V3 Studio no run by the name the night gave it. ${PASSED_OVER}`,
          ),
        ],
        [
          { how: 1 },
          unchecked(
            `Aristotle shows V3 Studio no run by the name the night gave it. ${PASSED_OVER}`,
          ),
        ],
      ],
    ],
    [
      "its run came to less than the whole",
      [
        [
          { how: 8, found: PROVED, ended: "CANCELED", old: true },
          unchecked(
            "it ran out of time. Left unchecked: 2 properties in loop/src/ring.rs, and any it hadn't stated yet",
          ),
        ],
        // Aristotle ended well, and stated nothing of the code.
        [
          { how: 0, found: [] },
          `stopped: Nothing was checked. Changed code: Aristotle stated nothing about it. ${PASSED_OVER}`,
        ],
        // With a question alone, and nothing refuted: the count leaves out what it reached.
        [
          {
            how: 1,
            found: PROVED,
            counts: "Properties: 0. Refuted: 0. Errors: 1. No result: 0.",
          },
          `stopped: The night is incomplete. Changed code: 1 of 2 properties proved and 1 without a result. Aristotle stopped with questions only you can answer. ${PASSED_OVER}`,
        ],
      ],
    ],
  ])("says why a night didn't finish, and never that it found nothing: %s", async (_, nights) => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              for (const [index, [given]] of nights.entries()) yield* s.night(index + 1, given);
              expect(ends(yield* s.w.nights).toSorted()).toEqual(
                nights.map(([, says]) => says).toSorted(),
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("goes by Aristotle where GitHub's job can't say", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          const last = Effect.map(s.w.nights, (runs) => ends(runs)[0]);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 1, found: PUSH, mute: true });
              expect(yield* last).toMatch(/^completed: 1 new fault\./);
              yield* s.night(2, { how: 3, mute: true });
              expect(yield* last).toBe(
                "stopped: The night is incomplete. Changed code: not checked, as its job failed, and its log can't be read",
              );
              const output_summary = "take fails.\n## Aristotle stopped before finishing\n";
              const asked = { ended: "COMPLETE_WITH_ERRORS", task: { output_summary } };
              const queue = [property("Queue.take", "refuted", "src/queue.rs")];
              yield* s.night(3, { how: 1, found: queue, mute: true, ...asked });
              expect(yield* last).toMatch(
                /^stopped: 1 new fault\..*Aristotle stopped with questions only you can answer\. Code that/,
              );
              // Its results never came through to the job.
              const map = [property("Map.get", "refuted", "src/map.rs")];
              yield* s.night(4, { how: 3, found: map });
              expect(yield* last).toMatch(/^completed: 1 new fault\./);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("goes by Aristotle where a night's run broke off, and says so where that doesn't answer", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          const last = Effect.map(s.w.nights, (runs) => ends(runs)[0]);
          yield* s.w.serve(
            Effect.gen(function* () {
              const set = [property("Set.a", "proved"), property("Set.b", "refuted", "src/set.rs")];
              yield* s.night(5, { how: 1, found: set, ended: "FAILED" });
              expect(yield* last).toBe(
                `stopped: 1 new fault. The night is incomplete. Changed code: 1 refuted, and the rest not checked, as its run failed on Aristotle. Left unchecked: 1 property in loop/src/ring.rs, and any it hadn't stated yet. ${PASSED_OVER}`,
              );
              // A night that the time budget cut: the job cancelled its run, and nothing in it was checked.
              const cut = {
                found: [property("Cut.a", "refuted", "src/cut.rs")],
                ended: "CANCELED",
              };
              yield* s.night(7, { how: 8, ...cut, old: true });
              expect(yield* last).toBe(
                "stopped: 1 new possible fault. The night is incomplete. Changed code: 1 refuted, which Aristotle didn't confirm, and the rest not checked, as it ran out of time. It had stated nothing else yet",
              );
              // So may one be whose job can't say why its run broke off.
              const lost = {
                found: [property("Lost.a", "refuted", "src/lost.rs")],
                ended: "FAILED",
              };
              yield* s.night(8, { how: 3, ...lost });
              expect(yield* last).toBe(
                "stopped: 1 new possible fault. The night is incomplete. Changed code: 1 refuted, which Aristotle didn't confirm, and the rest not checked, as its run failed on Aristotle. It had stated nothing else yet",
              );
              // Nor is a proxy's refusal Aristotle's word that it has none.
              s.change((state) => void (state.lookupBlocked = true));
              yield* s.night(6, { how: 3 });
              expect(yield* last).toMatch(
                /^stopped: .*not checked, as it didn't finish \(exit code 3\)\. V3 Studio couldn't read its run on Aristotle: ./,
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("says that there was no code to review, and once that a night is missing, and why", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: "no new commits" });
              // New commits, with none to the code: the review starts no run on Aristotle.
              yield* s.night(2, { how: "no code" });
              // An older file's night says then that it refuted nothing.
              yield* s.night(3, { how: 0, old: true });
              expect(ends(yield* s.w.nights).toSorted()).toEqual([
                "completed: Nothing was checked. Aristotle shows no run for the night, as when there was no code to review",
                "completed: There was no new code to review",
                "completed: There was no new code to review",
              ]);
            }),
          );
          const at = yield* Clock.currentTimeMillis;
          yield* s.w.store(keys.nightWatch("example"), watchedSince(at, 31));
          s.github.state.workflows.clear();
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.w.nights;
              const all = ends(yield* s.w.nights);
              expect(all).toHaveLength(4);
              expect(all[0]).toBe(
                `stopped: No night ran: the repository has no ${FILE} on GitHub yet`,
              );
            }),
          );
          // Then it is there, and the owner switched it off.
          yield* s.w.store(keys.nightWatch("example"), watchedSince(at, 32));
          s.github.state.workflows.set(FILE, { state: "disabled_manually", runs: [] });
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.w.nights;
              expect(ends(yield* s.w.nights).slice(0, -4)).toEqual([
                "completed: The nightly workflow is switched off on GitHub, so no night runs",
              ]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("goes on reading after a restart, and tells of its fault once", async () => {
    process.env["LOOP_TEST_NIGHT_AGAIN"] = "60000";
    process.env["LOOP_TEST_NIGHT_GOING"] = "60000";
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.night(1, { how: 1, found: PUSH });
          s.change((state) => void (state.lookupLimited = true));
          yield* s.w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              const look = { idempotencyKey: "a look" };
              const at = { scheduledAt: "a look" };
              const { runId } = yield* workflows.start("loop-night-watch", at, look);
              yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
              const all = yield* workflows.list({ limit: 100 });
              const reading = all.find((run) => run.workflow === "loop-night")!;
              yield* workflows
                .waitFor(reading.runId, (run) => run.detail === "sleep changed/1/wait")
                .pipe(Effect.timeout("30 seconds"));
              // A later one waits for it, so that they are compared in order.
              yield* s.night(2, { how: 0, found: PROVED });
              const next = yield* workflows.start(
                "loop-night-watch",
                { scheduledAt: "another" },
                { idempotencyKey: "another" },
              );
              const looked = yield* workflows.waitFor(next.runId, (run) => run.endedAt !== null);
              expect(looked.status).toBe("skipped");
              yield* s.w.minuteKept;
            }),
          );
          s.change((state) => void (state.lookupLimited = false));
          yield* s.w.wakeSleepers;
          yield* s.w.serve(
            Effect.gen(function* () {
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: 1 new fault\./);
              yield* s.w.watch;
              yield* s.w.nights;
              yield* s.w.watch;
            }),
          );
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.w.watch;
              yield* s.w.dispatcherRun;
              const state = yield* (yield* Workflows.Workflows).stored(
                keys.dispatcherWatched("example"),
              );
              const { next } = state[0]!.value as unknown as { readonly next: number };
              // One event for the project's first look, and one for the fault.
              expect(next).toBe(3);
            }),
          );
        }),
      )
      .finally(s.close);
  });
});

describe("the parts of reading a night", () => {
  it("names a fault as found before only once the dispatcher was told of it", () => {
    const fault = { name: "a", file: "r.rs", line: 1, within: "push", states: "", why: "" };
    const first = compared({ faults: {} }, [fault], "run-1");
    const other = { ...fault, name: "b" };
    // Its dispatcher was off that night.
    const second = compared(first.next, [fault, other], "run-2");
    expect(second.untold.map(({ name, before }) => [name, before])).toEqual([
      ["a", []],
      ["b", []],
    ]);
    const told = toldOf(first.next, ["r.rs#push a"], { told: "run-1", toldAt: 0 });
    const third = compared(told, [fault, other], "run-2");
    expect(third.untold.map(({ name, before }) => [name, before])).toEqual([["b", ["a"]]]);
  });

  it("doesn't take a fault for one of before where no function is known, and names its file's", () => {
    const fault = { name: "a", file: "r.rs", line: 1, within: null, states: "", why: "" };
    const { next } = compared(
      { faults: {} },
      [fault, { ...fault, name: "c", file: "s.rs" }],
      "run-1",
    );
    const known = toldOf(next, Object.keys(next.faults), { told: "run-1", toldAt: 0 });
    const later = compared(known, [{ ...fault, name: "b" }], "run-2");
    expect(later.fresh).toBe(1);
    expect(later.untold).toMatchObject([{ before: ["a"], near: "file" }]);
    // Then its function is known: the same words are the same fault, and others may be.
    const found = { ...fault, within: "push" };
    const named = compared(known, [found, { ...found, name: "b" }], "run-2");
    expect([named.fresh, named.untold.length]).toEqual([1, 1]);
    expect(named.untold).toMatchObject([{ name: "b", before: ["a"], near: "file" }]);
    const back = compared(
      { faults: { "r.rs#push a": { ...next.faults["r.rs# a"]!, place: "r.rs#push" } } },
      [fault],
      "x",
    );
    expect([back.fresh, Object.keys(back.next.faults)]).toEqual([0, ["r.rs#push a"]]);
  });

  it("tells an open fault again after three days, and a settled one only once it is found again", () => {
    const fault = { name: "a", file: "r.rs", line: 1, within: "push", states: "", why: "" };
    const day = 24 * 3_600_000;
    const { next } = compared({ faults: {} }, [fault, { ...fault, name: "b" }], "run-1");
    const due = (known: Known, now: number) => openAt(known, now).due.map(([, { id }]) => id);
    expect(due(next, 0)).toEqual([1, 2]);
    const told = toldOf(next, Object.keys(next.faults), { told: "run-1", toldAt: day });
    expect([due(told, 3 * day), due(told, 5 * day)]).toEqual([[], [1, 2]]);
    const as = { as: "turned down", text: "Too rare", at: day } as const;
    const settled = settle(told, [1, 7], as);
    expect([settled.done, settled.unknown, due(settled.next, 5 * day)]).toEqual([[1], [7], [2]]);
    // Settled the same again, as by a step a restart runs again, it is done; not as something else.
    const again = settle(settled.next, [1], { ...as, at: 2 * day });
    expect([again.done, again.next]).toEqual([[1], settled.next]);
    expect(settle(settled.next, [1], { ...as, as: "no fault" }).unknown).toEqual([1]);
    // The same night's step run again leaves it settled.
    expect(compared(settled.next, [fault], "run-1").untold).toEqual([]);
    const back = compared(settled.next, [fault], "run-2");
    expect(back.untold).toMatchObject([{ id: 1, was: "turned down: Too rare" }]);
    expect(due(back.next, 2 * day)).toEqual([1]);
    // Kept for when it is told of, where no dispatcher was there.
    expect(openAt(back.next, 0).due[0]?.[1].was).toBe("turned down: Too rare");
    expect(compared(back.next, [{ ...fault, name: "c" }], "run-3").untold[0]?.id).toBe(3);
  });

  it("follows the run of a job that was stopped or broke off once its review had begun", () => {
    const job = (conclusion: string, review: string): Job => ({
      name: "review",
      conclusion,
      steps: [
        { name: FINDS, conclusion: "success" },
        { name: REVIEWS, conclusion: review },
      ],
    });
    const why = "its job was stopped on GitHub";
    expect(endsOf([job("cancelled", "cancelled")]).changed).toEqual({
      state: "short",
      code: null,
      why,
    });
    expect(endsOf([job("cancelled", "skipped")]).changed).toEqual({ state: "unfinished", why });
    expect(endsOf([job("timed_out", "cancelled")]).changed.state).toBe("short");
    // GitHub lost the machine, and names no end for the steps, or shows none, or no job.
    const broke = { state: "short", code: null, why: "its job broke off on GitHub" };
    const dead = { name: "review", conclusion: "failure" };
    expect(endsOf([{ ...dead, steps: [{ name: REVIEWS, conclusion: null }] }]).changed).toEqual(
      broke,
    );
    expect(endsOf([{ ...dead, steps: [] }]).changed).toEqual(broke);
    expect(endsOf([]).changed.state).toBe("short");
  });

  it("says of an older file's night too that no later one covers its code", () => {
    const end = (conclusion: string, steps: Job["steps"]) =>
      endsOf([{ name: "review", conclusion, steps, log: "" }]).changed;
    const checked = { name: REVIEWS, conclusion: "success" };
    expect(end("success", [checked])).toHaveProperty("passes", true);
    expect(end("success", [checked, { name: COUNTS, conclusion: "skipped" }])).not.toHaveProperty(
      "passes",
    );
    expect(end("failure", [{ ...checked, conclusion: "failure" }])).not.toHaveProperty("passes");
  });

  it("drops what a run refuted that was cut short only where the next night covers its code", () => {
    const one = { id: "1", name: "a", states: "", why: "", file: null, line: null, anchor: "" };
    const properties = [{ ...one, outcome: "refuted" as const }];
    const run = { state: "ended", url: null, summary: "", asks: false, properties } as const;
    const came = (passes: object) => {
      const ended = { state: "short", code: null, why: "its job was stopped on GitHub" } as const;
      return cameOf({ ...ended, ...passes }, { ...run, cut: "cancelled" }, () => undefined, ".");
    };
    expect(came({}).state).toBe("unfinished");
    expect(came({ passes: true })).toMatchObject({ state: "checked", faults: [{ name: "a" }] });
  });

  it("reads each try of a night, also one that GitHub ran again before a look", () => {
    const hour = 3_600_000;
    const now = 1000 * hour;
    const was = { from: 0, looked: now, last: 0, waits: now, on: true, read: [] };
    const again = { id: 1, attempt: 2, done: false, createdAt: now - hour, updatedAt: now };
    const first = lookedAt(was, [again], now, "none");
    expect(first.ended).toMatchObject({ id: 1, attempt: 1 });
    expect(lookedAt(first.next, [again], now, "none").ended).toBeUndefined();
    const second = lookedAt(first.next, [{ ...again, done: true }], now, "none");
    expect(second.ended).toMatchObject({ id: 1, attempt: 2 });
    expect(second.next.read).toEqual(["1.1", "1.2"]);
    // A night of long ago too, as after the setting was off.
    const old = { ...again, done: true, attempt: 1, createdAt: hour, updatedAt: 2 * hour };
    const late = 90 * 24 * hour;
    expect(lookedAt({ ...was, looked: hour }, [old], late, "none").ended).toMatchObject({ id: 1 });
    // Not one from before anyone looked.
    expect(lookedAt({ ...was, from: now }, [again], now, "none").ended).toBeUndefined();
  });

  it("takes only the review's own exit code for what it came to", () => {
    const job = (failed: string): Job => ({
      name: "review",
      conclusion: "failure",
      steps: [FINDS, DOWNLOADS, REVIEWS].map((name, at, all) => ({
        name,
        conclusion: name === failed ? "failure" : at < all.indexOf(failed) ? "success" : "skipped",
      })),
      // GitHub prints each step's script before what it says.
      log: `${scriptOf(FINDS)}\n##[error]Process completed with exit code 1.\n`,
    });
    for (const name of [FINDS, DOWNLOADS, REVIEWS]) expect(WORKFLOW).toContain(`- name: ${name}\n`);
    expect(endsOf([job(REVIEWS)]).changed.state).toBe("finished");
    expect(endsOf([job(DOWNLOADS)]).changed.state).toBe("unfinished");
    expect(endsOf([job(FINDS)]).changed.state).toBe("unfinished");
    // Without the log no code is known, so none is taken for a run out of time.
    const counted = [...job(REVIEWS).steps, { name: COUNTS, conclusion: "success" }];
    expect(endsOf([{ ...job(REVIEWS), steps: counted, log: undefined }]).changed).toEqual({
      state: "short",
      code: null,
      passes: true,
    });
    const green = { ...job(""), conclusion: "success", log: "" };
    const other = { ...green, steps: [{ name: "Another name", conclusion: "success" }] };
    expect(endsOf([green]).changed.state).toBe("nothing");
    expect(endsOf([other]).changed.state).toBe("unfinished");
    const none = "##[error]No new commits since https://github.test/runs/1 failed. Run it by hand.";
    expect(endsOf([{ ...job(FINDS), log: none }]).changed.state).toBe("stands");
  });

  it("takes the folder a file sends, and the whole repository where it names none", () => {
    expect(folderIn(WORKFLOW)).toBe(".");
    expect(folderIn(WORKFLOW.replace("FOLDER: .", 'FOLDER: "loop" # its Rust'))).toBe("loop");
    expect(folderIn("name: Aristotle nightly\n")).toBe(".");
    expect(folderIn("  FOLDER: ./loop/\n")).toBe("loop");
    expect(folderIn("  FOLDER: ./\n")).toBe(".");
    for (const given of ['"my src"', "'my src' # its C", "my src # its C", "my src"]) {
      expect(folderIn(`  FOLDER: ${given}\n`)).toBe("my src");
    }
    expect(folderIn("  FOLDER: c#\n")).toBe("c#");
  });

  it("misses a night 30 hours after the last, once for each reason, and none while no one looked", () => {
    const hour = 3_600_000;
    const then = 1000 * hour;
    const last = then - 31 * hour;
    const was = { from: 0, looked: then - hour, last, waits: last, on: true, read: [] };
    const first = lookedAt(was, [], then, "off");
    expect(first.missing).toEqual({ last, waits: last });
    expect(lookedAt(first.next, [], then + hour, "off").missing).toBeNull();
    // Told once, until the reason is another or a night came.
    const second = lookedAt(first.next, [], then + 24 * hour, "off");
    expect(second.missing).toBeNull();
    // Still since the last that started, though another was missed.
    const gone = lookedAt(second.next, [], then + 48 * hour, "gone").missing;
    expect(gone?.last).toBe(last);
    expect(gone?.waits).toBeGreaterThan(last);
    // No one looks for more than a day at a time below, as that alone would say nothing is missing.
    const at = then + 40 * hour;
    // GitHub not answering isn't a night missing, until it hasn't for as long.
    const mute = lookedAt(was, undefined, then, "unread");
    expect(mute).toEqual({ ended: undefined, missing: null, next: was });
    const later = lookedAt(was, undefined, then + 30 * hour, "unread");
    expect(later.missing?.last).toBe(was.looked);
    expect(lookedAt(later.next, undefined, then + 90 * hour, "unread").missing).toBeNull();
    const night = { id: 1, attempt: 1, done: true, createdAt: at, updatedAt: at };
    const third = lookedAt(second.next, [night], at, "off");
    const fourth = lookedAt(third.next, [night], at + 20 * hour, "off");
    expect(lookedAt(fourth.next, [night], at + 31 * hour, "off").missing).not.toBeNull();
    // Nor while one is still going, as an old one that someone ran again.
    const going = lookedAt(
      fourth.next,
      [{ ...night, attempt: 2, done: false }],
      at + 31 * hour,
      "off",
    );
    expect(going.missing).toBeNull();
    expect(lookedAt(going.next, [night], at + 32 * hour, "off").missing?.last).toBe(at);
    // Switched off, then on again: the next is due a day later, not at once.
    const off = lookedAt(was, [], then, "off", { on: false });
    expect(off.missing?.last).toBe(last);
    const still = lookedAt(off.next, [], then + 20 * hour, "off", { on: false });
    expect(still.missing).toBeNull();
    const on = lookedAt(still.next, [], then + 44 * hour, "none");
    expect(on.missing).toBeNull();
    const more = lookedAt(on.next, [], then + 68 * hour, "none");
    expect(more.missing).toBeNull();
    expect(lookedAt(more.next, [], then + 75 * hour, "none").missing).not.toBeNull();
    // Also where it was off for less than it takes to say so.
    const fresh = { ...was, last: then - 12 * hour, waits: then - 12 * hour };
    const short = lookedAt(fresh, [], then, "off", { on: false });
    const again = lookedAt(short.next, [], then + 10 * hour, "none");
    expect(lookedAt(again.next, [], then + 20 * hour, "none").missing).toBeNull();
    const long = then - 400 * hour;
    const away = { ...was, looked: long, last: long, waits: long };
    const back = lookedAt(away, [], then, "off");
    expect(back.missing).toBeNull();
    const day = lookedAt(back.next, [], then + 24 * hour, "off");
    expect(day.missing).toBeNull();
    expect(lookedAt(day.next, [], then + 31 * hour, "off").missing).not.toBeNull();
  });
});
