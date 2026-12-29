import { mSource } from "gt-i18n";
import {
  readableWorkflowStepName,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowStep,
  type WorkflowSummary,
} from "@t3tools/contracts/workflow";
import { assert, describe, expect, it } from "vite-plus/test";

import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowBeatText,
  workflowCommitUrl,
  workflowAgentSummary,
  workflowFailureCause,
  workflowLatestReplyId,
  workflowRunNowMs,
  workflowPauseDetail,
  workflowPausedBeat,
  workflowPausedStepLabel,
  workflowResultBeyondWords,
  workflowResultWords,
  workflowSectionText,
  workflowShownResult,
  workflowRunOutcome,
  workflowStepText,
  workflowFeedBeats,
  workflowFeedHeadings,
  workflowFlowFocus,
  workflowLabel,
  workflowPauseAction,
  workflowPauseLine,
  workflowResultLines,
  workflowRunNow,
  workflowShortCommit,
  workflowsToStart,
  workflowStepCommits,
  workflowStepLabel,
  workflowTogetherName,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowFeedSection,
  type WorkflowRunNode,
} from "./workflows.ts";

const nowOf = (node: WorkflowRunNode) => workflowRunNow(node, mSource, { nowMs: 0 });
const pad = (value: number, width = 2) => String(value).padStart(width, "0");
// Seconds can be a fraction, for a step quicker than a second.
const at = (minute: number, second = 0) => {
  const ms = Math.round(second * 1000);
  return `2026-11-01T00:${pad(minute)}:${pad(Math.floor(ms / 1000))}.${pad(ms % 1000, 3)}Z`;
};
const atMs = (minute: number, second = 0) => Date.parse(at(minute, second));

const run = (fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId: "r1",
  workflow: "loop-ticket",
  version: 1,
  title: "GEN-7: Readable runs",
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
  ...fields,
});

