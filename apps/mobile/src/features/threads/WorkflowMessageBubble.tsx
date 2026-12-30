import {
  WORKFLOW_MESSAGE_LABEL,
  WORKFLOW_MESSAGE_SUMMARY,
} from "@t3tools/client-runtime/user-message";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View, type DimensionValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { ThreadDisclosureChevron } from "./thread-work-log";

/**
 * A workflow's message to a thread's agent: one line on what it tells, until a tap opens it.
 * Outlined rather than filled, so it never reads as a bubble of the owner's own.
 */
export function WorkflowMessageBubble(props: {
  /** The workflow's own line. Messages stored before it had one get a general line. */
  readonly headline: string | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly maxWidth: DimensionValue;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = m(WORKFLOW_MESSAGE_LABEL);
  const summary = props.headline ?? m(WORKFLOW_MESSAGE_SUMMARY);
  return (
    <View
      className="min-w-0 rounded-[20px] border border-border"
      style={{
        maxWidth: props.maxWidth,
        ...(props.expanded ? { width: props.maxWidth } : null),
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label }}: ${{ summary }}`}
        accessibilityHint={
          props.expanded ? gt`Double tap to hide the message.` : gt`Double tap to show the message.`
        }
        accessibilityState={{ expanded: props.expanded }}
        hitSlop={4}
        className="min-h-10 flex-row items-center gap-1.5 px-3.5 py-2"
        onPress={() => {
          void Haptics.selectionAsync();
          props.onToggle();
        }}
      >
        <SymbolView
          name="flowchart"
          size={14}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <Text className="shrink-0 font-t3-medium text-sm text-foreground-muted">{label}</Text>
        <Text
          // Opened, the line has room to be read whole.
          numberOfLines={props.expanded ? undefined : 1}
          className={cn("min-w-0 shrink text-sm text-foreground", props.expanded && "flex-1")}
        >
          {summary}
        </Text>
        <ThreadDisclosureChevron
          expanded={props.expanded}
          collapsedDirection="down"
          size={11}
          tintColorClassName="accent-icon-subtle"
        />
      </Pressable>
      {props.expanded ? <View className="px-3.5 pb-2.5">{props.children}</View> : null}
    </View>
  );
}
