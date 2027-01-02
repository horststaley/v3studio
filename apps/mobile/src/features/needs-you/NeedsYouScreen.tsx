import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  needsYouAbout,
  needsYouGroups,
  type NeedsYouItem,
} from "@t3tools/client-runtime/state/needs-you";
import { answerStarted } from "@t3tools/client-runtime/state/needs-you-drafts";
import {
  needsYouFirst,
  needsYouOpenKey,
  needsYouWalkFrom,
  needsYouWalkOver,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { T, part, plural, useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useLayoutSettled } from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useEnvironments } from "../../state/environments";
import { needsYou, needsYouDraftAtom, needsYouWalkAtom } from "../../state/needs-you";
import { startedCardBeside } from "../../state/needs-you-fold";
import { useNeedsYouProjectTitle, useNeedsYouTitle } from "./NeedsYouCard";
import { NeedsYouWalkCard, useNeedsYouWalkCard } from "./NeedsYouWalkCard";

// From this width the open card sits beside the list, as on the web.
const SIDE_BY_SIDE_WIDTH = 720;

function ItemRow(props: {
  readonly item: NeedsYouItem;
  readonly selected: boolean;
  readonly serverLabel: string | null;
  readonly onOpen: () => void;
}) {
  const { item } = props;
  const project = useNeedsYouProjectTitle(item);
  const locale = useFormattingLocale();
  const where =
    item.kind === "question" ? needsYouAbout(item, locale).join(" · ") : item.thread.title;
  const title = useNeedsYouTitle(item);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      accessibilityLabel={[project, title, where, props.serverLabel].filter(Boolean).join(", ")}
      className={cn(
        "gap-1 border-b border-l-2 border-b-border-subtle border-l-transparent px-5 py-3 active:bg-subtle",
        props.selected && "border-l-primary bg-subtle",
      )}
      onPress={props.onOpen}
    >
      <View className="flex-row items-center gap-1.5">
        {project === null ? null : (
          <Text className="font-t3-medium text-xs text-foreground-secondary" numberOfLines={1}>
            {project}
          </Text>
        )}
        <Text className="ms-auto text-xs text-foreground-muted">
          <RelativeTime timestamp={item.since} />
        </Text>
      </View>
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
        {title}
      </Text>
      {where === "" && props.serverLabel === null ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {[where, props.serverLabel].filter(Boolean).join(" · ")}
        </Text>
      )}
    </Pressable>
  );
}

/** The phone's Needs you tab: everything waiting on the user, in its groups, oldest first. */
export function NeedsYouScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const items = useAtomValue(needsYou.itemsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const { environments } = useEnvironments();
  const [walk, step] = useAtom(needsYouWalkAtom);
  const wide = width >= SIDE_BY_SIDE_WIDTH;
  // Side by side, a card is always open while any waits: the first, until one is picked.
  const first = wide && needsYouWalkOver(walk) ? needsYouFirst(items, walk)?.key : undefined;
  const beginning = first === undefined ? walk : needsYouWalkFrom(items, first, true, walk);
  const card = useNeedsYouWalkCard(wide ? beginning : null);
  const openKey = card?.key;
  const openDraft = useAtomValue(needsYouDraftAtom(openKey ?? ""));
  // Tab panes stay mounted when hidden, and must not open a page over the shown one.
  const tabShown = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const homeOnTop = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const cardPageOpen = useNavigationState((state) =>
    state.routes.some((route) => route.name === "NeedsYouItem"),
  );
  const listOnTop = tabShown && homeOnTop;
  const [previousBeside, setBeside] = useState<string | null>(null);
  const beside = startedCardBeside(previousBeside, {
    wide,
    listOnTop,
    cardPageOpen,
    open:
      card?.item !== undefined && (card.walk.at > 0 || answerStarted(card.item, openDraft))
        ? card.key
        : undefined,
  });
  if (beside !== previousBeside) setBeside(beside);
  const besideDraft = useAtomValue(needsYouDraftAtom(beside ?? ""));
  const besideStarted = items.some(
    (item) =>
      item.key === beside &&
      ((walk !== null && walk.at > 0 && needsYouOpenKey(walk) === beside) ||
        answerStarted(item, besideDraft)),
  );
  const layoutSettled = useLayoutSettled();
  const goOnWith = !wide && layoutSettled && listOnTop && besideStarted ? beside : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a folding phone closed on a started answer or in the middle of a walk: the card beside the list goes on as a page of its own
  useEffect(() => {
    if (goOnWith !== null)
      navigation.dispatch(StackActions.push("NeedsYouItem", { item: goOnWith, walk: true }));
  }, [goOnWith, navigation]);
  const begin = useEffectEvent((key: string) => step({ type: "open", key, byItself: true }));
  const beginWith = listOnTop ? first : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- side by side the first card opens with no press, and the walk from it outlasts this page
  useEffect(() => {
    if (beginWith !== undefined) begin(beginWith);
  }, [beginWith]);
  const servers = new Set(items.map((item) => item.environmentId));
  const serverLabel = (item: NeedsYouItem) =>
    servers.size > 1
      ? (environments.find((environment) => environment.environmentId === item.environmentId)
          ?.label ?? null)
      : null;
  const count = unlisted;
  const more =
    count === 0 ? null : (
      <Text className="px-5 py-3 text-xs text-foreground-muted">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} more workflow question waits that the server leaves out of this list.`,
            other: part`${{ count }} more workflow questions wait that the server leaves out of this list.`,
          },
        )}`}
      </Text>
    );
  const list = (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      {items.length === 0 && more === null ? (
        <Text className="px-8 py-8 text-center text-base text-foreground-muted">
          <T>Nothing needs you right now.</T>
        </Text>
      ) : null}
      {needsYouGroups(items).map(({ group, items }) => (
        <View key={group}>
          <Text
            accessibilityRole="header"
            className="px-5 pt-4 pb-1 font-t3-medium text-xs text-foreground-muted"
          >
            {group === "decide" ? (
              <T context="heading over the questions that wait for a decision">Decide</T>
            ) : (
              <T context="heading over what waits for the user to do it elsewhere">
                Only you can do
              </T>
            )}
          </Text>
          {items.map((item) => (
            <ItemRow
              key={item.key}
              item={item}
              selected={item.key === openKey}
              serverLabel={serverLabel(item)}
              onOpen={() => {
                step({ type: "open", key: item.key });
                if (!wide) {
                  navigation.dispatch(
                    StackActions.push("NeedsYouItem", { item: item.key, walk: true }),
                  );
                }
              }}
            />
          ))}
        </View>
      ))}
      {more}
    </ScreenScrollView>
  );
  if (card === null) return list;
  return (
    <View className="flex-1 flex-row">
      <View className="w-96 border-r border-border-subtle">{list}</View>
      <KeyboardScrollView
        key={card.key}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
      >
        <View className="min-h-11 flex-row items-center justify-between px-5 pt-2">
          <Text className="text-xs text-foreground-muted">{card.place}</Text>
          {card.canSkip ? (
            <Button
              tone="text"
              size="compact"
              label={gt({ context: "button, goes to the next card" })`Skip`}
              disabled={card.resting}
              onPress={() => step({ type: "next" })}
            />
          ) : null}
        </View>
        <NeedsYouWalkCard open={card} shown={listOnTop} />
      </KeyboardScrollView>
    </View>
  );
}
