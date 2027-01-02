import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  needsYouAbout,
  needsYouGroups,
  type NeedsYouItem,
} from "@t3tools/client-runtime/state/needs-you";
import {
  needsYouFirst,
  needsYouOpenKey,
  needsYouUnderWay,
  needsYouWalkFrom,
  needsYouWalkOver,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { T, part, plural, useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useState, type ReactNode } from "react";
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
import { needsYou, needsYouWalkAtom, unreadAnswersAtom } from "../../state/needs-you";
import { goesOnFromBeside } from "../../state/needs-you-fold";
import { useNeedsYouProjectTitle, useNeedsYouTitle } from "./NeedsYouCard";
import { NeedsYouWalkCard, useNeedsYouWalkCard } from "./NeedsYouWalkCard";
import { ToReadList } from "./ToReadList";
import { UnreadAnswerCard, useOpenedAnswer } from "./UnreadAnswerCard";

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

/**
 * The phone's Needs you tab: everything waiting on the user, in its groups, oldest first, and under
 * it the answers to read, which are no part of the walk from card to card.
 */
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
  const answers = useAtomValue(unreadAnswersAtom);
  // The message open beside the list, in the card's place.
  const [readKey, setReadKey] = useState<string>();
  const message = useOpenedAnswer(readKey);
  const reading = readKey !== undefined;
  // Side by side, a card is always open while any waits: the first, until one is picked.
  const first =
    wide && !reading && needsYouWalkOver(walk) ? needsYouFirst(items, walk)?.key : undefined;
  const beginning = first === undefined ? walk : needsYouWalkFrom(items, first, true, walk);
  const card = useNeedsYouWalkCard(wide ? beginning : null);
  const openKey = reading ? undefined : card?.key;
  // Tab panes stay mounted when hidden, and must not open a page over the shown one.
  const tabShown = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const homeOnTop = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const cardPageOpen = useNavigationState((state) =>
    state.routes.some((route) => route.name === "NeedsYouItem"),
  );
  const listOnTop = tabShown && homeOnTop;
  const underWay = needsYouUnderWay(walk);
  const [wentOn, setGoesOn] = useState(false);
  const goesOn = goesOnFromBeside(wentOn, { wide, cardPageOpen, underWay, reading });
  if (goesOn !== wentOn) setGoesOn(goesOn);
  const layoutSettled = useLayoutSettled();
  // The walk can have gone on to another card since the phone began to fold.
  const goOnWith =
    !wide && layoutSettled && listOnTop && goesOn && underWay ? needsYouOpenKey(walk) : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a folding phone closed on a started answer or in the middle of a walk: the card beside the list goes on as a page of its own
  useEffect(() => {
    if (goOnWith !== undefined)
      navigation.dispatch(StackActions.push("NeedsYouItem", { item: goOnWith, walk: true }));
  }, [goOnWith, navigation]);
  const readPageOpen = useNavigationState((state) =>
    state.routes.some((route) => route.name === "UnreadAnswer"),
  );
  if (reading && readPageOpen) setReadKey(undefined);
  const readOn = !wide && layoutSettled && listOnTop ? readKey : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a folding phone closed on a message: it goes on as a page of its own
  useEffect(() => {
    if (readOn !== undefined)
      navigation.dispatch(StackActions.push("UnreadAnswer", { read: readOn }));
  }, [readOn, navigation]);
  const begin = useEffectEvent((key: string) => step({ type: "open", key, byItself: true }));
  const beginWith = listOnTop ? first : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- side by side the first card opens with no press, and the walk from it outlasts this page
  useEffect(() => {
    if (beginWith !== undefined) begin(beginWith);
  }, [beginWith]);
  const servers = new Set([...items, ...answers].map((item) => item.environmentId));
  const serverLabel = (item: Pick<NeedsYouItem, "environmentId">) =>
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
          {answers.length > 0 ? (
            <T>Nothing waits for your answer.</T>
          ) : (
            <T>Nothing needs you right now.</T>
          )}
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
                setReadKey(undefined);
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
      <ToReadList
        openKey={readKey}
        serverLabel={serverLabel}
        onOpen={(key) => {
          if (wide) setReadKey(key);
          else navigation.dispatch(StackActions.push("UnreadAnswer", { read: key }));
        }}
      />
    </ScreenScrollView>
  );
  const beside = (key: string | undefined, children: ReactNode) => (
    <View className="flex-1 flex-row">
      <View className="w-96 border-r border-border-subtle">{list}</View>
      <KeyboardScrollView
        key={key}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
      >
        {children}
      </KeyboardScrollView>
    </View>
  );
  if (wide && message !== undefined) {
    return beside(
      message.key,
      <UnreadAnswerCard
        item={message}
        onRead={() => {
          // It can be sent after another message was opened, which stays.
          setReadKey((open) => (open === message.key ? undefined : open));
        }}
        onOpenChat={(written) => {
          if (!written) setReadKey(undefined);
          navigation.dispatch(
            StackActions.push("Thread", scopeThreadRef(message.environmentId, message.thread.id)),
          );
        }}
      />,
    );
  }
  if (card === null) {
    return wide && answers.length > 0
      ? beside(
          undefined,
          <Text className="px-8 py-8 text-center text-base text-foreground-muted">
            <T>Pick a message to read it here.</T>
          </Text>,
        )
      : list;
  }
  return beside(
    card.key,
    <>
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
    </>,
  );
}
