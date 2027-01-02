import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  dispatcherQuestionsFold,
  dispatcherQuestionsFoldWith,
  dispatcherQuestionsShown,
  dispatcherThreadQuestions,
  needsYouAbout,
  needsYouGroups,
  needsYouItems,
  type NeedsYouQuestion,
  needsYouQuestionKey,
  needsYouThreadKey,
  needsYouUnlisted,
  threadLoginQuestions,
  threadOwnQuestions,
} from "./needsYou.ts";

const studio = EnvironmentId.make("env-studio");
const laptop = EnvironmentId.make("env-laptop");
const lumen = ProjectId.make("project-lumen");
const quill = ProjectId.make("project-quill");

function shell(id: string, overrides: Partial<EnvironmentThreadShell> = {}) {
  return {
    id: ThreadId.make(id),
    environmentId: studio,
    projectId: lumen,
    title: id,
    updatedAt: "2026-12-20T10:00:00.000Z",
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    ...overrides,
  } as EnvironmentThreadShell;
}

function run(runId: string, subject?: WorkflowRun["subject"]): WorkflowRun {
  return {
    runId,
    workflow: "ship-ticket",
    version: 1,
    title: "Ship LUM-42",
    status: "waiting",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    ...(subject === undefined ? {} : { subject }),
    startedAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-20T08:00:00.000Z",
    endedAt: null,
  };
}

function question(runId: string, overrides: Partial<WorkflowQuestion> = {}): WorkflowQuestion {
  return {
    runId,
    name: "merge",
    request: { title: "Merge “Faster thumbnail cache” into main?", choices: ["Merge", "Stop"] },
    askedAt: "2026-12-20T09:00:00.000Z",
    asking: "a1",
    thread: null,
    ...overrides,
  };
}

const issueSubject: WorkflowRun["subject"] = {
  kind: "issue",
  key: "LUM-42",
  address: { projectId: lumen, tracker: "linear", scope: "LUM", key: "LUM-42" },
  title: "Faster thumbnail cache",
  url: "https://tracker.example/LUM-42",
};

