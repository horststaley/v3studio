import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { needsYou } from "../../state/needs-you";
import { NeedsYouCard } from "./NeedsYouCard";

export type NeedsYouItemParams = {
  /** The item's key, as the Needs you list names it. */
  readonly item: string;
};

/** One waiting item's card as a page of its own, where the list and the card don't fit side by side. */
export function NeedsYouItemRouteScreen({ route }: StaticScreenProps<NeedsYouItemParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const items = useAtomValue(needsYou.itemsAtom);
  const item = items.find((candidate) => candidate.key === route.params.item);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt({ context: "the page listing everything waiting on the user" })`Needs you`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {item === undefined ? (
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
