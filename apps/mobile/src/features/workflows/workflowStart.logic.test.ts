import type { WorkflowRunsSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { workflowStartKeys, workflowStartSections } from "./workflowStart.logic";

const counter = () => {
  let next = 0;
  return () => `key-${++next}`;
};

describe("starting a workflow from the phone", () => {
  it("sends a second tap or a retry under the same key until a run starts", () => {
    const keys = workflowStartKeys(counter());
    expect(keys.key("nightly")).toBe("key-1");
    expect(keys.key("nightly")).toBe("key-1");
    expect(keys.key("triage")).toBe("key-2");
    keys.started("nightly");
    expect(keys.key("nightly")).toBe("key-3");
    expect(keys.key("triage")).toBe("key-2");
  });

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
