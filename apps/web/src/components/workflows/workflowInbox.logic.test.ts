import { workflowList } from "@t3tools/client-runtime/workflow-list";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowRun,
  WorkflowRunSubject,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  workflowInboxChat,
  workflowInboxItems,
  workflowInboxLinks,
  workflowInboxStep,
  type WorkflowInboxItem,
} from "./workflowInbox.logic";

const run = (runId: string, workflow: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId,
  workflow,
  version: 1,
  title: runId,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  endedAt: null,
  ...fields,
});
const inProject = (projectId: string) => ({
  subject: {
    kind: "issue",
    key: projectId,
    title: "",
    url: null,
    address: { projectId },
  } as unknown as WorkflowRunSubject,
});
const chat = { threadId: "chat", environmentId: null };
const snapshot: WorkflowRunsSnapshot = {
  workflows: [
    { name: "keeper", version: 1, triggers: [], listed: "dispatcher" },
    { name: "wake", version: 1, triggers: [], listed: "background" },
  ],
  runs: [
    run("The gardener", "keeper", { ...inProject("garden"), thread: chat }),
    run("Water the beans", "ticket", inProject("garden")),
    run("Mend the roof", "ticket", inProject("museum")),
    run("Wake at noon", "wake", inProject("garden")),
    run("Wake at dusk", "wake"),
  ],
  questions: [],
};
const itemsOf = (text = "", showBackground: boolean | null = null, from = snapshot) =>
  workflowInboxItems(
    workflowList(from, "all", {
      environmentId: EnvironmentId.make("laptop"),
      threadOf: () => undefined,
      projectTitle: (_, projectId) => projectId,
    }),
    { text, showBackground, titleOf: ({ title }) => title },
  );
const told = (items: ReadonlyArray<WorkflowInboxItem>) =>
  items.map((item) =>
    item.kind === "heading"
      ? `# ${item.title}`
      : item.kind === "background"
        ? `${item.shown ? "Hide" : "Show"} ${item.count}`
        : [item.row.run.title, item.project].filter(Boolean).join(" in "),
  );
const rowsOf = (items: ReadonlyArray<WorkflowInboxItem>) =>
  items.flatMap((item) => (item.kind === "row" ? [item.row] : []));

describe("the workflow list's rows", () => {
  it("stand under their project, with the background runs behind a line at the end", () => {
    const work = ["# garden", "The gardener", "Water the beans", "# museum", "Mend the roof"];
    expect(told(itemsOf())).toEqual([...work, "Show 2"]);
    expect(told(itemsOf("", true))).toEqual([
      ...work,
      "Hide 2",
      "Wake at noon in garden",
      "Wake at dusk",
    ]);
  });

  it("are narrowed by the filter's words, which find a project's and the background runs too", () => {
    expect(told(itemsOf("museum"))).toEqual(["# museum", "Mend the roof"]);
    expect(told(itemsOf("noon"))).toEqual(["Hide 1", "Wake at noon in garden"]);
    // Hidden by hand while a filter is typed.
    expect(told(itemsOf("noon", false))).toEqual(["Show 1"]);
  });

  it("open a dispatcher's chat, and any other's or a paused dispatcher's run", () => {
    expect(rowsOf(itemsOf()).map(workflowInboxChat)).toEqual([chat, null, null]);
    const paused = { ...snapshot, runs: [{ ...snapshot.runs[0]!, status: "paused" as const }] };
    expect(rowsOf(itemsOf("", null, paused)).map(workflowInboxChat)).toEqual([null]);
  });

  it("are stepped through past the headings, staying put at either end", () => {
    const rows = rowsOf(itemsOf());
    const [first, second, last] = rows.map(({ key }) => key);
    expect(workflowInboxStep(rows, null, 1)).toBe(first);
    expect(workflowInboxStep(rows, second!, 1)).toBe(last);
    expect(workflowInboxStep(rows, last!, 1)).toBe(last);
    expect(workflowInboxStep([], null, 1)).toBeNull();
  });

  it("link the threads a run is about by their titles, and none that has no title", () => {
    const [row] = rowsOf(itemsOf("beans"));
    const thread = (threadId: string, title: string) =>
      ({
        kind: "thread",
        key: threadId,
        title,
        url: null,
        address: { threadId },
      }) as unknown as WorkflowRunSubject;
    const links = workflowInboxLinks(row!, [thread("a", ""), thread("b", "Round 1")]);
    expect(links.inApp.map(({ key }) => key)).toEqual(["b"]);
  });
});
