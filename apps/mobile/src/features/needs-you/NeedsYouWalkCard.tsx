import { useAtom, useAtomValue } from "@effect/atom-react";
import { draftWords } from "@t3tools/client-runtime/state/needs-you-drafts";
import {
  NEEDS_YOU_REST_MS,
  needsYouCanSkip,
  needsYouOpenKey,
  needsYouPlace,
  type NeedsYouWalk,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { AccessibilityInfo, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { cn } from "../../lib/cn";
import { needsYou, needsYouDraftAtom, needsYouWalkAtom } from "../../state/needs-you";
import { NeedsYouCard, useNeedsYouTitle } from "./NeedsYouCard";

/** Whether `opening` has stood for as long as a card that opened by itself takes no press. */
function useStood(opening: string | null) {
  const [stood, setStood] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer, started as the card opens
  useEffect(() => {
    if (opening === null) return;
    const timer = setTimeout(() => setStood(opening), NEEDS_YOU_REST_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  return opening !== null && stood === opening;
}

/** Where the open card of a walk stands, and whether its buttons take a press yet. */
export function useNeedsYouWalkCard(walk: NeedsYouWalk | null) {
  const gt = useGT();
  const items = useAtomValue(needsYou.itemsAtom);
  const key = needsYouOpenKey(walk);
  const stood = useStood(walk === null || key === undefined ? null : `${walk.at} ${key}`);
  if (walk === null || key === undefined) return null;
  const { place, total } = needsYouPlace(walk, items);
  return {
    key,
    walk,
    item: items.find((item) => item.key === key),
    place: gt({
      context: "the open card's place among those that wait, as in 3 of 7",
    })`${{ place }} of ${{ total }}`,
    canSkip: needsYouCanSkip(walk, items),
    stood,
    resting: walk.byItself && !stood,
  };
}

/** The open card of a walk from one waiting card to the next. */
export function NeedsYouWalkCard(props: {
  readonly open: NonNullable<ReturnType<typeof useNeedsYouWalkCard>>;
  /** Not under another page or tab, where a second card of the same walk can be. */
  readonly shown: boolean;
}) {
  const { item, key, walk, canSkip, resting, stood } = props.open;
  const gt = useGT();
  const [, step] = useAtom(needsYouWalkAtom);
  const draft = useAtomValue(needsYouDraftAtom(key));
  const [written, setWritten] = useState({ key, words: "" });
  const words = draft === null && written.key === key ? written.words : draftWords(draft);
  if (written.key !== key || written.words !== words) setWritten({ key, words });
  const title = useNeedsYouTitle(item);
  const passed =
    walk.passed === null || !stood
      ? null
      : gt`The card before this one was answered somewhere else, or it no longer waits.`;
  const ready = props.shown && walk.byItself && stood && item !== undefined;
  const sayReady = useEffectEvent(() =>
    // Queued, so it doesn't cut off what is being read.
    AccessibilityInfo.announceForAccessibilityWithOptions(
      [passed, title, gt`The buttons work now.`].filter(Boolean).join(" "),
      { queue: true },
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells a screen reader, which no page change does, that another card is open and its buttons work
  useEffect(() => {
    if (ready) sayReady();
  }, [ready]);
  if (item === undefined) {
    // An answer from here can come back a moment after the list let go of its card.
    if (!stood) return null;
    return (
      <View className="gap-4">
        <EmptyState
          variant="plain"
          title={gt`Nothing waits here any more`}
          detail={gt`It was answered, here or somewhere else, or it no longer waits.`}
          actionLabel={canSkip ? gt`Next card` : gt`Done`}
          onAction={() => step({ type: "next" })}
        />
        {words === "" ? null : (
          <View className="gap-1 px-8">
            <Text className="text-xs text-foreground-muted">
              <T>What you had written:</T>
            </Text>
            <Text selectable className="text-sm text-foreground">
              {words}
            </Text>
          </View>
        )}
      </View>
    );
  }
  return (
    <>
      {passed === null ? null : (
        <Text className="px-5 pt-3 text-xs text-foreground-muted">{passed}</Text>
      )}
      <View
        // Out of a screen reader's reach too while it takes no press, so that no press goes unheard.
        pointerEvents={resting ? "none" : "auto"}
        accessibilityElementsHidden={resting}
        importantForAccessibility={resting ? "no-hide-descendants" : "auto"}
        className={cn(resting && "opacity-60")}
      >
        <NeedsYouCard item={item} onAnswered={() => step({ type: "answered", item })} />
      </View>
    </>
  );
}
