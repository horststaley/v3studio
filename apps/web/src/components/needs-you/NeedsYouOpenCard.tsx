import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import { draftWords } from "@t3tools/client-runtime/state/needs-you-drafts";
import {
  NEEDS_YOU_REST_MS,
  needsYouOpenKey,
  type NeedsYouWalk,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { isEditableFocused } from "../../lib/editableFocus";
import { surfaceShortcutKey } from "../../lib/surfaceShortcutKey";
import { cn } from "../../lib/utils";
import { needsYouBegunAtom } from "../../state/needsYou";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";

/** S skips to the next card, where no field, menu or dialog takes the key. */
function useSkipKey(skip: (() => void) | null) {
  const skipFromKey = useEffectEvent((event: KeyboardEvent) => {
    if (skip === null || event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (surfaceShortcutKey(event) !== "s" || isEditableFocused(event.target)) return;
    // An open dialog or menu keeps its keys, wherever the focus is.
    if (document.querySelector(FLOATING) !== null) return;
    event.preventDefault();
    skip();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener for the Skip key while the page is open
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => skipFromKey(event);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
const FLOATING =
  '[data-open][data-slot$="popup"]:not([data-slot="toast-popup"], [data-slot="tooltip-popup"]), [data-context-menu="true"]';

const openingOf = (walk: NeedsYouWalk) => `${walk.at} ${needsYouOpenKey(walk)}`;

/** Whether the walk's open card has stood for as long as one that opened by itself takes no press. */
export function useNeedsYouStood(walk: NeedsYouWalk | null): boolean {
  const opening = walk === null ? null : openingOf(walk);
  const [stoodAs, setStoodAs] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer, started as the card opens
  useEffect(() => {
    if (opening === null) return;
    const timer = setTimeout(() => setStoodAs(opening), NEEDS_YOU_REST_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  return opening !== null && stoodAs === opening;
}

/** Whether the open card takes no press yet. */
export const needsYouRests = (walk: NeedsYouWalk | null, stood: boolean) =>
  walk !== null && walk.byItself && !stood;

/** Skip, and its key S. A card that opened by itself can't be skipped before it can be answered. */
export function NeedsYouSkip({
  resting,
  onSkip,
}: {
  readonly resting: boolean;
  readonly onSkip: () => void;
}) {
  useSkipKey(resting ? null : onSkip);
  return (
    <Button
      size="compact"
      variant="ghost"
      aria-keyshortcuts="S"
      // Not `disabled`, which would take the keyboard's focus from it at every card.
      aria-disabled={resting}
      onClick={resting ? undefined : onSkip}
    >
      <T context="button, goes to the next card">Skip</T>
      <Kbd aria-hidden>S</Kbd>
    </Button>
  );
}

/** A card that went away with its answer begun: what was written stays until the person goes on. */
export function NeedsYouGone({
  itemKey,
  canSkip,
  onNext,
}: {
  readonly itemKey: string;
  readonly canSkip: boolean;
  readonly onNext: () => void;
}) {
  const words = draftWords(useAtomValue(needsYouBegunAtom(itemKey)));
  return (
    <div className="space-y-3 text-sm" role="status">
      <p className="font-medium">
        <T>Nothing waits here any more</T>
      </p>
      <p className="text-muted-foreground">
        <T>It was answered, here or somewhere else, or it no longer waits.</T>
      </p>
      {words === "" ? null : (
        <div>
          <p className="text-xs text-muted-foreground">
            <T>What you had written:</T>
          </p>
          <p className="break-words whitespace-pre-wrap" dir="auto">
            {words}
          </p>
        </div>
      )}
      <Button size="sm" onClick={onNext}>
        {canSkip ? <T>Next card</T> : <T>Done</T>}
      </Button>
    </div>
  );
}

/**
 * The open card of a walk from one waiting card to the next. One that opened by itself takes no
 * press for a moment, then says that it does; one that went away with its answer started says so.
 */
export function NeedsYouOpenCard({
  walk,
  item,
  stood,
  canSkip,
  onNext,
  children,
}: {
  readonly walk: NeedsYouWalk;
  /** Undefined once it no longer waits. */
  readonly item: NeedsYouItem | undefined;
  readonly stood: boolean;
  readonly canSkip: boolean;
  readonly onNext: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const card = useRef<HTMLDivElement>(null);
  const key = needsYouOpenKey(walk) ?? "";
  const resting = needsYouRests(walk, stood);
  const movedOn = walk.at > 0 && walk.byItself && stood;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the button that was pressed is gone with its card, which leaves the keyboard nowhere: DOM focus goes to the new card once it takes a press
  useEffect(() => {
    const focused = document.activeElement;
    if (movedOn && (focused === null || focused === document.body)) {
      card.current?.focus({ preventScroll: true });
    }
  }, [movedOn]);
  const passed =
    walk.passed === null || !stood
      ? null
      : gt`The card before this one was answered somewhere else, or it no longer waits.`;
  const title =
    item === undefined
      ? null
      : item.kind === "question"
        ? item.title
        : item.request === "approval"
          ? gt`Waiting for your approval`
          : gt`Waiting for your answer`;
  return (
    <>
      <p role="status" className="sr-only">
        {walk.byItself && stood && title !== null
          ? [passed, title, gt`The buttons work now.`].filter(Boolean).join(" ")
          : null}
      </p>
      {passed === null ? null : (
        <p aria-hidden className="mb-3 text-xs text-muted-foreground">
          {passed}
        </p>
      )}
      <div
        ref={card}
        tabIndex={-1}
        inert={resting}
        className={cn("outline-none", resting && "opacity-60")}
      >
        {item !== undefined ? (
          children
        ) : stood ? (
          // An answer from here can come back a moment after the list let go of its card.
          <NeedsYouGone itemKey={key} canSkip={canSkip} onNext={onNext} />
        ) : null}
      </div>
    </>
  );
}
