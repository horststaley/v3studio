// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest is effectful; a sync hash keeps agentMessageId a plain function.
import * as NodeCrypto from "node:crypto";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  WorkflowAgentRole,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { IssueAddress } from "./WorkflowForge.ts";

export class WorkflowAgentError extends Schema.TaggedError<WorkflowAgentError>()(
  "WorkflowAgentError",
  {
    reason: Schema.String,
    final: Schema.optional(Schema.Boolean),
    /** A read that saw the turn at work before it failed: the failure continues no earlier one. */
    reached: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface AgentModel {
  readonly instanceId: string;
  readonly model: string;
  /** The model's own options, such as reasoning effort, as `{ id, value }` pairs. */
  readonly options?: ModelSelection["options"];
}

/** How a new thread starts, as `t3_thread_launch` takes it. Unset fields follow the project. */
export interface AgentLaunch {
  /** Where its files are: the project's checkout by default, or a worktree of its own. */
  readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

export const AgentTurn = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  /** The linked environment the thread is in. Absent for this one. */
  environment: Schema.optional(Schema.String),
  /** When the step's first turn started, which its time limit counts from. */
  startedAt: Schema.optional(Schema.Number),
  /** Why no turn was started, for a step that takes that as an answer. The ids are then empty. */
  failed: Schema.optional(Schema.String),
});
export type AgentTurn = typeof AgentTurn.Type;

export const AgentResult = Schema.Struct({
  /**
   * How the turn ended. `stopped` is someone ending it on purpose, which is not a reason to try
   * again; `failed` is the turn dying underneath the agent. `unreadable` means the turn failed
   * but its cause could not be read.
   */
  ending: Schema.Literals(["completed", "failed", "stopped", "unreadable"]),
  detail: Schema.String,
  reply: Schema.String,
  /** What the agent submitted against the output schema, when it did. */
  output: Schema.optional(Schema.Json),
  /**
   * The thread's worktree on this server, as the server has it once the turn ran: a new thread's
   * is made after its launch returns. Absent for none, or a thread elsewhere.
   */
  worktree: Schema.optional(Schema.String),
  /** The turn failed on a provider usage limit, which a try at once only meets again. */
  usageLimited: Schema.optional(Schema.Boolean),
  /** The turn failed after it waited as long as it may for the provider's sign-in to settle. */
  signInChanging: Schema.optional(Schema.Boolean),
  /** The turn ended before it started, and no one stopped it: its message never reached the agent. */
  neverStarted: Schema.optional(Schema.Boolean),
});
export type AgentResult = typeof AgentResult.Type;

/** What a continued thread says to options that only shape a new one. */
export const launchOnContinue = new WorkflowAgentError({
  reason:
    "`workspace`, `runtimeMode` and `interactionMode` shape a new thread. A continued `thread` keeps how it started.",
});

/**
 * Added to the environment of the program a workflow agent step's thread starts, so a launcher
 * named as the provider's binary can tell which run and step it serves, and in which role. The
 * role comes from the thread's workflow origin, which only the server sets; a step with no role
 * gets no `T3CODE_WORKFLOW_ROLE`.
 */
export const workflowStepEnvironment = (origin: {
  readonly runId: string;
  readonly step: string;
  readonly role?: WorkflowAgentRole | undefined;
}): Readonly<Record<string, string>> => ({
  T3CODE_WORKFLOW_RUN_ID: origin.runId,
  T3CODE_WORKFLOW_STEP: origin.step,
  ...(origin.role === undefined ? {} : { T3CODE_WORKFLOW_ROLE: origin.role }),
});

/**
 * `environment` without the step's variables. A program gets them from its thread's step alone,
 * never from the environment it would inherit: an inherited role would give a step with none a
 * box, and an inherited run would box a thread that isn't a step.
 */
export const withoutWorkflowStep = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const {
    T3CODE_WORKFLOW_RUN_ID: _run,
    T3CODE_WORKFLOW_STEP: _step,
    T3CODE_WORKFLOW_ROLE: _role,
    ...rest
  } = environment;
  return rest;
};

/**
 * Whether a thread's turns run in a provider session of its own rather than its instance's
 * shared one. A Codex workflow step gets its own app-server, so it can start with its run and step.
 */
