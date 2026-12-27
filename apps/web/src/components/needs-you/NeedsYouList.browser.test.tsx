import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { NeedsYouList } from "./NeedsYouList";

const studio = EnvironmentId.make("env-studio");
const lumen = ProjectId.make("project-lumen");

const run: WorkflowRun = {
  runId: "run-1",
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
  startedAt: "2026-12-20T08:00:00.000Z",
  updatedAt: "2026-12-20T08:00:00.000Z",
  endedAt: null,
};
const question: WorkflowQuestion = {
  runId: "run-1",
  name: "merge",
  request: {
    title: "Merge “Faster thumbnail cache” into main?",
    choices: ["Merge", "Stop the run"],
    data: { body: "Both reviewers passed the PR and CI is green." },
  },
  askedAt: "2026-12-20T09:00:00.000Z",
  asking: "asking-1",
  thread: null,
};
const mergeItem: NeedsYouItem = {
  kind: "question",
  key: "merge",
  environmentId: studio,
  since: question.askedAt,
  question,
  title: "Merge “Faster thumbnail cache” into main?",
  run,
  subject: { label: "LUM-42", title: "Faster thumbnail cache", url: null },
  projectId: lumen,
  projectEnvironmentId: studio,
};
const approvalItem: NeedsYouItem = {
  kind: "thread",
  key: "approval",
  environmentId: studio,
  since: "2026-12-20T09:20:00.000Z",
  request: "approval",
  thread: {
    id: ThreadId.make("thread-cache"),
    environmentId: studio,
    projectId: lumen,
    title: "Speed up thumbnail cache",
  } as EnvironmentThreadShell,
  projectId: lumen,
  projectEnvironmentId: studio,
};

const inputItem: NeedsYouItem = {
  ...approvalItem,
  key: "input",
  since: "2026-12-20T09:30:00.000Z",
  request: "input",
};

function list(
  items: ReadonlyArray<NeedsYouItem>,
  props: {
    openKey?: string;
    unlisted?: number;
    onSelect?: (key: string) => void;
    server?: string;
  } = {},
) {
  return (
    <NeedsYouList
      items={items}
      unlisted={props.unlisted ?? 0}
      openKey={props.openKey}
      project={() => "Lumen"}
      serverLabel={() => props.server ?? null}
      onSelect={props.onSelect ?? (() => {})}
    />
  );
}

describe("NeedsYouList", () => {
  it("says so in one line when nothing waits", async () => {
    await using screen = await render(list([]));
    await expect.element(screen.getByText("Nothing needs you right now.")).toBeVisible();
    expect(screen.getByRole("list").query()).toBeNull();
  });

  it("tells of the questions a server leaves out, instead of saying nothing waits", async () => {
    await using screen = await render(list([], { unlisted: 3 }));
    await expect
      .element(
        screen.getByText("3 more workflow questions wait that the server leaves out of this list."),
      )
      .toBeVisible();
    expect(screen.getByText("Nothing needs you right now.").query()).toBeNull();
  });

  it("says one question in the singular", async () => {
    await using screen = await render(list([mergeItem], { unlisted: 1 }));
    await expect
      .element(
        screen.getByText("1 more workflow question waits that the server leaves out of this list."),
      )
      .toBeVisible();
  });

  it("shows each kind of wait in the order it is given and marks the open card", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      list([mergeItem, approvalItem, inputItem], { openKey: "approval", onSelect, server: "VM" }),
    );
    const rows = screen.getByRole("list", { name: "Waiting for you" }).getByRole("button");
    expect(rows.all().map((row) => row.element().textContent)).toEqual([
      expect.stringMatching(
        /^Workflow.*Lumen\s*LUM-42.*Merge “Faster thumbnail cache” into main\?.*Ship LUM-42.*VM$/,
      ),
      expect.stringMatching(
        /^Approval.*Lumen.*Waiting for your approval.*Speed up thumbnail cache.*VM$/,
      ),
      expect.stringMatching(
        /^Input.*Lumen.*Waiting for your answer.*Speed up thumbnail cache.*VM$/,
      ),
    ]);
    await expect.element(rows.nth(1)).toHaveAttribute("aria-current", "true");
    expect(rows.nth(0).element().getAttribute("aria-current")).toBeNull();

    await act(() => (rows.nth(0).element() as HTMLElement).click());
    expect(onSelect).toHaveBeenCalledWith("merge");
  });
});