const step = (
  name: string,
  kind: WorkflowStep["kind"],
  from: string,
  to: string | null,
  fields: Partial<WorkflowStep> = {},
): WorkflowStep => ({
  name,
  kind,
  status: to === null ? "running" : "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: from,
  endedAt: to,
  ...fields,
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

/** A ticket's run part way through its first review round, as the server sends it. */
const ticketSteps: ReadonlyArray<WorkflowStep> = [
  step("project", "step", at(0), at(0, 0.1), { bookkeeping: true, result: { team: "GEN" } }),
  step("build", "agent", at(0, 1), at(13, 43), {
    title: "Opus is building it",
    outcome: "Opus built it",
    result: { head: COMMIT, summary: "Done" },
    said: "Built the readable runs.",
  }),
  step("kept/build", "step", at(13, 43), at(13, 44), { bookkeeping: true }),
  step("pr", "step", at(13, 44), at(13, 45), {
    title: "Reading the pull request",
    outcome: "Opened pull request #5",
    result: { number: 5, head: COMMIT },
  }),
  step("ci/1", "step", at(13, 45), at(13, 46), {
    title: "Checking CI",
    outcome: "CI is still running",
    bookkeeping: true,
  }),
  step("ci/sleep-1", "sleep", at(13, 46), at(18, 46), {
    title: "Waiting for CI",
    bookkeeping: true,
  }),
  step("ci/2", "step", at(18, 46), at(18, 47), { title: "Checking CI", outcome: "CI passed" }),
  step("review/1/kimi", "agent", at(18, 47), at(24, 0), {
    title: "Kimi is reviewing",
    outcome: "Kimi approved",
    group: "Round 1",
  }),
  step("review/1/deepseek", "agent", at(18, 47), at(25, 0), {
    title: "DeepSeek is reviewing",
    outcome: "DeepSeek asked for 3 changes",
    points: [
      "src/a.ts:12: the title is not cut short",
      "src/b.ts:4: a link opens without a check",
      "src/c.ts:9:\u202e a mark that flips the text",
    ],
    group: "Round 1",
  }),
  step("head/1", "step", at(25, 0), at(25, 0.2), {
    title: "Reading the pull request again",
    bookkeeping: true,
  }),
  step("fix/1", "agent", at(25, 1), null, {
    title: "Opus is fixing them",
    group: "Round 1",
  }),
];

const rowText = (row: WorkflowFeedRow): ReadonlyArray<string> =>
  row.kind === "quick"
    ? row.steps.map((one) => `quick: ${workflowStepLabel(one)}`)
    : row.kind === "together"
      ? row.beats.map((beat) => `  ${workflowBeatText(beat)}`)
      : row.kind === "section"
        ? [`+ ${workflowSectionText(row).name}`]
        : [workflowBeatText(row)];

/** A feed as the lines a person reads, with each group's heading above its rows. */
const readFeed = (rows: ReadonlyArray<WorkflowFeedRow>) => {
  const headings = workflowFeedHeadings(rows);
  return rows.flatMap((row) => {
    const heading = headings.get(row);
    return [...(heading === undefined ? [] : [`## ${heading}`]), ...rowText(row)];
  });
};

describe("a run in its workflow's words", () => {
  const nowMs = atMs(30);

  it("reads as titles and outcomes, with bookkeeping left out and a round under its heading", () => {
    const timeline = buildWorkflowTimeline({ run: run(), steps: ticketSteps, children: [], nowMs });
    expect(readFeed(buildWorkflowFeed(timeline))).toEqual([
      "Opus built it",
      "Opened pull request #5",
      "CI passed",
      "## Round 1",
      "  Kimi approved",
      "  DeepSeek asked for 3 changes",
      "Opus is fixing them",
    ]);
    expect(timeline.hidden).toBe(5);
  });

  it("keeps a reviewer's points as plain lines", () => {
    const timeline = buildWorkflowTimeline({ run: run(), steps: ticketSteps, children: [], nowMs });
    const review = timeline.rows.find(
      (row) => row.kind !== "quick" && row.name === "review/1/deepseek",
    );
    assert(review !== undefined && review.kind !== "quick");
    expect(review?.points).toEqual([
      "src/a.ts:12: the title is not cut short",
      "src/b.ts:4: a link opens without a check",
      "src/c.ts:9: a mark that flips the text",
    ]);
  });

  it("shows every step by its name among all steps, with no headings and nothing hidden", () => {
    const timeline = buildWorkflowTimeline({
      run: run(),
      steps: ticketSteps,
      children: [],
      nowMs,
      all: true,
    });
    const rows = buildWorkflowFeed(timeline);
    expect(timeline.hidden).toBe(0);
    expect(
      rows.flatMap((row) =>
        row.kind === "quick"
          ? row.steps.map((one) => one.name)
          : row.kind === "together"
            ? row.beats.map((beat) => beat.name)
            : [row.name],
      ),
    ).toEqual(ticketSteps.map((one) => one.name));
  });

  it("shows bookkeeping that failed, and bookkeeping that is stuck", () => {
    const steps = [
      step("project", "step", at(0), at(0, 2), {
        bookkeeping: true,
        status: "failed",
        detail: "Linear did not answer",
      }),
      step("kept/build", "step", at(1), null, { bookkeeping: true, title: "Keeping the build" }),
      step("ci/sleep-1", "sleep", at(1), null, {
        bookkeeping: true,
        title: "Waiting for CI",
        detail: at(9),
      }),
    ];
    const labels = (nowAt: number) =>
      buildWorkflowTimeline({ run: run(), steps, children: [], nowMs: nowAt }).rows.flatMap((row) =>
        row.kind === "quick" ? [] : [row.label],
      );
    // A minute in, the step under way is not stuck, and the sleep has not reached its wake.
    expect(labels(atMs(2))).toEqual(["Project"]);
    // Two minutes in, the step under way is; the sleep is stuck once two minutes past its wake.
    expect(labels(atMs(4))).toEqual(["Project", "Keeping the build"]);
    expect(labels(atMs(11))).toEqual(["Project", "Keeping the build", "Waiting for CI"]);
  });

  it("reads an older run, with no titles, by its step names made readable", () => {
    const steps = [
      step("dispatch", "agent", at(0), at(5)),
      step("review/1/kimi-k2", "agent", at(5), at(9)),
      step(`head/c0ffee${COMMIT.slice(6)}`, "wait", at(9), null),
    ];
    const timeline = buildWorkflowTimeline({ run: run(), steps, children: [], nowMs });
    expect(readFeed(buildWorkflowFeed(timeline))).toEqual([
      "Dispatch",
      "Review 1 · kimi k2",
      "Head · c0ffee6",
    ]);
  });

  it("starts a new heading wherever the group changes, and none for rows outside one", () => {
    const steps = [
      step("review/1", "agent", at(0), at(5), { group: "Round 1", title: "Kimi is reviewing" }),
      step("fix/1", "agent", at(5), at(9), { group: "Round 1", title: "Opus is fixing them" }),
      step("review/2", "agent", at(9), at(12), { group: "Round 2", title: "Kimi is reviewing" }),
      step("land", "agent", at(12), at(15), { title: "Landing it" }),
    ];
    const timeline = buildWorkflowTimeline({ run: run(), steps, children: [], nowMs });
    expect(readFeed(buildWorkflowFeed(timeline))).toEqual([
      "## Round 1",
      "Kimi is reviewing",
      "Opus is fixing them",
      "## Round 2",
      "Kimi is reviewing",
      "Landing it",
    ]);
  });

  it("keeps a workflow's words to one plain line, cut short", () => {
    const steps = [
      step("build", "agent", at(0), null, {
        title: `Opus is\nbuilding \u2066it\u2069 ${"and more ".repeat(40)}`,
      }),
    ];
    const [row] = buildWorkflowTimeline({ run: run(), steps, children: [], nowMs }).rows;
    const label = row === undefined || row.kind === "quick" ? "" : row.label;
    expect(label.startsWith("Opus is building it and more")).toBe(true);
    expect(label.endsWith("…")).toBe(true);
    expect(Array.from(label).length).toBeLessThanOrEqual(120);
    expect(label).not.toMatch(/[\n\u2066\u2069]/);
  });
});

describe("what a run is at, in its workflow's words", () => {
  const node = (fields: Partial<WorkflowRun>) => ({
    run: run(fields),
    children: [],
    questions: [],
  });

  it("says the titled step it is on, and what it came to once done", () => {
    const progress = (step: NonNullable<WorkflowRun["progress"]>["step"]) => ({
      done: 3,
      failed: 0,
      step,
    });
    expect(
      nowOf(
        node({
          status: "waiting",
          detail: "agent fix/1",
          progress: progress({
            name: "fix/1",
            kind: "agent",
            status: "running",
            startedAt: at(1),
            title: "Opus is fixing them",
          }),
        }),
      ),
    ).toBe("Opus is fixing them");
    expect(
      nowOf(
        node({
          status: "waiting",
          detail: "ci/sleep-1",
          progress: progress({
            name: "ci/sleep-1",
            kind: "sleep",
            status: "running",
            startedAt: at(1),
            title: "Waiting for CI",
          }),
        }),
      ),
    ).toBe("Waiting for CI");
    expect(nowOf(node({ status: "waiting", detail: "agent fix/1" }))).toBe("An agent is working");
    expect(nowOf(node({ status: "completed", detail: "Merged #5", result: { pr: "#5" } }))).toBe(
      "Merged #5",
    );
    expect(nowOf(node({ status: "completed", result: "Sent\u202e it\nand more" }))).toBe("Sent it");
    expect(nowOf(node({ status: "completed", result: { pr: "#5" } }))).toBe("Finished");
  });

  it("says what failed and what the owner can do when a run pauses", () => {
    const paused = run({
      status: "paused",
      detail: "pr: gh exited 1\nmore of the log",
      progress: {
        done: 4,
        failed: 1,
        step: {
          name: "pr",
          kind: "step",
          status: "failed",
          startedAt: at(1),
          title: "Reading the pull request",
        },
        failedStep: { name: "pr", title: "Reading the pull request" },
      },
    });
    expect(workflowPauseLine(paused)).toBe("Reading the pull request · failed: gh exited 1");
    expect(
      workflowPauseLine({ ...paused, detail: "ci/1/1: gh exited 1" }, undefined, {
        label: "Checking CI",
        name: "ci/1/1",
        detail: null,
      }),
    ).toBe("Checking CI · failed: gh exited 1");
    expect(workflowPauseLine(run({ status: "paused", detail: null }))).toBe("A step failed");
    expect(workflowPauseAction(paused)).toBe(
      "Resume runs the failed step again; what finished before it is kept.",
    );
    expect(workflowPauseAction({ ...paused, resumesAt: at(9) })).toBe(
      "It tries the failed step again by itself, or Resume tries it now.",
    );
    // A known kind of failure leads in words.
    expect(
      workflowPauseLine({
        ...paused,
        detail: "pr: gh pr view 7: HTTP 502 Bad Gateway (https://x)",
      }),
    ).toBe("Reading the pull request · failed: GitHub had a problem (502)");
    // The server's detail names the step first; a person reads the step in its words instead.
    const named = { ...paused, detail: "pr: the warden said no" };
    expect(workflowPauseDetail(named)).toBe("the warden said no");
    expect(workflowPauseLine(named)).toBe("Reading the pull request · failed: the warden said no");
    expect(workflowPauseDetail(named, { name: "pr", detail: "from the step" })).toBe(
      "from the step",
    );
    expect(workflowPauseDetail({ ...named, detail: "other: kept as it is" })).toBe(
      "other: kept as it is",
    );
    // With steps in parallel, a sibling can still be under way: the step that failed is named.
    const sibling = {
      status: "paused" as const,
      detail: "review/1/gpt: the turn was cut short",
      progress: {
        done: 2,
        failed: 1,
        step: {
          name: "review/1/kimi",
          kind: "agent" as const,
          status: "running" as const,
          startedAt: at(1),
          title: "Kimi is reviewing",
        },
        failedStep: { name: "review/1/gpt", title: "GPT is reviewing" },
      },
    };
    expect(workflowPauseLine(run(sibling))).toBe(
      "GPT is reviewing · failed: the turn was cut short",
    );
    expect(nowOf(node(sibling))).toBe("the turn was cut short");
    // Two steps at once both failed: the one named is the one the run's reason is about.
    const both = {
      status: "paused" as const,
      detail: "review/1/a: the token expired",
      progress: {
        done: 2,
        failed: 2,
        step: {
          name: "review/1/b",
          kind: "agent" as const,
          status: "failed" as const,
          startedAt: at(2),
          title: "B is reviewing",
        },
        failedStep: { name: "review/1/a", title: "A is reviewing" },
      },
    };
    expect(workflowPauseLine(run(both))).toBe("A is reviewing · failed: the token expired");
    const failedAtOnce = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run(both),
        steps: [
          step("review/1/a", "agent", at(1), at(3), {
            status: "failed",
            detail: "the token expired",
          }),
          step("review/1/b", "agent", at(2), at(3), { status: "failed", detail: "full" }),
        ],
        children: [],
        nowMs: atMs(5),
      }),
    );
    expect(workflowPausedBeat(failedAtOnce, "paused", both.detail)?.name).toBe("review/1/a");
    expect(workflowPausedBeat(failedAtOnce, "paused")?.name).toBe("review/1/b");
    // A failure the workflow took as an answer, then a body that broke: no step is to blame.
    const broke = {
      status: "paused" as const,
      detail: "the body broke",
      progress: {
        done: 1,
        failed: 1,
        step: {
          name: "review/1/b",
          kind: "agent" as const,
          status: "failed" as const,
          startedAt: at(2),
          title: "B is reviewing",
        },
      },
    };
    expect(workflowPauseLine(run(broke))).toBe("the body broke");
    expect(workflowPausedBeat(failedAtOnce, "paused", broke.detail)).toBeNull();
    // Nor when the body's break starts with that step's name: it is not the step's own failure.
    const brokeNamed = { ...broke, detail: "review/1/b: the state is invalid" };
    expect(workflowPausedBeat(failedAtOnce, "paused", brokeNamed.detail)).toBeNull();
    expect(workflowPausedStepLabel(run(brokeNamed))).toBeNull();
    expect(workflowPauseLine(run(brokeNamed))).toBe("review/1/b: the state is invalid");
    expect(nowOf(node(brokeNamed))).toBe("review/1/b: the state is invalid");
    // The whole reason is compared, not a start they share. The server keeps a step's failure cut
    // as the run's detail is, so a long reason is the same text in both.
    const long = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run(),
        steps: [
          step("build", "agent", at(1), at(2), {
            status: "failed",
            detail: `${"x".repeat(200)} first`,
          }),
          step("cut", "agent", at(1), at(2), { status: "failed", detail: "y".repeat(1995) }),
        ],
        children: [],
        nowMs: atMs(5),
      }),
    );
    expect(workflowPausedBeat(long, "paused", `build: ${"x".repeat(200)} later`)).toBeNull();
    expect(workflowPausedBeat(long, "paused", `cut: ${"y".repeat(1995)}`)?.name).toBe("cut");
    // A detail that is only a start of the reason is not the step's.
    expect(workflowPausedBeat(long, "paused", `cut: ${"y".repeat(1000)}`)).toBeNull();
    // Of steps whose names are alike, the latest to fail with that reason is where it paused.
    const alike = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run(),
        steps: [
          step("pr", "agent", at(1), at(2), { status: "failed", detail: "comments: x" }),
          step("pr: comments", "agent", at(3), at(4), { status: "failed", detail: "x" }),
        ],
        children: [],
        nowMs: atMs(5),
      }),
    );
    expect(workflowPausedBeat(alike, "paused", "pr: comments: x")?.name).toBe("pr: comments");
    // No step failed, so Resume says what it does for the run.
    expect(workflowPauseAction(run(broke), undefined, false)).toBe(
      "Resume starts the run again from where it stopped; what finished is kept.",
    );
    expect(workflowPauseAction({ ...run(broke), resumesAt: at(9) }, undefined, false)).toBe(
      "It tries again by itself, or Resume tries it now.",
    );
    // The step the reason names is where it paused, even with a step beside it started after.
    const besideIt = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run(),
        steps: [
          step("a", "agent", at(1), at(2), { status: "failed", detail: "boom" }),
          step("b", "agent", at(2), null),
        ],
        children: [],
        nowMs: atMs(5),
      }),
    );
    expect(workflowPausedBeat(besideIt, "paused", "a: boom")?.name).toBe("a");
    expect(workflowPausedBeat(besideIt, "paused")).toBeNull();
  });

  it("names a known kind of failure in words, and leaves any other as it is", () => {
    expect(workflowFailureCause("gh pr view 7: HTTP 502 Bad Gateway")).toBe(
      "GitHub had a problem (502)",
    );
    expect(workflowFailureCause("Linear GraphQL: status code 503")).toBe(
      "Linear had a problem (503)",
    );
    expect(workflowFailureCause("gh api: HTTP 403: API rate limit exceeded for user")).toBe(
      "GitHub's rate limit was reached",
    );
    expect(workflowFailureCause("gh: HTTP 403: Resource not accessible by integration")).toBe(
      "GitHub refused it: no permission (403)",
    );
    expect(workflowFailureCause("gh: Bad credentials")).toBe("GitHub refused it: no permission");
    expect(workflowFailureCause("fetch https://api.linear.app: ETIMEDOUT")).toBe(
      "Linear didn't answer",
    );
    expect(workflowFailureCause("gh exited 1")).toBeNull();
    expect(workflowFailureCause("HTTP 502 from somewhere else")).toBeNull();
    expect(workflowFailureCause("The agent returned no head")).toBeNull();
    expect(workflowFailureCause(null)).toBeNull();
  });
});

