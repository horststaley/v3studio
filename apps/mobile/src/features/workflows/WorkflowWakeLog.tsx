import { workflowWakeDays } from "@t3tools/client-runtime/workflow-list";
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, useWindowDimensions, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";

/** A dispatcher's run as the times it was woken: when, why, and how its answer began. */
export function WorkflowWakeLog(props: {
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly onOpenStep: (step: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useNowMinuteMs();
  const { fontScale } = useWindowDimensions();
  const days = workflowWakeDays(props.steps, m, { locale, nowMs });
  if (days.length === 0) {
    return (
      <Text className="px-1 text-sm text-foreground-muted">
        <T>Nothing has woken it yet.</T>
      </Text>
    );
  }
  return (
    <View className="gap-4">
      {days.map(({ day, lines }) => (
        <View key={day} className="gap-1">
          <Text accessibilityRole="header" className="px-1 font-t3-bold text-sm text-foreground">
            {day}
          </Text>
          {lines.map(({ step, time, why, answer, status }) => (
            <Pressable
              key={step}
              accessibilityRole="button"
              className="flex-row gap-3 rounded-lg px-1 py-2 active:bg-subtle"
              onPress={() => props.onOpenStep(step)}
            >
              {/* Wide enough for "10:44 AM" at the reader's text size, and never broken in two. */}
              <Text
                numberOfLines={1}
                className="shrink-0 text-xs leading-5 text-foreground-muted tabular-nums"
                style={{ minWidth: 64 * fontScale }}
              >
                {time}
              </Text>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="font-t3-medium text-sm text-foreground">{why}</Text>
                <Text
                  className={cn(
                    "text-sm",
                    status === "failed" ? "text-danger-foreground" : "text-foreground-muted",
                  )}
                  numberOfLines={3}
                >
                  {status === "running"
                    ? gt({ context: "a dispatcher that is answering now" })`Working on it`
                    : (answer ?? gt`It wrote nothing.`)}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      ))}
    </View>
  );
}
