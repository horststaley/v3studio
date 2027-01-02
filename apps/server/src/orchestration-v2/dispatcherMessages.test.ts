// What others than the owner write in a project's dispatcher's chat, on the server's side: each
// waits for the loop's next wake. `loop/workflows/test/dispatcherMessages.test.ts` has the wake.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { applyOrchestrationV2ProjectionEvent } from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ownerTurnOf } from "../workflows/http.ts";
import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";
import * as WorkflowSettings from "../workflows/WorkflowSettings.ts";
import { isNotForStudio } from "./dispatcherMessages.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const projectId = ProjectId.make("project-1");
const dispatcher = ThreadId.make("thread-dispatcher");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

const layer = Effect.sync(() => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "dispatcher-messages" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("No turn reaches a provider here"),
      },
    ]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  return Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerCore,
        layerReceipts,
        ServerSettings.layerTest(),
        layerKeyValues.pipe(Layer.provide(layerDb)),
      ),
    ),
    Layer.provideMerge(layerDb),
    Layer.provideMerge(NodeCrypto.layer),
  );
}).pipe(Layer.unwrap);

/** What a send with files needs besides. */
const layerIntake = ServerConfig.layerTest(process.cwd(), { prefix: "dispatcher-messages-" }).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);

/** The loop's settings with the project's dispatcher on, as saved in the app. */
const turnOn = Effect.gen(function* () {
  yield* (yield* WorkflowSettings.makeStore).insert(
    "loop",
    0,
    {
      shared: {},
      entries: { example: { on: true, values: { project: projectId, dispatcher: true } } },
    },
    { label: "A test" },
    null,
  );
  yield* looked;
});
/** The loop's watcher looked at the dispatcher just now. */
const looked = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  yield* (yield* KeyValues).set(
    "loop/dispatcher/example/watched/",
    JSON.stringify({ project: projectId, looked: now }),
  );
});

const createThread = (threadId: ThreadId, role?: "dispatcher" | "builder") =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: role === undefined ? "Studio help" : "Dispatcher",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(role === undefined
        ? {}
        : {
            workflowRun: {
              environmentId: EnvironmentId.make("env-1"),
              runId: "run-1",
              workflow: role === "dispatcher" ? "loop-dispatcher" : "loop-ticket",
              step: "thread",
              role,
            },
          }),
    }),
  );

