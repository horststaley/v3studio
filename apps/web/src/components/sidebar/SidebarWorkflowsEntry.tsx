import { T } from "gt-react";
import { WorkflowIcon } from "lucide-react";

import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { SidebarPageEntry } from "./SidebarPageEntry";

/** The way to the Workflows page, while a connected server has workflows on. */
export function SidebarWorkflowsEntry() {
  if (useWorkflowEnvironmentIds().length === 0) return null;
  return (
    <SidebarPageEntry to="/workflows" icon={WorkflowIcon}>
      <T>Workflows</T>
    </SidebarPageEntry>
  );
}
