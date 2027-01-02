/**
 * Whether the card beside the list goes on as a page of its own once the list takes the whole width.
 * Kept while the phone is folded under another page, which Back uncovers.
 */
export function goesOnFromBeside(
  before: boolean,
  now: {
    readonly wide: boolean;
    /** A card is on a page of its own already. */
    readonly cardPageOpen: boolean;
    /** The card beside the list is begun, or not the first of its walk. */
    readonly underWay: boolean;
    /** A message of To read is there in the card's place, and goes on itself. */
    readonly reading: boolean;
  },
): boolean {
  if (now.cardPageOpen) return false;
  return now.wide ? now.underWay && !now.reading : before;
}
