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
    expect(visibleNavigationTabs(undefined, hidden)).toEqual([
      "threads",
      "needsYou",
      "workflows",
      "issues",
    ]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "needsYou",
      "workflows",
      "pullRequests",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "needsYou", "workflows", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "needsYou", "workflows", "issues"]);
  });

  it("shows Chats, Needs you, Workflows and PRs by default, with Usage under More", () => {
    const hidden = effectiveHiddenNavigationTabs(undefined, "threads", undefined);
    expect(visibleNavigationTabs(undefined, hidden)).toEqual([
      "threads",
      "needsYou",
      "workflows",
      "pullRequests",
    ]);
    expect(selectedNavigationTab(undefined, "usage", false, hidden)).toBe("settings");
    expect(navigationCustomizationAvailable()).toBe(true);
  });

  it("puts Needs you second in an order saved before it was listed, and adds the rest last", () => {
    const saved = ["usage", "threads", "issues", "pullRequests"];
    expect(resolveNavigationTabOrder(saved)).toEqual([
      "usage",
      "needsYou",
      "threads",
      "issues",
      "pullRequests",
      "workflows",
    ]);
    const hidden = effectiveHiddenNavigationTabs([], "needsYou", "pullRequests");
    expect(selectedNavigationTab(saved, "needsYou", false, hidden)).toBe("needsYou");
    // Once saved with it, wherever the user put it, it stays there.
    expect(resolveNavigationTabOrder(["workflows", "needsYou"])).toEqual([
      "workflows",
      "needsYou",
      "threads",
      "pullRequests",
      "issues",
      "usage",
    ]);
  });

  it("leaves Workflows out once it's hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(["workflows"], "threads", undefined);
    expect(visibleNavigationTabs(undefined, hidden)).toEqual([
      "threads",
      "needsYou",
      "pullRequests",
      "usage",
    ]);
    expect(resolveSelectedNavigationTab(undefined, hidden, "workflows")).toBe("threads");
  });

  it("starts a cold-start workflow link on Workflows", () => {
    expect(workspaceTabOf("WorkflowRun")).toBe("workflows");
    expect(workspaceTabOf("NeedsYouItem")).toBe("needsYou");
    expect(workspaceTabOf("UnreadAnswer")).toBe("needsYou");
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
        expect(visible).toContain("needsYou");
        expect(visible).toContain("workflows");
        expect(visible.filter((tab) => tab === "pullRequests" || tab === "issues")).toHaveLength(1);
      }
    }
  });
});
