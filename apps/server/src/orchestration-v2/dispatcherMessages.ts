// What others write in a project's dispatcher's chat. Only the owner's own message from a signed-in
// app may start a turn there between its wakes, so any other waits for the loop's next wake: the
// loop's watcher reads each from the workflow store (`dispatcherMessages` in `loop/workflows/lib/keys.ts`).
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { DISPATCHER_WORKFLOW } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DISPATCHER_STORE, dispatcherEntryIn } from "../workflows/dispatcherSites.ts";
import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as WorkflowSettings from "../workflows/WorkflowSettings.ts";

type Dispatched = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** The thread of a project's dispatcher: the server alone writes which step a thread runs as. */
const isDispatcherThread = (thread: Pick<OrchestrationV2AppThread, "workflowRun">) =>
  thread.workflowRun?.role === "dispatcher" && thread.workflowRun.workflow === DISPATCHER_WORKFLOW;

/** What the server alone sends to carry on the thread's own work, in words of its own. */
const carriesOn = (message: Partial<Dispatched>) =>
  message.idleCompaction !== undefined ||
  message.restartContinuationOfRunId !== undefined ||
  message.usageLimitContinuationOfRunId !== undefined ||
  message.steerFollowUpOfRunId !== undefined;

/** What the server alone sends, to carry on or report work of the thread. */
const isServerWork = (message: Partial<Dispatched>) =>
  message.notification !== undefined ||
  message.delegatedCompletion !== undefined ||
  carriesOn(message);

type Written = Pick<Dispatched, "createdBy"> & Partial<Dispatched>;

/**
 * Whether a message is another's: not the owner's from a signed-in app, the loop's own (`system`),
 * or the server's own work. A client's message is always `user`, and can't pass for the server's by
 * the fields it sets. A schedule says itself who saved it, so its message is always another's.
 */
const isFromAnother = (message: Written, isOwnWork = isServerWork) =>
  message.scheduledTaskId !== undefined ||
  (message.fromSignedInApp !== true &&
    message.createdBy !== "system" &&
    (message.createdBy === "user" || !isOwnWork(message)));

/**
 * Whether the Studio chat refuses a message. It has no work elsewhere to hear of, so a notice of the
 * server's, which can quote what others wrote, is another's there too, but for its own program's.
 */
export const isNotForStudio = (message: Written) =>
  isFromAnother(message, (sent) => carriesOn(sent) || sent.creationSource === "provider");

/** Whether a message waits for the dispatcher's next wake. */
export const waitsForWake = (
  thread: Pick<OrchestrationV2AppThread, "workflowRun">,
  message: Written,
) => isDispatcherThread(thread) && isFromAnother(message);

/** A message as the loop reads it, until a wake told it. */
const Waiting = Schema.Struct({
  at: Schema.String,
  from: Schema.Struct({
    kind: Schema.Literals(["thread", "schedule", "guest", "program"]),
    /** The sending thread's title or the guest's name; null for any other, or one not read. */
    title: Schema.NullOr(Schema.String),
  }),
  text: Schema.String,
  files: Schema.Number,
});
export type Waiting = typeof Waiting.Type;
const encodeWaiting = Schema.encodeEffect(Schema.fromJsonString(Waiting));
const decodeStored = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

export class DispatcherMessages extends Context.Service<
  DispatcherMessages,
  {
    /** Whether the loop has a dispatcher on for the project, by the rule its box's access follows. */
    readonly on: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** Keeps a message for the next wake. Run it in the transaction that stores the message. */
    readonly keep: (
      projectId: ProjectId,
      messageId: string,
      message: Waiting,
    ) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/dispatcherMessages") {}

export const layer = Layer.effect(
  DispatcherMessages,
  Effect.gen(function* () {
    const store = yield* KeyValues;
    const settings = yield* WorkflowSettings.makeStore;
    return DispatcherMessages.of({
      on: Effect.fn("DispatcherMessages.on")(function* (projectId) {
        const stored = yield* Effect.forEach(yield* store.list(DISPATCHER_STORE), (row) =>
          Effect.map(Effect.orDie(decodeStored(row.valueJson)), (value) => ({
            key: row.key,
            value,
          })),
        );
        const now = yield* Clock.currentTimeMillis;
        return dispatcherEntryIn(yield* settings.latest, stored, projectId, now) !== undefined;
      }),
      keep: Effect.fn("DispatcherMessages.keep")(function* (projectId, messageId, message) {
        const text = yield* Effect.orDie(encodeWaiting(message));
        yield* store.set(`dispatcher-messages/${projectId}/${messageId}`, text);
      }),
    });
  }),
).pipe(Layer.provide(layerKeyValues));
