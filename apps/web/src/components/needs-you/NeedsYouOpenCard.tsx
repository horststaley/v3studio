import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import { draftWords } from "@t3tools/client-runtime/state/needs-you-drafts";
import {
  NEEDS_YOU_REST_MS,
  needsYouOpenKey,
  type NeedsYouWalk,
} from "@t3tools/client-runtime/state/needs-you-walk";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { needsYouDraftAtom } from "../../state/needsYou";
import { Button } from "../ui/button";

/**
 * The open card of a walk from one waiting card to the next. One that opened by itself takes no
 * press for a moment, then says that it does; one that went away with its answer started says so.
 */
export function NeedsYouOpenCard({
  walk,
  item,
  canSkip,
  onNext,
  children,
}: {
  readonly walk: NeedsYouWalk;
  /** Undefined once it no longer waits. */
  readonly item: NeedsYouItem | undefined;
  readonly canSkip: boolean;
  readonly onNext: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const card = useRef<HTMLDivElement>(null);
  const key = needsYouOpenKey(walk) ?? "";
  const opening = `${walk.at} ${key}`;
  const [stoodAs, setStoodAs] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer, started as the card opens
  useEffect(() => {
    const timer = setTimeout(() => setStoodAs(opening), NEEDS_YOU_REST_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  const stood = stoodAs === opening;
  const resting = walk.byItself && !stood;
  const movedOn = walk.at > 0 && walk.byItself && stood;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the button that was pressed is gone with its card, which leaves the keyboard nowhere: DOM focus goes to the new card once it takes a press
  useEffect(() => {
    const focused = document.activeElement;
    if (movedOn && (focused === null || focused === document.body)) {
      card.current?.focus({ preventScroll: true });
    }
  }, [movedOn]);
  const draft = useAtomValue(needsYouDraftAtom(key));
  const [written, setWritten] = useState({ key, words: "" });
  const words = draft === null && written.key === key ? written.words : draftWords(draft);
  if (written.key !== key || written.words !== words) setWritten({ key, words });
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
        ) : null}
      </div>
    </>
  );
}
