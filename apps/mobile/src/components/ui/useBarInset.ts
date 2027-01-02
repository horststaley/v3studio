import { HeaderHeightContext } from "@react-navigation/elements";
import { NavigationRouteContext } from "@react-navigation/native";
import { use, useLayoutEffect, useRef } from "react";
import { Platform, type NativeScrollEvent } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { NATIVE_MAIL_SEARCH_TOOLBAR_CONTENT_INSET } from "../../features/layout/native-mail-search-toolbar";
import { useNativeMailSearchToolbar } from "../../native/use-native-mail-search-toolbar";
import type { AppBarSearch } from "./AppBar.types";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IOS_NAV_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { isDuoDevice } from "../../lib/device-type";
import { useScreenOptionsWriter } from "../../native/StackHeader";
import { useDeviceType, useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { usePaneRole } from "./Pane";
import { useToolbarLayout } from "./useToolbarLayout";

/**
 * How far below the screen's top edge its AppBar ends: where content that scrolls under a
 * translucent bar starts, and where an overlay pinned under the bar goes. Measured by the native
 * column or stack on iOS; Android draws the bar in-tree from the toolbar geometry.
 */
export function useBarInset(): number {
  const headerHeight = use(HeaderHeightContext);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const insets = useSafeAreaInsets();
  const toolbar = useToolbarLayout();
  if (Platform.OS === "android") {
    return toolbar.paddingTop + toolbar.height + toolbar.paddingBottom;
  }
  return headerHeight ?? columnMetrics?.safeArea.top ?? insets.top + IOS_NAV_BAR_HEIGHT;
}

/**
 * How far the bar covers the top of the body below it: the bar inset where the body runs under
 * the iOS bar, 0 on Android, where the bar sits above the body in flow.
 */
export function useBarOverlap(): number {
  const barInset = useBarInset();
  return Platform.OS === "android" ? 0 : barInset;
}

export function usePreventHeaderMinimization() {
  const setOptions = useScreenOptionsWriter();
  const duo = isDuoDevice(useDeviceType());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the native bar expanded until the scrolling overlay unmounts
  useLayoutEffect(() => {
    if (!duo || !setOptions) return;
    setOptions({ headerMinimizationDisabled: true });
    return () => setOptions({ headerMinimizationDisabled: false });
  }, [duo, setOptions]);
}

/**
 * For a chat on a page that is reused for the next one: returns what its feed calls as a drag
 * starts, which lets the Duo's bar hide while the chat is read backwards. Only scrolling brings a
 * hidden bar back, so a feed too short to scroll keeps it, and leaving the chat shows it again.
 */
export function useHeaderMinimizationOnDrag() {
  const setOptions = useScreenOptionsWriter();
  const duo = isDuoDevice(useDeviceType());
  const content = usePaneRole() === "content";
  // The files route and the inspector show chats too, in a page with a rule of its own.
  const chatPage = use(NavigationRouteContext)?.name === "Thread" && content;
  const write = duo && chatPage ? setOptions : null;
  const minimizes = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native page outlives the chat and would keep its bar hidden
  useLayoutEffect(() => {
    if (!write) return;
    return () => {
      if (!minimizes.current) return;
      minimizes.current = false;
      write({ unstable_headerMinimizationBehavior: "never" });
    };
  }, [write]);
  return ({ contentInset, contentSize, layoutMeasurement }: NativeScrollEvent) => {
    if (!write || minimizes.current) return;
    const length = contentSize.height + contentInset.top + contentInset.bottom;
    if (length <= layoutMeasurement.height + 1) return;
    minimizes.current = true;
    write({ unstable_headerMinimizationBehavior: "onScrollUp" });
  };
}

/**
 * The content's top safe area under the AppBar: the height of the iOS bar its column lays content
 * under, glass or solid, and zero on Android, where the bar sits in flow. For manual scroll
 * content insets.
 */
export function useContentTopInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios" ? (columnMetrics?.safeArea.top ?? insets.top) : 0;
}

/** The content's bottom safe area on iOS, which a list with manual insets must add itself. */
export function useContentBottomInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios" ? (columnMetrics?.safeArea.bottom ?? insets.bottom) : 0;
}

/** How much of the screen's bottom edge an AppBar `search` covers: iOS's bottom search toolbar. */
export function useSearchToolbarInset(search: AppBarSearch | undefined): number {
  const { layout } = useAdaptiveWorkspaceLayout();
  const usesNativeMailSearchToolbar = useNativeMailSearchToolbar();
  return search !== undefined &&
    (search.compactToolbar ?? !layout.usesSplitView) &&
    usesNativeMailSearchToolbar
    ? NATIVE_MAIL_SEARCH_TOOLBAR_CONTENT_INSET
    : 0;
}

/** Where a full-screen list with an AppBar `search` ends: clear of its toolbar and the screen's edge. */
export function useSearchListBottomInset(search: AppBarSearch | undefined): number {
  const insets = useSafeAreaInsets();
  const toolbar = useSearchToolbarInset(search);
  return toolbar + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18);
}

/** Where a sheet's scrolling content ends: clear of the bottom safe area, with a little room. */
export function useSheetContentBottomInset(): number {
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  return Platform.OS === "ios"
    ? (columnMetrics?.safeArea.bottom ?? insets.bottom) + 8
    : Math.max(insets.bottom, 18) + 18;
}

/** The bottom safe area a list in a sheet pads itself: Android's, which its sheets don't adjust for. */
export function useUnadjustedBottomInset(): number {
  const insets = useSafeAreaInsets();
  return Platform.OS === "android" ? insets.bottom : 0;
}
