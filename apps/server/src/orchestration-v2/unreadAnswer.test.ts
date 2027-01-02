import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { NOTHING_TO_DO } from "./dispatcherReply.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { answerStart } from "./unreadAnswer.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const start = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const minute = (minutes: number) => DateTime.add(start, { minutes });

const layer = Effect.sync(() =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "unread-answer" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  ).pipe(Layer.provideMerge(NodeCrypto.layer)),
).pipe(Layer.unwrap, Layer.fresh);

const chat = ThreadId.make("thread-chat");

/** A chat the owner last opened at the start. */
const createThread = Effect.fn(function* (overrides: Partial<OrchestrationV2AppThread> = {}) {
  yield* TestClock.setTime(DateTime.toEpochMillis(start));
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make("event:created"),
    type: "thread.created",
    threadId: chat,
    occurredAt: start,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: chat,
      projectId: ProjectId.make("project-1"),
      title: "Studio help",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: chat },
      forkedFrom: null,
      createdAt: start,
      updatedAt: start,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: start,
      deletedAt: null,
      ...overrides,
    },
  });
});

const dispatcherOf = {
  workflowRun: {
    environmentId: EnvironmentId.make("env-1"),
    runId: "run-1",
    workflow: "loop-dispatcher",
    step: "thread",
    role: "dispatcher",
  },
} as const satisfies Partial<OrchestrationV2AppThread>;

interface Turn {
  /** What started the turn; the owner's own words when it says nothing else. */
  readonly sent?: Partial<OrchestrationV2ConversationMessage>;
  readonly steered?: Partial<OrchestrationV2ConversationMessage>;
  /** The turn ended before the agent read what was steered into it. */
  readonly steerUnread?: boolean;
  readonly said?: ReadonlyArray<
    string | (Partial<Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>> & object)
  >;
  readonly status?: OrchestrationV2Run["status"];
  /** The run that the server carries on with this one. */
  readonly resumes?: Pick<OrchestrationV2Run, "usageLimitContinuationOfRunId">;
}

