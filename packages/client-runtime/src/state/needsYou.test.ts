import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  needsYouItems,
  needsYouQuestionKey,
  needsYouThreadKey,
  needsYouUnlisted,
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

  it("names a proposal's project from the dispatcher thread it is about, with no chip", () => {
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
                address: { threadId: "dispatcher" },
                title: "",
                url: null,
              }),
            ],
            questions: [question("run-3")],
          },
        },
      ],
      threads: [shell("dispatcher", { projectId: quill })],
    });
    expect(item).toMatchObject({ projectId: quill, projectEnvironmentId: studio, subject: null });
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
