import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import { StackActions, useNavigation, useNavigationState } from "@react-navigation/native";
import { T, part, plural, useGT } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useLayoutSettled } from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useEnvironments } from "../../state/environments";
import { needsYou, needsYouDraftAtom } from "../../state/needs-you";
import { answerStarted, startedCardBeside } from "../../state/needs-you-drafts";
import { NeedsYouCard, useNeedsYouProjectTitle } from "./NeedsYouCard";

// From this width the open card sits beside the list, as on the web.
const SIDE_BY_SIDE_WIDTH = 720;

const KIND_CLASS = {
  question: "bg-primary/15 text-primary",
  approval: "bg-warning/20 text-warning-foreground",
  input: "bg-subtle-strong text-foreground-secondary",
} as const;

function KindLabel({ item }: { readonly item: NeedsYouItem }) {
  const kind = item.kind === "question" ? "question" : item.request;
  const [surface, text] = KIND_CLASS[kind].split(" ");
  return (
    <View className={cn("rounded px-1.5", surface)}>
      <Text className={cn("font-t3-medium text-2xs", text)}>
        {kind === "question" ? (
          <T context="a workflow's question, in the Needs you list">Workflow</T>
        ) : kind === "approval" ? (
          <T context="a thread waiting for approval, in the Needs you list">Approval</T>
        ) : (
          <T context="a thread waiting for the user's answer, in the Needs you list">Input</T>
        )}
      </Text>
    </View>
  );
}

function ItemRow(props: {
  readonly item: NeedsYouItem;
  readonly selected: boolean;
  readonly serverLabel: string | null;
  readonly onOpen: () => void;
}) {
  const { item } = props;
  const gt = useGT();
  const project = useNeedsYouProjectTitle(item);
  const where = item.kind === "question" ? (item.run?.title ?? null) : item.thread.title;
  const title =
    item.kind === "question"
      ? item.title
      : item.request === "approval"
        ? gt`Waiting for your approval`
        : gt`Waiting for your answer`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      accessibilityLabel={[
        project,
        item.kind === "question" ? item.subject?.label : null,
        title,
        where,
        props.serverLabel,
      ]
        .filter(Boolean)
        .join(", ")}
      className={cn(
        "gap-1 border-b border-l-2 border-b-border-subtle border-l-transparent px-5 py-3 active:bg-subtle",
        props.selected && "border-l-primary bg-subtle",
      )}
      onPress={props.onOpen}
    >
      <View className="flex-row items-center gap-1.5">
        <KindLabel item={item} />
        {project === null ? null : (
          <Text className="font-t3-medium text-xs text-foreground-secondary" numberOfLines={1}>
            {project}
          </Text>
        )}
        {item.kind === "question" && item.subject !== null ? (
          <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
            {item.subject.label}
          </Text>
        ) : null}
        <Text className="ms-auto text-xs text-foreground-muted">
          <RelativeTime timestamp={item.since} />
        </Text>
      </View>
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
        {title}
      </Text>
      {where === null && props.serverLabel === null ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {[where, props.serverLabel].filter(Boolean).join(" · ")}
        </Text>
      )}
    </Pressable>
  );
}

/** The phone's Needs you tab: everything waiting on the user, oldest first. */
export function NeedsYouScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const items = useAtomValue(needsYou.itemsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const { environments } = useEnvironments();
  const [picked, setPicked] = useState<string | null>(null);
  const wide = width >= SIDE_BY_SIDE_WIDTH;
  const open = wide ? (items.find((item) => item.key === picked) ?? items[0]) : undefined;
  const openDraft = useAtomValue(needsYouDraftAtom(open?.key ?? ""));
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
    open: open !== undefined && answerStarted(open, openDraft) ? open.key : undefined,
  });
  if (beside !== previousBeside) setBeside(beside);
  const besideDraft = useAtomValue(needsYouDraftAtom(beside ?? ""));
  const besideStarted = items.some(
    (item) => item.key === beside && answerStarted(item, besideDraft),
  );
  const layoutSettled = useLayoutSettled();
  const goOnWith = !wide && layoutSettled && listOnTop && besideStarted ? beside : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a folding phone closed on a started answer: the card beside the list goes on as a page of its own
  useEffect(() => {
    if (goOnWith !== null)
      navigation.dispatch(StackActions.push("NeedsYouItem", { item: goOnWith }));
  }, [goOnWith, navigation]);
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
      {items.map((item) => (
        <ItemRow
          key={item.key}
          item={item}
          selected={item.key === open?.key}
          serverLabel={serverLabel(item)}
          onOpen={() =>
            wide
              ? setPicked(item.key)
              : navigation.dispatch(StackActions.push("NeedsYouItem", { item: item.key }))
          }
        />
      ))}
      {more}
    </ScreenScrollView>
  );
  if (open === undefined) return list;
  return (
    <View className="flex-1 flex-row">
      <View className="w-96 border-r border-border-subtle">{list}</View>
      <KeyboardScrollView
        key={open.key}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
      >
        <NeedsYouCard item={open} />
      </KeyboardScrollView>
    </View>
  );
}