describe("lines outside all steps", () => {
  it("reads a completed step by what it came to, else by its title or name", () => {
    expect(
      workflowStepText(
        step("pr", "step", at(0), at(0, 0.2), {
          title: "Reading the pull request",
          outcome: "Opened pull request #7",
        }),
      ),
    ).toBe("Opened pull request #7");
    expect(
      workflowStepText(
        step("pr", "step", at(0), null, {
          title: "Reading the pull request",
          outcome: "Opened pull request #7",
        }),
      ),
    ).toBe("Reading the pull request");
    expect(workflowStepText(step("ci/1/1", "step", at(0), at(1)))).toBe("Ci 1 1");
  });

  it("shows a result only when it is words, and a run's outcome as one plain line", () => {
    expect(workflowResultWords("Sent the digest")).toBe("Sent the digest");
    expect(workflowResultWords(7)).toBe("7");
    expect(workflowResultWords({ number: 7 })).toBeNull();
    expect(workflowResultWords(["a", "b"])).toBeNull();
    expect(workflowShownResult({ number: 7 })).toEqual([]);
    expect(workflowShownResult(7)).toEqual([{ label: null, value: "7" }]);
    // A result the server cut short into a string of its JSON is data, not words.
    const cut = `{"payload":"${"x".repeat(50)}…`;
    expect(workflowResultWords(cut)).toBeNull();
    expect(workflowResultWords("[0,1,2,3…")).toBeNull();
    expect(workflowResultWords('\uFEFF\n  {"files": 1…')).toBeNull();
    // What "Show details" lays out beyond words.
    expect(workflowResultBeyondWords({ doubled: 2 })).toBe(true);
    expect(workflowResultBeyondWords(cut)).toBe(true);
    expect(workflowResultBeyondWords("Sent the digest")).toBe(false);
    expect(workflowResultBeyondWords(null)).toBe(false);
    expect(workflowShownResult(cut)).toEqual([]);
    expect(workflowAgentSummary({ result: cut, said: null })).toEqual({ said: null });
    expect(
      nowOf({
        run: run({ status: "completed", result: cut }),
        children: [],
        questions: [],
      }),
    ).toBe("Finished");
    expect(workflowShownResult("Sent\nit")).toEqual([{ label: null, value: "Sent it" }]);
    expect(workflowRunOutcome(run({ status: "completed", detail: "Merged\u2029#7\u202e" }))).toBe(
      "Merged #7",
    );
    expect(
      workflowRunOutcome(run({ status: "stopped", detail: "the owner said stop" })),
    ).toBeNull();
  });

  it("gives a quick step with a task or points its own row", () => {
    const rows = buildWorkflowTimeline({
      run: run(),
      steps: [
        step("plan", "step", at(0), at(0, 0.1), { task: "Plan the ticket" }),
        step("vet", "step", at(0, 1), at(0, 1.1), {
          outcome: "Vetted it",
          points: ["a.ts:1: too long"],
        }),
        step("note", "step", at(0, 2), at(0, 2.1)),
      ],
      children: [],
      nowMs: atMs(5),
    }).rows;
    expect(
      rows.map((row) => (row.kind === "quick" ? row.steps.map((one) => one.name) : row.name)),
    ).toEqual(["plan", "vet", ["note"]]);
  });

  it("reads a failure the workflow took as an answer by what its label says it came to", () => {
    const gaveUp = step("first", "agent", at(0), at(2), {
      status: "failed",
      detail: "the turn was cut short",
      outcome: "Gave up",
      points: ["the model was down"],
    });
    expect(workflowStepText(gaveUp)).toBe("Gave up");
    const [row] = buildWorkflowTimeline({
      run: run(),
      steps: [gaveUp],
      children: [],
      nowMs: atMs(5),
    }).rows;
    assert(row !== undefined && row.kind !== "quick");
    expect([row.outcome, row.points]).toEqual(["Gave up", ["the model was down"]]);
  });

  it("gives a quick step its own row when it sits under a heading or shares a name", () => {
    const rows = buildWorkflowTimeline({
      run: run(),
      steps: [
        step("a", "step", at(0), at(0, 0.1), { group: "Round 1" }),
        step("b", "step", at(0, 1), at(0, 1.1), { together: "2 checks" }),
        step("c", "step", at(0, 2), at(0, 2.1)),
      ],
      children: [],
      nowMs: atMs(5),
    }).rows;
    expect(
      rows.map((row) => (row.kind === "quick" ? row.steps.map((one) => one.name) : row.name)),
    ).toEqual(["a", "b", ["c"]]);
  });

  it("keeps a workflow's words to their limits in the client too", () => {
    const long = (count: number) => "word ".repeat(count);
    const [beat] = buildWorkflowTimeline({
      run: run(),
      steps: [
        step("fix/1", "agent", at(0), at(1), {
          title: long(60),
          outcome: long(100),
          points: [long(500)],
          task: long(100),
          taskPoints: Array.from({ length: 20 }, () => long(500)),
          group: long(30),
          together: long(30),
        }),
      ],
      children: [],
      nowMs: atMs(5),
    }).rows;
    assert(beat !== undefined && beat.kind !== "quick");
    const length = (text: string | null) => Array.from(text ?? "").length;
    expect([
      length(beat.label),
      length(beat.outcome),
      length(beat.task),
      beat.taskPoints.length,
      length(beat.taskPoints[0] ?? null),
      length(beat.points[0] ?? null),
      length(beat.group),
      length(beat.together),
    ]).toEqual([120, 200, 200, 12, 2000, 2000, 60, 60]);
  });
});

