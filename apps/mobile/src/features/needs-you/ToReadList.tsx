import { useAtomValue } from "@effect/atom-react";
import type { UnreadAnswer } from "@t3tools/client-runtime/state/unread-answers";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { useRelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { unreadAnswersAtom } from "../../state/needs-you";
import { useNeedsYouProjectTitle } from "./NeedsYouCard";
import { useMarkAnswersRead } from "./UnreadAnswerCard";

function AnswerRow(props: {
  readonly item: UnreadAnswer;
  readonly selected: boolean;
  readonly serverLabel: string | null;
  readonly onOpen: () => void;
}) {
  const { thread, answer } = props.item;
  const gt = useGT();
  const project = useNeedsYouProjectTitle(props.item);
  const count = answer.earlier.length;
  const more =
    count === 0
      ? null
      : gt({
          context: "under a chat's newest unread answer: how many more unread ones it has",
        })`and ${{ count }} more`;
  const age = useRelativeTime(answer.completedAt);
  const below = [more, props.serverLabel].filter(Boolean);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      accessibilityLabel={[project, thread.title, age, answer.text, ...below]
        .filter(Boolean)
        .join(", ")}
      className={cn(
        "gap-1 border-b border-l-2 border-b-border-subtle border-l-transparent px-5 py-3 active:bg-subtle",
        props.selected && "border-l-primary bg-subtle",
      )}
      onPress={props.onOpen}
    >
      <View className="flex-row items-center gap-1.5">
        {project === null ? null : (
          <Text
            className="shrink font-t3-medium text-xs text-foreground-secondary"
            numberOfLines={1}
          >
            {project}
          </Text>
        )}
        <Text className="ms-auto text-xs text-foreground-muted">{age}</Text>
      </View>
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
        {thread.title}
      </Text>
      <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
        {answer.text}
      </Text>
      {below.length === 0 ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {below.join(" · ")}
        </Text>
      )}
    </Pressable>
  );
}

/** Each chat's newest answer that the owner hasn't read, with their number and a way to clear them. */
export function ToReadList(props: {
  readonly openKey: string | undefined;
  readonly serverLabel: (item: UnreadAnswer) => string | null;
  readonly onOpen: (key: string) => void;
}) {
  const gt = useGT();
  const answers = useAtomValue(unreadAnswersAtom);
  const markRead = useMarkAnswersRead();
  if (answers.length === 0) return null;
  return (
    <View>
      <View className="flex-row items-center gap-1.5 pt-2 pl-5">
        <Text accessibilityRole="header" className="font-t3-medium text-xs text-foreground-muted">
          <T context="heading over the agents' answers that the user hasn't read">To read</T>
        </Text>
        <Text className="text-xs text-foreground-muted">{String(answers.length)}</Text>
        <View className="ms-auto">
          <Button
            tone="text"
            size="compact"
            label={gt`Mark all as read`}
            onPress={() => void markRead(answers)}
          />
        </View>
      </View>
      {answers.map((item) => (
        <AnswerRow
          key={item.key}
          item={item}
          selected={item.key === props.openKey}
          serverLabel={props.serverLabel(item)}
          onOpen={() => props.onOpen(item.key)}
        />
      ))}
    </View>
  );
}
