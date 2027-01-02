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
    }
  // A login's card was begun. What was typed there stays in the card, which holds a password.
  | { readonly kind: "login" };

interface Kept {
  readonly draft: NeedsYouDraft;
  /** The `since` of the item it was written on, null for one that the list left out. */
  readonly since: string | null;
  /** Its card stopped waiting with no answer from here: kept only to show what was written. */
  readonly left: boolean;
}
type NeedsYouDrafts = ReadonlyMap<string, Kept>;

/**
 * Each waiting item's draft by the item's key, until its answer is taken here or anywhere else.
 * Kept outside the card, which a folding phone takes from beside the list to its own page.
 */
export function createNeedsYouDrafts(input: {
  readonly itemsAtom: Atom.Atom<ReadonlyArray<{ readonly key: string; readonly since: string }>>;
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
  /** Ends the drafts of these items, which were answered or withdrawn somewhere else. */
  const leaveAtom = Atom.writable(
    () => null,
    (ctx, itemKeys: ReadonlyArray<string>) => {
      const next = new Map(ctx.get(draftsAtom));
      for (const key of itemKeys) {
        const kept = next.get(key);
        if (kept !== undefined) next.set(key, { ...kept, left: true });
      }
      ctx.set(draftsAtom, next);
    },
  );
  const answeredAtom = Atom.make((get) => {
    const drafts = [...get(draftsAtom)].filter(([, { left }]) => !left);
    if (drafts.length === 0) return [];
    const waiting = new Set(get(input.itemsAtom).map((item) => item.key));
    return drafts
      .map(([key]) => key)
      .filter((key) => !waiting.has(key) && get(input.listIsWhole(key)));
  });
  /** Kept to read, while its thread asks for something else by now. */
  const outdatedAtom = Atom.make((get) => {
    const drafts = get(draftsAtom);
    if (drafts.size === 0) return [];
    return get(input.itemsAtom).flatMap(({ key, since }) => {
      const kept = drafts.get(key);
      return kept?.left === true && kept.since !== null && kept.since !== since ? [key] : [];
    });
  });
  const dropAnsweredAtom = Atom.make((get) => {
    get.subscribe(outdatedAtom, (outdated) => {
      if (outdated.length === 0) return;
      const drafts = [...get.once(draftsAtom)];
      get.set(draftsAtom, new Map(drafts.filter(([key]) => !outdated.includes(key))));
    });
    get.subscribe(answeredAtom, (answered) => {
      if (answered.length > 0) get.set(leaveAtom, answered);
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("needs-you:drop-answered-drafts"));
  const draftAtom = Atom.family((itemKey: string) =>
    Atom.writable(
      (get): NeedsYouDraft | null => {
        get(dropAnsweredAtom);
        const kept = get(draftsAtom).get(itemKey);
        return kept === undefined || kept.left ? null : kept.draft;
      },
      (ctx, draft: NeedsYouDraft | null) => {
        const next = new Map(ctx.get(draftsAtom));
        const item = ctx.get(input.itemsAtom).find(({ key }) => key === itemKey);
        if (draft === null) next.delete(itemKey);
        else next.set(itemKey, { draft, since: item?.since ?? null, left: false });
        ctx.set(draftsAtom, next);
      },
    ),
  );
  /** The answer begun on an item, also once the item no longer waits: null once one was sent. */
  const begunAtom = Atom.family((itemKey: string) =>
    Atom.make((get): NeedsYouDraft | null => {
      get(dropAnsweredAtom);
      return get(draftsAtom).get(itemKey)?.draft ?? null;
    }),
  );
  return { draftAtom, begunAtom, leaveAtom };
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
  drafts: Pick<ReturnType<typeof createNeedsYouDrafts>, "draftAtom" | "leaveAtom">,
) =>
  onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
    const key = needsYouThreadKey(environmentId, threadId);
    if (draftIsResolved(registry.get(drafts.draftAtom(key)), pendingRequestIds)) {
      registry.set(drafts.leaveAtom, [key]);
    }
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
  draft === null || draft.kind === "login"
    ? ""
    : draft.kind === "reason"
      ? draft.text.trim()
      : Object.values(draft.answers)
          .map((answer) => answer.customAnswer?.trim() ?? "")
          .filter(Boolean)
          .join("\n\n");
