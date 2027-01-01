import type {
  OrchestrationV2AppThread,
  OrchestrationV2WorkflowOrigin,
  WorkflowAgentRole,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";

/**
 * All a workflow step's thread may call, whatever its role. A step reaches the server's
 * sign-ins, this machine and other threads only through these, so a tool missing here is
 * refused, and a new tool starts refused. `t3_submit_output` writes only the caller's own turn,
 * and `tool_call` reaches only what the role allows.
 */
export const ROLE_TOOLS: ReadonlySet<string> = new Set([
  "t3_submit_output",
  // Pictures from the step's loop box, and the run's other steps' pictures.
  "t3_picture_slots",
  "t3_pictures_view",
  "orchestrator_capabilities",
  "t3_background_wait",
  TOOL_SEARCH,
  TOOL_CALL,
]);

/**
 * What a builder may call besides: child tasks, on its own provider instance alone, and reads of
 * its own run's threads (`OrchestratorMcpService` holds it to both).
 */
export const BUILDER_TOOLS: ReadonlySet<string> = new Set([
  ...ROLE_TOOLS,
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_read",
  "t3_thread_wait",
]);

/**
 * What a project's dispatcher may call besides: its own project's tickets and runs, which it reads,
 * resumes and cancels, and `t3_dispatch`: its questions to the owner, its proposals and starts,
 * which the loop holds to the owner's Yes and number, and its messages to its runs' builders. The
 * handlers hold it to its thread's project. Nothing that merges or answers.
 */
export const DISPATCHER_TOOLS: ReadonlySet<string> = new Set([
  ...ROLE_TOOLS,
  "list_issues",
  "read_issue",
  "t3_dispatch",
  // It only asks: V3 Studio signs in, on the owner's signed Yes.
  "t3_logins",
  "t3_workflow",
]);

/**
 * All the chat about this server's settings may call: what reads them and changes those the
 * server's list lets it. Nothing that reads a file, a thread or a ticket, or reaches the web.
 */
export const STUDIO_TOOLS: ReadonlySet<string> = new Set(["t3_studio"]);

const TOOLS_OF: Record<WorkflowAgentRole, ReadonlySet<string>> = {
  builder: BUILDER_TOOLS,
  reviewer: ROLE_TOOLS,
  dispatch: ROLE_TOOLS,
  dispatcher: DISPATCHER_TOOLS,
  studio: STUDIO_TOOLS,
};

/** Whether a thread with `role` may list and call `tool`. No role is every tool. */
export const roleAllows = (role: WorkflowAgentRole | undefined, tool: string): boolean => {
  if (role === undefined) return true;
  return TOOLS_OF[role].has(tool);
};

/** `roleAllows` for the thread calling now, read from the request fiber as `EnabledWhen` is. */
export const callerRoleAllows = (tool: string): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return roleAllows(scope?.thread?.workflowRole, tool);
};

/** `McpSchema.EnabledWhen` for a project dispatcher's own tool: no other thread or client sees it. */
export const callerIsDispatcher = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread?.workflowRole === "dispatcher";
};

/** `McpSchema.EnabledWhen` for the Studio chat's own tool: no other thread or client sees it. */
export const callerIsStudio = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread?.workflowRole === "studio";
};

/** `McpSchema.EnabledWhen` for a tool outside clients drive that a project's dispatcher has too. */
export const hiddenFromThreadsButDispatchers = (): boolean =>
  McpInvocationContext.hiddenFromThreads() || callerIsDispatcher();

/** How much a role may do: none is everything, a builder less, a reviewer or dispatcher least. */
const width = (role: WorkflowAgentRole | undefined) =>
  role === undefined ? 2 : role === "builder" ? 1 : 0;

/**
 * Whether a thread with `caller`'s role may message or steer one with `target`'s. The Studio chat
 * changes settings, so no step's agent may.
 */
export const roleReaches = (
  caller: WorkflowAgentRole | undefined,
  target: WorkflowAgentRole | undefined,
): boolean => target !== "studio" && width(target) <= width(caller);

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

/**
 * Whether a thread with `caller`'s step may read a thread running as `origin`: any thread when
 * it has no role, else only a thread of its own run. A step it can't read counts as another run.
 */
export const callerRunHolds = (
  caller: McpInvocationContext.McpThreadStep | undefined,
  origin: Option.Option<OrchestrationV2WorkflowOrigin | undefined>,
): boolean => {
  if (caller?.workflowRole === undefined) return true;
  const own = caller.workflowRun;
  const theirs = Option.getOrUndefined(origin);
  return (
    own !== undefined &&
    theirs !== undefined &&
    theirs.environmentId === own.environmentId &&
    theirs.runId === own.runId
  );
};

/** Whether a credential carrying `held` may do no more than a reviewer's. */
export const readOnlyStep = (held: McpInvocationContext.McpThreadStep): boolean =>
  held.workflowRole === "reviewer" || held.workflowRole === "dispatch";

/**
 * The step a credential carries when its thread's can't be read: the thread may have taken a
 * role, or a wider one, since `last` was issued, so `last` only if it was read-only, else a
 * reviewer's. Never wider.
 */
export const unreadStep = (
  last: Option.Option<McpInvocationContext.McpThreadStep>,
): McpInvocationContext.McpThreadStep =>
  Option.getOrElse(Option.filter(last, readOnlyStep), () => ({
    workflowRole: "reviewer" as const,
  }));

/** Whether a credential carrying `held` already carries `wanted`. */
export const sameStep = (
  held: McpInvocationContext.McpThreadStep,
  wanted: McpInvocationContext.McpThreadStep,
): boolean =>
  held.workflowRole === wanted.workflowRole &&
  held.workflowRun?.runId === wanted.workflowRun?.runId &&
  held.workflowRun?.step === wanted.workflowRun?.step;
