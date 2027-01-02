import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  unreadAnswerOf,
} from "@t3tools/contracts/orchestrationV2";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { isDispatcherThread } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isUnreadSteer } from "./NotificationMailbox.ts";
import {
  isBackgroundWakeRunForShell,
  isQuietRunForShell,
  type ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";

/** As much of an answer as its row shows, and as much Markdown as is read to find it. */
const START_LENGTH = 240;
const READ_LENGTH = 2_000;
/** How far back a run that no one asked for looks for the message it carries on. */
const WAKES_READ = 50;
/** A chat left unread for long counts no further than this. */
const EARLIER_KEPT = 99;

const cut = (text: string, length: number) =>
  text.slice(0, splitsSurrogatePair(text, length) ? length - 1 : length);

/** The start of an answer as one line, in the words it shows. */
export function answerStart(markdown: string): string {
  const segments = searchableMessageSegments({
    role: "assistant",
    text: cut(markdown.trim(), READ_LENGTH),
    streaming: false,
  });
  const line = (segments ?? []).join(" ").replace(/\s+/g, " ").trim();
  return line.length > START_LENGTH ? `${cut(line, START_LENGTH).trimEnd()}…` : line;
}

/** A chat whose answers are the owner's to read: not one an agent works in, but a dispatcher's. */
const isOwnersChat = (thread: OrchestrationV2AppThread) =>
  !isDelegatedAppThread(thread) &&
  (thread.workflowRun === undefined
    ? thread.lineage.workflowStep !== true
    : isDispatcherThread(thread));

const isOwnersMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.context?.guest === undefined &&
  !isWake(message);

/** What the server itself tells an agent: work that ended, or a turn to carry on. */
const isWake = (message: OrchestrationV2ConversationMessage) =>
  message.notification !== undefined ||
  message.delegatedCompletion !== undefined ||
  idleCompactionOf(message) !== undefined;

/** Steered into a run that ended before the agent read it: it gets a run of its own. */
const isUnread = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  message: OrchestrationV2ConversationMessage,
) =>
  items.some(
    (item) => item.type === "user_message" && item.messageId === message.id && isUnreadSteer(item),
  );

/** The last thing the agent said: no step's commentary, and nothing still being written. */
const answerItem = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> =>
      item.type === "assistant_message" &&
      !item.streaming &&
      item.phase !== "commentary" &&
      item.delivery !== "async" &&
      item.text.trim() !== "",
  );

/** The agent's work that is still out, such as a subagent or a monitor, as its shell lists it. */
const workOf = Effect.fn("orchestrationV2.noteAnswer.work")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
) {
  const { providerThreads, turnItems } = yield* store.getThreadRecords(
    thread.id,
    ["providerThreads", "turnItems"],
    {
      providerThreadsWithPendingBackgroundTasksOnly: true,
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    },
  );
  // The shell itself names none while another run waits, which can be the next line of a monitor.
  return derivePendingBackgroundWork({
    latestRun: run,
    providerThreads,
    turnItems,
    activeProviderThreadId: thread.activeProviderThreadId,
    hasActiveRun: false,
    pullRequests: thread.pullRequests,
  });
});

/** The owner's message that a run started by the server carries on, or null when it is another's. */
const askBefore = Effect.fn("orchestrationV2.noteAnswer.ask")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  run: OrchestrationV2Run,
) {
  const { messages, turnItems } = yield* store.getThreadRecords(
    run.threadId,
    ["messages", "turnItems"],
    {
      messageRoles: ["user"],
      recentMessageLimit: WAKES_READ,
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
    },
  );
  const given = messages.filter((message) => !isWake(message) && !isUnread(turnItems, message));
  const { runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
    runIds: given.flatMap(({ runId }) => runId ?? []),
  });
  // One that still waits, or came after, is no part of what this run was told.
  const begun = new Set(
    runs
      .filter(({ ordinal, startedAt }) => startedAt !== null && ordinal <= run.ordinal)
      .map(({ id }) => id),
  );
  const ask = given.findLast(({ runId }) => runId !== null && begun.has(runId));
  return ask !== undefined && isOwnersMessage(ask) ? ask : null;
});

/**
 * The thread with the answer of a run that just ended, or null when the run leaves nothing new to
 * read. Reads that run and the work still out; for a run the server started also the last few messages
 * sent, to see whose ask it carries on.
 */
export const noteAnswer = Effect.fn("orchestrationV2.noteAnswer")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  thread: OrchestrationV2AppThread,
  runId: RunId,
) {
  if (thread.deletedAt !== null || !isOwnersChat(thread)) return null;
  // Put away by the owner since the run ended; see `thread.settle`.
  if (thread.settledOverride === "settled" && thread.unreadAnswer === null) return null;
  const dispatches = thread.workflowRun !== undefined;
  const { runs, messages, turnItems } = yield* store.getThreadRecords(
    thread.id,
    ["runs", "messages", "turnItems"],
    {
      runIds: [runId],
      messageRunIds: [runId],
      turnItemRunIds: [runId],
      // Only a dispatcher's run can end with no news, which its tools tell.
      turnItemTypes: dispatches
        ? ["user_message", "assistant_message", "dynamic_tool"]
        : ["user_message", "assistant_message"],
      turnItemStatuses: ["pending", "completed"],
    },
  );
  const run = runs.find((candidate) => candidate.id === runId);
  if (run?.status !== "completed" || run.completedAt === null) return null;
  const done = turnItems.filter((item) => item.status === "completed");
  const answer = answerItem(done);
  const text = answer === undefined ? "" : answerStart(answer.text);
  if (answer === undefined || text === "") return null;

  let ask: OrchestrationV2ConversationMessage | null =
    messages.findLast((message) => isOwnersMessage(message) && !isUnread(turnItems, message)) ??
    null;
  let interim = false;
  if (dispatches) {
    if (isQuietRunForShell(run, { messages, turnItems: done, thread })) return null;
  } else {
    const work = yield* workOf(store, thread, run);
    if (ask === null) {
      const sent = messages.find((message) => message.id === run.userMessageId);
      if (sent === undefined || !isWake(sent)) return null;
      // A monitor wakes the agent once a line: what it says then is no answer until the monitor ends.
      const latestRunBackgroundWake = isBackgroundWakeRunForShell(run, { messages });
      if (monitorHoldsWakeCompletion({ latestRunBackgroundWake, pendingBackgroundTasks: work }))
        return null;
      ask = yield* askBefore(store, run);
      if (ask === null) return null;
    }
    interim = backgroundWorkHoldsCompletion(work);
  }

  const previous = thread.unreadAnswer;
  const completedAt = DateTime.formatIso(run.completedAt);
  const unread = unreadAnswerOf(thread);
  // The same run again, or one that ended before the answer already noted.
  if (previous != null && previous.completedAt >= completedAt) return null;
  return {
    ...thread,
    unreadAnswer: {
      runId,
      itemId: answer.id,
      askItemId: ask === null ? null : IdAllocator.derive.userTurnItem({ messageId: ask.id }),
      text,
      completedAt,
      earlier:
        unread === null
          ? []
          : [...unread.earlier, ...(unread.interim ? [] : [unread.completedAt])].slice(
              -EARLIER_KEPT,
            ),
      ...(interim ? { interim } : {}),
    },
  } satisfies OrchestrationV2AppThread;
});