describe("tasks and steps at once", () => {
  it("keeps what a step was asked to do, with its points, from its start", () => {
    const timeline = buildWorkflowTimeline({
      run: run(),
      steps: [
        step("fix/1", "agent", at(1), null, {
          title: "Opus is fixing it",
          task: "Fix what the reviewers found (1 point)",
          taskPoints: ["Kimi: a.ts:3: the guard is off by one"],
        }),
      ],
      children: [],
      nowMs: atMs(5),
    });
    const [fix] = timeline.rows;
    assert(fix !== undefined && fix.kind !== "quick");
    expect([fix.task, fix.taskPoints]).toEqual([
      "Fix what the reviewers found (1 point)",
      ["Kimi: a.ts:3: the guard is off by one"],
    ]);
  });

  it("says what waits for a step only while it can still go on to it", () => {
    const next = { title: "Reviewer 2 (GPT)", note: "Waits for reviewer 1" };
    const waiting = (fields: Partial<WorkflowRun>, review: Partial<WorkflowStep>) => {
      const [row] = buildWorkflowTimeline({
        run: run(fields),
        steps: [
          step("review/1/reviewer-1", "agent", at(1), review.endedAt ?? null, {
            title: "Reviewer 1 (Sonnet) is reviewing",
            waiting: [next],
            ...review,
          }),
        ],
        children: [],
        nowMs: atMs(5),
      }).rows;
      assert(row !== undefined && row.kind !== "quick");
      return row.waiting;
    };
    const failed = { status: "failed", endedAt: at(3), detail: "The model refused." } as const;
    expect(waiting({}, {})).toEqual([next]);
    expect(waiting({}, { status: "completed", endedAt: at(3) })).toEqual([]);
    expect(
      waiting({ status: "paused", detail: "review/1/reviewer-1: The model refused." }, failed),
    ).toEqual([next]);
    // Its workflow took the failure as an answer and went on.
    expect(waiting({}, failed)).toEqual([]);
    expect(waiting({ status: "cancelled", endedAt: at(4) }, {})).toEqual([]);
  });

  it("calls steps at once what their workflow calls them together, else how many they are", () => {
    const beats = (...together: Array<string | null>) =>
      together.map((name) => ({ together: name }) satisfies Pick<WorkflowBeat, "together">);
    expect(workflowTogetherName(beats("2 reviews", "2 reviews"))).toBe("2 reviews");
    expect(workflowTogetherName(beats("2 reviews", null))).toBe("2 steps at once");
    expect(workflowTogetherName(beats(null, null, null))).toBe("3 steps at once");
  });

  it("puts steps at once in one row only when they sit under the same heading", () => {
    const feed = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run(),
        steps: [
          step("review/1/a", "agent", at(1), at(5), { title: "A is reviewing", group: "Round 1" }),
          step("review/1/b", "agent", at(1), at(6), { title: "B is reviewing", group: "Round 1" }),
          step("docs", "agent", at(2), at(7), { title: "Writing the docs", group: "Docs" }),
        ],
        children: [],
        nowMs: atMs(8),
      }),
    );
    expect(
      feed.map((row) =>
        row.kind === "together"
          ? row.beats.map((beat) => beat.name)
          : row.kind === "quick"
            ? []
            : row.name,
      ),
    ).toEqual([["review/1/a", "review/1/b"], "docs"]);
    expect([...workflowFeedHeadings(feed).values()]).toEqual(["Round 1", "Docs"]);
  });
});

