/**
 * The started card beside the list, by its item's key: the one to go on with on a page of its own
 * once the list takes the whole width. Kept while another page covers the list, which Back uncovers.
 */
export function startedCardBeside(
  previous: string | null,
  now: {
    readonly wide: boolean;
    readonly listOnTop: boolean;
    /** A card is on a page of its own already. */
    readonly cardPageOpen: boolean;
    /** The card beside the list, if its answer is started. */
    readonly open: string | undefined;
  },
): string | null {
  if (now.cardPageOpen) return null;
  return now.wide && now.listOnTop ? (now.open ?? null) : previous;
}
