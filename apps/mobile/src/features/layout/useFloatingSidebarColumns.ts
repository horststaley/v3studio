import { use, useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { SplitHostCommands } from "react-native-screens";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "./adaptive-workspace-context";
import { splitColumnMoves, type ColumnEvent, type SplitColumns } from "./floating-sidebar";

/**
 * Keeps the app's sidebar and a split's list column in step: returns the columns' event handlers.
 * `onDisplayModeWillChange` can't do it. It tells what UIKit is about to do, and stays silent when
 * UIKit turns a move round before the display mode has changed.
 */
export function useFloatingSidebarColumns(hostRef: RefObject<SplitHostCommands | null>) {
  const { layout, nativeSidebarStartsToMove, nativeSidebarSettles } = useAdaptiveWorkspaceLayout();
  const { sidebarByOrientation, sidebarOrder } = useWorkspacePaneState();
  const activity = use(NativeWorkspaceTabActivityContext);
  const tabActive = activity?.active === true;
  const columns = useRef<SplitColumns>({ list: false, page: false, arriving: true });

  const follow = (column: "list" | "page", event: ColumnEvent) => {
    const { columns: next, sidebar } = splitColumnMoves(columns.current, column, event);
    columns.current = next;
    // Every tab has a split of its own, and a hidden one says nothing about the screen.
    if (sidebar === null || activity?.isActive() !== true) return;
    if (sidebar.type === "starts") nativeSidebarStartsToMove(sidebar.comes);
    else nativeSidebarSettles(sidebar.onScreen, sidebar.arrived);
  };
  const handlers = (column: "list" | "page") => ({
    onWillAppear: () => follow(column, "willAppear"),
    onDidAppear: () => follow(column, "didAppear"),
    onWillDisappear: () => follow(column, "willDisappear"),
    onDidDisappear: () => follow(column, "didDisappear"),
  });

  const catchUp = useEffectEvent(() => {
    const { list, page } = columns.current;
    if (!page) return;
    nativeSidebarSettles(list, !list);
    columns.current = { list, page, arriving: false };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- UIKit can show a tab, and send its columns' events, before React knows
  useEffect(() => {
    if (!tabActive) return;
    catchUp();
    return () => {
      columns.current = { ...columns.current, arriving: true };
    };
  }, [columns, tabActive]);

  const sentOrder = useRef(sidebarOrder);
  const wanted = layout.variant === "medium" ? sidebarByOrientation?.portrait : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native split host again what it left undone
  useEffect(() => {
    if (sentOrder.current === sidebarOrder) return;
    sentOrder.current = sidebarOrder;
    if (!tabActive || wanted === undefined) return;
    if (wanted) hostRef.current?.show("primary");
    else hostRef.current?.hide("primary");
  }, [hostRef, wanted, sidebarOrder, tabActive]);

  return { list: handlers("list"), page: handlers("page") };
}
