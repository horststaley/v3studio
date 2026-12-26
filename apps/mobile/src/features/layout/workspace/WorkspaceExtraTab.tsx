import type { ReactNode } from "react";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { NeedsYouScreen } from "../../needs-you/NeedsYouScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";
import type { WorkspacePageTab } from "./workspace-tabs-state";

export function WorkspaceExtraTab(props: {
  readonly tab: WorkspacePageTab;
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "needsYou" ? (
        <NeedsYouScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen headerTrailing={props.headerTrailing} />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
