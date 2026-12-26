import { describe, expect, it } from "vite-plus/test";

import { workspaceHeaderButtons } from "./workspace-header-buttons";

describe("a workspace list's header", () => {
  it.each([
    ["at rest", false, "search"],
    ["while searching", true, "closeSearch"],
  ])("has two buttons on the folded Duo %s, with or without a menu", (_, searching, search) => {
    for (const menu of [true, false]) {
      const buttons = workspaceHeaderButtons({
        deviceType: "duo-folded",
        searching,
        menu,
        compose: true,
        search: false,
      });
      expect(buttons.filter((button) => button !== "gap")).toEqual([search, "compose"]);
    }
  });

  it("keeps its menu on other devices", () => {
    const input = { searching: false, menu: true, compose: true, search: false };
    expect(workspaceHeaderButtons({ ...input, deviceType: "phone" })).toEqual(["menu", "compose"]);
    expect(
      workspaceHeaderButtons({ ...input, deviceType: "duo-unfolded", compose: false }),
    ).toEqual(["menu"]);
  });
});
