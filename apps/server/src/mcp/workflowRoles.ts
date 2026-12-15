import type { WorkflowAgentRole } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";

/**
 * What a builder may not call: the tools that start, stop or schedule unattended work, the
 * ones that change what this environment, its projects or a thread run with, and moving its
 * thread to another machine, which would arrive there without its role.
 */
export const BUILDER_REFUSED: ReadonlySet<string> = new Set([
  "t3_workflow",
  "t3_workflow_stop",
  "schedule_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "t3_environment_preferences_update",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_mcp_server_update",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_theme_set",
  "t3_thread_configure",
  "t3_thread_handoff",
]);

/**
 * All a reviewer or dispatcher may call. Each is marked read-only where it is declared, and
 * `t3_submit_output` writes only the caller's own turn. `tool_call` reaches only these.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_wait",
  "t3_project_list",
  "t3_project_read",
  "t3_environment_read",
  "t3_environment_links",
  "t3_mcp_servers_read",
  "t3_theme_read",
  "t3_worktree_list",
  "t3_worktree_status",
  "t3_preview_list",
  "preview_status",
  "orchestrator_capabilities",
  "list_scheduled_tasks",
  "pull_request_list",
  "pull_request_read",
  "read_pull_request_guide",
  "ci_logs",
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "list_thread_pull_requests",
  "device_list",
  "device_screenshot",
  "html_preview",
  "t3_background_wait",
  "t3_submit_output",
  TOOL_SEARCH,
  TOOL_CALL,
]);

/** Whether a thread with `role` may list and call `tool`. No role is every tool. */
export const roleAllows = (role: WorkflowAgentRole | undefined, tool: string): boolean => {
  if (role === undefined) return true;
  if (role === "builder") return !BUILDER_REFUSED.has(tool);
  return READ_ONLY_TOOLS.has(tool);
};

/** `roleAllows` for the thread calling now, read from the request fiber as `EnabledWhen` is. */
export const callerRoleAllows = (tool: string): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return roleAllows(scope?.thread?.workflowRole, tool);
};
