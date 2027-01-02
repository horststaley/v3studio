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
import { compared, lookedAt } from "../lib/night.ts";
import { endsOf, FILE, folderIn, type Job, projectName } from "../lib/nightFile.ts";
import { wakes, world } from "./dispatcher-harness.ts";
import { type FakeProject, fakeGitHub, installAristotle, REPO, sha } from "./harness.ts";

const DOCS = NodePath.join(import.meta.dirname, "../../../docs/operations/10_aristotle-nightly.md");
const WORKFLOW = /```yaml\n([\s\S]*?)```/.exec(NodeFS.readFileSync(DOCS, "utf8"))![1]!;
const FINDS = "Find what changed since the last night that passed";
const DOWNLOADS = "Download the CLI";
const REVIEWS = "Review the changed code";
const LINK = "https://aristotle.test/projects/p-7";
const EVIDENCE = "head = 8 writes data[8]";

const folders: Array<string> = [];
const scratch = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-night-"));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  delete process.env["LOOP_TEST_NIGHT_AGAIN"];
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
    /** When its latest attempt started; when it was made by default. */
    readonly tried?: string;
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
    const listed = past.map(({ at, conclusion, on, tried, title = "Aristotle nightly" }, index) => {
      const createdAt = on ?? new Date(Date.UTC(2026, 0, 9) - index * 86_400_000).toISOString();
      return {
        conclusion,
        headSha: commits[at],
        url: `https://github.test/runs/${index}`,
        createdAt,
        startedAt: tried ?? createdAt,
        displayTitle: title,
      };
    });
    NodeFS.writeFileSync(NodePath.join(folder, "runs.json"), JSON.stringify(listed));
    // As `gh run list` does: the runs of that status, through the `--jq` it is given.
    program(
      folder,
      "gh",
      `status=; jq=
while [ $# -gt 0 ]; do
  case "$1" in --status) status=$2; shift ;; --jq) jq=$2; shift ;; esac
  shift
done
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
  const failed = (at: Past["at"]): Past => ({ at, conclusion: "failure" });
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
      "the last that passed, past later ones that failed",
      [failed("second"), passed("first")],
      "base=first",
    ],
    ["the day before the first night, when none has passed", [failed("second")], "base=second"],
    [
      "the line of the first night's commit then, not a later one with an older date",
      [failed("first")],
      "base=first",
    ],
    [
      "the pass before one that a later attempt at its commit took back",
      [passed("second"), { ...failed("second"), tried: "2026-01-10T00:00:00Z" }, passed("first")],
      "base=first",
    ],
    [
      "that day also once later nights failed, so what the first one found stays in",
      [failed("second"), { ...failed("second"), on: "2026-01-02T12:00:00Z" }],
      "base=first",
    ],
    [
      "the day before the last that passed, when main was rewritten",
      [passed("gone")],
      "base=second",
    ],
    ["no pass of a review from a chosen commit", [chosen, passed("first")], "base=first"],
    ["nothing, with no commit since one that passed", [passed("third")], "skip=true"],
  ] as const)("compares with %s", (_, past, found) => {
    const ran = find(past);
    expect([ran.code, ran.found]).toEqual([0, found]);
  });

  it("reviews its commit again when GitHub runs it again", () => {
    const again = find([passed("third"), passed("second")], "schedule", { attempt: "2" });
    expect([again.code, again.found]).toEqual([0, "base=second"]);
  });

  it("stays red with no commit since one that failed, unless it is started by hand", () => {
    const again = find([failed("third"), passed("first")]);
    expect([again.code, again.found]).toEqual([1, null]);
    expect(again.public).toMatch(/No new commits since \S+ failed\./);
    expect(find([failed("third"), passed("first")], "workflow_dispatch").found).toBe("base=first");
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
      "no pass in as many runs as it lists",
      Array.from({ length: 1000 }, () => failed("second")),
      {},
      "No pass that counts is among the newest 1000 runs.",
    ],
    [
      "a changed file whose name isn't UTF-8",
      [passed("second")],
      { adds: Buffer.from([0x61, 0xff]) },
      "has a name that isn't UTF-8",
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

/** What GitHub gives the review. */
const reviewing = (folder: string, attempt = "1") => ({
  RUNNER_TEMP: folder,
  GITHUB_WORKSPACE: folder,
  GITHUB_STEP_SUMMARY: NodePath.join(folder, "summary"),
  GITHUB_RUN_ID: "7",
  GITHUB_RUN_ATTEMPT: attempt,
  FOLDER: "loop",
  CODE: "src\n",
  IMAGE: "image",
  BASE: "abc",
  ARISTOTLE_API_KEY: "a-key",
});

/** Runs the review with a CLI that exits `code`, printing what only the owner may read. */
const review = (code: number, xml?: string, prints = "", attempt = "1") => {
  const folder = scratch();
  const summary = NodePath.join(folder, "summary");
  NodeFS.writeFileSync(summary, "");
  if (xml !== undefined) NodeFS.writeFileSync(NodePath.join(folder, "report"), xml);
  program(
    folder,
    "docker",
    `echo "$@" > "${folder}/asked"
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
    // What the apps' reader makes of the job, with the line GitHub adds to a step that failed.
    end: endsOf([
      {
        name: "review",
        conclusion: ran.code === 0 ? "success" : "failure",
        steps: [
          { name: FINDS, conclusion: "success" },
          { name: REVIEWS, conclusion: ran.code === 0 ? "success" : "failure" },
        ],
        log: `${scriptOf(FINDS)}\n${scriptOf(REVIEWS)}\n${ran.public}##[error]Process completed with exit code ${ran.code}.\n`,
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
    expect(ran.end).toEqual({ state: "finished", passed: false, counted });
    expect(ran.asked).toContain(`--name ${projectName(REPO, 7, 1)}\n`);
    expect(ran.asked).not.toMatch(/GITHUB|a-key/);
    expect(review(0, report(HELD), "", "2").asked).toContain(`--name ${projectName(REPO, 7, 2)}\n`);
  });

  it.each([
    [6, { state: "short", code: 6 }],
    [3, { state: "short", code: 3 }],
    [8, { state: "short", code: 8 }],
    [5, { state: "unfinished", why: "its Aristotle key is missing or was refused" }],
  ] as const)("is the exit code %i alone when it didn't finish", (code, end) => {
    const ran = review(code, undefined, "An organization admin can buy credits at");
    expect(ran.end).toEqual(end);
    expect(ran.public).toContain(`didn't finish (exit code ${code})`);
    expect(ran.public).not.toMatch(/aristotle\.test|data\[8\]|credits/);
  });

  it("counts a run that stopped for a decision as an error, and as no property", () => {
    const ran = review(1, report(HELD + ASKED));
    expect(ran.public).toContain("Properties: 1. Refuted: 0. Errors: 1. No result: 0.");
    const counted = { all: 1, refuted: 0, errors: 1 };
    expect(ran.end).toEqual({ state: "finished", passed: false, counted });
  });

  it("keeps the CLI's exit code when its report can't be read", () => {
    const ran = review(1, `<testsuites>${EVIDENCE}`);
    expect(ran.code).toBe(1);
    expect(ran.end).toEqual({ state: "finished", passed: false, counted: null });
    expect(ran.public).not.toMatch(/Properties|Traceback|data\[8\]/);
  });

  it("ends only once the CLI has cancelled its run, when GitHub stops it", async () => {
    const folder = scratch();
    const at = (name: string) => NodePath.join(folder, name);
    for (const pipe of ["up", "killing", "go"]) NodeChildProcess.execFileSync("mkfifo", [at(pipe)]);
    // The CLI cancels its run once it is told to, and takes until `go` for it.
    program(
      folder,
      "docker",
      `cd "${folder}"
if [ "$1" = kill ]; then echo "$2" >> signals; echo > killing; exit 0; fi
echo > up; read -r _ < go; echo > cancelled; exit 130
`,
    );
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
    expect(NodeFS.existsSync(at("cancelled"))).toBe(true);
    expect(NodeFS.readFileSync(at("signals"), "utf8")).toBe("--signal=INT\n");
    expect(printed).toContain("(exit code 130)");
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
type How = number | "no new commits" | "red before";
interface Past {
  readonly how: How;
  readonly found?: FakeProject["properties"];
  /** How many projects have its name. */
  readonly named?: number;
  readonly title?: string;
  /** What its log counts, where not by what Aristotle holds. */
  readonly counts?: string;
  /** How its run ended on Aristotle; COMPLETE by default. */
  readonly ended?: string;
  /** How often it is looked up while that run is still at work. */
  readonly works?: number;
  readonly task?: FakeProject["task"];
  /** When GitHub made it, and started this try of it; just now by default. */
  readonly made?: number;
  readonly started?: number;
  /** GitHub doesn't give its log. */
  readonly mute?: true;
}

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
    lookupBlocked?: boolean;
  }
  const change = (to: (state: Fake) => void) => {
    const state = JSON.parse(NodeFS.readFileSync(fake, "utf8"));
    to(state);
    NodeFS.writeFileSync(fake, JSON.stringify(state));
  };
  /** A night that ended on GitHub just now. */
  const night = Effect.fn("test.night")(function* (id: number, past: Past) {
    const { how, found, named = 1, title, ended = "COMPLETE", task } = past;
    const { mute, counts } = past;
    const all = github.state.workflows.get(FILE) ?? { state: "active", runs: [] };
    github.state.workflows.set(FILE, all);
    const refuted = found?.filter(({ outcome }) => outcome === "refuted").length ?? 0;
    const ran = typeof how === "number";
    const green = how === 0 || how === "no new commits";
    if (mute !== true)
      github.state.logs.set(
        id,
        [
          ...(how === "red before"
            ? ["##[error]No new commits since https://github.test/runs/1 failed. Run it by hand."]
            : []),
          ...(ran && how < 2
            ? [
                counts ??
                  `Properties: ${found?.length ?? 0}. Refuted: ${refuted}. Errors: 0. No result: 0.`,
              ]
            : []),
          ...(green ? [] : [`##[error]Process completed with exit code ${ran ? how : 1}.`]),
          "",
        ].join("\n"),
      );
    change(({ projects, lookups = 0 }) => {
      for (let n = 0; found !== undefined && n < named; n++) {
        projects.push({
          id: `p-${id}-${n}`,
          name: projectName(REPO, id, 1),
          files: {},
          tasks: [],
          ended,
          ...(past.works === undefined ? {} : { endsAtLookup: lookups + past.works + 1 }),
          task,
          properties: found,
        });
      }
    });
    const steps: Job["steps"] = [
      { name: FINDS, conclusion: how === "red before" ? "failure" : "success" },
      { name: REVIEWS, conclusion: ran ? (how === 0 ? "success" : "failure") : "skipped" },
    ];
    all.runs.unshift({
      id,
      event: "schedule",
      branch: "main",
      head: sha(`night ${id}`),
      at: past.made ?? (yield* Clock.currentTimeMillis),
      started: past.started,
      changed: yield* Clock.currentTimeMillis,
      ...(title === undefined ? {} : { title }),
      jobs: [{ id, name: "review", conclusion: green ? "success" : "failure", steps }],
    });
  });
  return { w, github, night, change, close: github.close };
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
  const known = (made: number) =>
    JSON.stringify({
      newest: { made, started: made },
      faults: {
        "loop/src/ring.rs#push Ring.push_in_bounds": {
          name: "Ring.push_in_bounds",
          place: "loop/src/ring.rs#push",
          first: "a-run",
          told: "a-run",
        },
      },
    });

  it("marks a fault in other words at a known function, for the dispatcher to judge", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.store(keys.nightFaults("example"), known(0));
          yield* s.w.serve(
            Effect.gen(function* () {
              // More than one event or the night's page holds.
              const many = Array.from({ length: 12 }, (_, at) =>
                property(`Ring.n${at}`, "refuted"),
              );
              // From a chosen commit, so an older night read later is no less news.
              const title = "Aristotle nightly from a chosen commit";
              yield* s.night(1, { how: 1, found: many, title });
              const [read] = yield* s.w.nights;
              expect(read?.detail).toMatch(/^12 faults, all at places known before\./);
              const { steps } = yield* (yield* Workflows.Workflows).get(read!.runId);
              const { points } = steps.find(({ name }) => name === "faults")!;
              expect(points).toHaveLength(12);
              expect(points?.at(-1)).toBe("And 1 more, on Aristotle");
              const [kept] = yield* (yield* Workflows.Workflows).stored(
                keys.nightFaults("example"),
              );
              expect(kept!.value).toMatchObject({ newest: { made: 0 } });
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
              yield* s.night(1, { how: 8, found, ended: "CANCELED" });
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
    expect(prompt).toContain("each is only a claim, which may be wrong. Here are 41 to 50. (41) ");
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
              yield* s.night(1, { how: 8, found: PUSH, ended: "CANCELED", works: 2 });
              expect((yield* s.w.nights)[0]?.detail).toMatch(/^1 new possible fault\./);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  const standing = Effect.gen(function* () {
    const [kept] = yield* (yield* Workflows.Workflows).stored(keys.nightFaults("example"));
    return Object.keys((kept!.value as unknown as { readonly faults: object }).faults);
  });

  it("forgets the faults before a night that passed, but not for a pass from a chosen commit", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.store(keys.nightFaults("example"), known(0));
          yield* s.w.serve(
            Effect.gen(function* () {
              const title = "Aristotle nightly from a chosen commit";
              yield* s.night(1, { how: 0, found: PROVED, title });
              expect(ends(yield* s.w.nights)[0]).toBe(
                "completed: Nothing refuted. Changed code: 1 of 2 properties proved and 1 without a result",
              );
              expect(yield* standing).toHaveLength(1);
              // Nor for one that stated no property, and those after it with no code to review.
              yield* s.night(3, { how: 0, found: [] });
              yield* s.w.nights;
              yield* s.night(4, { how: "no new commits" });
              yield* s.w.nights;
              yield* s.night(5, { how: 0 });
              yield* s.w.nights;
              const [kept] = yield* (yield* Workflows.Workflows).stored(
                keys.nightFaults("example"),
              );
              expect(kept!.value).toMatchObject({ newest: { made: 0 } });
              expect(yield* standing).toHaveLength(1);
              yield* s.night(2, { how: 0, found: PROVED });
              yield* s.w.nights;
              expect(yield* standing).toEqual([]);
              expect(told(s)).toEqual([]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("changes nothing for a night read late, after a newer one", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          // The newer one passed, a moment from now.
          const at = (yield* Clock.currentTimeMillis) + 60_000;
          const newest = { made: at, started: at };
          yield* s.w.store(keys.nightFaults("example"), JSON.stringify({ newest, faults: {} }));
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 1, found: PUSH });
              expect(ends(yield* s.w.nights)[0]).toBe(
                "completed: 1 fault in code that a newer night reviewed. Changed code: 0 of 1 properties proved and 1 refuted",
              );
              expect(yield* standing).toEqual([]);
              expect(told(s)).toEqual([]);
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("lets an older night that GitHub ran again neither clear nor outrank a newer one", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          const now = yield* Clock.currentTimeMillis;
          const hour = 3_600_000;
          yield* s.w.store(keys.nightFaults("example"), known(now - 3 * hour));
          yield* s.w.serve(
            Effect.gen(function* () {
              // Newer code, with a question left open and nothing refuted.
              yield* s.night(1, { how: 1, found: PROVED, made: now - hour });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^stopped: The night didn't finish\./);
              // Older code, run again just now.
              yield* s.night(2, { how: 0, found: PROVED, made: now - 2 * hour, started: now });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: Nothing refuted\./);
              expect(yield* standing).toHaveLength(1);
              // The newest, run again just now, then newer code that started before that.
              yield* s.night(3, { how: 1, found: PROVED, made: now - hour, started: now });
              yield* s.w.nights;
              const map = [property("Map.get", "refuted", "src/map.rs")];
              yield* s.night(4, { how: 1, found: map, made: now - hour / 2 });
              expect(ends(yield* s.w.nights)[0]).toMatch(/^completed: 1 new fault\./);
              expect(yield* standing).toHaveLength(2);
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
          yield* s.w.store(keys.nightFaults("example"), known(0));
          yield* s.w.serve(
            Effect.gen(function* () {
              // The fault came back after a night that passed, and GitHub gives the newest first.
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

  it("says why a night didn't finish or couldn't be read, and never that it found nothing", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: 3 });
              const broke = { budget_failure_reason_name: "OUT_OF_CREDITS" };
              yield* s.night(2, { how: 3, found: [], ended: "OUT_OF_BUDGET", task: broke });
              yield* s.night(9, { how: 3, found: [], ended: "PAUSED" });
              const spent = { output_summary: "Aristotle paused: monthly credit budget reached." };
              yield* s.night(11, { how: 3, found: [], ended: "PAUSED", task: spent });
              const busy = { budget_failure_reason_name: "TRIAL_CREDIT_CONCURRENCY_LIMIT" };
              yield* s.night(10, { how: 3, found: [], ended: "OUT_OF_BUDGET", task: busy });
              yield* s.night(3, { how: 6 });
              yield* s.night(4, { how: 8, found: PROVED, ended: "CANCELED" });
              yield* s.night(5, { how: 0, found: PROVED, named: 2 });
              yield* s.night(6, { how: 1 });
              // Aristotle ended well, and stated nothing of the code.
              yield* s.night(8, { how: 0, found: [] });
              // With a question alone, and nothing refuted: the count leaves out what it reached.
              const counts = "Properties: 0. Refuted: 0. Errors: 1. No result: 0.";
              yield* s.night(7, { how: 1, found: PROVED, counts });
              expect(ends(yield* s.w.nights).toSorted()).toEqual(
                [
                  "Changed code: 1 of 2 properties proved and 1 without a result. Aristotle stopped with questions only you can answer",
                  "Changed code: not checked, as Aristotle had no credits left for it",
                  "Changed code: not checked, as Aristotle has more than one run by the name the night gave it",
                  "Changed code: not checked, as Aristotle shows V3 Studio no run by the name the night gave it",
                  "Changed code: not checked, as another of your projects was running on Aristotle, and free credits allow one at a time",
                  "Changed code: not checked, as it didn't finish (exit code 3)",
                  "Changed code: not checked, as it didn't finish (exit code 6)",
                  "Changed code: not checked, as it ran out of time",
                  "Changed code: not checked, as its run is paused on Aristotle until you resume or cancel it",
                  "Changed code: not checked, as its run on Aristotle used up what it may use",
                ]
                  .map((why) => `stopped: The night didn't finish. ${why}`)
                  .toSpliced(
                    0,
                    0,
                    "stopped: Nothing was checked. Changed code: Aristotle stated nothing about it",
                  ),
              );
            }),
          );
        }),
      )
      .finally(s.close);
  });

  it("goes by Aristotle where GitHub's job can't say, or its run broke off", async () => {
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
                "stopped: The night didn't finish. Changed code: not checked, as its job failed, and its log can't be read",
              );
              const output_summary = "take fails.\n## Aristotle stopped before finishing\n";
              const asked = { ended: "COMPLETE_WITH_ERRORS", task: { output_summary } };
              const queue = [property("Queue.take", "refuted", "src/queue.rs")];
              yield* s.night(3, { how: 1, found: queue, mute: true, ...asked });
              expect(yield* last).toMatch(
                /^stopped: 1 new fault\..*Aristotle stopped with questions only you can answer$/,
              );
              // Its results never came through to the job.
              const map = [property("Map.get", "refuted", "src/map.rs")];
              yield* s.night(4, { how: 3, found: map });
              expect(yield* last).toMatch(/^completed: 1 new fault\./);
              const set = [property("Set.a", "proved"), property("Set.b", "refuted", "src/set.rs")];
              yield* s.night(5, { how: 1, found: set, ended: "FAILED" });
              expect(yield* last).toBe(
                "stopped: 1 new fault. Changed code: 1 refuted, and the rest not checked, as its run failed on Aristotle",
              );
              // A night that the time budget cut: the job cancelled its run, and nothing in it was checked.
              const cut = {
                found: [property("Cut.a", "refuted", "src/cut.rs")],
                ended: "CANCELED",
              };
              yield* s.night(7, { how: 8, ...cut });
              expect(yield* last).toBe(
                "stopped: 1 new possible fault. Changed code: 1 refuted, which Aristotle didn't confirm, and the rest not checked, as it ran out of time",
              );
              // So may one be whose job can't say why its run broke off.
              const lost = {
                found: [property("Lost.a", "refuted", "src/lost.rs")],
                ended: "FAILED",
              };
              yield* s.night(8, { how: 3, ...lost });
              expect(yield* last).toBe(
                "stopped: 1 new possible fault. Changed code: 1 refuted, which Aristotle didn't confirm, and the rest not checked, as its run failed on Aristotle",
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

  it("says that nothing had changed, and once that a night is missing, and why", async () => {
    const s = await studio();
    await s.w
      .run(
        Effect.gen(function* () {
          yield* begun(s);
          yield* s.w.serve(
            Effect.gen(function* () {
              yield* s.night(1, { how: "no new commits" });
              // New commits, with none to the code: the review starts no run on Aristotle.
              yield* s.night(2, { how: 0 });
              expect(ends(yield* s.w.nights).toSorted()).toEqual([
                "completed: No code had changed",
                "completed: No property was checked. Aristotle shows no run for the night, as when no code had changed",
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
              expect(all).toHaveLength(3);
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
              expect(ends(yield* s.w.nights).slice(0, -3)).toEqual([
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
    const first = compared({}, [fault], "run-1");
    const other = { ...fault, name: "b" };
    // Its dispatcher was off that night.
    const second = compared(first.next, [fault, other], "run-2");
    expect(second.untold.map(({ name, before }) => [name, before])).toEqual([
      ["a", []],
      ["b", []],
    ]);
    const told = { ...first.next["r.rs#push a"]!, told: "run-1" };
    const third = compared({ "r.rs#push a": told }, [fault, other], "run-2");
    expect(third.untold.map(({ name, before }) => [name, before])).toEqual([["b", ["a"]]]);
  });

  it("doesn't take a fault for one of before where no function is known, and names its file's", () => {
    const fault = { name: "a", file: "r.rs", line: 1, within: null, states: "", why: "" };
    const { next } = compared({}, [fault, { ...fault, name: "c", file: "s.rs" }], "run-1");
    const known = Object.entries(next).map(([key, one]) => [key, { ...one, told: "run-1" }]);
    const later = compared(Object.fromEntries(known), [{ ...fault, name: "b" }], "run-2");
    expect(later.fresh).toBe(1);
    expect(later.untold).toMatchObject([{ before: ["a"], near: "file" }]);
    // Then its function is known: the same words are the same fault, and others may be.
    const found = { ...fault, within: "push" };
    const named = compared(Object.fromEntries(known), [found, { ...found, name: "b" }], "run-2");
    expect([named.fresh, named.untold.length]).toEqual([1, 1]);
    expect(named.untold).toMatchObject([{ name: "b", before: ["a"], near: "file" }]);
    const back = compared(
      { "r.rs#push a": { ...next["r.rs# a"]!, place: "r.rs#push" } },
      [fault],
      "x",
    );
    expect([back.fresh, Object.keys(back.next)]).toEqual([0, ["r.rs#push a"]]);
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
