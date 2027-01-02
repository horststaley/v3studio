import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2UnreadAnswer,
  unreadAnswerOf,
} from "@t3tools/contracts/orchestrationV2";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { isDispatcherThread } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentThreadShell } from "./models.ts";

/** A chat's newest answer that the owner hasn't read, as the list To read shows it. */
export interface UnreadAnswer {
  /** Of this answer: the chat's next one is another message to open. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** As in a waiting item, whose project can be in another environment than it. */
  readonly projectEnvironmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell;
  readonly answer: OrchestrationV2UnreadAnswer;
}

/** An agent that goes on by itself isn't done, whatever it said so far. A dispatcher always does. */
const isAtWork = ({ source }: EnvironmentThreadShell) =>
  !isDispatcherThread(source) &&
  (source.activityRunStatus != null ||
    backgroundWorkHoldsCompletion(source.pendingBackgroundTasks ?? []));

/** The unread answers in every chat, on every server the chats come from, the newest first. */
export function unreadAnswers(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<UnreadAnswer> {
  return threads
    .flatMap((thread): UnreadAnswer[] => {
      const answer = unreadAnswerOf(thread.source);
      if (answer === null || thread.archivedAt !== null || isAtWork(thread)) return [];
      return [
        {
          key: JSON.stringify([thread.environmentId, thread.id, answer.itemId]),
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          projectEnvironmentId: thread.environmentId,
          thread,
          answer,
        },
      ];
    })
    .sort(
      (left, right) => Date.parse(right.answer.completedAt) - Date.parse(left.answer.completedAt),
    );
}

/** The chat of the answer that `key` names, for a link to one that was read since. */
export function unreadAnswerChat(
  key: string,
): { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && typeof parts[0] === "string" && typeof parts[1] === "string"
      ? { environmentId: parts[0] as EnvironmentId, threadId: parts[1] as ThreadId }
      : null;
  } catch {
    return null;
  }
}

/** The whole text of the agent's message. Null when the chat holds it no longer. */
export const answerMarkdown = (detail: OrchestrationV2GetTurnItemResult | null) =>
  detail?.item?.type === "assistant_message" ? detail.item.text : null;

/** What the owner had asked, as plain text: files and quotes by their names. */
export const askedText = (detail: OrchestrationV2GetTurnItemResult | null) =>
  detail?.item?.type === "user_message"
    ? composerFileLinksToPlainText(
        assistantCitationsToPlainText(
          replaceComposerContextReferences(detail.item.text, ({ label }) => label),
        ),
      ).trim()
    : "";

/**
 * How a message written back is sent: as the chat's own field sends it, but without the chat's
 * history at hand the server decides whether a running agent can take it at once.
 */
export const writeBackDispatchMode = (
  { source }: EnvironmentThreadShell,
  followUpBehavior: "queue" | "steer",
) => (followUpBehavior === "queue" && source.activityRunStatus != null ? "queue" : "auto");

const sameAnswers = (left: ReadonlyArray<UnreadAnswer>, right: ReadonlyArray<UnreadAnswer>) =>
  left.length === right.length &&
  left.every((answer, index) => answer.thread === right[index]!.thread);

/** What is there to read, apart from what waits: it has no part in that list's count or its walk. */
export function createUnreadAnswerAtoms(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
}) {
  return {
    answersAtom: Atom.make((get) => unreadAnswers(get(input.threadShellsAtom))).pipe(
      Atom.withEquality(sameAnswers),
      Atom.withLabel("unread-answers:answers"),
    ),
    /** What is written back and not sent yet, by the answer's key. */
    draftAtom: Atom.family((key: string) =>
      Atom.make("").pipe(Atom.keepAlive, Atom.withLabel(`unread-answers:draft:${key}`)),
    ),
  };
}
