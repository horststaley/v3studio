import type { WorkflowRun, WorkflowStep, WorkflowSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkflowFeed,
  buildWorkflowTimeline,
  workflowBeatText,
  workflowNameLabel,
  workflowResultLines,
  workflowRunOutcome,
  workflowRunTitle,
  workflowShownResult,
  workflowStepDetails,
  workflowStepText,
  workflowTogetherName,
} from "./workflows.ts";

const COMMIT = "9f3c2a1d84b0e6f7a5c3d2e1f0a9b8c7d6e5f4a3";
const at = (minute: number) => `2026-12-25T05:${String(minute).padStart(2, "0")}:00.000Z`;

const run = (fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId: "r1",
  workflow: "loop-ticket",
  version: 1,
  title: "ACME-41 Export button keeps its spinner",
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(59),
  endedAt: at(59),
  ...fields,
});

const step = (
  name: string,
  kind: WorkflowStep["kind"],
  minute: number,
  fields: Partial<WorkflowStep> = {},
): WorkflowStep => ({
  name,
  kind,
  status: "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: at(minute),
  endedAt: at(minute + 1),
  ...fields,
});

const workflows: ReadonlyArray<WorkflowSummary> = [
  { name: "loop-ticket", version: 1, title: "Ticket", triggers: [] },
  { name: "loop-sweep", version: 1, title: "Ticket sweep", triggers: ["every 15m"] },
];

const gateReply = (merge: string) => ({
  allow: false,
  seq: null,
  reasons: [
    `head: holds, ${COMMIT} is the open PR's head`,
    "checks: holds, 4 required checks passed, and no hold",
    "reviews: holds, round 2's 2 reviews approve it",
    `merge: ${merge}`,
  ],
});

/**
 * Everything a person reads of a run before "Show details": its name, and each row and card of
 * its steps, among all steps and not, with what its result shows as words.
 */
const shownText = (shown: WorkflowRun, steps: ReadonlyArray<WorkflowStep>) => {
  const lines = [
    workflowRunTitle(shown, workflows, "en-US"),
    workflowNameLabel(shown.workflow, workflows),
    workflowRunOutcome(shown) ?? "",
  ];
  for (const all of [false, true]) {
    const timeline = buildWorkflowTimeline({ run: shown, steps, children: [], nowMs: 0, all });
    for (const row of buildWorkflowFeed(timeline)) {
      if (row.kind === "quick") {
        lines.push(...row.steps.map((quick) => workflowStepText(quick)));
        continue;
      }
      const beats = row.kind === "together" ? row.beats : [row];
      if (row.kind === "together") lines.push(workflowTogetherName(row.beats));
      for (const beat of beats) {
        lines.push(
          workflowBeatText(beat),
          beat.label,
          beat.outcome ?? "",
          beat.task ?? "",
          beat.group ?? "",
          ...beat.points,
          ...beat.taskPoints,
          ...workflowShownResult(beat.result).map((line) => line.value),
        );
      }
    }
  }
  return lines.join("\n");
};

// JSON, a trigger's key, a step's path and a policy's name, as a person must never read them.
const INTERNALS = [/[{}[\]]/, /trigger:/, /\b[a-z]+\/\d+(\/|\b)/, /forbid /, /\.cedar/, COMMIT];

const expectPlain = (text: string) => {
  for (const internal of INTERNALS) expect(text).not.toMatch(internal);
};

describe("a run's name", () => {
  it("is its own, or for a run that gave none its workflow's name and when it started", () => {
    expect(workflowRunTitle(run(), workflows, "en-US")).toBe(
      "ACME-41 Export button keeps its spinner",
    );
    const sweep = run({
      workflow: "loop-sweep",
      title: "loop-sweep trigger:loop-sweep/every:900000:2026-12-25T05:43:55.138Z",
    });
    expect(workflowRunTitle(sweep, workflows, "en-US")).toMatch(/^Ticket sweep · Dec 2[45], \d/);
    // A workflow the list doesn't name reads from its id.
    expect(workflowRunTitle({ ...sweep, workflow: "loop-sweep" }, [], "en-US")).toMatch(
      /^Loop sweep · Dec 2[45]/,
    );
    // A run started by hand carries its key the same way.
    expect(
      workflowRunTitle(run({ title: "loop-ticket 1b2c3d4e-key" }), workflows, "en-US"),
    ).toMatch(/^Ticket · /);
    // A name of its own with spaces is kept, even after its workflow's name.
    expect(workflowRunTitle(run({ title: "loop-ticket for ACME-41" }), workflows, "en-US")).toBe(
      "loop-ticket for ACME-41",
    );
  });
});

