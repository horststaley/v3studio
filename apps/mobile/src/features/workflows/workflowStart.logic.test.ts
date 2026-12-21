import type { WorkflowRunsSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { workflowStartSections } from "./workflowStart.logic";

describe("starting a workflow from the phone", () => {
  it("lists the workflows of each environment that has any, runs or none", () => {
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
      { environmentId: "a", snapshot: snapshot(["nightly", "triage"]) },
      { environmentId: "b", snapshot: snapshot([]) },
      { environmentId: "c", snapshot: null },
      { environmentId: "d", snapshot: snapshot(["nightly"], [run]) },
    ]);
    expect(sections.map((section) => [section.environmentId, section.workflows.length])).toEqual([
      ["a", 2],
      ["d", 1],
    ]);
  });
});
