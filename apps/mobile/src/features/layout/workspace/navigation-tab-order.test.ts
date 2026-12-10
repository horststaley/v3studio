import { describe, expect, it } from "vite-plus/test";
import {
  NAVIGATION_TAB_ORDER,
  effectiveHiddenNavigationTabs,
  navigationCustomizationAvailable,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { workspaceTabOf } from "./workspace-tabs-state";

describe("navigation tab order", () => {
  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "workflows", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "workflows",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "workflows", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "workflows", "issues", "usage"]);
  });

  it("shows Chats, Workflows, PRs and Usage by default", () => {
    const hidden = effectiveHiddenNavigationTabs(undefined, "threads", undefined);
    expect(visibleNavigationTabs(undefined, hidden)).toEqual([
      "threads",
      "workflows",
      "pullRequests",
      "usage",
    ]);
    expect(navigationCustomizationAvailable()).toBe(false);
  });

  it("adds Workflows to the end of an order saved before it was listed, and shows it", () => {
    const saved = ["usage", "threads", "issues", "pullRequests"];
    expect(resolveNavigationTabOrder(saved)).toEqual([...saved, "workflows"]);
    const hidden = effectiveHiddenNavigationTabs([], "workflows", "pullRequests");
    expect(visibleNavigationTabs(saved, hidden)).toEqual([
      "usage",
      "threads",
      "pullRequests",
      "workflows",
    ]);
    expect(selectedNavigationTab(saved, "workflows", false, hidden)).toBe("workflows");
  });

  it("leaves Workflows out once it's hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(["workflows"], "threads", undefined);
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "pullRequests", "usage"]);
    expect(resolveSelectedNavigationTab(undefined, hidden, "workflows")).toBe("threads");
  });

  it("starts a cold-start workflow link on Workflows", () => {
    expect(workspaceTabOf("WorkflowRun")).toBe("workflows");
    expect(workspaceTabOf("Thread")).toBe("threads");
  });

  it("fits a phone's four tabs, whichever of PRs and Issues holds the shared slot", () => {
    for (const selected of NAVIGATION_TAB_ORDER) {
      for (const last of ["pullRequests", "issues", undefined]) {
        const visible = visibleNavigationTabs(
          undefined,
          effectiveHiddenNavigationTabs([], selected, last),
        );
        expect(visible).toHaveLength(4);
        expect(visible).toContain("workflows");
        expect(visible.filter((tab) => tab === "pullRequests" || tab === "issues")).toHaveLength(1);
      }
    }
  });
});