describe('"Show details"', () => {
  it("lays a step's raw facts out as fields, nested values by their path, never as JSON", () => {
    const details = workflowStepDetails(
      step("project", "step", 0, {
        result: {
          project: "37c28496-91be-4d0e-a3f1-0b2c7e9d4f12",
          reviewers: [{ name: "kimi", model: { model: "kimi-k3" } }],
          proves: false,
          extra: null,
          none: [],
        },
      }),
    );
    expect(details).toEqual([
      { label: "Step", value: "project" },
      { label: "Kind", value: "step" },
      { label: "Tries", value: "1" },
      { label: "project", value: "37c28496-91be-4d0e-a3f1-0b2c7e9d4f12" },
      { label: "reviewers 1 › name", value: "kimi" },
      { label: "reviewers 1 › model › model", value: "kimi-k3" },
      { label: "proves", value: "no" },
      { label: "extra", value: "none" },
      { label: "none", value: "none" },
    ]);
    expect(workflowResultLines(["a", ["b"]])).toEqual([
      { label: "1", value: "a" },
      { label: "2 1", value: "b" },
    ]);
    expect(workflowResultLines("Merged")).toEqual([{ label: null, value: "Merged" }]);
  });

  it("stops a huge result at its first fields and says how many it left out", () => {
    const lines = workflowResultLines(Array.from({ length: 250 }, (_, index) => index));
    expect(lines).toHaveLength(201);
    expect(lines.at(-1)).toEqual({ label: "…", value: "50 more" });
  });
});

describe("the gate of a run made before its workflow worded it", () => {
  const gate = (merge: string, minute: number, name = "gate/2/1") =>
    step(name, "step", minute, {
      title: "Asking the warden's gate",
      group: "Round 2",
      outcome: "The gate refused",
      points: gateReply(merge).reasons,
      result: gateReply(merge),
    });
  const beatOf = (steps: ReadonlyArray<WorkflowStep>, name: string) =>
    buildWorkflowTimeline({ run: run(), steps, children: [], nowMs: 0 }).rows.find(
      (row) => row.kind !== "quick" && row.name === name,
    );

  it("asks for the owner's yes when only the merge was refused, before they were asked", () => {
    const steps = [gate("refused, forbid acme.cedar#3: merging needs the owner", 10)];
    expect(beatOf(steps, "gate/2/1")).toMatchObject({
      outcome: "Needs your yes to merge",
      points: [
        "The rule says: merging needs the owner",
        "Checks passed and every reviewer approved this commit",
      ],
    });
  });

  it("calls a refusal after the owner's yes for that commit a real one", () => {
    const steps = [
      gate("refused, forbid acme.cedar#3: merging needs the owner", 10),
      step(`merge/${COMMIT}`, "ask", 11, { result: { choice: "Merge" } }),
      gate("refused, forbid acme.cedar#5: the repo is frozen", 13, "gate/2/2"),
    ];
    expect(beatOf(steps, "gate/2/2")).toMatchObject({
      outcome: "Not merged: a rule refuses the merge",
      points: ["The rule says: the repo is frozen"],
    });
  });

  it("names a failing check, and leaves a step that isn't a gate as its workflow worded it", () => {
    const failing = step("gate/1/1", "step", 5, {
      title: "Asking the warden's gate",
      outcome: "The gate refused",
      result: {
        ...gateReply("holds, the owner answered merge"),
        reasons: [
          `head: holds, ${COMMIT} is the open PR's head`,
          "checks: refused, Test Web 2 is completed/failure",
          "reviews: holds, round 1's 2 reviews approve it",
          "merge: holds, the owner answered merge",
        ],
      },
    });
    expect(beatOf([failing], "gate/1/1")).toMatchObject({
      outcome: "Not merged: the check “Test Web 2” failed",
      points: [],
    });
    const other = step("ci/1", "step", 5, {
      title: "Reading CI",
      outcome: "The gate refused",
      result: { state: "passing" },
    });
    expect(beatOf([other], "ci/1")).toMatchObject({ outcome: "The gate refused" });
  });
});

