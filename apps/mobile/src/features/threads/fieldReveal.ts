/** Room kept between a field that is typed in and the bar above it or the composer below. */
const FIELD_GAP = 12;

/** A vertical span in window coordinates. */
interface Span {
  readonly top: number;
  readonly bottom: number;
}

/**
 * How far to scroll the feed so that `field`, with its label, shows in `room`: as little as it
 * takes, or 0. The input is at the field's bottom, so that end shows when both don't fit.
 */
export function fieldRevealDelta(field: Span, room: Span) {
  const above = field.top - (room.top + FIELD_GAP);
  const below = field.bottom - (room.bottom - FIELD_GAP);
  if (below > 0) return below;
  return above < 0 ? Math.max(above, below) : 0;
}

interface RevealList {
  scrollToOffset(params: { offset: number; animated: boolean }): Promise<void>;
  anchorVisibleContent(): unknown;
}

/** Scrolls the feed to a field, then holds it there while `isFocused` still says so. */
export function createFieldRevealScroll() {
  let latest = 0;
  return (
    list: RevealList,
    target: { offset: number; animated: boolean },
    isFocused: () => boolean,
  ) => {
    const reveal = ++latest;
    return list.scrollToOffset(target).then(() => {
      // A newer reveal ends this one half-way. Holding the feed there would pull the newer one back.
      if (reveal !== latest || !isFocused()) return;
      // Following the end again would take the field away with the next reply that comes in.
      list.anchorVisibleContent();
    });
  };
}