describe("needsYouItems", () => {
  it("lists every server's questions and waiting threads, oldest first", () => {
    const items = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [run("run-1", issueSubject)],
            questions: [question("run-1")],
          },
        },
        {
          environmentId: laptop,
          snapshot: {
            workflows: [],
            runs: [],
            questions: [
              question("run-9", {
                name: "ask",
                request: { title: "Which token set should dark mode use?", choices: ["A"] },
                askedAt: "2026-12-20T09:35:00.000Z",
              }),
            ],
          },
        },
      ],
      threads: [
        shell("approval", { hasPendingApprovals: true, updatedAt: "2026-12-20T09:20:00.000Z" }),
        shell("input", {
          environmentId: laptop,
          projectId: quill,
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-12-20T09:55:00.000Z",
        }),
        shell("idle"),
      ],
    });

    expect(items.map((item) => item.key)).toEqual([
      needsYouQuestionKey(studio, question("run-1")),
      needsYouThreadKey(studio, "approval"),
      needsYouQuestionKey(laptop, question("run-9", { name: "ask" })),
      needsYouThreadKey(laptop, "input"),
    ]);
    const [merge, approval, , input] = items;
    expect(merge).toMatchObject({
      kind: "question",
      title: "Merge “Faster thumbnail cache” into main?",
      projectId: lumen,
      subject: { label: "LUM-42", title: "Faster thumbnail cache" },
    });
    expect(approval).toMatchObject({ kind: "thread", request: "approval", projectId: lumen });
    expect(input).toMatchObject({ kind: "thread", request: "input", projectId: quill });
  });

  it("gives a question asked again a new key", () => {
    expect(needsYouQuestionKey(studio, question("run-1", { asking: "a2" }))).not.toBe(
      needsYouQuestionKey(studio, question("run-1")),
    );
  });

  it("names a question's project from its thread when the run's subject has none", () => {
    const [item] = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [run("run-2")],
            questions: [
              question("run-2", { thread: { threadId: "builder", environmentId: laptop } }),
            ],
          },
        },
      ],
      threads: [shell("builder", { environmentId: laptop, projectId: quill })],
    });
    expect(item).toMatchObject({ projectId: quill, projectEnvironmentId: laptop, subject: null });
  });

  it("names no project for what the Studio chat asks, which is in none", () => {
    const chat = shell("studio", {
      hasPendingUserInput: true,
      workflowRun: { runId: "run-5", workflow: "studio", step: "turn:1", role: "studio" },
    } as Partial<EnvironmentThreadShell>);
    const items = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [run("run-5")],
            questions: [
              question("run-5", {
                thread: { environmentId: studio, threadId: chat.id },
              } as Partial<WorkflowQuestion>),
            ],
          },
        },
      ],
      threads: [chat],
    });
    expect(items.map(({ kind, projectId }) => ({ kind, projectId }))).toEqual(
      expect.arrayContaining([
        { kind: "question", projectId: null },
        { kind: "thread", projectId: null },
      ]),
    );
    expect(items).toHaveLength(2);
  });

  it("names a proposal's project as it was made, with no chip, even after its thread moved", () => {
    const [item] = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [
              run("run-3", {
                kind: "thread",
                key: "dispatcher",
                address: { threadId: "dispatcher", projectId: lumen },
                title: "",
                url: null,
              }),
            ],
            questions: [question("run-3")],
          },
        },
      ],
      // Its thread now in another project.
      threads: [shell("dispatcher", { projectId: quill })],
    });
    expect(item).toMatchObject({ projectId: lumen, projectEnvironmentId: studio, subject: null });
  });

  it("keeps an ordinary thread subject as it was, with no project", () => {
    const [item] = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [
              run("run-4", {
                kind: "thread",
                key: "elsewhere",
                address: { threadId: "elsewhere" },
                title: "",
                url: null,
              }),
            ],
            questions: [question("run-4")],
          },
        },
      ],
      threads: [shell("elsewhere", { projectId: quill })],
    });
    expect(item).toMatchObject({
      projectId: null,
      subject: { label: "thread", title: "", url: null },
    });
  });

  it("says once what a question's run is about", () => {
    const about = (title: string, subject: NeedsYouQuestion["subject"]) =>
      needsYouAbout({ run: { ...run("run-1"), title }, subject } as NeedsYouQuestion, "en-US");
    const ticket = { label: "LUM-42", title: "Faster cache", url: "https://example.com/LUM-42" };
    expect(about("LUM-42 Faster cache", ticket)).toEqual(["LUM-42 Faster cache"]);
    // Titled by the ticket's other number, as one imported from another tracker has.
    expect(about("OLD-7: Faster cache", ticket)).toEqual(["OLD-7: Faster cache"]);
    expect(about("Nightly check", ticket)).toEqual(["LUM-42 Faster cache", "Nightly check"]);
    // A run with no title of its own is known by its workflow and when it began, not by its key.
    expect(about(`${run("run-1").workflow} loop/tries/${"0a".repeat(16)}/`, null)).toEqual([
      expect.stringMatching(/^[A-Z][a-z ]+ · \w+ \d+, [\d:]+\s[AP]M$/),
    ]);
    // Its key can hold the ticket it was started for, which its shown title then does not.
    const key = `trigger:["issues","garden",[],""]:https://example.com/LUM-42`;
    expect(about(`${run("run-1").workflow} ${key}`, ticket)).toEqual([
      "LUM-42 Faster cache",
      expect.stringContaining(" · "),
    ]);
    // An item with no name but its title.
    const page = { label: "Release notes", title: "Release notes", url: "https://example.com/n" };
    expect(about("Nightly check", page)).toEqual(["Release notes", "Nightly check"]);
    // A ticket known by its address alone still has its key; a thread like that has no name.
    const unnamed = { key: "k", address: {}, title: "", url: null };
    const nightly = { ...run("run-1"), title: "Nightly check" };
    const asked = (kind: string, label: string) =>
      needsYouAbout(
        {
          run: { ...nightly, subject: { ...unnamed, kind } },
          subject: { label, title: "", url: null },
        } as NeedsYouQuestion,
        "en-US",
      );
    expect(asked("issue", "LUM-42")).toEqual(["LUM-42", "Nightly check"]);
    expect(asked("thread", "thread")).toEqual(["Nightly check"]);
  });

  it("leaves out archived threads, and a child's request rolled up on its parent", () => {
    const items = needsYouItems({
      workflows: [],
      threads: [
        shell("archived", { hasPendingApprovals: true, archivedAt: "2026-12-20T09:00:00.000Z" }),
        shell("parent", { pendingSubagentRequest: "approval" }),
        shell("child", { hasPendingApprovals: true }),
      ],
    });
    expect(items.map((item) => item.key)).toEqual([needsYouThreadKey(studio, "child")]);
  });

  it("is empty with nothing waiting, or before a server's list arrives", () => {
    expect(
      needsYouItems({ workflows: [{ environmentId: studio, snapshot: undefined }], threads: [] }),
    ).toEqual([]);
  });
});

