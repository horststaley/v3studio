import type { IssueDetail, IssueState } from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import { issuePlace, issueWriteAccess, openIssueStage } from "./issuePresentation.ts";

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: { writable?: boolean; setState?: boolean; states?: typeof workflow }) {
  return {
    writable: overrides.writable ?? true,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: {},
    viewerPermissions: { setState: overrides.setState ?? true },
  } as unknown as IssueDetail;
}

describe("issueWriteAccess", () => {
  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });
});

it("tells an open issue's stage by its state's name, and no other's", () => {
  const stage = (category: IssueState["category"], name: string) =>
    openIssueStage({ category, name });
  expect(
    ["Backlog", "To Do", "In Progress", "In Review"].map((name) => stage("open", name)),
  ).toEqual(["backlog", "todo", "started", "review"]);
  expect([stage("open", "Open"), stage("closed", "In Review")]).toEqual([null, null]);
});

it("names the project of an issue whose key says its scope, and else the scope", () => {
  expect(issuePlace("GEN-7", "GEN", "Garden")).toBe("Garden");
  expect(issuePlace("#7", "acme/web", "Garden")).toBe("acme/web");
});
