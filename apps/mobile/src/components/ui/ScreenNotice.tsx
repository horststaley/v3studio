import type { ReactNode } from "react";
import { Platform } from "react-native";

import { ScreenScrollView } from "./ScreenScrollView";

/**
 * A short body in place of a screen's scroll view, such as an empty state. On iOS only a scroll
 * view starts below the bar on its own; on Android the bar sits above the body in flow.
 */
export function ScreenNotice(props: { readonly children: ReactNode }) {
  if (Platform.OS === "android") return props.children;
  return (
    <ScreenScrollView contentInsetAdjustmentBehavior="automatic">{props.children}</ScreenScrollView>
  );
}
