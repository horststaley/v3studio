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
    const snapshot = (names: ReadonlyArray<string>): WorkflowRunsSnapshot => ({
      workflows: names.map((name) => ({ name, version: 1, triggers: [] })),
      runs: [],
      questions: [],
    });
    const sections = workflowStartSections([
      { environmentId: "a", snapshot: snapshot(["nightly", "triage"]) },
      { environmentId: "b", snapshot: snapshot([]) },
      { environmentId: "c", snapshot: null },
    ]);
    expect(sections.map((section) => [section.environmentId, section.workflows.length])).toEqual([
      ["a", 2],
    ]);
  });
});
