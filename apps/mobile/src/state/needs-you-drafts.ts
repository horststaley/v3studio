import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import * as Option from "effect/Option";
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

type NeedsYouDrafts = ReadonlyMap<string, NeedsYouDraft>;

function withDraft(drafts: NeedsYouDrafts, itemKey: string, draft: NeedsYouDraft | null) {
  const next = new Map(drafts);
  if (draft === null) next.delete(itemKey);
  else next.set(itemKey, draft);
  return next;
}

/**
 * Each waiting item's draft, by the item's key. Kept outside the card: closing a folding phone
 * takes the card from beside the list to a page of its own. A draft goes away when its item leaves
 * the list, answered here or anywhere else, and none is saved.
 */
export function createNeedsYouDrafts(
  itemsAtom: Atom.Atom<ReadonlyArray<{ readonly key: string }>>,
) {
  const draftsAtom = Atom.writable<NeedsYouDrafts, NeedsYouDrafts>(
    (get) => {
      let waiting = get.once(itemsAtom);
      get.subscribe(itemsAtom, (items) => {
        // Only what was listed can leave: a question opened from a push may never be in the list.
        const gone = waiting.filter((was) => !items.some((item) => item.key === was.key));
        waiting = items;
        const drafts = Option.getOrElse(get.self<NeedsYouDrafts>(), () => new Map());
        if (gone.some((item) => drafts.has(item.key))) {
          get.setSelf(gone.reduce((left, item) => withDraft(left, item.key, null), drafts));
        }
      });
      return new Map();
    },
    (ctx, drafts) => ctx.setSelf(drafts),
  ).pipe(Atom.keepAlive, Atom.withLabel("needs-you:drafts"));
  return Atom.family((itemKey: string) =>
    Atom.writable(
      (get): NeedsYouDraft | null => get(draftsAtom).get(itemKey) ?? null,
      (ctx, draft: NeedsYouDraft | null) =>
        ctx.set(draftsAtom, withDraft(ctx.get(draftsAtom), itemKey, draft)),
    ),
  );
}

/** Whether a thread's draft was for a request it no longer asks, now that it asks another. */
export function draftIsForAnother(
  draft: NeedsYouDraft | null,
  requestIds: ReadonlyArray<string>,
): boolean {
  return (
    draft?.kind === "answers" && requestIds.length > 0 && !requestIds.includes(draft.requestId)
  );
}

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
