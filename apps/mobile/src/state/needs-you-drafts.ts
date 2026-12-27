import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { Atom } from "effect/reactivity";

/** What has been picked and typed on a waiting item's card, before its answer is sent. */
export type NeedsYouDraft =
  // A workflow question's reason, opened by the choice `for` that needs one.
  | { readonly kind: "reason"; readonly for: string; readonly text: string }
  | {
      readonly kind: "answers";
      readonly requestId: string;
      readonly answers: Readonly<Record<string, PendingUserInputDraftAnswer>>;
    };

/**
 * The draft for one item, by its key, until its answer is sent. Kept outside the card: closing a
 * folding phone takes the card from beside the list to a page of its own. Never saved.
 */
export const needsYouDraftAtom = Atom.family((itemKey: string) =>
  Atom.make<NeedsYouDraft | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`needs-you:draft:${itemKey}`),
  ),
);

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