describe("commits", () => {
  const pull = (url: string | null, repository = "acme/app", host?: string): WorkflowRunReference =>
    ({
      kind: "pullRequest",
      key: `${repository}#5`,
      address: { projectId: "p1", repository, number: 5, ...(host === undefined ? {} : { host }) },
      title: "Readable runs",
      url,
      state: "open",
      steps: ["pr"],
      origin: "step",
    }) as WorkflowRunReference;

  it("reads as seven characters, never forty", () => {
    expect(workflowShortCommit(COMMIT)).toBe("0123456");
    expect(workflowShortCommit("main")).toBe("main");
    expect(workflowResultLines({ head: COMMIT, number: 5 })).toEqual([
      { label: "head", value: "0123456" },
      { label: "number", value: "5" },
    ]);
    expect(workflowStepCommits({ head: COMMIT, base: COMMIT, note: "x" })).toEqual([COMMIT]);
    expect(workflowStepCommits({ mergeCommit: COMMIT, headSha: OTHER })).toEqual([COMMIT, OTHER]);
  });

  it("takes forty hex characters for a commit only in a field named for one", () => {
    expect(workflowStepCommits({ deploymentId: COMMIT, head: OTHER })).toEqual([OTHER]);
    expect(workflowResultLines({ deploymentId: COMMIT })).toEqual([
      { label: "deploymentId", value: COMMIT },
    ]);
  });

  it("links only on the forge of a pull request the run touched, of a checked shape", () => {
    expect(workflowCommitUrl(COMMIT, [pull("https://github.com/acme/app/pull/5")])).toBe(
      `https://github.com/acme/app/commit/${COMMIT}`,
    );
    expect(workflowCommitUrl(COMMIT, [pull("javascript:alert(1)")])).toBeNull();
    expect(workflowCommitUrl(COMMIT, [pull("http://github.com/acme/app/pull/5")])).toBeNull();
    expect(workflowCommitUrl(COMMIT, [pull("https://github.com/acme/app/issues/5")])).toBeNull();
    expect(workflowCommitUrl(COMMIT, [pull(null)])).toBeNull();
    expect(workflowCommitUrl("0123456", [pull("https://github.com/acme/app/pull/5")])).toBeNull();
    // Pull requests in one repository link there; in two, the commit could be in either.
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5"),
        pull("https://github.com/acme/app/pull/6"),
      ]),
    ).toBe(`https://github.com/acme/app/commit/${COMMIT}`);
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5"),
        pull("https://github.com/acme/lib/pull/2", "acme/lib"),
      ]),
    ).toBeNull();
    // A pull request the run touched with no web address still has a repository, which counts.
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5"),
        pull(null, "acme/lib"),
      ]),
    ).toBeNull();
    // A web address that names another repository than the one recorded links nowhere.
    expect(
      workflowCommitUrl(COMMIT, [pull("https://github.com/acme/lib/pull/5", "acme/app")]),
    ).toBeNull();
  });

  it("links only on the host the pull requests were recorded on, and only one", () => {
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5", "acme/app", "github.com"),
      ]),
    ).toBe(`https://github.com/acme/app/commit/${COMMIT}`);
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://git.example/acme/app/pull/5", "acme/app", "github.com"),
      ]),
    ).toBeNull();
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5", "acme/app", "github.com"),
        pull("https://git.example/acme/app/pull/6", "acme/app", "git.example"),
      ]),
    ).toBeNull();
    expect(
      workflowCommitUrl(COMMIT, [
        pull("https://github.com/acme/app/pull/5"),
        pull("https://git.example/acme/app/pull/6"),
      ]),
    ).toBeNull();
  });
});

