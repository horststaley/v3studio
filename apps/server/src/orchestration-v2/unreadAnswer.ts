import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  unreadAnswerOf,
} from "@t3tools/contracts/orchestrationV2";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isQuietRunForShell, type ProjectionStoreV2Shape } from "./ProjectionStore.ts";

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
    : thread.workflowRun.role === "dispatcher");

const isOwnersMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  !isWake(message);

/** What the server itself tells an agent: work that ended, or a turn to carry on. */
const isWake = (message: OrchestrationV2ConversationMessage) =>
  message.notification !== undefined ||
  message.delegatedCompletion !== undefined ||
  idleCompactionOf(message) !== undefined;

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

/**
 * The thread with the answer of a run that just ended, or null when the run leaves nothing new to
 * read. Reads that run alone; one the server started also reads the last few messages sent, to see
 * whose ask it carries on.
 */
export const noteAnswer = Effect.fn("orchestrationV2.noteAnswer")(function* (
  store: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getThreadShell">,
  thread: OrchestrationV2AppThread,
  runId: RunId,
) {
  if (thread.deletedAt !== null || !isOwnersChat(thread)) return null;
  const dispatches = thread.workflowRun !== undefined;
  const { runs, messages, turnItems } = yield* store.getThreadRecords(
    thread.id,
    ["runs", "messages", "turnItems"],
    {
      runIds: [runId],
      messageRunIds: [runId],
      turnItemRunIds: [runId],
      // Only a dispatcher's run can end with no news, which its tools tell.
      turnItemTypes: dispatches ? ["assistant_message", "dynamic_tool"] : ["assistant_message"],
      turnItemStatuses: ["completed"],
    },
  );
  const run = runs.find((candidate) => candidate.id === runId);
  if (run?.status !== "completed" || run.completedAt === null) return null;
  const answer = answerItem(turnItems);
  const text = answer === undefined ? "" : answerStart(answer.text);
  if (answer === undefined || text === "") return null;

  let ask = messages.findLast(isOwnersMessage);
  if (dispatches) {
    if (isQuietRunForShell(run, { messages, turnItems, thread })) return null;
  } else if (ask === undefined) {
    const sent = messages.find((message) => message.id === run.userMessageId);
    if (sent === undefined || !isWake(sent)) return null;
    // A monitor wakes the agent once a line: what it says then is no answer until the monitor ends.
    const shell = yield* store.getThreadShell(thread.id);
    if (shell?.latestRunId === runId && monitorHoldsWakeCompletion(shell)) return null;
    const recent = yield* store.getThreadRecords(thread.id, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: WAKES_READ,
    });
    // What was sent since waits for a run of its own.
    ask = recent.messages.findLast(
      (message) =>
        !isWake(message) && DateTime.isLessThanOrEqualTo(message.createdAt, sent.createdAt),
    );
    if (ask === undefined || !isOwnersMessage(ask)) return null;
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
      askItemId: ask === undefined ? null : IdAllocator.derive.userTurnItem({ messageId: ask.id }),
      text,
      completedAt,
      earlier: unread === null ? [] : [...unread.earlier, unread.completedAt].slice(-EARLIER_KEPT),
    },
  } satisfies OrchestrationV2AppThread;
});
