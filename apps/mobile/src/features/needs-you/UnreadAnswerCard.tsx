import { useAtom, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  answerMarkdown,
  askedText,
  type UnreadAnswer,
  writeBackDispatchMode,
} from "@t3tools/client-runtime/state/unread-answers";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardScrollTarget } from "../../components/ui/KeyboardScrollView";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../../lib/followUpBehavior";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
  resolveThreadModelSelection,
} from "../../lib/modelOptions";
import { unreadAnswerDraftAtom, unreadAnswersAtom } from "../../state/needs-you";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMissingWorkspace } from "../threads/useThreadWorkspace";
import { WorkflowMarkdown } from "../workflows/WorkflowMarkdown";
import { useNeedsYouProjectTitle } from "./NeedsYouCard";

/**
 * The answer that `key` names. It stays as it was opened when another device reads it or its chat
 * has a newer one.
 */
export function useOpenedAnswer(key: string | undefined): UnreadAnswer | undefined {
  const unread = useAtomValue(unreadAnswersAtom).find((answer) => answer.key === key);
  const [opened, setOpened] = useState(unread);
  if (unread !== undefined && unread !== opened) setOpened(unread);
  return unread ?? (opened?.key === key ? opened : undefined);
}

/** Marks answers as read for every device. They leave the list at once, and come back if it fails. */
export function useMarkAnswersRead() {
  const gt = useGT();
  const m = useMessages();
  const markRead = useAtomCommand(threadEnvironment.markRead, { reportFailure: false });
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
      Dialog.alert(
        gt`Could not mark as read`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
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

/** Why the chat's own field would take no message now. Offline, it keeps one until the server is back. */
function useSendBlockReason({ environmentId, thread }: UnreadAnswer): string | null {
  const gt = useGT();
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const workspaceMissing = useMissingWorkspace(thread) !== null;
  const model = resolveThreadModelSelection(config, thread);
  const { handoff } = thread;
  if (denied) return gt`This connection cannot change threads.`;
  if (workspaceMissing) return gt`Workspace folder missing`;
  // There the field answers the request, which is no message.
  if (thread.hasPendingApprovals || thread.hasPendingUserInput)
    return gt`This thread waits for you. Its request is answered in the thread.`;
  if (handoff?.state === "departing") return gt`Moving to ${{ machine: handoff.label }}…`;
  if (handoff?.state === "departed")
    return gt`This thread continues on ${{ machine: handoff.label }}`;
  if (!isModelSelectionUnavailable(config, model, thread.projectId)) return null;
  const { title, detail } = describeUnavailableModelSelection(config, model, thread.projectId, m);
  return `${title}. ${detail}`;
}

function WriteBack(props: { readonly item: UnreadAnswer; readonly onSent: () => void }) {
  const { item } = props;
  const gt = useGT();
  const m = useMessages();
  const [text, setText] = useAtom(unreadAnswerDraftAtom(item.key));
  const preferences = useAtomValue(mobilePreferencesAtom);
  const followUpBehavior =
    (AsyncResult.isSuccess(preferences) ? preferences.value.followUpBehavior : undefined) ??
    DEFAULT_FOLLOW_UP_BEHAVIOR;
  const blocked = useSendBlockReason(item);
  // Taken in the handler itself: a second tap can land before the sending state renders.
  const sendingNow = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend = blocked === null && text.trim() !== "";
  const send = async () => {
    if (!canSend || sendingNow.current) return;
    sendingNow.current = true;
    setSending(true);
    setError(null);
    const { messageId, commandId, createdAt } = makeQueuedMessageMetadata();
    // As from the chat's own field: a message that the server refuses later goes back into it.
    const result = await settlePromise(() =>
      enqueueThreadOutboxMessage({
        environmentId: item.environmentId,
        threadId: item.thread.id,
        messageId: MessageId.make(messageId),
        commandId: CommandId.make(commandId),
        text: text.trim(),
        attachments: [],
        dispatchMode: writeBackDispatchMode(item.thread, followUpBehavior),
        createdAt,
      }),
    );
    sendingNow.current = false;
    setSending(false);
    if (result._tag === "Success") {
      setText("");
      props.onSent();
      return;
    }
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not send the message.`,
    );
  };
  return (
    <KeyboardScrollTarget className="gap-2">
      <TextInput
        multiline
        className="max-h-48"
        value={text}
        editable={!sending}
        accessibilityLabel={gt`Write back`}
        placeholder={gt`Write back`}
        onChangeText={setText}
      />
      <Button
        tone="primary"
        label={gt({ context: "verb, sends the message" })`Send`}
        loading={sending}
        disabled={!canSend}
        onPress={() => void send()}
      />
      {blocked === null ? null : <Text className="text-xs text-foreground-muted">{blocked}</Text>}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </KeyboardScrollTarget>
  );
}

/** What the owner had asked: a few lines of it, and all of it after a tap. */
function Asked({ text }: { readonly text: string }) {
  const [whole, setWhole] = useState(false);
  return (
    <View className="gap-1">
      <Text className="text-xs text-foreground-muted">
        <T context="over what the user had written to the agent">You asked</T>
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: whole }}
        className="rounded-2xl bg-subtle px-3.5 py-2.5 active:opacity-70"
        onPress={() => setWhole(!whole)}
      >
        <Text className="text-sm text-foreground" numberOfLines={whole ? undefined : 6}>
          {text}
        </Text>
      </Pressable>
    </View>
  );
}

/** One unread answer on its own: what the owner had asked, the whole message, and what to do next. */
export function UnreadAnswerCard(props: {
  readonly item: UnreadAnswer;
  /** Called once it is read, or a message back is on its way. */
  readonly onRead: () => void;
  /** Told whether something is written and not sent, which waits here. */
  readonly onOpenChat: (written: boolean) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const markRead = useMarkAnswersRead();
  const project = useNeedsYouProjectTitle(item);
  const message = useTurnItem(item, item.answer.itemId);
  const asked = askedText(useTurnItem(item, item.answer.askItemId).data);
  const markdown = answerMarkdown(message.data);
  const written = useAtomValue(unreadAnswerDraftAtom(item.key)).trim() !== "";
  const count = item.answer.earlier.length;
  const read = () => {
    void markRead([item]);
    props.onRead();
  };
  return (
    <View className="gap-4 px-5 py-3">
      <View className="gap-0.5">
        <View className="flex-row items-center gap-1.5">
          {project === null ? null : (
            <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
              {project}
            </Text>
          )}
          <Text className="text-xs text-foreground-muted">
            <RelativeTime timestamp={item.answer.completedAt} />
          </Text>
        </View>
        <Text accessibilityRole="header" className="font-t3-bold text-base text-foreground">
          {item.thread.title}
        </Text>
      </View>
      {asked === "" ? null : <Asked text={asked} />}
      {markdown === null ? (
        <View className="gap-2">
          <Text className="text-base text-foreground">{item.answer.text}</Text>
          <Text className="text-xs text-foreground-muted">
            {message.isPending
              ? gt`Loading…`
              : (message.error ?? gt`The whole message is in its chat.`)}
          </Text>
        </View>
      ) : (
        <WorkflowMarkdown
          markdown={markdown}
          size="message"
          project={{ environmentId: item.environmentId, projectId: item.projectId }}
        />
      )}
      {count === 0 ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt`${plural(
            { count },
            {
              one: part`${{ count }} earlier answer that you haven't read is in the chat.`,
              other: part`${{ count }} earlier answers that you haven't read are in the chat.`,
            },
          )}`}
        </Text>
      )}
      <WriteBack item={item} onSent={read} />
      <View className="flex-row flex-wrap gap-2">
        <Button label={gt`Done`} onPress={read} />
        <Button label={gt`Open the chat`} onPress={() => props.onOpenChat(written)} />
      </View>
    </View>
  );
}