describe('what a person reads before "Show details"', () => {
  it("holds no JSON, trigger key, step path or policy name for a whole ticket run", () => {
    const steps = [
      step("project", "step", 0, {
        title: "Reading the project's settings",
        bookkeeping: true,
        result: { project: "37c28496-91be-4d0e-a3f1-0b2c7e9d4f12", repo: "acme/app" },
      }),
      step("dispatch", "agent", 1, {
        title: "Opus is reading the ticket",
        outcome: "Opus planned the work",
        result: { decision: "build", plan: "Clear the busy flag in a finally block." },
      }),
      step("dispatch/kept", "step", 3, { title: "Saved its place", bookkeeping: true }),
      step("pickup/check", "step", 3, {
        title: "Looking for a permit to pick it up",
        outcome: "A permit lets the loop pick it up",
        bookkeeping: true,
        result: true,
      }),
      step("ci/1/1/wait", "sleep", 4, {
        title: "Waiting for CI",
        group: "Round 1",
        bookkeeping: true,
      }),
      step("ci/1", "step", 9, {
        title: "Reading CI",
        group: "Round 1",
        outcome: "CI passed",
        result: { state: "passing", head: COMMIT, failing: [] },
      }),
      step("review/1/kimi", "agent", 10, {
        title: "Kimi is reviewing",
        group: "Round 1",
        together: "2 reviews",
        outcome: "Kimi asked for 1 change",
        points: ["a.ts:3: Export spinner never stops when the request fails."],
        result: { verdict: "changes", head: COMMIT, findings: [{ summary: "Spinner" }] },
      }),
      step("fix/1", "agent", 20, {
        title: "Opus is fixing it",
        group: "Round 1",
        task: "Fix what the reviewers found (1 point)",
        taskPoints: ["Kimi: a.ts:3: Export spinner never stops when the request fails."],
        outcome: "Opus pushed a fix and answered 1 point",
        points: [
          "Kimi: “a.ts:3: Export spinner never stops when the request fails.” Fixed. It clears the flag in a finally block.",
        ],
        result: { head: COMMIT, answers: [{ finding: 1, answer: "fixed", reason: "Done." }] },
      }),
      step("gate/2/1", "step", 40, {
        title: "Asking the warden's gate",
        group: "Round 2",
        outcome: "Needs your yes to merge",
        points: [
          "The rule says: merging needs the owner",
          "Checks passed and both reviewers approved this commit",
        ],
        result: gateReply("refused, forbid acme.cedar#3: merging needs the owner"),
      }),
      step(`merge/${COMMIT}`, "ask", 41, {
        title: "Asks you whether to merge it",
        group: "Round 2",
        outcome: "You said Merge",
        result: { choice: "Merge" },
      }),
      step("land/2/2", "step", 50, {
        title: "Merging",
        group: "Round 2",
        outcome: "Merged pull request #212",
        result: { outcome: "merged", sha: COMMIT },
      }),
    ];
    expectPlain(shownText(run({ detail: "Merged acme/app#212".replace("#", " ") }), steps));
  });

  it("holds none for a sweep, an old one's name included", () => {
    const sweep = run({
      workflow: "loop-sweep",
      title: "loop-sweep trigger:loop-sweep/every:900000:2026-12-25T05:43:55.138Z",
      detail: "Saw to the runs of 3 open tickets",
      result: { started: 3, refused: [] },
    });
    expectPlain(
      shownText(sweep, [
        step("start", "step", 0, {
          title: "Looking for open tickets with no run",
          outcome: "Saw to the runs of 3 open tickets",
          result: { started: 3, refused: [] },
        }),
      ]),
    );
  });

  it("holds none for an old run's refused gate, nor for a cancelled run", () => {
    expectPlain(
      shownText(run({ status: "stopped", detail: "not merged" }), [
        step("gate/2/1", "step", 0, {
          title: "Asking the warden's gate",
          outcome: "The gate refused",
          points: gateReply("refused, forbid acme.cedar#3: merging needs the owner").reasons,
          result: gateReply("refused, forbid acme.cedar#3: merging needs the owner"),
        }),
      ]),
    );
    expectPlain(
      shownText(
        run({
          status: "cancelled",
          detail: "",
          title: "loop-ticket trigger:loop-intake/issues:https://linear.app/acme/issue/ACME-9",
        }),
        [
          step("project", "step", 0, {
            title: "Reading the project's settings",
            bookkeeping: true,
            result: { project: "37c28496" },
          }),
          step("build", "agent", 1, {
            title: "Opus is building it",
            status: "failed",
            detail: "Cancelled",
            endedAt: at(3),
          }),
        ],
      ),
    );
  });
});