describe("needsYouGroups", () => {
  const asked = (runId: string, data: { readonly onlyYou?: boolean | string } = {}) =>
    question(runId, {
      request: { title: runId, choices: ["Yes"], data },
    });
  const groups = (questions: ReadonlyArray<WorkflowQuestion>) =>
    needsYouGroups(
      needsYouItems({
        workflows: [
          {
            environmentId: studio,
            snapshot: { workflows: [], runs: [], questions: [...questions] },
          },
        ],
        threads: [],
      }),
    ).map(({ group, items }) => [
      group,
      items.map((item) => (item.kind === "question" ? item.question.runId : item.thread.id)),
    ]);

  it("puts what only the owner can do after the decisions, each as the list has it", () => {
    expect(groups([asked("app", { onlyYou: true }), asked("merge", {}), asked("design")])).toEqual([
      ["decide", ["merge", "design"]],
      ["onlyYou", ["app"]],
    ]);
  });

  it("leaves an empty group out", () => {
    expect(groups([asked("app", { onlyYou: true })])).toEqual([["onlyYou", ["app"]]]);
    expect(groups([])).toEqual([]);
  });

  it("takes a question that doesn't say so plainly, and a thread's own, as decisions", () => {
    const items = needsYouItems({
      workflows: [
        {
          environmentId: studio,
          snapshot: {
            workflows: [],
            runs: [],
            questions: [asked("odd", { onlyYou: "yes" }), question("bare", { request: "Go on?" })],
          },
        },
      ],
      threads: [shell("approval", { hasPendingApprovals: true })],
    });
    expect(needsYouGroups(items)).toEqual([{ group: "decide", items }]);
  });
});

describe("needsYouUnlisted", () => {
  it("counts the open questions each server leaves out of its list", () => {
    expect(
      needsYouUnlisted([
        {
          environmentId: studio,
          snapshot: { workflows: [], runs: [], questions: [], unlisted: { runs: 4, questions: 3 } },
        },
        { environmentId: laptop, snapshot: { workflows: [], runs: [], questions: [] } },
        { environmentId: laptop, snapshot: undefined },
      ]),
    ).toBe(3);
  });
});

