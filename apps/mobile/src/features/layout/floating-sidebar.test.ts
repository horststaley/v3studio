import { describe, expect, it } from "vite-plus/test";

import {
  isNewSidebarPage,
  requestSidebar,
  sidebarOnNewPage,
  sidebarSettles,
  sidebarStartsToMove,
  splitColumnMoves,
  type ColumnEvent,
  type FloatingSidebar,
  type SplitColumns,
} from "./floating-sidebar";

type Step = "open" | "close" | `${"list" | "page"} ${ColumnEvent}`;

/** Runs requests ("open", "close") and UIKit's events in the order in which they reach the app. */
function run(steps: readonly Step[], start: { readonly open: boolean; readonly tab?: "new" }) {
  let columns: SplitColumns = { list: start.open, page: true, arriving: false };
  if (start.tab === "new") columns = { list: false, page: false, arriving: true };
  let sidebar: FloatingSidebar = {
    wanted: start.open,
    onScreen: start.open,
    pending: false,
    order: 0,
    keepOpenFor: null,
  };
  for (const step of steps) {
    if (step === "open" || step === "close") {
      sidebar = requestSidebar(sidebar, step === "open");
      continue;
    }
    const [column, event] = step.split(" ") as ["list" | "page", ColumnEvent];
    const moved = splitColumnMoves(columns, column, event, true);
    columns = moved.columns;
    if (moved.sidebar?.type === "starts")
      sidebar = sidebarStartsToMove(sidebar, moved.sidebar.comes);
    else if (moved.sidebar)
      sidebar = sidebarSettles(sidebar, moved.sidebar.onScreen, true, moved.sidebar.arrived);
  }
  const { wanted, onScreen, order } = sidebar;
  return { wanted, onScreen, order };
}

const comes = ["list willAppear", "list didAppear"] as const;
const goes = ["list willDisappear", "list didDisappear"] as const;
const closed = { wanted: false, onScreen: false, order: 0 };
const open = { wanted: true, onScreen: true, order: 0 };

describe("the sidebar that floats over a page", () => {
  it("is closed when UIKit turns its opening round, and open when it turns its closing round", () => {
    expect(run(["open", "list willAppear", ...goes], { open: false })).toEqual(closed);
    expect(run(["close", "list willDisappear", ...comes], { open: true })).toEqual(open);
  });

  it("closes over a page that opens while it is still coming", () => {
    // What UIKit says about the opening reaches the app after the page has asked to close it.
    expect(run(["open", "close", ...comes, ...goes], { open: false })).toMatchObject({
      wanted: false,
      onScreen: false,
    });
    // UIKit leaves the request undone: it is sent again.
    expect(run(["open", "list willAppear", "close", "list didAppear"], { open: false })).toEqual({
      wanted: false,
      onScreen: true,
      order: 1,
    });
  });

  it("stays closed when the user closes it, also as a page opens", () => {
    expect(run([...goes], { open: true })).toEqual(closed);
    expect(run(["close", ...goes], { open: true })).toEqual(closed);
    expect(run(["list willDisappear", "close", "list didDisappear"], { open: true })).toEqual(
      closed,
    );
    // A page that covers the whole window takes the page column away as well.
    expect(
      run(["list willDisappear", "page willDisappear", "list didDisappear", "page didAppear"], {
        open: true,
      }),
    ).toEqual(closed);
  });

  it("stays open over the page a tab switch opens, and closes over the next one", () => {
    const chat = (id: string, routeKey: string) => ({
      pathname: `/threads/${id}`,
      routeKey,
      isList: false,
    });
    /** Presses a tab that shows this chat, then opens the next one the way a link does. */
    const linked = (from: string, shown: ReturnType<typeof chat>) => {
      const open = { wanted: true, onScreen: true, pending: false, order: 0, keepOpenFor: null };
      let sidebar = requestSidebar({ ...open, pathname: from }, true, shown.routeKey);
      expect(isNewSidebarPage(sidebar, shown)).toBe(true);
      sidebar = { ...sidebarOnNewPage(sidebar, shown), pathname: shown.pathname };
      expect(sidebar).toMatchObject({ wanted: true, order: 0 });
      expect(isNewSidebarPage(sidebar, shown)).toBe(false);
      // The next chat takes over the route key of the one that was open.
      const next = chat("next", shown.routeKey);
      expect(isNewSidebarPage(sidebar, next)).toBe(true);
      return sidebarOnNewPage(sidebar, next);
    };
    const closing = { wanted: false, onScreen: true, pending: true, order: 0 };
    expect(linked("/settings", chat("first", "Thread-1"))).toMatchObject(closing);
    // The tab was on that chat already, so no path changes.
    expect(linked("/threads/first", chat("first", "Thread-1"))).toMatchObject(closing);
  });

  it("closes over a chat picked from the list, by one request", () => {
    const page = { pathname: "/threads/next", routeKey: "Thread-1", isList: false };
    const kept = {
      wanted: true,
      onScreen: true,
      pending: false,
      order: 0,
      keepOpenFor: "Thread-1",
    };
    const picked = sidebarOnNewPage(requestSidebar(kept, false), page);
    expect(picked).toMatchObject({ wanted: false, pending: true, order: 0 });
  });

  it("takes no word from a hidden tab, whose split moves later than the one on the screen", () => {
    const hidden: SplitColumns = { list: false, page: true, arriving: true };
    for (const event of comes.map((step) => step.slice(5) as ColumnEvent)) {
      const moved = splitColumnMoves(hidden, "list", event, false);
      expect(moved).toEqual({ columns: { ...hidden, list: true }, sidebar: null });
    }
  });

  it("asks once more in a tab that opens without it", () => {
    expect(run(["page willAppear", "page didAppear"], { open: true, tab: "new" })).toEqual({
      wanted: true,
      onScreen: false,
      order: 1,
    });
    expect(run(["page didAppear", ...comes], { open: true, tab: "new" })).toMatchObject({
      wanted: true,
      onScreen: true,
    });
  });

  it("does what the button says when UIKit left the last request undone", () => {
    expect(run(["open", "open"], { open: false })).toEqual({
      wanted: true,
      onScreen: false,
      order: 1,
    });
  });

  it("stays open under a sheet and in another tab", () => {
    const covered = [
      "list willDisappear",
      "page willDisappear",
      "list didDisappear",
      "page didDisappear",
    ] as const;
    expect(run(covered, { open: true })).toEqual(open);
    expect(
      run([...covered, "list willAppear", "page willAppear", "page didAppear", "list didAppear"], {
        open: true,
      }),
    ).toEqual(open);
  });
});
