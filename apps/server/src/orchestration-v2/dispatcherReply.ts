/**
 * What a project's dispatcher begins a message with when the owner has nothing to do; alone, it is
 * the whole reply of a turn with no news. The dispatcher is told these words by `NOTHING_TO_DO` in
 * `loop/workflows/lib/wakes.ts`, which can load nothing from here.
 */
export const NOTHING_TO_DO = "Nothing for you to do.";

/**
 * Whether a dispatcher's reply is no report (`quiet`), and whether it asks nothing of the owner.
 * Only those exact words say so: any other reply counts as one that asks something, a blank one
 * too, as a turn can end without words because it went wrong. What is `attached` is something to see.
 */
export const readDispatcherReply = (reply: string, attached: boolean) => {
  // Bold or a quote mark around the words doesn't change them.
  const said = reply.replace(/^[\s*_>]+/, "");
  const asksNothing = said.startsWith(NOTHING_TO_DO);
  return {
    asksNothing,
    quiet:
      asksNothing && !attached && said.slice(NOTHING_TO_DO.length).replace(/[\s*_]+$/, "") === "",
  };
};
