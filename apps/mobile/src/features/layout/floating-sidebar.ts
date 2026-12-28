/**
 * The sidebar that floats over a page. On an open, turned Duo UIKit moves it, and can close it,
 * turn a move round or leave a request undone, so what the app asked for is not what is shown.
 */
export interface FloatingSidebar {
  /** What the app asks for. */
  readonly wanted: boolean;
  /** What UIKit's list column last came to rest as. Only native columns report it. */
  readonly onScreen: boolean;
  /** UIKit hasn't started on the last request, so what it still reports is from before that. */
  readonly pending: boolean;
  /** Counts the requests to send as a command: UIKit skips a display mode it already prefers. */
  readonly order: number;
  /** The page that a tab switch opens, over which the sidebar stays. */
  readonly keepOpenFor: string | null;
}

export function requestSidebar<S extends FloatingSidebar>(
  sidebar: S,
  wanted: boolean,
  keepOpenFor: string | null = null,
): S {
  const changed = sidebar.wanted !== wanted;
  const elsewhere = sidebar.onScreen !== wanted;
  return {
    ...sidebar,
    wanted,
    keepOpenFor,
    pending: changed || elsewhere,
    order: !changed && elsewhere ? sidebar.order + 1 : sidebar.order,
  };
}

interface SidebarPage {
  readonly pathname: string;
  readonly routeKey: string | undefined;
  readonly isList: boolean;
}

const keptOpenFor = (sidebar: FloatingSidebar, page: SidebarPage) =>
  sidebar.keepOpenFor !== null && sidebar.keepOpenFor === page.routeKey;

/**
 * Whether the sidebar hasn't been told of this page yet. A tab that is already on its page changes
 * no path, but the page it keeps the sidebar open for is there: the next page can take over the key.
 */
export function isNewSidebarPage(
  sidebar: FloatingSidebar & { readonly pathname: string },
  page: SidebarPage,
) {
  return sidebar.pathname !== page.pathname || keptOpenFor(sidebar, page);
}

/** Another page is open. It is no new request when the app already asks for the same. */
export function sidebarOnNewPage<S extends FloatingSidebar>(sidebar: S, page: SidebarPage): S {
  const wanted = page.isList || keptOpenFor(sidebar, page);
  return wanted === sidebar.wanted
    ? { ...sidebar, keepOpenFor: null }
    : requestSidebar(sidebar, wanted);
}

/** The list column starts to come or go. */
export function sidebarStartsToMove<S extends FloatingSidebar>(sidebar: S, comes: boolean): S {
  return sidebar.pending && sidebar.wanted === comes ? { ...sidebar, pending: false } : sidebar;
}

/**
 * The list column came to rest. `arrived` when the whole split came on screen without it: UIKit
 * opens a split with a floating sidebar closed, whatever it was asked for.
 */
export function sidebarSettles<S extends FloatingSidebar>(
  sidebar: S,
  onScreen: boolean,
  floats: boolean,
  arrived = false,
): S {
  if (!floats || sidebar.wanted === onScreen) {
    const pending = floats ? false : sidebar.pending;
    return sidebar.onScreen === onScreen && sidebar.pending === pending
      ? sidebar
      : { ...sidebar, onScreen, pending };
  }
  if (arrived || (sidebar.pending && onScreen))
    return { ...sidebar, onScreen, pending: true, order: sidebar.order + 1 };
  if (sidebar.pending) return { ...sidebar, onScreen };
  // The user closed or opened it, or UIKit turned the move round.
  return { ...sidebar, onScreen, wanted: onScreen, keepOpenFor: null };
}

export interface SplitColumns {
  readonly list: boolean;
  readonly page: boolean;
  /** The split's tab was just opened, and the split hasn't shown yet whether its list came too. */
  readonly arriving: boolean;
}

export type ColumnEvent = "willAppear" | "didAppear" | "willDisappear" | "didDisappear";

/**
 * What a column's event says about the sidebar. Every tab has a split of its own, and UIKit moves
 * the columns of hidden ones too, some of them later: those say nothing about the screen. A sheet
 * over the split, or another tab, takes both columns away: only a list that goes while its page
 * stays was closed.
 */
export function splitColumnMoves(
  columns: SplitColumns,
  column: "list" | "page",
  event: ColumnEvent,
  tabShown: boolean,
): {
  readonly columns: SplitColumns;
  readonly sidebar:
    | { readonly type: "starts"; readonly comes: boolean }
    | { readonly type: "settles"; readonly onScreen: boolean; readonly arrived: boolean }
    | null;
} {
  const next = { ...columns, [column]: event === "willAppear" || event === "didAppear" };
  if (!tabShown) return { columns: next, sidebar: null };
  if (column === "page") {
    if (event !== "didAppear") return { columns: next, sidebar: null };
    return {
      columns: { ...next, arriving: false },
      // Back from under a sheet, a missing list was closed; in a tab just opened, it never came.
      sidebar: next.list ? null : { type: "settles", onScreen: false, arrived: columns.arriving },
    };
  }
  switch (event) {
    case "willAppear":
    case "willDisappear":
      return { columns: next, sidebar: { type: "starts", comes: next.list } };
    case "didAppear":
      return { columns: next, sidebar: { type: "settles", onScreen: true, arrived: false } };
    case "didDisappear":
      return {
        columns: next,
        sidebar: next.page ? { type: "settles", onScreen: false, arrived: false } : null,
      };
  }
}