describe("an agent at work", () => {
  const entry = (
    type: string,
    id: string,
    { visibility = "local", parentItemId = null as string | null } = {},
  ) => ({ visibility, item: { type, id, parentItemId } });

  it("reads its own latest reply to what it was last sent, and none before it replies", () => {
    expect(
      workflowLatestReplyId([
        entry("user_message", "u1"),
        entry("assistant_message", "a1"),
        entry("tool_call", "t1"),
        entry("assistant_message", "a2"),
        entry("assistant_message", "sub", { parentItemId: "t1" }),
      ]),
    ).toBe("a2");
    // A new turn on a thread that already had one: the earlier turn's reply is not its words.
    expect(
      workflowLatestReplyId([
        entry("user_message", "u1"),
        entry("assistant_message", "a1"),
        entry("user_message", "u2"),
        entry("tool_call", "t2"),
      ]),
    ).toBeNull();
    expect(
      workflowLatestReplyId([
        entry("assistant_message", "a0", { visibility: "inherited" }),
        entry("tool_call", "t1"),
      ]),
    ).toBeNull();
  });

  it("is read as it stood when its run ended, once it ended", () => {
    expect(workflowRunNowMs({ endedAt: null }, 5)).toBe(5);
    expect(workflowRunNowMs({ endedAt: "2026-01-01T00:00:00.000Z" }, 5)).toBe(
      Date.parse("2026-01-01T00:00:00.000Z"),
    );
  });
});

describe("the start list", () => {
  const summary = (name: string, fields: Partial<WorkflowSummary> = {}) =>
    ({ name, triggers: [], ...fields }) as WorkflowSummary;

  it("has what a person can start as it is, by its plain name", () => {
    const workflows = [
      summary("loop-intake", { title: "Pick up new tickets", listed: "background" }),
      summary("loop-dispatcher", { title: "Dispatcher", listed: "dispatcher" }),
      summary("loop-ticket", { title: "Work on a ticket", payload: "{ issue: string }" }),
      summary("release", { triggers: ["daily at 09:00"] }),
    ];
    // One that gives no plain name reads from its id, never as the id itself.
    expect(workflowsToStart(workflows).map(workflowLabel)).toEqual(["Release"]);
  });
});

describe("readableWorkflowStepName", () => {
  it("makes a step's name into words, mid-sentence too", () => {
    expect(readableWorkflowStepName("said/review-1")).toBe("Said · review 1");
    expect(readableWorkflowStepName("ciPoll/2", false)).toBe("ci Poll 2");
    expect(readableWorkflowStepName("//")).toBe("//");
  });
});

