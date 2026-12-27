import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import { workflowStartSections } from "./workflowStart.logic";

describe("starting a workflow from the phone", () => {
  it("lists the workflows of each environment that has any and has them on, runs or none", () => {
    const snapshot = (
      names: ReadonlyArray<string>,
      runs: WorkflowRunsSnapshot["runs"] = [],
    ): WorkflowRunsSnapshot => ({
      workflows: names.map((name) => ({ name, version: 1, triggers: [] })),
      runs,
      questions: [],
    });
    const run = {
      runId: "r1",
      workflow: "nightly",
      version: 1,
      title: "nightly",
      status: "running",
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
      endedAt: null,
    } as const;
    const sections = workflowStartSections([
      { environmentId: "a", off: false, snapshot: snapshot(["nightly", "triage"]) },
      { environmentId: "b", off: false, snapshot: snapshot([]) },
      { environmentId: "c", off: false, snapshot: null },
      { environmentId: "d", off: false, snapshot: snapshot(["nightly"], [run]) },
      // Turned off since its list was read: a start there would only be turned down.
      { environmentId: "e", off: true, snapshot: snapshot(["nightly"]) },
    ]);
    expect(sections.map((section) => [section.environmentId, section.workflows.length])).toEqual([
      ["a", 2],
      ["d", 1],
    ]);
  });
});
