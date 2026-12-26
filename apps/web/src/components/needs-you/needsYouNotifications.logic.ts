/** How many announced questions a computer remembers; the oldest are forgotten first. */
const ANNOUNCED_LIMIT = 1000;

/**
 * Splits the open question keys into those this computer has not announced yet, and the list to
 * remember afterwards: the old one with the new keys at its end, cut to the newest `limit`.
 */
export function takeUnannounced(
  announced: ReadonlyArray<string>,
  open: ReadonlyArray<string>,
  limit = ANNOUNCED_LIMIT,
): { readonly fresh: ReadonlyArray<string>; readonly remembered: ReadonlyArray<string> } {
  const known = new Set(announced);
  const fresh = [...new Set(open)].filter((key) => !known.has(key));
  if (fresh.length === 0) return { fresh, remembered: announced };
  return { fresh, remembered: [...announced, ...fresh].slice(-limit) };
}