describe("dispatcherQuestionsFold", () => {
  const folded = (seen: ReadonlyArray<string>) => ({ open: false, seen });

  it("starts open and stays as the reader leaves it while the questions stay the same", () => {
    const fold = dispatcherQuestionsFold(["a", "b"]);
    expect(fold.open).toBe(true);
    expect(dispatcherQuestionsFoldWith(fold, ["b", "a"], false)).toBe(fold);
    const closed = folded(["a", "b"]);
    expect(dispatcherQuestionsFoldWith(closed, ["a", "b"], false)).toBe(closed);
  });

  it("opens again for a new question, but not while the owner types", () => {
    expect(dispatcherQuestionsFoldWith(folded(["a"]), ["a", "b"], false)).toEqual({
      open: true,
      seen: ["a", "b"],
    });
    // One that comes while the owner types waits unseen, and opens the list once they stop.
    const typed = dispatcherQuestionsFoldWith(folded(["a"]), ["a", "b"], true);
    expect(typed).toEqual({ open: false, seen: ["a"] });
    expect(dispatcherQuestionsFoldWith(typed, ["a", "b"], true)).toBe(typed);
    expect(dispatcherQuestionsFoldWith(typed, ["a", "b"], false)).toEqual({
      open: true,
      seen: ["a", "b"],
    });
  });

  it("stays folded when a question closes, typing or not", () => {
    for (const typing of [false, true]) {
      expect(dispatcherQuestionsFoldWith(folded(["a", "b"]), ["a"], typing)).toEqual({
        open: false,
        seen: ["a"],
      });
    }
  });

  it("hides the cards while the owner types, and shows them again after", () => {
    const fold = dispatcherQuestionsFold(["a"]);
    expect(dispatcherQuestionsShown(fold, true)).toBe(false);
    expect(dispatcherQuestionsShown(fold, false)).toBe(true);
    expect(dispatcherQuestionsShown(folded(["a"]), false)).toBe(false);
  });
});

describe("dispatcherThreadQuestions", () => {
  const proposal = run("run-p", {
    kind: "thread",
    key: "dispatcher",
    address: { threadId: "dispatcher", projectId: lumen },
    title: "",
    url: null,
  });
  const items = needsYouItems({
    workflows: [
      {
        environmentId: studio,
        snapshot: {
          workflows: [],
          runs: [run("run-1", issueSubject), proposal, run("run-q")],
          questions: [question("run-1"), question("run-p"), question("run-q")],
        },
      },
    ],
    threads: [shell("waiting", { projectId: quill, hasPendingApprovals: true })],
  });

  it("shows its project's questions, and its own proposals wherever its thread now is", () => {
    const shown = (id: string, projectId: ProjectId, environmentId = studio) =>
      dispatcherThreadQuestions(items, { id, environmentId, projectId }).map(
        (item) => item.question.runId,
      );
    expect(shown("dispatcher", lumen)).toEqual(["run-1", "run-p"]);
    // Moved to another project, it still shows the proposal it made, but not the old project's.
    expect(shown("dispatcher", quill)).toEqual(["run-p"]);
    // Another dispatcher thread of the first project shows its questions; no thread's request.
    expect(shown("other", lumen)).toEqual(["run-1", "run-p"]);
    expect(shown("dispatcher", lumen, laptop)).toEqual([]);
  });

  it("leaves the project's questions out of a thread that shows only its own", () => {
    const own = (id: string, environmentId = studio) =>
      threadOwnQuestions(items, { id, environmentId }).map((item) => item.question.runId);
    expect(own("dispatcher")).toEqual(["run-p"]);
    expect(own("other")).toEqual([]);
    expect(own("dispatcher", laptop)).toEqual([]);
  });
});

describe("threadLoginQuestions", () => {
  const about = (threadId: string): WorkflowRun["subject"] => ({
    kind: "thread",
    key: threadId,
    address: { threadId, projectId: lumen },
    title: "",
    url: null,
  });
  const items = needsYouItems({
    workflows: [
      {
        environmentId: studio,
        snapshot: {
          workflows: [],
          runs: [
            run("own", about("orders")),
            run("proposal", about("orders")),
            run("other", about("beds")),
          ],
          questions: [
            question("own", { kind: "login" }),
            question("proposal"),
            question("other", { kind: "login" }),
            question("left-out", { kind: "login" }),
          ],
        },
      },
    ],
    threads: [shell("orders", { hasPendingApprovals: true })],
  });

  it("shows only whether the thread's own agent may use a login", () => {
    const shown = (id: string, environmentId = studio) =>
      threadLoginQuestions(items, { id, environmentId }).map((item) => item.question.runId);
    expect(shown("orders")).toEqual(["own"]);
    expect(shown("beds")).toEqual(["other"]);
    expect(shown("quiet")).toEqual([]);
    // A thread of the same name on another server is another thread.
    expect(shown("orders", laptop)).toEqual([]);
  });
});
