import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunSubject,
  WorkflowStep,
  WorkflowSummary,
} from "@t3tools/contracts/workflow";
import { mSource } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import { type EnvironmentThreadShell, presentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import {
  workflowChatOf,
  workflowList,
  workflowListOpensOn,
  type WorkflowListTab,
  workflowListTitle,
  workflowListWords,
  workflowWakeDays,
} from "./workflowList.ts";
import { withWorkflowRun } from "./workflows.ts";

const here = EnvironmentId.make("here");
const at = (minute: number) => `2026-11-02T15:${String(minute).padStart(2, "0")}:00.000Z`;
const clock = { locale: "en-US", nowMs: Date.parse(at(59)) };
const names: Record<string, string> = { garden: "Garden", museum: "Museum" };

const workflows: ReadonlyArray<WorkflowSummary> = [
  { name: "ticket", version: 1, triggers: [] },
  { name: "keeper", version: 1, triggers: [], listed: "dispatcher" },
  { name: "wake", version: 1, triggers: [], listed: "background" },
];
const run = (runId: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId,
  workflow: "ticket",
  version: 1,
  title: runId,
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
const done = (minute: number) =>
  ({ status: "completed", updatedAt: at(minute), endedAt: at(minute) }) as const;
const wake = (runId: string, fields: Partial<WorkflowRun> = {}) =>
  run(runId, { workflow: "wake", ...fields });
const ticketIn = (projectId: string) =>
  ({
    subject: {
      kind: "issue",
      title: "",
      url: null,
      address: { projectId },
    } as unknown as WorkflowRunSubject,
  }) satisfies Partial<WorkflowRun>;
const failedAt = (step: string): Partial<WorkflowRun> => ({
  status: "paused",
  detail: `${step}: no answer`,
  progress: { done: 1, failed: 1, step: null, failedStep: { name: step } },
});
const asks = (runId: string): WorkflowQuestion => ({
  runId,
  name: "approve",
  request: { title: "Plant the beans?" },
  askedAt: at(7),
  thread: null,
});

const thread = (projectId: string, fields: Partial<EnvironmentThreadShell> = {}) => ({
  ...presentThreadShell(here, {
    ...v2ThreadShell,
    id: ThreadId.make(`chat-${projectId}`),
    projectId: ProjectId.make(projectId),
  }),
  ...fields,
});
const keeper = (runId: string, projectId: string, fields: Partial<WorkflowRun> = {}) =>
  run(runId, {
    workflow: "keeper",
    title: `The keeper of ${projectId}`,
    status: "waiting",
    detail: "events/3",
    thread: { threadId: `chat-${projectId}`, environmentId: null },
    ...fields,
  });

const listOf = (
  runs: ReadonlyArray<WorkflowRun>,
  {
    questions = [],
    tab = "all",
    threads = [thread("garden"), thread("museum")],
  }: {
    readonly questions?: ReadonlyArray<WorkflowQuestion>;
    readonly tab?: WorkflowListTab;
    readonly threads?: ReadonlyArray<EnvironmentThreadShell>;
  } = {},
) => {
  const list = workflowList({ workflows, runs, questions }, tab, {
    environmentId: here,
    threadOf: (_, threadId) => threads.find((one) => one.id === threadId),
    projectTitle: (_, projectId) => names[projectId] ?? null,
  });
  return {
    list,
    projects: list.projects.map(({ title, rows }) => [
      title,
      rows.map((row) => {
        const words = workflowListWords(row, workflows, mSource, clock);
        return [words.title, words.state?.word, words.line].filter(Boolean).join(" | ");
      }),
    ]),
    background: list.background.map(({ node }) => node.run.runId),
  };
};

describe("the list of work", () => {
  it("is empty but for the line at its end when only background runs are there", () => {
    expect(listOf([wake("one"), wake("two", done(2))])).toMatchObject({
      projects: [],
      background: ["two", "one"],
    });
  });

  it("shows a background run by itself once it asks or fails, and one a person started", () => {
    const { projects, background } = listOf(
      [
        wake("quiet"),
        wake("broke", { ...failedAt("until"), updatedAt: at(3) }),
        wake("asking", { status: "waiting", detail: "approve", updatedAt: at(2) }),
        wake("mine", { ...done(1), byHand: true }),
      ],
      { questions: [asks("asking")] },
    );
    expect(projects).toEqual([
      [
        null,
        [
          "broke | Paused | no answer",
          "asking | Needs you | Asks: Plant the beans?",
          "mine | Finished",
        ],
      ],
    ]);
    expect(background).toEqual(["quiet"]);
  });

  it("groups runs by project, what needs a person first, and those of no known project last", () => {
    const { projects } = listOf(
      [
        run("loose"),
        run("beans", ticketIn("garden")),
        run("roof", { ...ticketIn("museum"), status: "waiting", detail: "approve" }),
        run("door", { ...ticketIn("museum"), ...done(9) }),
        // In no project this app has, as one since removed.
        run("gone", ticketIn("elsewhere")),
        keeper("m1", "museum"),
      ],
      { questions: [asks("roof")] },
    );
    expect(projects).toEqual([
      [
        "Museum",
        [
          "Museum dispatcher | Waiting for news",
          "roof | Needs you | Asks: Plant the beans?",
          "door | Finished",
        ],
      ],
      ["Garden", ["beans | Working"]],
      [null, ["loose | Working", "gone | Working"]],
    ]);
  });

  it("puts a run about a chat, as a dispatcher's wake-up is, in that chat's project", () => {
    const about = (address: object): Partial<WorkflowRun> => ({
      ...failedAt("until"),
      subject: { kind: "thread", title: "", url: null, address } as unknown as WorkflowRunSubject,
    });
    const { projects } = listOf([
      wake("by its chat", about({ threadId: "chat-garden" })),
      // Its project is known even while its chat isn't.
      wake("by its project", about({ threadId: "chat-gone", projectId: "museum" })),
      wake("neither", about({ threadId: "chat-gone" })),
    ]);
    expect(projects).toEqual([
      ["Garden", ["by its chat | Paused | no answer"]],
      ["Museum", ["by its project | Paused | no answer"]],
      [null, ["neither | Paused | no answer"]],
    ]);
  });

  it("calls a dispatcher's run by its project's name, as its row does", () => {
    const title = (one: WorkflowRun, project: string | null) =>
      workflowListTitle(one, project, workflows, mSource, "en-US");
    expect(title(keeper("g", "garden"), "Garden")).toBe("Garden dispatcher");
    expect(title(keeper("g", "garden"), null)).toBe("The keeper of garden");
    expect(title(run("beans"), "Garden")).toBe("beans");
  });

  it("gives a project's dispatcher one row, its last run, that says Off once it is off", () => {
    const runs = [
      keeper("g1", "garden", { ...done(5), startedAt: at(1) }),
      keeper("g2", "garden", { startedAt: at(6), updatedAt: at(6) }),
      keeper("m1", "museum", done(4)),
    ];
    const all = listOf(runs);
    expect(all.projects).toEqual([
      ["Garden", ["Garden dispatcher | Waiting for news"]],
      ["Museum", ["Museum dispatcher | Off"]],
    ]);
    // Its run before stays in reach.
    expect(all.background).toEqual(["g1"]);
    expect(all.list.projects[0]?.rows[0]?.thread?.id).toBe("chat-garden");
    const running = listOf(runs, { tab: "running" });
    expect(running.projects.map(([title]) => title)).toEqual(["Garden"]);
    expect(running.background).toEqual([]);
  });

  it("shows a dispatcher's run a person started that came to nothing, with why", () => {
    const { projects, background } = listOf([
      keeper("g1", "garden"),
      keeper("mine", "garden", {
        status: "stopped",
        detail: "Only the loop starts it",
        startedAt: at(6),
        updatedAt: at(6),
        endedAt: at(6),
        byHand: true,
        thread: undefined,
      }),
    ]);
    expect(projects).toEqual([
      ["Garden", ["Garden dispatcher | Waiting for news"]],
      [null, ["The keeper of garden | Stopped | Only the loop starts it"]],
    ]);
    expect(background).toEqual([]);
  });

  it("says a dispatcher whose run can't start yet waits for its turn", () => {
    const queued = keeper("g1", "garden", { status: "waiting", detail: "queue keeper" });
    expect(listOf([queued]).projects).toEqual([
      ["Garden", ["Garden dispatcher | Waiting for its turn"]],
    ]);
  });

  it("tells dispatchers of the same title apart by project, and one retitled as the same", () => {
    const same = { title: "Project dispatcher" };
    const runs = [
      keeper("g1", "garden", { ...done(3), title: "Its old name" }),
      keeper("g2", "garden", { ...same, startedAt: at(4), updatedAt: at(4) }),
      keeper("m1", "museum", { ...same, startedAt: at(5), updatedAt: at(5) }),
    ];
    const { projects, background } = listOf(runs);
    expect(projects).toEqual([
      ["Garden", ["Garden dispatcher | Waiting for news"]],
      ["Museum", ["Museum dispatcher | Waiting for news"]],
    ]);
    expect(background).toEqual(["g1"]);
  });

  it("says a dispatcher works while its chat does, and why it is stopped when it paused", () => {
    const base = thread("garden");
    const busy = thread("garden", {
      runtime: { ...base.runtime!, status: "running" },
    });
    expect(listOf([keeper("g", "garden")], { threads: [busy] }).projects).toEqual([
      ["Garden", ["Garden dispatcher | Working"]],
    ]);
    // Off stays Off while someone writes in its chat.
    expect(listOf([keeper("g", "garden", done(1))], { threads: [busy] }).projects).toEqual([
      ["Garden", ["Garden dispatcher | Off"]],
    ]);
    expect(listOf([keeper("g", "garden", failedAt("wake/3/0"))]).projects).toEqual([
      ["Garden", ["Garden dispatcher | Paused | no answer"]],
    ]);
  });

  it("keeps a run its workflow found nothing to do in out of the way, and one it was invoked by whole", () => {
    const { projects, background } = listOf([
      run("nothing", { status: "skipped", endedAt: at(2) }),
      run("parent", { status: "waiting", detail: "child" }),
      run("child", { parentRunId: "parent" }),
    ]);
    expect(projects.flatMap(([, rows]) => rows)).toEqual(["parent | Runs child"]);
    expect(background).toEqual(["nothing"]);
  });

  it("opens on what is under way only while some of that is work", () => {
    const opensOn = (runs: ReadonlyArray<WorkflowRun>, questions: WorkflowQuestion[] = []) =>
      workflowListOpensOn({ workflows, runs, questions });
    expect(opensOn([run("beans", done(1)), wake("sweep")])).toBe("all");
    expect(opensOn([run("beans")])).toBe("running");
    expect(opensOn([keeper("g", "garden")])).toBe("running");
    expect(opensOn([wake("mine", { byHand: true })])).toBe("running");
    expect(opensOn([wake("stuck", failedAt("until"))])).toBe("running");
    expect(opensOn([wake("asking")], [asks("asking")])).toBe("running");
    const cancelled = run("stopping", { ...done(3), status: "cancelled" });
    expect(opensOn([cancelled, run("going", { parentRunId: "stopping" })])).toBe("running");
  });

  it("opens the chat a run is about, and the one a dispatcher keeps, from the run's page", () => {
    const about = {
      kind: "thread",
      title: "",
      url: null,
      address: { threadId: "chat-garden" },
    } as unknown as WorkflowRunSubject;
    const agent = { threadId: "agent", environmentId: null };
    const chat = { threadId: "chat-garden", environmentId: null };
    expect(workflowChatOf(wake("w", { subject: about, thread: agent }), false)).toEqual(chat);
    expect(workflowChatOf(run("beans", { ...ticketIn("garden"), thread: agent }), false)).toBe(
      null,
    );
    expect(workflowChatOf(keeper("g", "garden"), true)).toEqual(chat);
    // Read on its own, a run has no thread of the list's: before its first wake-up, only its subject.
    expect(workflowChatOf(run("off", { workflow: "keeper", subject: about }), true)).toEqual(chat);
  });

  it("keeps a cancelled run under Running while one it invoked still asks or goes on", () => {
    const cancelled = { ...done(3), status: "cancelled" } as const;
    const { projects } = listOf(
      [
        run("over", cancelled),
        run("asked", cancelled),
        run("asking", { parentRunId: "asked", status: "waiting", detail: "approve" }),
        run("stopping", cancelled),
        run("going", { parentRunId: "stopping" }),
      ],
      { tab: "running", questions: [asks("asking")] },
    );
    expect(projects.flatMap(([, rows]) => rows)).toEqual([
      "asked | Needs you | asking: Asks: Plant the beans?",
      "stopping | Cancelled | Ended early",
    ]);
  });

  it("keeps a project's unfinished setup in both lists, and leaves out what its page asked", () => {
    const setup = (runId: string, minute: number, state: string) =>
      run(runId, {
        workflow: "loop-project-setup",
        tags: ["project:garden"],
        byHand: true,
        startedAt: at(minute),
        ...done(minute),
        detail: "Set up in part.",
        result: { state, parts: [] },
      });
    const proposal = run("proposal", { workflow: "loop-project-proposal", byHand: true });
    const search = run("search", { workflow: "loop-package-search", byHand: true });
    const half = setup("half", 1, "incomplete");
    for (const tab of ["running", "all"] as const) {
      const list = listOf([proposal, search, half], { tab });
      expect(list.projects).toEqual([["Garden", ["half | Not finished | Set up in part."]]]);
      expect(list.background).toEqual([]);
    }
    expect(listOf([half, setup("whole", 2, "ready")], { tab: "running" }).projects).toEqual([]);
  });

  it("tells a round, a wake-up's time, and since when, with no step's name or id", () => {
    const progress = (step: Partial<NonNullable<WorkflowRun["progress"]>["step"]>) => ({
      progress: {
        done: 2,
        failed: 0,
        step: {
          name: "r2/a",
          kind: "agent",
          status: "running",
          startedAt: at(4),
          ...step,
        } as never,
      },
    });
    const { list } = listOf([
      run("beans", {
        status: "waiting",
        detail: "agent r2/a",
        updatedAt: at(9),
        ...progress({ title: "Reviewer 1 is reviewing", group: "Round 2" }),
      }),
      run("nap", {
        status: "waiting",
        detail: "sleep until",
        ...progress({ name: "until", kind: "sleep", wakesAt: at(50) }),
      }),
      run("long nap", {
        status: "waiting",
        detail: "sleep until",
        ...progress({ name: "until", kind: "sleep", wakesAt: "2026-11-05T15:00:00.000Z" }),
      }),
      run("next year", {
        status: "waiting",
        detail: "sleep until",
        ...progress({ name: "until", kind: "sleep", wakesAt: "2027-11-02T15:50:00.000Z" }),
      }),
      run("news", { status: "waiting", detail: "events 9" }),
      run("queued", { status: "waiting", detail: "queue builders" }),
      run("second", { status: "waiting", detail: "queue loop-project-setup/p1" }),
      run("proof", { status: "waiting", detail: "queue aristotle-project/p1" }),
    ]);
    const words = list.projects[0]!.rows.map((row) =>
      workflowListWords(row, workflows, mSource, clock),
    );
    expect(words[0]).toEqual({
      title: "beans",
      state: null,
      line: "Round 2: Reviewer 1 is reviewing",
      since: at(4),
    });
    expect(words.slice(1).map(({ line }) => line)).toEqual([
      expect.stringMatching(/^Wakes at \d+:50\s[AP]M$/),
      expect.stringMatching(/^Wakes on Nov \d at \d+:\d\d\s[AP]M$/),
      expect.stringMatching(/^Wakes on Nov \d, 2027 at \d+:50\s[AP]M$/),
      "Waiting for news",
      "Waiting for its turn",
      "Waits for the setup of this project that is already going",
      "Waits for another ticket's proof in the same Aristotle project",
    ]);
  });
});

describe("a dispatcher's log", () => {
  const step = (name: string, fields: Partial<WorkflowStep> = {}): WorkflowStep => ({
    name,
    kind: "agent",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: "chat-garden",
    environmentId: null,
    result: null,
    said: null,
    startedAt: at(1),
    endedAt: at(2),
    ...fields,
  });

  it("has a line for each time it was woken, newest first by day, and any step that failed", () => {
    const days = workflowWakeDays(
      [
        step("thread", {
          title: "Started",
          outcome: "Two beds are dug.",
          startedAt: "2026-11-01T15:00:00.000Z",
        }),
        step("events/0", { kind: "wait", bookkeeping: true, title: "Waiting for news" }),
        step("wake/0/0", { title: "The beans merged", outcome: "Next come the peas." }),
        step("wake/0/1", { title: "The beans merged", bookkeeping: true, status: "failed" }),
        step("batch/1", {
          kind: "step",
          title: "Gathering the news",
          bookkeeping: true,
          status: "failed",
          detail: "no answer",
          startedAt: at(3),
        }),
        step("wake/1/0", { title: "You answered: Yes", status: "running", startedAt: at(4) }),
        step("long ago", { title: "It began", startedAt: "2025-11-02T15:00:00.000Z" }),
      ],
      mSource,
      clock,
    );
    expect(
      days.map(({ day, lines }) => [day, ...lines.map(({ why, answer }) => [why, answer])]),
    ).toEqual([
      [
        "Today",
        ["You answered: Yes", null],
        ["Gathering the news", "no answer"],
        ["The beans merged", "Next come the peas."],
      ],
      ["Yesterday", ["Started", "Two beds are dug."]],
      ["Nov 2, 2025", ["It began", null]],
    ]);
  });

  it("shows an agent's reply when its workflow gives a step no words of its own", () => {
    const answer = (fields: Partial<WorkflowStep>) =>
      workflowWakeDays([step("wake", fields)], mSource, clock)[0]?.lines[0]?.answer;
    expect(answer({ result: "## Done\n\nTwo **beds** are dug.\n\nMore." })).toBe(
      "Two beds are dug.",
    );
    expect(answer({ result: { beds: 2 }, said: "Two beds are dug." })).toBe("Two beds are dug.");
    expect(answer({ result: "" })).toBe(null);
  });

  it("tells yesterday across a change of the clocks", () => {
    vi.stubEnv("TZ", "America/New_York");
    try {
      // March 8, 2026 has 23 hours there; it is half past midnight on the 9th.
      const days = workflowWakeDays(
        [step("wake/1/0", { startedAt: "2026-03-08T16:00:00.000Z" })],
        mSource,
        { locale: "en-CA", nowMs: Date.parse("2026-03-09T04:30:00.000Z") },
      );
      expect(days.map(({ day }) => day)).toEqual(["Yesterday"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names a dispatcher's run read on its own by its project, from its steps' chat", () => {
    const old = run("old", { workflow: "keeper", title: "garden's dispatcher", ...done(1) });
    const { runs } = withWorkflowRun(
      { workflows, runs: [], questions: [] },
      {
        run: old,
        steps: [step("thread"), step("ask", { kind: "ask", threadId: null })],
        references: [],
      },
    );
    expect(runs[0]?.thread).toEqual({ threadId: "chat-garden", environmentId: null });
  });
});
