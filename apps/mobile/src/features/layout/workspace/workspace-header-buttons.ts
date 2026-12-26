import type { DeviceType } from "../../../lib/device-type";

export type WorkspaceHeaderButton = "search" | "closeSearch" | "gap" | "menu" | "compose";

/**
 * The folded Duo's side bar never overflows, and two Live Activities push it down until only two
 * buttons fit above the tabs. Those are compose and search, so a list's menu goes in its page.
 */
export function workspaceMenusInPage(deviceType: DeviceType) {
  return deviceType === "duo-folded";
}

/** What a workspace list's header holds, from the edge inward. */
export function workspaceHeaderButtons(input: {
  readonly deviceType: DeviceType;
  readonly searching: boolean;
  readonly menu: boolean;
  readonly compose: boolean;
  /** Whether search is a header button on devices other than the folded Duo. */
  readonly search: boolean;
}): readonly WorkspaceHeaderButton[] {
  if (workspaceMenusInPage(input.deviceType)) {
    const search = input.searching ? "closeSearch" : "search";
    return input.compose ? [search, "gap", "compose"] : [search];
  }
  return [
    ...(input.menu ? (["menu"] as const) : []),
    ...(input.compose ? (["compose"] as const) : []),
    ...(input.search ? (["search"] as const) : []),
  ];
}