describe("a section, folded into one row", () => {
  const CHECKING = "Checking the release";
  const inside = { group: "Round 1", section: CHECKING };
  const offer = step("offer", "agent", at(1), at(2), { outcome: "Offered it", group: "Round 1" });
  const yes = step("ask", "ask", at(2), at(3), { outcome: "You said yes", group: "Round 1" });
  const sent = step("start", "step", at(3), at(4), { outcome: "It started", ...inside });
  const watch = (n: number, from: number, to: number | null, title: string) =>
    step(`watch/${n}`, "step", at(from), to === null ? null : at(to), {
      title,
      ...inside,
      ...(to === null ? {} : { bookkeeping: true }),
    });
  const result = (from: number, outcome: string) =>
    step("result", "step", at(from), at(from, 30), { title: "Posting it", outcome, ...inside });
  const feedOf = (
    steps: ReadonlyArray<WorkflowStep>,
    fields: Partial<WorkflowRun> = {},
    all = false,
  ) =>
    buildWorkflowFeed(
      buildWorkflowTimeline({ run: run(fields), steps, children: [], nowMs: atMs(20), all }),
    );
  const sectionsOf = (rows: ReadonlyArray<WorkflowFeedRow>) =>
    rows.filter((row): row is WorkflowFeedSection => row.kind === "section");
  const lines = (section: WorkflowFeedSection | undefined) => {
    assert(section !== undefined);
    const { name, under } = workflowSectionText(section);
    return [section.state, name, under, (section.endMs - section.startMs) / 60_000];
  };

  it("while it works: what it is, its latest numbers, and the time since it started", () => {
    const steps = [
      offer,
      yes,
      sent,
      watch(1, 4, 9, "Waiting"),
      watch(2, 9, null, "12 ok, 36 open"),
    ];
    const feed = feedOf(steps);
    expect(readFeed(feed)).toEqual(["## Round 1", "Offered it", "You said yes", `+ ${CHECKING}`]);
    const [section] = sectionsOf(feed);
    expect(lines(section)).toEqual(["working", CHECKING, "12 ok, 36 open", 17]);
    // Opened, it holds the rows it had before; the finished wait is bookkeeping still.
    expect(section!.rows.flatMap((row) => rowText(row))).toEqual(["It started", "12 ok, 36 open"]);
    // Its name stays as it grows, so it stays open or folded as the reader left it.
    expect(sectionsOf(feedOf(steps.slice(0, 3)))[0]!.name).toBe(section!.name);
    // Its hidden steps count too: a wait between two looks still says where it stands.
    const between = [
      ...steps.slice(0, 4),
      step("watch/1/wait", "sleep", at(19), null, {
        title: "12 ok, 36 open",
        bookkeeping: true,
        detail: at(21),
        ...inside,
      }),
    ];
    expect(lines(sectionsOf(feedOf(between))[0])).toEqual([
      "working",
      CHECKING,
      "12 ok, 36 open",
      17,
    ]);
  });

  it("doesn't repeat under its name who the latest step names first", () => {
    const under = (title: string) => lines(sectionsOf(feedOf([watch(1, 4, null, title)]))[0])[2];
    expect(under("Checking: 12 ok, 36 open")).toBe("12 ok, 36 open");
    expect(under("Check: 12 ok")).toBe("Check: 12 ok");
    expect(under("Asks you: ship it?")).toBe("Asks you: ship it?");
  });

  it("with an open question: it asks, and the question is still found by its step", () => {
    const asks = step("owner/1", "ask", at(9), null, { title: "Asks you to answer", ...inside });
    const feed = feedOf([offer, yes, sent, watch(1, 4, 9, "Waiting"), asks]);
    expect(lines(sectionsOf(feed)[0])).toEqual(["asks", CHECKING, "Asks you to answer", 17]);
    expect(workflowFeedBeats(feed).map((beat) => beat.name)).toEqual([
      "offer",
      "ask",
      "start",
      "owner/1",
    ]);
    const input = { rows: feed, status: "waiting", ended: false } as const;
    expect(workflowFlowFocus({ ...input, questions: ["owner/1"] })).toBe("step:owner/1");
  });

  it("once it ends: what it came to and how long it took, with the run going on", () => {
    const after = step("after", "step", at(12), null, { title: "Merging", group: "Round 1" });
    const early = "It stopped early: 2 refuted, 46 proved";
    const steps = [sent, watch(1, 4, 11, "Waiting"), result(11, early), after];
    expect(readFeed(feedOf(steps))).toEqual(["## Round 1", `+ ${early}`, "Merging"]);
    expect(lines(sectionsOf(feedOf(steps))[0])).toEqual(["done", early, null, 8.5]);
    // Its last step gave no words: it reads as what it is, and not as stopped.
    const quiet = { ...sent, outcome: undefined, sectionStopped: "The check stopped" };
    expect(lines(sectionsOf(feedOf([quiet, after]))[0])).toEqual(["done", CHECKING, null, 1]);
  });

  it("a failure in it shows on its row, and the run is found paused there", () => {
    const broke = step("watch/2", "step", at(9), at(10), {
      title: "Waiting",
      status: "failed",
      detail: "the box is gone",
      ...inside,
    });
    const paused = { status: "paused", detail: "watch/2: the box is gone" } as const;
    const feed = feedOf([offer, sent, watch(1, 4, 9, "Waiting"), broke], paused);
    expect(lines(sectionsOf(feed)[0])).toEqual(["failed", CHECKING, "the box is gone", 7]);
    expect(workflowPausedBeat(feed, "paused", paused.detail)?.name).toBe("watch/2");
    expect(workflowPausedBeat(feed, "paused")?.name).toBe("watch/2");
    // With words for it, a row that stopped doesn't read as if it still went on.
    const sectionStopped = "The check of the release stopped";
    const worded = [sent, broke].map((one) => ({ ...one, sectionStopped }));
    expect(lines(sectionsOf(feedOf(worded, paused))[0])).toEqual([
      "failed",
      sectionStopped,
      "the box is gone",
      7,
    ]);
    const going = [sent, watch(1, 4, null, "Waiting")].map((one) => ({ ...one, sectionStopped }));
    expect(lines(sectionsOf(feedOf(going))[0])[1]).toBe(CHECKING);
    // One the workflow went on after, also by a step that isn't shown, is not how it ended.
    const wentOn = [sent, broke, watch(3, 10, 11, "Waiting")];
    expect(lines(sectionsOf(feedOf(wentOn))[0])[0]).toBe("done");
    // Ended under way, as a cancelled run's step is, it doesn't read as working.
    const ended = { status: "cancelled", endedAt: at(15) } as const;
    expect(lines(sectionsOf(feedOf([sent, watch(1, 4, null, "Waiting")], ended))[0])[0]).toBe(
      "done",
    );
    // Nor as what its last step shown came to, when the one cut short, under way for less than the
    // two minutes that would show it, isn't. Its time ends with the run.
    const cut = [sent, { ...watch(1, 19, null, "Waiting"), bookkeeping: true }];
    const words = cut.map((one) => ({ ...one, sectionStopped }));
    for (const status of ["cancelled", "stopped"] as const) {
      const [stopped] = sectionsOf(feedOf(words, { status, endedAt: at(19, 30) }));
      expect(stopped!.rows).toHaveLength(1);
      expect(lines(stopped)).toEqual(["done", sectionStopped, null, 16.5]);
    }
    // A run that completed was done with it, and with what it left under way.
    const completed = { status: "completed", endedAt: at(19, 30) } as const;
    expect(lines(sectionsOf(feedOf(words, completed))[0])[1]).toBe("It started");
  });

  it("a failure that paused the run shows, also with a step beside it still under way", () => {
    const beside = step("a", "wait", at(4), null, { title: "Waiting for CI", ...inside });
    const broke = step("b", "step", at(4), at(6), {
      title: "Building",
      status: "failed",
      detail: "no box",
      ...inside,
    });
    const paused = { status: "paused", detail: "b: no box" } as const;
    const said = (steps: ReadonlyArray<WorkflowStep>, fields?: Partial<WorkflowRun>) =>
      lines(sectionsOf(feedOf(steps, fields))[0]);
    // Its time is until the failure: what still reads as under way beside it goes on no more.
    expect(said([sent, beside, broke], paused)).toEqual(["failed", CHECKING, "no box", 3]);
    // It is the step the run says it paused on, also when both started and ended in one moment.
    const tied = [
      { ...broke, endedAt: at(4) },
      { ...beside, startedAt: at(4) },
    ];
    expect(said([sent, ...tied], paused)).toEqual(["failed", CHECKING, "no box", 1]);
    // Nor does it read as what a step after it came to.
    const later = { ...result(5, "All good"), name: "later" };
    expect(said([sent, tied[0]!, later], paused)).toEqual(["failed", CHECKING, "no box", 1]);
    // While the run goes on, so does the section; and an open question still comes first.
    expect(said([sent, beside, broke])).toEqual(["working", CHECKING, "Waiting for CI", 17]);
    const asks = step("owner", "ask", at(4), null, { title: "Asks you to answer", ...inside });
    expect(said([sent, asks, broke], paused)).toEqual(["asks", CHECKING, "Asks you to answer", 17]);
    // Paused on a step elsewhere, it reads as where it stands, whatever was caught in it.
    const elsewhere = { ...paused, detail: "c: no disk" };
    expect(said([sent, beside, broke], elsewhere)).toEqual([
      "working",
      CHECKING,
      "Waiting for CI",
      17,
    ]);
  });

  it("a failure it went on after in the same moment is not how it ended", () => {
    const broke = { ...sent, name: "try", status: "failed", detail: "no box" } as const;
    const now = { startedAt: at(4), endedAt: at(4) };
    const steps = [sent, { ...broke, ...now }, { ...result(4, "Recovered"), ...now }];
    expect(lines(sectionsOf(feedOf(steps))[0]).slice(0, 2)).toEqual(["done", "Recovered"]);
    expect(lines(sectionsOf(feedOf(steps.slice(0, 2)))[0])[0]).toBe("failed");
    // Nor one that ended while a step beside it, which ended later, was still under way.
    const beside = step("work", "step", at(5), at(9), {
      title: "Work",
      outcome: "Worked",
      ...inside,
    });
    const caught = { ...broke, startedAt: at(4), endedAt: at(6) };
    expect(lines(sectionsOf(feedOf([sent, caught, beside]))[0]).slice(0, 2)).toEqual([
      "done",
      "Worked",
    ]);
    // The other way round, it is.
    const late = { ...caught, endedAt: at(10) };
    expect(lines(sectionsOf(feedOf([sent, late, beside]))[0])).toEqual([
      "failed",
      CHECKING,
      "no box",
      7,
    ]);
  });

  it("two in one run are two rows, also with the same words", () => {
    const second = (one: WorkflowStep, group = "Round 1") => ({
      ...one,
      name: `2/${one.name}`,
      group,
      startedAt: one.startedAt.replace("T00", "T01"),
      endedAt: one.endedAt?.replace("T00", "T01") ?? null,
    });
    const first = [offer, yes, sent, result(11, "1 refuted")];
    const again = first.map((one) => second(one, "Round 2"));
    const feed = feedOf([...first, ...again]);
    expect(readFeed(feed)).toEqual([
      "## Round 1",
      "Offered it",
      "You said yes",
      "+ 1 refuted",
      "## Round 2",
      "Offered it",
      "You said yes",
      "+ 1 refuted",
    ]);
    expect(sectionsOf(feed).map((section) => section.name)).toEqual(["start", "2/start"]);
    // Under one heading the shown steps between them tell them apart; a hidden one never splits.
    const hidden = step("kept", "step", at(5), at(5), { bookkeeping: true });
    const same = [offer, sent, hidden, result(11, "1 refuted"), ...first.map((one) => second(one))];
    expect(sectionsOf(feedOf(same)).map((section) => section.rows.length)).toEqual([2, 2]);
  });

  it("a step left out never splits it, whatever its own label, and can be its first", () => {
    const hidden = (fields: Partial<WorkflowStep>) =>
      step("kept", "step", at(5), at(6), { bookkeeping: true, ...inside, ...fields });
    for (const other of [
      hidden({ section: "Saving" }),
      hidden({ group: undefined }),
      hidden({ section: undefined }),
    ]) {
      const feed = feedOf([sent, other, watch(2, 9, null, "Waiting")]);
      expect(sectionsOf(feed).map((one) => [one.name, one.rows.length])).toEqual([["start", 2]]);
    }
    // It can be the first of a section with another's hidden step after it.
    const next = { section: "Saving" };
    const ahead = [
      sent,
      hidden({ name: "b/1", ...next }),
      hidden({ name: "c/1", section: "Else" }),
      { ...result(9, "Saved"), ...next },
    ];
    expect(sectionsOf(feedOf(ahead)).map((one) => one.name)).toEqual(["start", "b/1"]);
    // Its first step shows while it runs and is left out once done: the row keeps its name, so it
    // doesn't close under its reader, and its time.
    const [running] = sectionsOf(feedOf([yes, watch(1, 4, null, "Waiting")]));
    const [later] = sectionsOf(
      feedOf([yes, watch(1, 4, 9, "Waiting"), watch(2, 9, null, "Waiting")]),
    );
    expect([running!.name, later!.name]).toEqual(["watch/1", "watch/1"]);
    expect(lines(later)).toEqual(["working", CHECKING, "Waiting", 16]);
  });

  it("steps at once share a row inside it, and never with one outside", () => {
    const one = step("a", "agent", at(4), null, { title: "A", ...inside });
    const other = step("b", "agent", at(4), null, { title: "B", ...inside });
    const beside = step("c", "agent", at(5), null, { title: "C", group: "Round 1" });
    const feed = feedOf([sent, one, other, beside]);
    expect(feed.map((row) => row.kind)).toEqual(["section", "agent"]);
    expect(sectionsOf(feed)[0]!.rows.map((row) => row.kind)).toEqual(["step", "together"]);
  });

  it("among all steps, or from a server or a run without the label, every step is its own row", () => {
    const steps = [offer, sent, watch(1, 4, 9, "Waiting"), result(11, "1 refuted")];
    const flat = feedOf(steps, {}, true);
    expect(
      flat.map((row) => (row.kind === "quick" ? null : "name" in row ? row.name : null)),
    ).toEqual(["offer", "start", "watch/1", "result"]);
    expect(sectionsOf(flat)).toEqual([]);
    const unlabelled = steps.map(({ section: _, ...rest }) => rest);
    expect(readFeed(feedOf(unlabelled))).toEqual([
      "## Round 1",
      "Offered it",
      "It started",
      "1 refuted",
    ]);
  });

  it("a run half before and half after the label folds the steps that have it", () => {
    const { section: _, ...before } = sent;
    const feed = feedOf([offer, before, watch(1, 4, 9, "Waiting"), result(11, "1 refuted")]);
    expect(readFeed(feed)).toEqual(["## Round 1", "Offered it", "It started", "+ 1 refuted"]);
  });
});
