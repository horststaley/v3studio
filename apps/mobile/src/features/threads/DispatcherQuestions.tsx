import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { NeedsYouQuestion } from "@t3tools/client-runtime/state/needs-you";
import { dispatcherStopped } from "@t3tools/client-runtime/workflow-settings";
import type { OrchestrationV2WorkflowOrigin, ProjectId } from "@t3tools/contracts";
import { T, Var } from "gt-react-native";
import { ScrollView, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { useDeadlinePassed } from "../../lib/clock";
import { needsYou } from "../../state/needs-you";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { NeedsYouCard } from "../needs-you/NeedsYouCard";

/**
 * One line in a dispatcher's thread while the loop's settings have it on and its run is not going:
 * since when, and what starts it again. Nothing while it runs, waits for news, or is turned off.
 */
function DispatcherStopped(props: {
  readonly origin: OrchestrationV2WorkflowOrigin;
  readonly projectId: ProjectId;
}) {
  const { origin } = props;
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({
      environmentId: origin.environmentId,
      input: { runId: origin.runId },
    }),
  );
  const settings = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId: origin.environmentId, input: {} }),
  );
  const run = detail.data?.run.runId === origin.runId ? detail.data.run : undefined;
  const stopped =
    run === undefined || settings.data == null
      ? null
      : dispatcherStopped(settings.data.groups, props.projectId, run);
  const shown = useDeadlinePassed(stopped?.fromMs ?? null);
  if (stopped === null || !shown) return null;
  const since = stopped.since;
  return (
    <View className="mx-3.5 mb-2 rounded-lg border border-warning-border bg-warning/10 px-3 py-2">
      <Text className="text-xs text-foreground">
        {stopped.paused ? (
          <T>
            This project's dispatcher is on but not running: its run paused{" "}
            <Var>
              <RelativeTime timestamp={since} />
            </Var>
            . Resume the run from its page, or turn the dispatcher off and on in the loop's settings
            to start a new one.
          </T>
        ) : (
          <T>
            This project's dispatcher is on but not running: its run ended{" "}
            <Var>
              <RelativeTime timestamp={since} />
            </Var>
            . Turning it off and on in the loop's settings starts a new run.
          </T>
        )}
      </Text>
    </View>
  );
}

/**
 * In a project's dispatcher thread, the questions its project's runs ask the owner: the same
 * cards as Needs you, answered here only by the owner, with any line the dispatcher added.
 */
export function DispatcherQuestions(props: {
  readonly thread: EnvironmentThreadShell;
  readonly maxHeight: DerivedValue<number>;
}) {
  const { thread, maxHeight } = props;
  const items = useAtomValue(needsYou.itemsAtom);
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(420, maxHeight.value / 2) }));
  const origin = thread.workflowRun;
  if (origin?.role !== "dispatcher") return null;
  const asked = items.filter(
    (item): item is NeedsYouQuestion =>
      item.kind === "question" &&
      item.projectId === thread.projectId &&
      item.projectEnvironmentId === thread.environmentId,
  );
  return (
    <>
      <DispatcherStopped origin={origin} projectId={thread.projectId} />
      {asked.length === 0 ? null : (
        <Animated.View style={heightStyle} className="overflow-hidden">
          <ScrollView
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            style={{ flexShrink: 1 }}
          >
            {asked.map((item) => (
              <NeedsYouCard key={item.key} item={item} />
            ))}
          </ScrollView>
        </Animated.View>
      )}
    </>
  );
}
