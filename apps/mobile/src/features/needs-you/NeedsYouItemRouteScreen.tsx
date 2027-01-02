import { useAtom, useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  type NeedsYouQuestion,
  needsYouQuestionItem,
} from "@t3tools/client-runtime/state/needs-you";
import { needsYouWalkOver } from "@t3tools/client-runtime/state/needs-you-walk";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { ScreenNotice } from "../../components/ui/ScreenNotice";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { needsYou, needsYouWalkAtom } from "../../state/needs-you";
import { serverEnvironment } from "../../state/server";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { NeedsYouCard } from "./NeedsYouCard";
import { NeedsYouWalkCard, NeedsYouWritten, useNeedsYouWalkCard } from "./NeedsYouWalkCard";

export type NeedsYouItemParams = {
  /** The item's key, as the Needs you list names it, or a question's asking ID from a push. */
  readonly item: string;
  /** Opened from the list, so the next card follows an answer. */
  readonly walk?: boolean;
};

/** One waiting item's card as a page of its own, where the list and the card don't fit side by side. */
export function NeedsYouItemRouteScreen(props: StaticScreenProps<NeedsYouItemParams>) {
  const walk = useAtomValue(needsYouWalkAtom);
  return props.route.params.walk === true && walk !== null ? (
    <WalkScreen />
  ) : (
    // A second push gives this page another card, which must not show what was written on the first.
    <ItemScreen key={props.route.params.item} {...props} />
  );
}

/** One card after the other. After the last, the list, which says what still waits. */
function WalkScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [walk, step] = useAtom(needsYouWalkAtom);
  const open = useNeedsYouWalkCard(walk);
  const selectTab = useSelectWorkspaceTab();
  // A card can also be the last to go while a page opened from it covers this one.
  const focused = useIsFocused();
  const leave = focused && needsYouWalkOver(walk);
  const showList = useEffectEvent(() => selectTab("needsYou"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the last card can be answered on another device, with no press here to leave the page from
  useEffect(() => {
    if (leave) showList();
  }, [leave]);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={
          open?.place ??
          gt({ context: "the page listing everything waiting on the user" })`Needs you`
        }
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        actions={
          open !== null && open.canSkip
            ? [
                {
                  accessibilityLabel: gt({ context: "button, goes to the next card" })`Skip`,
                  icon: "arrow.right",
                  showsLabel: true,
                  disabled: open.resting,
                  onPress: () => step({ type: "next" }),
                },
              ]
            : []
        }
      />
      {open === null ? null : (
        <KeyboardScrollView
          key={open.key}
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
        >
          <NeedsYouWalkCard open={open} shown={focused} />
        </KeyboardScrollView>
      )}
    </View>
  );
}

/** A card opened from a notification or another page, where its answer goes back to. */
function ItemScreen({ route }: StaticScreenProps<NeedsYouItemParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const items = useAtomValue(needsYou.itemsAtom);
  // Opened from a push, the app may not have the servers' lists yet.
  const pending = useAtomValue(needsYou.pendingAtom);
  const listed = items.find(
    (candidate) =>
      candidate.key === route.params.item ||
      (candidate.kind === "question" && candidate.question.asking === route.params.item),
  );

  // A pushed question the list leaves out, past a server's newest waiting runs: each connected
  // server is asked for it by its asking ID, while others may still be loading. Asked again
  // when the unlisted count changes.
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const { environments } = useEnvironments();
  const connectedKey = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId)
    .sort()
    .join(" ");
  const asking = /^[0-9a-f]{1,64}$/i.test(route.params.item) ? route.params.item : null;
  const lookupFor =
    listed === undefined && asking !== null && unlisted > 0 && connectedKey !== ""
      ? `${asking} ${unlisted} ${connectedKey}`
      : null;
  const [lookup, setLookup] = useState<{
    readonly for: string;
    readonly item: NeedsYouQuestion | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the question lives on a server, which only an RPC can ask
  useEffect(() => {
    if (lookupFor === null || asking === null) return;
    let cancelled = false;
    void (async () => {
      for (const environmentId of connectedKey.split(" ") as EnvironmentId[]) {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.pushQuestion,
          { environmentId, input: { asking } },
          { label: serverEnvironment.pushQuestion.label, reportFailure: false },
        );
        if (cancelled) return;
        if (result._tag === "Success" && result.value !== null) {
          setLookup({ for: lookupFor, item: needsYouQuestionItem(environmentId, result.value) });
          return;
        }
      }
      if (!cancelled) setLookup({ for: lookupFor, item: null });
    })();
    return () => {
      cancelled = true;
    };
  }, [lookupFor, asking, connectedKey]);
  const looking = lookupFor !== null && lookup?.for !== lookupFor;
  const item =
    listed ?? (lookup !== null && lookup.for === lookupFor ? lookup.item : null) ?? undefined;
  // A push names a question by its asking ID, and what was typed on it is kept by its key.
  const [itemKey, setItemKey] = useState(route.params.item);
  if (item !== undefined && item.key !== itemKey) setItemKey(item.key);
  const waiting = useAtomValue(needsYou.countAtom);
  // Hidden from navigation, the list has no tab to open.
  const hasList = useEnabledNavigationTabs().includes("needsYou");
  const selectTab = useSelectWorkspaceTab();
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };
  const leaveAnswered = () => {
    // The answer can land after the user has gone elsewhere, which must not pull them back.
    if (!navigation.isFocused()) return;
    if (navigation.canGoBack()) navigation.goBack();
    else if (hasList) selectTab("needsYou");
  };
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "the page listing everything waiting on the user" })`Needs you`}
        onBack={goBack}
      />
      {item === undefined && (pending || looking) ? (
        <ScreenNotice>
          <Text className="px-5 py-8 text-center text-sm text-foreground-muted">
            <T>Loading…</T>
          </Text>
        </ScreenNotice>
      ) : item === undefined ? (
        <ScreenNotice>
          <EmptyState
            variant="plain"
            title={gt`Nothing waits here any more`}
            detail={gt`It was answered, here or somewhere else, or it no longer waits.`}
            actionLabel={waiting > 0 && hasList ? gt`See what still waits` : undefined}
            onAction={() => selectTab("needsYou")}
          />
          <NeedsYouWritten itemKey={itemKey} />
        </ScreenNotice>
      ) : (
        <KeyboardScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
        >
          <NeedsYouCard item={item} onAnswered={leaveAnswered} />
        </KeyboardScrollView>
      )}
    </View>
  );
}