const write = (
  id: string,
  fields: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${id}`),
      threadId: dispatcher,
      messageId: MessageId.make(id),
      text: `Text of ${id}`,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...fields,
    }),
  );

/** What the chat shows, the turns it has, and what waits for the next wake. */
const chat = (threadId = dispatcher) =>
  Effect.gen(function* () {
    const { messages, runs, turnItems } =
      yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    const waiting = yield* (yield* KeyValues).list("dispatcher-messages/");
    return {
      messages: messages.map(({ id, runId }) => ({ id, turn: runId !== null })),
      items: turnItems.map((item) => item.type),
      runs: runs.map((run) => run.status),
      waiting: waiting
        .map(({ key, valueJson }) => ({ key, ...(JSON.parse(valueJson) as object) }))
        .toSorted((a, b) => a.key.localeCompare(b.key)),
    };
  });

describe("a message in a dispatcher's chat", () => {
  it.effect("from anyone but the owner stays there and waits for a wake, with no turn", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const other = ThreadId.make("thread-other");
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      yield* createThread(other);
      yield* write("m1-token");
      // The same command again, as after a lost answer, is the same message.
      yield* write("m1-token");
      yield* write("m2-schedule", { scheduledTaskId: "task-1" as never });
      const sent = yield* threads.sendToThread({
        projectId,
        threadId: dispatcher,
        commandId: CommandId.make("send:m3-agent"),
        messageId: MessageId.make("m3-agent"),
        text: "The export is broken",
        attachments: [],
        // Nothing of the dispatcher's is going, which a steer of any other thread needs.
        mode: "steer",
        senderThreadId: other,
        createdBy: "agent",
        creationSource: "mcp",
      });
      expect(sent).toMatchObject({
        delivery: "waiting",
        run: null,
        message: { senderThreadId: other, runId: null },
      });
      const at = expect.any(String);
      expect(yield* chat()).toEqual({
        messages: ["m1-token", "m2-schedule", "m3-agent"].map((id) => ({ id, turn: false })),
        items: ["user_message", "user_message", "user_message"],
        runs: [],
        waiting: [
          {
            key: "dispatcher-messages/project-1/m1-token",
            at,
            from: { kind: "program", title: null },
            text: "Text of m1-token",
            files: 0,
          },
          {
            key: "dispatcher-messages/project-1/m2-schedule",
            at,
            from: { kind: "schedule", title: null },
            text: "Text of m2-schedule",
            files: 0,
          },
          {
            key: "dispatcher-messages/project-1/m3-agent",
            at,
            from: { kind: "thread", title: "Studio help" },
            text: "The export is broken",
            files: 0,
          },
        ],
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a schedule's message for the next wake, whoever it says saved it", () =>
    Effect.gen(function* () {
      yield* turnOn;
      const threadId = ThreadId.make("thread-system-schedule");
      yield* createThread(threadId, "dispatcher");
      yield* write("nightly", {
        threadId,
        createdBy: "system",
        creationSource: "server",
        scheduledTaskId: "task-1" as never,
      });
      expect(yield* chat(threadId)).toMatchObject({
        messages: [{ id: "nightly", turn: false }],
        runs: [],
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts a turn as ever when the owner's app or the loop sends it", () =>
    Effect.gen(function* () {
      yield* turnOn;
      for (const [name, fields] of [
        ["owner", { fromSignedInApp: true }],
        ["wake", { createdBy: "system", creationSource: "server" }],
      ] as const) {
        const threadId = ThreadId.make(`thread-${name}`);
        yield* createThread(threadId, "dispatcher");
        yield* write(name, { threadId, ...fields });
        expect(yield* chat(threadId)).toMatchObject({
          messages: [{ id: name, turn: true }],
          runs: ["starting"],
          waiting: [],
        });
      }
      // Any other step's thread, or one that is no step's, takes everyone's messages.
      for (const role of ["builder", undefined] as const) {
        const threadId = ThreadId.make(`thread-${role}`);
        yield* createThread(threadId, role);
        yield* write(`to-${role}`, { threadId });
        expect(yield* chat(threadId)).toMatchObject({
          messages: [{ turn: true }],
          waiting: [],
        });
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("waits whatever a client says it is, and not when the server carries on its work", () =>
    Effect.gen(function* () {
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      const runId = RunId.make("run-other");
      const fields = {
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          title: "Done",
        } as never,
        idleCompaction: "onReturn",
        restartContinuationOfRunId: runId,
        usageLimitContinuationOfRunId: runId,
        manualContinuationOfRunId: runId,
        steerFollowUpOfRunId: runId,
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] },
      } as const;
      for (const [name, value] of Object.entries(fields)) {
        yield* write(name, { [name]: value });
      }
      expect(yield* chat()).toMatchObject({ runs: [] });
      expect((yield* chat()).waiting).toHaveLength(Object.keys(fields).length);
      yield* write("server", {
        idleCompaction: "onReturn",
        createdBy: "agent",
        creationSource: "server",
      });
      expect((yield* chat()).runs).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it("lets into the Studio chat its owner, its workflow, and what goes on with its own work", () => {
    const runId = RunId.make("run-studio");
    const server = { createdBy: "agent", creationSource: "server" } as const;
    const notification = {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Done",
    } as const;
    for (const message of [
      { createdBy: "user", fromSignedInApp: true },
      { createdBy: "system", creationSource: "server" },
      { ...server, idleCompaction: "onReturn" },
      { ...server, restartContinuationOfRunId: runId, notification },
      { ...server, usageLimitContinuationOfRunId: runId },
      { ...server, steerFollowUpOfRunId: runId },
      { createdBy: "agent", creationSource: "provider", notification },
    ] as const) {
      expect(isNotForStudio(message)).toBe(false);
    }
    for (const message of [
      { ...server, notification },
      { ...server, delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } },
      { createdBy: "user", creationSource: "provider", notification },
      { createdBy: "user", steerFollowUpOfRunId: runId },
    ] as const) {
      expect(isNotForStudio(message)).toBe(true);
    }
  });

  it.effect("is no part of the history a new session of the dispatcher is given", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const inHistory = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const all = [
            yield* store.getProviderSwitchHistory(threadId, [null]),
            yield* store.getBoundedHandoffItems(threadId),
            yield* store.getHandoffItems(threadId),
            yield* store.getTurnStartHistory(threadId),
          ];
          return all.map((items) =>
            items.flatMap((item) =>
              "type" in item && item.type === "user_message" ? [item.messageId] : [],
            ),
          );
        });
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      yield* write("m1");
      yield* write("wake", { createdBy: "system", creationSource: "server" });
      expect(yield* inHistory(dispatcher)).toEqual([[], ["wake"], ["wake"], ["wake"]]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never joins the turn the owner started, which stays the owner's", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      yield* write("owner", { fromSignedInApp: true });
      const run = (yield* orchestrator.getThreadProjection(dispatcher)).runs[0]!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("owner-running"),
            type: "run.updated",
            threadId: dispatcher,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
        ],
      });
      for (const mode of ["auto", "steer", "restart", "queue"] as const) {
        const sent = yield* threads.sendToThread({
          projectId,
          threadId: dispatcher,
          commandId: CommandId.make(`send:${mode}`),
          messageId: MessageId.make(mode),
          text: "Stop that",
          attachments: [],
          mode,
          createdBy: "agent",
          creationSource: "mcp",
        });
        expect(sent.delivery, mode).toBe("waiting");
      }
      // As an app connected with a token asks for it.
      yield* write("raw", { dispatchMode: { type: "steer_active", targetRunId: run.id } });
      const after = yield* chat();
      expect(after.runs).toEqual(["running"]);
      expect(after.messages.filter((message) => message.turn)).toEqual([
        { id: "owner", turn: true },
      ]);
      expect(after.waiting).toHaveLength(5);
      expect(yield* ownerTurnOf(threads, dispatcher)).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("comes last in a chat with a history, also one an app has loaded only in part", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      for (const id of ["owner-1", "owner-2"]) {
        yield* write(id, { fromSignedInApp: true });
        const run = (yield* orchestrator.getThreadProjection(dispatcher)).runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${id}:done`),
              type: "run.updated",
              threadId: dispatcher,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
      }
      const before = yield* orchestrator.getThreadProjection(dispatcher);
      const { storedEvents } = yield* write("m1");
      yield* write("m2");
      // The next turn comes after both.
      yield* write("wake", { createdBy: "system", creationSource: "server" });
      const after = yield* orchestrator.getThreadProjection(dispatcher);
      const order = ["owner-1", "owner-2", "m1", "m2", "wake"];
      expect(after.messages.map(({ id }) => id)).toEqual(order);
      expect(
        after.visibleTurnItems.flatMap(({ item }) =>
          item.type === "user_message" ? [item.messageId] : [],
        ),
      ).toEqual(order);

      // An app with only the newest rows takes an older place for history it hasn't loaded.
      const live = storedEvents.reduce<OrchestrationV2ThreadProjection>(
        (shown, { event }) =>
          applyOrchestrationV2ProjectionEvent(shown, event, {
            partialTimeline: true,
            latestLocalTurnOrdinal: Math.max(...before.turnItems.map((item) => item.ordinal)),
          }) ?? shown,
        { ...before, visibleTurnItems: before.visibleTurnItems.slice(-1) },
      );
      expect(live.visibleTurnItems.at(-1)?.item).toMatchObject({ messageId: "m1" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a guest's own words and name for the wake, not the owner's wrapper", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      const shareId = GuestShareId.make("share-1");
      const guestMessageId = GuestMessageId.make("guest-1");
      const share = { threadId: dispatcher, shareId };
      const expiresAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 24 }));
      for (const command of [
        { ...share, type: "thread.guest-share.open", host: "env.t3.test", expiresAt },
        { ...share, type: "thread.guest-share.redeem", guestName: "Robin" },
        { ...share, type: "thread.guest-message.submit", guestMessageId, text: "Is it done?" },
      ] as const) {
        yield* orchestrator.dispatch({ ...command, commandId: CommandId.make(command.type) });
      }
      yield* write("m1", { guestMessageId });
      const { messages } = yield* orchestrator.getThreadProjection(dispatcher);
      expect(messages[0]?.text).toContain("sent by the owner");
      expect((yield* chat()).waiting).toMatchObject([
        { from: { kind: "guest", title: "Robin" }, text: "Is it done?" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is the same message when a send with files is tried again", () =>
    Effect.gen(function* () {
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      const send = yield* ThreadMessageIntake.makeAttachmentSender;
      const sent = send({
        retryable: true,
        projectId,
        threadId: dispatcher,
        commandId: CommandId.make("send:m1"),
        messageId: MessageId.make("m1"),
        text: "The pictures",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      expect((yield* sent).run).toBeNull();
      expect((yield* sent).run).toBeNull();
      expect((yield* chat()).waiting).toHaveLength(1);
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(layerIntake)))),
  );

  it.effect("is refused at once while the dispatcher is off, and nothing waits", () =>
    Effect.gen(function* () {
      yield* createThread(dispatcher, "dispatcher");
      const refused = yield* Effect.flip(write("m1"));
      expect(refused._tag).toBe("OrchestratorDispatcherOffError");
      expect(refused.message).toContain("dispatcher is off, so your message was not sent");
      expect(yield* chat()).toEqual({ messages: [], items: [], runs: [], waiting: [] });
      // The same send works once it is on.
      yield* turnOn;
      yield* write("m1");
      expect((yield* chat()).waiting).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("needs no provider that is on: it waits, or hears that the dispatcher is off", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* createThread(dispatcher, "dispatcher");
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        },
      });
      const send = (fields: { readonly fromSignedInApp?: true } = {}) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:m1"),
          threadId: dispatcher,
          messageId: MessageId.make("m1"),
          text: "The export is broken",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
          ...fields,
        });
      expect((yield* Effect.flip(send()))._tag).toBe("OrchestratorDispatcherOffError");
      yield* turnOn;
      // The owner's own message starts a turn, which needs one.
      expect((yield* Effect.flip(send({ fromSignedInApp: true })))._tag).toBe(
        "ThreadManagementProviderInstanceDisabledError",
      );
      yield* send();
      expect(yield* chat()).toMatchObject({
        runs: [],
        waiting: [{ text: "The export is broken" }],
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is refused if it asks for what only a turn gives, or is there already", () =>
    Effect.gen(function* () {
      yield* turnOn;
      yield* createThread(dispatcher, "dispatcher");
      yield* write("m1");
      for (const again of [
        write("m2", { freshContext: true }),
        write("m3", { outputSchema: { type: "object" } }),
        // Another command with the id of a message a wake may have told by now.
        write("m1", { commandId: CommandId.make("send:m1:other") }),
      ]) {
        expect((yield* Effect.flip(again))._tag).toBe("OrchestratorCommandRejectedError");
      }
      expect(yield* chat()).toMatchObject({ messages: [{ id: "m1" }], runs: [] });
      expect((yield* chat()).waiting).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );
});
