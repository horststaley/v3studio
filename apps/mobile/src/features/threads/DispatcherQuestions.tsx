import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  dispatcherQuestionsFold,
  dispatcherQuestionsFoldWith,
  dispatcherQuestionsShown,
  dispatcherThreadQuestions,
  threadOwnQuestions,
  type NeedsYouQuestion,
  threadLoginQuestions,
} from "@t3tools/client-runtime/state/needs-you";
import { dispatcherStopped } from "@t3tools/client-runtime/workflow-settings";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useDeadlinePassed } from "../../lib/clock";
import { needsYou } from "../../state/needs-you";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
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
  const live = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId: origin.environmentId, input: {} }),
  );
  const run = detail.data?.run.runId === origin.runId ? detail.data.run : undefined;
  const runs = live.data?.runs;
  const stopped =
    run === undefined || settings.data == null || runs === undefined
      ? null
      : dispatcherStopped(settings.data.groups, props.projectId, run, runs);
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

/** The cards behind one line that folds them, so the phone keeps room for the conversation. */
function QuestionsFold(props: {
  readonly asked: ReadonlyArray<NeedsYouQuestion>;
  readonly maxHeight: DerivedValue<number>;
  readonly composerFocused: boolean;
}) {
  const { asked, maxHeight } = props;
  const gt = useGT();
  // Typing in the composer, not in a card's own reason, which must stay open to be written.
  const typing = useSoftKeyboardShowing() && props.composerFocused;
  const keys = asked.map((item) => item.key);
  const [fold, setFold] = useState(() => dispatcherQuestionsFold(keys));
  const next = dispatcherQuestionsFoldWith(fold, keys, typing);
  if (next !== fold) setFold(next);
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(420, maxHeight.value / 2) }));
  if (asked.length === 0) return null;
  const shown = dispatcherQuestionsShown(next, typing);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        className="mx-3.5 mb-1 flex-row items-center gap-1.5 py-1.5 active:opacity-60"
        onPress={() => {
          // Opening while the keyboard is up puts it away, which is what folded the cards.
          if (!shown && typing) Keyboard.dismiss();
          setFold({ ...next, open: !shown });
        }}
      >
        <SymbolView
          name={shown ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
        <Text className="font-t3-medium text-xs text-foreground">
          {gt`${plural(
            { count: asked.length },
            {
              one: part`${{ count: asked.length }} question needs you`,
              other: part`${{ count: asked.length }} questions need you`,
            },
          )}`}
        </Text>
      </Pressable>
      {shown ? (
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
      ) : null}
    </View>
  );
}

/**
 * In a project's dispatcher thread, the questions its project's runs ask the owner; in the Studio
 * chat, the cards it put up; in any other, whether its agent may use a login. The same cards as
 * Needs you, answered here only by the owner, with any line the dispatcher added.
 */
export function DispatcherQuestions(props: {
  readonly thread: EnvironmentThreadShell;
  readonly maxHeight: DerivedValue<number>;
  readonly composerFocused: boolean;
}) {
  const { thread } = props;
  const items = useAtomValue(needsYou.itemsAtom);
  const origin = thread.workflowRun;
  const dispatches = origin?.role === "dispatcher";
  const asked = dispatches
    ? dispatcherThreadQuestions(items, thread)
    : origin?.role === "studio"
      ? threadOwnQuestions(items, thread)
      : threadLoginQuestions(items, thread);
  return (
    // The messages scroll behind it.
    <View className="bg-thread-canvas">
      {dispatches ? <DispatcherStopped origin={origin} projectId={thread.projectId} /> : null}
      {/* Keyed by thread: the fold lasts while the thread is open. */}
      <QuestionsFold
        key={`${thread.environmentId}:${thread.id}`}
        asked={asked}
        maxHeight={props.maxHeight}
        composerFocused={props.composerFocused}
      />
    </View>
  );
}