/** Turn `n` of the chat, sent and ended in its minute. */
const run = Effect.fn(function* (
  n: number,
  { sent, steered, steerUnread, said, status, resumes }: Turn = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run-${n}`);
  const at = minute(n);
  const completedAt = DateTime.add(at, { seconds: 30 });
  const event = { threadId: chat, occurredAt: at };
  const messageId = MessageId.make(`sent-${n}`);
  yield* store.apply({
    ...event,
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    payload: {
      id: runId,
      threadId: chat,
      ordinal: n,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: sent?.id ?? messageId,
      rootNodeId: null,
      activeAttemptId: null,
      status: status ?? "completed",
      requestedAt: at,
      startedAt: status === "queued" ? null : at,
      completedAt: status === "running" || status === "queued" ? null : completedAt,
      checkpointId: null,
      contextHandoffId: null,
      ...resumes,
    },
  });
  const write = (message: Partial<OrchestrationV2ConversationMessage>) => {
    const id = message.id ?? messageId;
    return store.apply({
      ...event,
      id: EventId.make(`event:${id}`),
      type: "message.updated",
      payload: {
        createdBy: "user",
        creationSource: "web",
        id,
        threadId: chat,
        runId,
        nodeId: null,
        role: "user",
        text: `Ask ${n}`,
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
        ...message,
      },
    });
  };
  yield* write(sent ?? {});
  if (steered !== undefined) yield* write({ id: MessageId.make(`steered-${n}`), ...steered });
  if (steerUnread === true) {
    yield* store.apply({
      ...event,
      id: EventId.make(`event:steer:${n}`),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`steer-${n}`),
        threadId: chat,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: n * 100 + 50,
        status: "pending",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`steered-${n}`),
        inputIntent: "steer",
        text: `Steer ${n}`,
        attachments: [],
      },
    });
  }
  for (const [index, words] of (said ?? [`Answer ${n}`]).entries()) {
    const item = typeof words === "string" ? { text: words } : words;
    const id = MessageId.make(`said-${n}-${index}`);
    yield* write({
      id,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: item.text ?? "",
    });
    yield* store.apply({
      ...event,
      id: EventId.make(`event:item:${id}`),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(`item-${n}-${index}`),
        threadId: chat,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: n * 100 + index,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt,
        updatedAt: completedAt,
        type: "assistant_message",
        messageId: id,
        text: "",
        streaming: false,
        ...item,
      },
    });
  }
  yield* TestClock.setTime(DateTime.toEpochMillis(completedAt));
});

/** The server's look at the answer of turn `n`. */
const note = (n: number, id = `note-${n}`) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.answer.note",
      commandId: CommandId.make(id),
      threadId: chat,
      runId: RunId.make(`run-${n}`),
    }),
  );

const turn = (n: number, turn?: Turn) => Effect.andThen(run(n, turn), note(n));

const shell = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const found = yield* store.getThreadShell(chat);
  // Both ways a shell is made say the same.
  expect(
    ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(chat)).unreadAnswer,
  ).toEqual(found?.unreadAnswer);
  return found;
});
const unread = Effect.map(shell, (found) => {
  const answer = found?.unreadAnswer;
  return answer == null ? null : { ...answer, count: answer.earlier.length + 1 };
});

const visit = (at: DateTime.Utc) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make(`visit-${DateTime.formatIso(at)}`),
      threadId: chat,
      visitedAt: DateTime.formatIso(at),
    }),
  );

const wake = (outcome: "completed" | "updated", kind: "command" | "monitor" = "command") =>
  ({
    createdBy: "agent",
    creationSource: "server",
    notification: { source: { kind }, outcome, summary: "The build ended" },
  }) as const;

const providerThreadId = ProviderThreadId.make("provider-thread-1");
/** Sets what the agent has going by itself. */
const workOut = (pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"]) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    store.apply({
      id: EventId.make(`event:work:${pendingBackgroundTasks?.length}`),
      type: "provider-thread.updated",
      threadId: chat,
      occurredAt: start,
      payload: {
        id: providerThreadId,
        appThreadId: chat,
        ownerNodeId: null,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: start,
        updatedAt: start,
        pendingBackgroundTasks,
      },
    }),
  );

describe("the answer the owner hasn't read", () => {
  it.effect("is the newest one, with its ask, until its chat is opened", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* turn(1);
      expect((yield* shell)?.unreadAnswer).toEqual({
        runId: "run-1",
        itemId: "item-1-0",
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("sent-1") }),
        text: "Answer 1",
        completedAt: "2026-09-04T12:01:30.000Z",
        earlier: [],
      });
      yield* turn(2);
      yield* turn(3);
      expect(yield* unread).toMatchObject({ text: "Answer 3", count: 3 });

      // Read on another device before the third came.
      yield* visit(minute(3));
      expect(yield* unread).toMatchObject({ text: "Answer 3", count: 1 });
      yield* visit(minute(4));
      expect(yield* unread).toBeNull();
      yield* turn(5);
      expect(yield* unread).toMatchObject({ text: "Answer 5", count: 1 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is none of those that came before the server noted them", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* run(1);
      yield* run(2);
      expect(yield* unread).toBeNull();
      yield* turn(3);
      expect(yield* unread).toMatchObject({ text: "Answer 3", count: 1 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is none when the chat is open, and is noted once", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* visit(minute(2));
      yield* turn(1);
      expect(yield* unread).toBeNull();
      yield* turn(3);
      yield* note(3, "note-3-again");
      expect(yield* unread).toMatchObject({ text: "Answer 3", count: 1 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("moves neither the chat nor the time of its last activity", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* run(1);
      const before = (yield* shell)?.updatedAt;
      yield* note(1);
      expect((yield* shell)?.unreadAnswer).not.toBeNull();
      expect((yield* shell)?.updatedAt).toEqual(before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is the last words alone, never a step, half a text or a turn that ended badly", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* turn(1, { status: "running" });
      yield* turn(2, { status: "failed" });
      yield* turn(3, { status: "interrupted" });
      yield* turn(4, { said: ["  ", { text: "I look first.", phase: "commentary" }] });
      yield* turn(5, { said: [{ text: "Half of a", streaming: true, status: "running" }] });
      yield* turn(6, { said: [] });
      expect(yield* unread).toBeNull();
      yield* turn(7, {
        said: [
          "I look first.",
          "# Done\n\nAll **12** tests pass.",
          { text: "By the way", delivery: "async" },
        ],
      });
      expect(yield* unread).toMatchObject({ text: "Done All 12 tests pass.", count: 1 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is to something the owner wrote, also in another's turn", () =>
    Effect.gen(function* () {
      yield* createThread();
      const agent = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread-other"),
      } as const;
      yield* turn(1, { sent: agent });
      yield* turn(2, { sent: { scheduledTaskId: ScheduledTaskId.make("task-1") } });
      expect(yield* unread).toBeNull();
      const guest = { guestMessageId: GuestMessageId.make("guest-1"), name: "Kim", text: "Hello" };
      yield* turn(3, { sent: { context: { version: 1, records: [], guest } } });
      expect(yield* unread).toBeNull();
      // Work that ends reports to whoever asked for it.
      yield* turn(4, { sent: wake("completed") });
      expect(yield* unread).toBeNull();
      yield* turn(5, { sent: agent, steered: {}, steerUnread: true });
      expect(yield* unread).toBeNull();
      yield* turn(6, { sent: agent, steered: {} });
      expect(yield* unread).toMatchObject({
        text: "Answer 6",
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("steered-6") }),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is also what the agent says once work it waited for ends", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* turn(1, { said: ["The build runs; I report when it ends."] });
      yield* turn(2, { sent: wake("completed"), said: ["The build passed."] });
      expect(yield* unread).toMatchObject({
        text: "The build passed.",
        count: 2,
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("sent-1") }),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("names the ask that the agent was given, not one that still waits", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* run(1);
      yield* run(2, { said: [], status: "queued" });
      yield* turn(3, { sent: wake("completed") });
      expect(yield* unread).toMatchObject({
        text: "Answer 3",
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("sent-1") }),
      });
      yield* turn(4, { steered: {}, steerUnread: true });
      expect(yield* unread).toMatchObject({
        text: "Answer 4",
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("sent-4") }),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stands in for what the agent said while its subagents were out", () =>
    Effect.gen(function* () {
      yield* createThread({ activeProviderThreadId: providerThreadId });
      yield* turn(1);
      yield* workOut([{ taskId: "task", kind: "subagent" }]);
      yield* turn(2, { said: ["Two agents look at it."] });
      expect(yield* unread).toMatchObject({ text: "Two agents look at it.", count: 2 });
      yield* workOut([]);
      // Nothing better came of it, so that is still the last word.
      yield* turn(3, { sent: wake("completed"), status: "failed" });
      expect(yield* unread).toMatchObject({ text: "Two agents look at it.", count: 2 });
      yield* turn(4, { sent: wake("completed"), said: ["Both found it."] });
      expect(yield* unread).toMatchObject({ text: "Both found it.", count: 2 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is what the agent says once it goes on by itself after a usage limit", () =>
    Effect.gen(function* () {
      yield* createThread();
      const server = { createdBy: "agent", creationSource: "server" } as const;
      const asked = (n: number) =>
        IdAllocator.derive.userTurnItem({ messageId: MessageId.make(`sent-${n}`) });
      yield* turn(1, { status: "failed" });
      const resumes = (n: number) => ({ usageLimitContinuationOfRunId: RunId.make(`run-${n}`) });
      yield* turn(2, { sent: server, resumes: resumes(1), status: "failed" });
      yield* turn(3, { sent: server, resumes: resumes(2) });
      expect(yield* unread).toMatchObject({ text: "Answer 3", askItemId: asked(1) });
      // What it had going by itself ends later: nothing says which run that was for.
      yield* turn(4, { sent: wake("completed") });
      expect(yield* unread).toMatchObject({ text: "Answer 4", askItemId: asked(1) });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is to the run whose tasks ended, whoever wrote since", () =>
    Effect.gen(function* () {
      yield* createThread();
      yield* turn(1);
      const scheduled = { scheduledTaskId: ScheduledTaskId.make("task-1") };
      yield* turn(2, { sent: scheduled });
      const tasksOf = (n: number) =>
        ({
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: { parentRunId: RunId.make(`run-${n}`), generation: 1, taskIds: [] },
        }) as const;
      yield* turn(3, { sent: tasksOf(2) });
      expect(yield* unread).toMatchObject({ text: "Answer 1", count: 1 });
      yield* turn(4, { sent: tasksOf(1) });
      expect(yield* unread).toMatchObject({
        text: "Answer 4",
        askItemId: IdAllocator.derive.userTurnItem({ messageId: MessageId.make("sent-1") }),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("names the ask, not what the owner wrote on a card since", () =>
    Effect.gen(function* () {
      yield* createThread();
      const askOf = (id: string) =>
        IdAllocator.derive.userTurnItem({ messageId: MessageId.make(id) });
      const reply = (n: number) => ({ id: MessageId.make(`approval-feedback:${n}`) });
      yield* turn(1, { steered: reply(1) });
      expect(yield* unread).toMatchObject({ text: "Answer 1", askItemId: askOf("sent-1") });
      // A question that outlived its turn: the answer starts another.
      const late = MessageId.make("async-answer:2");
      yield* turn(2, { sent: { id: late } });
      expect(yield* unread).toMatchObject({ text: "Answer 2", askItemId: askOf("sent-1") });
      // Another's turn, in which the owner wrote nothing else.
      yield* turn(3, {
        sent: { scheduledTaskId: ScheduledTaskId.make("task-1") },
        steered: reply(3),
      });
      expect(yield* unread).toMatchObject({
        text: "Answer 3",
        askItemId: askOf("approval-feedback:3"),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is not each line a monitor wakes the agent for", () =>
    Effect.gen(function* () {
      yield* createThread({ activeProviderThreadId: providerThreadId });
      yield* turn(1, { said: ["The server is up; I watch it."] });
      yield* workOut([{ taskId: "watch", kind: "monitor" }]);
      yield* turn(2, { sent: wake("updated", "monitor"), said: ["Still fine."] });
      expect(yield* unread).toMatchObject({ text: "The server is up; I watch it.", count: 1 });
      // The next line waits already as this one's answer is noted.
      yield* run(3, { sent: wake("updated", "monitor"), said: ["Fine again."] });
      yield* run(4, { sent: wake("updated", "monitor"), said: [], status: "queued" });
      yield* note(3);
      expect(yield* unread).toMatchObject({ text: "The server is up; I watch it.", count: 1 });
      yield* workOut([]);
      yield* turn(5, { sent: wake("updated", "monitor"), said: ["It went down."] });
      expect(yield* unread).toMatchObject({ text: "It went down.", count: 2 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is not another workflow's, whatever its step's role", () =>
    Effect.gen(function* () {
      yield* createThread({ workflowRun: { ...dispatcherOf.workflowRun, workflow: "other" } });
      yield* turn(1);
      expect(yield* unread).toBeNull();
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is a dispatcher's news, whoever woke it, and no quiet turn", () =>
    Effect.gen(function* () {
      yield* createThread(dispatcherOf);
      const builder = { createdBy: "agent", creationSource: "mcp" } as const;
      yield* turn(1, { sent: builder, said: [NOTHING_TO_DO] });
      yield* turn(2, { said: [`**${NOTHING_TO_DO}**`] });
      expect(yield* unread).toBeNull();
      yield* turn(3, { sent: builder, said: [`${NOTHING_TO_DO} DEMO-7 merged.`] });
      expect(yield* unread).toMatchObject({
        text: `${NOTHING_TO_DO} DEMO-7 merged.`,
        askItemId: null,
        count: 1,
      });
      yield* turn(4, { said: ["Two runs are open."] });
      expect(yield* unread).toMatchObject({ text: "Two runs are open.", count: 2 });
      expect((yield* unread)?.askItemId).not.toBeNull();
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    [
      "a subagent",
      {
        lineage: {
          parentThreadId: ThreadId.make("thread-parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("thread-parent"),
        },
      },
    ],
    ["a builder", { workflowRun: { ...dispatcherOf.workflowRun, role: "builder" } }],
    ["a reviewer", { workflowRun: { ...dispatcherOf.workflowRun, role: "reviewer" } }],
  ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>)(
    "is none in the chat of %s",
    ([, overrides]) =>
      Effect.gen(function* () {
        yield* createThread(overrides);
        yield* turn(1);
        expect(yield* unread).toBeNull();
      }).pipe(Effect.provide(layer)),
  );

  it.effect("goes with a chat the owner puts away or deletes, not one that settles by itself", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* createThread();
      yield* turn(1);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle"),
        threadId: chat,
        snapshotAt: yield* DateTime.now,
      });
      expect(yield* shell).toMatchObject({
        settledOverride: "settled",
        unreadAnswer: { text: "Answer 1" },
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle"),
        threadId: chat,
      });
      expect(yield* unread).toBeNull();
      // Nor does one come back that is noted only now, as after a slow checkpoint.
      yield* turn(2);
      expect(yield* unread).toBeNull();
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete"),
        threadId: chat,
      });
      yield* note(1, "note-deleted");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is noted in a chat that settled by itself as the turn ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // The owner had put the chat away before this turn.
      yield* createThread({ unreadAnswer: null });
      yield* run(1);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle"),
        threadId: chat,
        snapshotAt: yield* DateTime.now,
      });
      yield* note(1);
      expect(yield* unread).toMatchObject({ text: "Answer 1", count: 1 });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is unread again, alone, when the owner marks the chat unread", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* createThread();
      yield* turn(1);
      yield* turn(2);
      yield* visit(minute(3));
      yield* orchestrator.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("mark-unread"),
        threadId: chat,
      });
      expect(yield* unread).toMatchObject({ text: "Answer 2", count: 1 });
    }).pipe(Effect.provide(layer)),
  );
});

describe("answerStart", () => {
  it("reads as one line, without the marks", () => {
    expect(answerStart("## Ready\n\n- Ask [the docs](https://example.com)\n- `run` it")).toBe(
      "Ready Ask the docs run it",
    );
  });

  it("cuts a long one, whole characters only", () => {
    const line = answerStart(`${"a".repeat(239)}😀${"b".repeat(5_000)}`);
    expect(line).toBe(`${"a".repeat(239)}…`);
  });
});