export const hasOwnProviderSession = (input: {
  readonly driver: string;
  readonly sharesSessions: boolean;
  readonly thread: { readonly workflowRun?: unknown };
}) => !input.sharesSessions || (input.driver === "codex" && input.thread.workflowRun !== undefined);

/** A project named by its folder instead of its id. */
export const isProjectPath = (project: string) =>
  project.startsWith("/") || isWindowsDrivePath(project);

/** Where agent steps run. The server implements it with threads; tests stand in for it. */
/**
 * Thread, message and command ids all derive from the step's key, so a start that is asked for
 * again after a crash finds the turn it already started.
 */
export const agentMessageId = (key: string) =>
  `workflow:${NodeCrypto.createHash("sha256").update(key).digest("hex")}`;

/** Whether a workflow step sent the message `id`. */
const isAgentMessageId = (id: string) => id.startsWith("workflow:");

/**
 * Whether `run` is a dispatcher's wake whose turn never started. Its workflow sends the news again
 * itself: carried into a later turn too, it would be told twice.
 */
export const isSentAgain = (
  thread: Pick<OrchestrationV2AppThread, "workflowRun">,
  run: Pick<OrchestrationV2Run, "promptNeverSent" | "userMessageId">,
) =>
  thread.workflowRun?.role === "dispatcher" &&
  run.promptNeverSent === true &&
  isAgentMessageId(run.userMessageId);

export class WorkflowAgents extends Context.Service<
  WorkflowAgents,
  {
    /** Start a turn. The same `key` is the same turn, however often it is asked for. */
    readonly start: (input: {
      readonly key: string;
      /** The run and step this turn is for, which a new thread is marked with, with its role. */
      readonly origin: {
        readonly runId: string;
        readonly workflow: string;
        readonly step: string;
        readonly role?: WorkflowAgentRole;
      };
      readonly title: string;
      readonly prompt: string;
      /** The line the prompt shows folded in its thread, on this server only. */
      readonly headline?: string | undefined;
      readonly outputSchema: Readonly<Record<string, Schema.Json>> | undefined;
      readonly model: AgentModel | undefined;
      /** The project a new thread is made in: its id, or its folder. Not needed to continue `thread`. */
      readonly project: string | undefined;
      /** The linked environment to run in. Absent for this one. */
      readonly environment: string | undefined;
      /** Continue this thread instead of starting one. */
      readonly thread: string | undefined;
      /** `thread` is the one this step's own turn ran in this run, asked again for its result. */
      readonly correction?: boolean | undefined;
      /** An issue the thread is about, which it is linked to. */
      readonly issue?: IssueAddress | undefined;
      /** How a new thread starts. Refused with `thread`, which keeps how it started. */
      readonly launch?: AgentLaunch | undefined;
      /**
       * Told the id of the thread on this server that the turn runs in, before anything that can
       * start the thread's agent program, which may ask for the step's credentials.
       */
      readonly onThread?: ((threadId: string) => Effect.Effect<void>) | undefined;
    }) => Effect.Effect<AgentTurn, WorkflowAgentError>;
    /**
     * Wait for the turn to end and return what it produced. With `quiet`, a turn that ended
     * without the output it owes is waited past: its agent may be waiting to be woken, and
     * submits from a later turn. Only once the thread has done nothing for `quiet` is the turn
     * returned without output.
     */
    readonly result: (
      turn: AgentTurn,
      options?: { readonly quiet?: Duration.Duration | undefined },
    ) => Effect.Effect<AgentResult, WorkflowAgentError>;
    /**
     * Stop whatever the thread is doing, for `reason`, which its thread shows, or because its run
     * was cancelled. `ended` when there was nothing to stop: the turn had already ended.
     */
    readonly interrupt: (
      thread: {
        readonly threadId: string;
        readonly environment?: string | undefined;
        /** The step's own turn. With it, a turn of someone else's on the same thread is left alone. */
        readonly turnId?: string | undefined;
        /**
         * The step that named the thread. Without `turnId`, the thread is stopped only while it is
         * still this step's: a step names its thread before its send, and if the send fails,
         * another step may take the thread before this one ends.
         */
        readonly origin?: { readonly runId: string; readonly step: string } | undefined;
      },
      options?: { readonly once?: boolean; readonly reason?: string },
    ) => Effect.Effect<"stopped" | "ended", WorkflowAgentError>;
  }
>()("t3/workflows/WorkflowAgents") {}
