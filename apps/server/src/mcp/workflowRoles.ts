import type {
  OrchestrationV2AppThread,
  OrchestrationV2WorkflowOrigin,
  ThreadId,
  WorkflowAgentRole,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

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

/** How much a role may do: none is everything, a builder less, a reviewer or dispatcher least. */
const width = (role: WorkflowAgentRole | undefined) =>
  role === undefined ? 2 : role === "builder" ? 1 : 0;

/** Whether a thread with `caller`'s role may message or steer one with `target`'s. */
export const roleReaches = (
  caller: WorkflowAgentRole | undefined,
  target: WorkflowAgentRole | undefined,
): boolean => width(target) <= width(caller);

type Lineaged = Pick<OrchestrationV2AppThread, "workflowRun" | "lineage" | "createdBy">;

/**
 * The workflow step a thread runs as: its own, or that of the step it is a subagent or an
 * agent's fork under. A fork or side chat the user makes of a step is their own thread and
 * has none, but a step's agent can't shed its role by forking itself. None when a read fails.
 */
export const workflowOriginOf = Effect.fn("workflowRoles.workflowOriginOf")(function* <E, R>(
  thread: Lineaged,
  getThread: (threadId: ThreadId) => Effect.Effect<Lineaged | null, E, R>,
) {
  let current = thread;
  // Bounded so a broken lineage cannot loop.
  for (let depth = 0; depth < 64; depth++) {
    if (current.workflowRun !== undefined)
      return Option.some<OrchestrationV2WorkflowOrigin | undefined>(current.workflowRun);
    const parentId = current.lineage.parentThreadId;
    const inherits =
      current.lineage.relationshipToParent === "subagent" ||
      (current.lineage.relationshipToParent === "fork" && current.createdBy === "agent");
    if (!inherits || parentId === null)
      return Option.some<OrchestrationV2WorkflowOrigin | undefined>(undefined);
    const parent = yield* getThread(parentId).pipe(Effect.option);
    if (Option.isNone(parent) || parent.value === null)
      return Option.none<OrchestrationV2WorkflowOrigin | undefined>();
    current = parent.value;
  }
  return Option.none<OrchestrationV2WorkflowOrigin | undefined>();
});

/** What a thread's credential carries of the step it runs as: nothing unless it has a role. */
export const credentialStep = (
  origin: OrchestrationV2WorkflowOrigin | undefined,
): McpInvocationContext.McpThreadStep =>
  origin?.role === undefined ? {} : { workflowRole: origin.role, workflowRun: origin };

/** Whether a credential carrying `held` already carries `wanted`. */
export const sameStep = (
  held: McpInvocationContext.McpThreadStep,
  wanted: McpInvocationContext.McpThreadStep,
): boolean =>
  held.workflowRole === wanted.workflowRole &&
  held.workflowRun?.runId === wanted.workflowRun?.runId &&
  held.workflowRun?.step === wanted.workflowRun?.step;
