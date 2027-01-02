import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { needsYouThreadKey } from "./needsYou.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import { onThreadRequestsResolved } from "./threadRequests.ts";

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
 * Each waiting item's draft by the item's key, until its answer is taken here or anywhere else.
 * Kept outside the card, which a folding phone takes from beside the list to its own page.
 */
export function createNeedsYouDrafts(input: {
  readonly itemsAtom: Atom.Atom<ReadonlyArray<{ readonly key: string }>>;
  /**
   * Whether an item missing from the list no longer waits. A new connection starts from the threads
   * saved on the phone, and a server lists only its newest waiting runs.
   */
  readonly listIsWhole: (itemKey: string) => Atom.Atom<boolean>;
}) {
  const draftsAtom = Atom.make<NeedsYouDrafts>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("needs-you:drafts"),
  );
  const answeredAtom = Atom.make((get) => {
    const drafts = get(draftsAtom);
    if (drafts.size === 0) return [];
    const waiting = new Set(get(input.itemsAtom).map((item) => item.key));
    return [...drafts.keys()].filter((key) => !waiting.has(key) && get(input.listIsWhole(key)));
  });
  const dropAnsweredAtom = Atom.make((get) => {
    get.subscribe(answeredAtom, (answered) => {
      if (answered.length === 0) return;
      const drafts = get.once(draftsAtom);
      get.set(
        draftsAtom,
        answered.reduce((left, key) => withDraft(left, key, null), drafts),
      );
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("needs-you:drop-answered-drafts"));
  return Atom.family((itemKey: string) =>
    Atom.writable(
      (get): NeedsYouDraft | null => {
        get(dropAnsweredAtom);
        return get(draftsAtom).get(itemKey) ?? null;
      },
      (ctx, draft: NeedsYouDraft | null) =>
        ctx.set(draftsAtom, withDraft(ctx.get(draftsAtom), itemKey, draft)),
    ),
  );
}

/** Whether a thread's draft is for a request that is no longer pending. */
export const draftIsResolved = (
  draft: NeedsYouDraft | null,
  pendingRequestIds: ReadonlyArray<string>,
): boolean => draft?.kind === "answers" && !pendingRequestIds.includes(draft.requestId);

/**
 * Drops a thread's draft once its request is answered anywhere. A thread can ask something new and
 * never leave the list, so its item can't say that it was answered.
 */
export const dropResolvedDrafts = (
  registry: AtomRegistry.AtomRegistry,
  draftAtom: ReturnType<typeof createNeedsYouDrafts>,
) =>
  onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
    const draft = draftAtom(needsYouThreadKey(environmentId, threadId));
    if (draftIsResolved(registry.get(draft), pendingRequestIds)) registry.set(draft, null);
  });

/** The draft left once a request's answer is taken: the thread's next question can have one by then. */
export const draftAfterAnswer = (draft: NeedsYouDraft | null, answeredRequestId: string) =>
  draft?.kind === "answers" && draft.requestId === answeredRequestId ? null : draft;

/** Whether the item's card shows a started answer: a thread's shows an approval before a question. */
export const answerStarted = (
  item: { readonly kind: "question" } | { readonly kind: "thread"; readonly request: string },
  draft: NeedsYouDraft | null,
): boolean => draft !== null && (item.kind === "question" || item.request === "input");

/** What has been typed in a started answer, to keep in sight when its card is gone. */
export const draftWords = (draft: NeedsYouDraft | null): string =>
  draft === null
    ? ""
    : draft.kind === "reason"
      ? draft.text.trim()
      : Object.values(draft.answers)
          .map((answer) => answer.customAnswer?.trim() ?? "")
          .filter(Boolean)
          .join("\n\n");
