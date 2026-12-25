import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { needsYou } from "../../state/needs-you";
import { NeedsYouCard } from "./NeedsYouCard";

export type NeedsYouItemParams = {
  /** The item's key, as the Needs you list names it, or a question's asking ID from a push. */
  readonly item: string;
};

/** One waiting item's card as a page of its own, where the list and the card don't fit side by side. */
export function NeedsYouItemRouteScreen({ route }: StaticScreenProps<NeedsYouItemParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const items = useAtomValue(needsYou.itemsAtom);
  // Opened from a push, the app may not have the servers' lists yet.
  const pending = useAtomValue(needsYou.pendingAtom);
  const item = items.find(
    (candidate) =>
      candidate.key === route.params.item ||
      (candidate.kind === "question" && candidate.question.asking === route.params.item),
  );
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "the page listing everything waiting on the user" })`Needs you`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {item === undefined && pending ? (
        <Text className="px-5 py-8 text-center text-sm text-foreground-muted">
          <T>Loading…</T>
        </Text>
      ) : item === undefined ? (
        <EmptyState
          variant="plain"
          title={gt`Nothing waits here any more`}
          detail={gt`It was answered, here or somewhere else, or it no longer waits.`}
        />
      ) : (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
        >
          <NeedsYouCard item={item} />
        </ScreenScrollView>
      )}
    </View>
  );
}
