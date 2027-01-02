import { useAtom, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  answerMarkdown,
  askedText,
  type UnreadAnswer,
  unreadAnswerChat,
  writeBackDispatchMode,
} from "@t3tools/client-runtime/state/unread-answers";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import * as Atom from "effect/reactivity/Atom";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { newMessageId } from "../../lib/utils";
import { useProject } from "../../state/entities";
import { useManagedPolicy } from "../../state/managedPolicy";
import { unreadAnswerDraftAtom } from "../../state/needsYou";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScopeDenied } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { startComposerTurn, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { threadHandoffSendBlockReason } from "../chat/ThreadHandoffBanner";
import { useWorkspaceRecovery } from "../chat/useWorkspaceRecovery";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { RelativeLabel } from "../workflows/WorkflowQuestionCard";
import { useNeedsYouProjectTitle } from "./useNeedsYouProjectTitle";

/** Marks answers as read for every device. They leave the list at once, and come back if it fails. */
export function useMarkAnswersRead() {
  const gt = useGT();
  const m = useMessages();
  const markRead = useOrchestrationCommand(threadEnvironment.markRead, { reportFailure: false });
  return async (answers: ReadonlyArray<UnreadAnswer>) => {
    const results = await Promise.all(
      answers.map(({ environmentId, thread, answer }) =>
        markRead({
          environmentId,
          input: { threadId: thread.id, visitedAt: answer.completedAt },
        }),
      ),
    );
    for (const result of results) {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) continue;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not mark as read`,
          description: errorDisplayMessage(squashAtomCommandFailure(result), m) ?? undefined,
        }),
      );
      return;
    }
  };
}

function useTurnItem(item: UnreadAnswer, itemId: TurnItemId | null) {
  return useEnvironmentQuery(
    itemId === null
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: item.environmentId,
          // A finished message stays as it is, so what was fetched of it is kept.
          input: { threadId: item.thread.id, itemId, revision: item.answer.completedAt },
        }),
  );
}

/** Why the chat's own field would take no message now. */
function useSendBlockReason({ environmentId, thread }: UnreadAnswer): string | null {
  const gt = useGT();
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId));
  const project = useProject(scopeProjectRef(environmentId, thread.projectId));
  const { missing } = useWorkspaceRecovery({
    environmentId,
    path: thread.worktreePath ?? project?.workspaceRoot,
    runtime: thread.runtime,
    failureKey: thread.latestRun?.runId ?? thread.id,
  });
  if (phase !== "connected")
    return gt`Reconnecting to the environment. Try again once it is connected.`;
  if (denied) return gt`This connection cannot change threads.`;
  if (missing) return gt`Workspace folder missing`;
  // There the field answers the request, which is no message.
  if (thread.hasPendingApprovals || thread.hasPendingUserInput)
    return gt`This thread waits for you. Its request is answered in the thread.`;
  return threadHandoffSendBlockReason(thread, m);
}

function WriteBack({ item, onSent }: { readonly item: UnreadAnswer; readonly onSent: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, thread } = item;
  const [text, setText] = useAtom(unreadAnswerDraftAtom(item.key));
  const startTurn = useOrchestrationCommand(startComposerTurn, { reportFailure: false });
  const followUpBehavior = useClientSettings((settings) => settings.followUpBehavior);
  const managedPolicy = useManagedPolicy(environmentId);
  const blocked = useSendBlockReason(item);
  const sendingNow = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend = blocked === null && !sending && text.trim() !== "";
  const send = async () => {
    if (!canSend || sendingNow.current) return;
    sendingNow.current = true;
    setSending(true);
    setError(null);
    const result = await startTurn({
      environmentId,
      input: {
        threadId: thread.id,
        message: { messageId: newMessageId(), role: "user", text: text.trim(), attachments: [] },
        runtimeMode:
          clampManagedRuntimeMode(managedPolicy, thread.runtimeMode) ?? thread.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: writeBackDispatchMode(thread, followUpBehavior),
      },
    });
    sendingNow.current = false;
    setSending(false);
    if (result._tag === "Success") {
      setText("");
      onSent();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not send the message.`,
      );
    }
  };
  return (
    <div className="space-y-2">
      <Textarea
        value={text}
        rows={2}
        readOnly={sending}
        aria-label={gt`Write back`}
        placeholder={gt`Write back`}
        onChange={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          void send();
        }}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!canSend} onClick={() => void send()}>
          <T context="verb, sends the message">Send</T>
        </Button>
        {blocked === null ? null : <p className="text-xs text-muted-foreground">{blocked}</p>}
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** One unread answer on its own: what the owner had asked, the whole message, and what to do next. */
export function UnreadAnswerPane({
  item,
  onDone,
  onOpenThread,
  onSent,
}: {
  readonly item: UnreadAnswer;
  readonly onDone: () => void;
  /** Told whether something is written and not sent, which waits here. */
  readonly onOpenThread: (written: boolean) => void;
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const { environmentId, thread, answer } = item;
  const projectTitle = useNeedsYouProjectTitle(item);
  const message = useTurnItem(item, answer.itemId);
  const asked = askedText(useTurnItem(item, answer.askItemId).data);
  const markdown = answerMarkdown(message.data);
  const written = useAtomValue(unreadAnswerDraftAtom(item.key)).trim() !== "";
  const count = answer.earlier.length;
  return (
    <div className="space-y-4">
      <div>
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          {projectTitle === null ? null : (
            <span className="font-medium text-foreground">{projectTitle}</span>
          )}
          <span>
            <RelativeLabel value={answer.completedAt} />
          </span>
        </p>
        <h2 className="mt-1 text-sm font-semibold break-words" dir="auto">
          {thread.title}
        </h2>
      </div>
      {asked === "" ? null : (
        <div>
          <p className="text-xs text-muted-foreground">
            <T context="over what the user had written to the agent">You asked</T>
          </p>
          <p
            className="mt-1 max-h-48 overflow-y-auto rounded-lg bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap"
            dir="auto"
          >
            {asked}
          </p>
        </div>
      )}
      {markdown === null ? (
        <div className="space-y-2 text-sm">
          <p className="break-words" dir="auto">
            {answer.text}
          </p>
          <p className="text-xs text-muted-foreground" role="status">
            {message.isPending ? (
              <T>Loading…</T>
            ) : (
              (message.error ?? gt`The whole message is in its chat.`)
            )}
          </p>
        </div>
      ) : (
        <ChatMarkdown
          text={markdown}
          // Its files open beside the chat, which isn't on this page.
          cwd={undefined}
          environmentId={environmentId}
          headingLevelOffset={2}
          className="text-sm"
        />
      )}
      {count === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          {gt`${plural(
            { count },
            {
              one: part`${{ count }} earlier answer that you haven't read is in the chat.`,
              other: part`${{ count }} earlier answers that you haven't read are in the chat.`,
            },
          )}`}
        </p>
      )}
      <WriteBack item={item} onSent={onSent} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={onDone}>
          <T>Done</T>
        </Button>
        <Button size="sm" variant="outline" onClick={() => onOpenThread(written)}>
          <T>Open the chat</T>
        </Button>
      </div>
    </div>
  );
}

const NO_CHAT_ATOM = Atom.make("live" as const).pipe(Atom.withLabel("unread-answer:no-chat"));

/** In place of a message that isn't in the list any more: its chat, and what was written back and not sent. */
export function ReadAnswerPane({
  itemKey,
  onOpenThread,
}: {
  readonly itemKey: string;
  readonly onOpenThread: (chat: NonNullable<ReturnType<typeof unreadAnswerChat>>) => void;
}) {
  const chat = unreadAnswerChat(itemKey);
  const words = useAtomValue(unreadAnswerDraftAtom(itemKey)).trim();
  // After a reload, the app may not have the server's chats yet.
  const status = useAtomValue(
    chat === null ? NO_CHAT_ATOM : environmentShell.statusAtom(chat.environmentId),
  );
  if (status === "empty" || status === "synchronizing") {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        <T>Loading…</T>
      </p>
    );
  }
  return (
    <div className="space-y-3 text-sm" role="status">
      <p>
        <T>
          This message was read, here or on another device, or something new happened in its chat.
        </T>
      </p>
      {words === "" ? null : (
        <div>
          <p className="text-xs text-muted-foreground">
            <T>What you had written:</T>
          </p>
          <p className="break-words whitespace-pre-wrap" dir="auto">
            {words}
          </p>
        </div>
      )}
      {chat === null ? null : (
        <Button size="sm" variant="outline" onClick={() => onOpenThread(chat)}>
          <T>Open the chat</T>
        </Button>
      )}
    </div>
  );
}
