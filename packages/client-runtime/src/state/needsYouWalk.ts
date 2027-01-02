import * as Atom from "effect/reactivity/Atom";

import { needsYouInOrder, type NeedsYouItem } from "./needsYou.ts";
import { answerStarted, type NeedsYouDraft } from "./needsYouDrafts.ts";

/** How long a card that opened by itself takes no press, so a double tap can't answer it too. */
export const NEEDS_YOU_REST_MS = 500;

/** Going from one waiting card to the next, through the list as it stood when the first was opened. */
export interface NeedsYouWalk {
  /**
   * The cards by their items' keys, in the order they come: from the first opened down, then those
   * above it. One that was answered or went away isn't `live`: its thread asks again on a new card.
   */
  readonly cards: ReadonlyArray<{ readonly key: string; readonly live: boolean }>;
  /** How many of `cards` waited at the start; the rest joined later. */
  readonly waited: number;
  /** Where in the list the first opened card stood, from 0. */
  readonly first: number;
  /** The open card in `cards`; past its end once there is no next one. */
  readonly at: number;
  /** Counts the cards opened, over all walks: a thread that asks again is another opening of its card. */
  readonly opening: number;
  /** It opened without the person picking it. */
  readonly byItself: boolean;
  /** Its answer has been started, so nothing but the person moves on from it. */
  readonly started: boolean;
  /** The card before it, when that went away without an answer from here. */
  readonly passed: string | null;
  /** When each card answered here began to wait: the list can hold it a moment longer. */
  readonly answered: Readonly<Record<string, string>>;
}

type Waiting = Pick<NeedsYouItem, "key" | "since">;

const isAnswered = (walk: NeedsYouWalk | null, item: Waiting) =>
  walk !== null && walk.answered[item.key] === item.since;

export const needsYouOpenKey = (walk: NeedsYouWalk | null): string | undefined =>
  walk?.cards[walk.at]?.key;

/** Whether no walk is under way: none was begun, or it went past its last card. */
export const needsYouWalkOver = (walk: NeedsYouWalk | null): boolean =>
  needsYouOpenKey(walk) === undefined;

/** Whether the open card goes on alone where the list and a card don't fit side by side. */
export const needsYouUnderWay = (walk: NeedsYouWalk | null): boolean =>
  walk !== null && !needsYouWalkOver(walk) && (walk.at > 0 || walk.started);

/** The first card that waits, leaving out any just answered here. */
export const needsYouFirst = (items: ReadonlyArray<NeedsYouItem>, walk: NeedsYouWalk | null) =>
  needsYouInOrder(items).find((item) => !isAnswered(walk, item));

/** A walk from the card `key`, or the walk as it is when that card doesn't wait. */
export function needsYouWalkFrom(
  items: ReadonlyArray<NeedsYouItem>,
  key: string,
  byItself: boolean,
  before: NeedsYouWalk | null,
): NeedsYouWalk | null {
  const waiting = needsYouInOrder(items).filter(
    (item) => item.key === key || !isAnswered(before, item),
  );
  const first = waiting.findIndex((item) => item.key === key);
  if (first === -1) return before;
  const cards = waiting.map((item) => ({ key: item.key, live: true }));
  return {
    cards: [...cards.slice(first), ...cards.slice(0, first)],
    waited: cards.length,
    first,
    at: 0,
    opening: (before?.opening ?? 0) + 1,
    byItself,
    started: false,
    passed: null,
    answered: Object.fromEntries(
      items
        .filter((item) => item.key !== key && isAnswered(before, item))
        .map((item) => [item.key, item.since]),
    ),
  };
}

/**
 * The walk with the cards at its end that wait and aren't in it yet: new ones, and a thread that asks
 * again. Not by `since`, which moves on while an approval waits.
 */
function joined(walk: NeedsYouWalk, items: ReadonlyArray<NeedsYouItem>): NeedsYouWalk {
  const live = new Set(walk.cards.filter((card) => card.live).map((card) => card.key));
  const joining = needsYouInOrder(items).filter(
    (item) => !live.has(item.key) && !isAnswered(walk, item),
  );
  if (joining.length === 0) return walk;
  return { ...walk, cards: [...walk.cards, ...joining.map(({ key }) => ({ key, live: true }))] };
}

/** The walk once those of its cards no longer wait for what they came for. */
const ended = (walk: NeedsYouWalk, ends: (key: string, index: number) => boolean) => ({
  ...walk,
  cards: walk.cards.map((card, index) =>
    card.live && ends(card.key, index) ? { ...card, live: false } : card,
  ),
});

/** The next card that still waits, new ones last; past the end when there is none. */
function nextCard(
  before: NeedsYouWalk,
  items: ReadonlyArray<NeedsYouItem>,
  isGone: (key: string) => boolean,
  passed: string | null = null,
): NeedsYouWalk {
  const walk = joined(
    ended(before, (key, index) => index === before.at && isGone(key)),
    items,
  );
  const waiting = new Set(items.filter((item) => !isAnswered(walk, item)).map((item) => item.key));
  const next = walk.cards.findIndex(
    (card, index) => index > walk.at && card.live && waiting.has(card.key),
  );
  return {
    ...walk,
    at: next === -1 ? walk.cards.length : next,
    opening: walk.opening + 1,
    byItself: true,
    started: false,
    passed,
  };
}

/** The walk once the answer to `item`, given here, was saved. */
function afterAnswer(
  walk: NeedsYouWalk,
  items: ReadonlyArray<NeedsYouItem>,
  isGone: (key: string) => boolean,
  item: Waiting,
): NeedsYouWalk {
  const now = items.find((each) => each.key === item.key);
  // Its thread can have asked again before the answer came back.
  const asksAgain = now !== undefined && now.since !== item.since;
  const noted = {
    ...ended(walk, (key, index) => key === item.key && (index <= walk.at || !asksAgain)),
    answered: { ...walk.answered, [item.key]: item.since },
  };
  if (needsYouOpenKey(walk) === item.key) return nextCard(noted, items, isGone);
  // The list let go of it before its answer came back, so the walk had already gone on.
  return noted.passed === item.key ? { ...noted, passed: null } : noted;
}

export interface NeedsYouPlace {
  /** The open card's place among those that waited at the start; a later one's comes after them. */
  readonly place: number;
  /** Those that waited at the start and those that joined. It doesn't fall as cards are answered. */
  readonly total: number;
}

export const needsYouPlace = (walk: NeedsYouWalk): NeedsYouPlace => ({
  place: walk.at < walk.waited ? ((walk.first + walk.at) % walk.waited) + 1 : walk.at + 1,
  total: walk.cards.length,
});

/** Whether another card waits that Skip could go to, in this walk or the next. */
export const needsYouCanSkip = (walk: NeedsYouWalk, items: ReadonlyArray<NeedsYouItem>) =>
  items.some((item) => item.key !== needsYouOpenKey(walk) && !isAnswered(walk, item));

export type NeedsYouStep =
  | { readonly type: "open"; readonly key: string; readonly byItself?: boolean }
  | { readonly type: "next" }
  | { readonly type: "answered"; readonly item: Waiting };

/**
 * The app's one walk. It outlasts the card's page, so a phone can fold in the middle. A card that
 * stops waiting elsewhere is passed over, also while no page shows it, unless its answer is started.
 */
export function createNeedsYouWalk(input: {
  readonly itemsAtom: Atom.Atom<ReadonlyArray<NeedsYouItem>>;
  /** Whether an item missing from the list no longer waits. */
  readonly listIsWhole: (itemKey: string) => Atom.Atom<boolean>;
  readonly draftAtom: (itemKey: string) => Atom.Atom<NeedsYouDraft | null>;
}) {
  const stateAtom = Atom.make<NeedsYouWalk | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("needs-you:walk-state"),
  );
  const isStarted = (
    items: ReadonlyArray<NeedsYouItem>,
    key: string | undefined,
    read: (draft: Atom.Atom<NeedsYouDraft | null>) => NeedsYouDraft | null,
  ) => {
    const item = items.find((each) => each.key === key);
    return item !== undefined && answerStarted(item, read(input.draftAtom(item.key)));
  };
  const goneFrom =
    (items: ReadonlyArray<NeedsYouItem>, read: (isWhole: Atom.Atom<boolean>) => boolean) =>
    (key: string) =>
      !items.some((item) => item.key === key) && read(input.listIsWhole(key));
  const openKeyAtom = Atom.make((get) => needsYouOpenKey(get(stateAtom)));
  const openCardAtom = Atom.make((get) => {
    const key = get(openKeyAtom);
    if (key === undefined) return "none";
    const items = get(input.itemsAtom);
    if (!items.some((item) => item.key === key)) {
      return get(input.listIsWhole(key)) ? "gone" : "unknown";
    }
    return isStarted(items, key, get) ? "started" : "waiting";
  });
  const endedAtom = Atom.make((get) => {
    const walk = get(stateAtom);
    const isGone = goneFrom(get(input.itemsAtom), get);
    // The open card is the person's to leave.
    return (walk?.cards ?? [])
      .filter((card, index) => card.live && index !== walk?.at && isGone(card.key))
      .map((card) => card.key);
  });
  const followAtom = Atom.make((get) => {
    // At once, so the total counts a card that goes away again, and the cards stand as they came.
    get.subscribe(input.itemsAtom, (items) => {
      const walk = get.once(stateAtom);
      if (walk !== null && !needsYouWalkOver(walk)) get.set(stateAtom, joined(walk, items));
    });
    get.subscribe(endedAtom, (keys) => {
      const walk = get.once(stateAtom);
      if (walk === null || keys.length === 0) return;
      get.set(
        stateAtom,
        ended(walk, (key, index) => index !== walk.at && keys.includes(key)),
      );
    });
    get.subscribe(openCardAtom, (card) => {
      const walk = get.once(stateAtom);
      const key = needsYouOpenKey(walk);
      if (walk === null || key === undefined || walk.started) return;
      // It stays so: a thread's draft can be dropped just before the list lets go of its card.
      if (card === "started") get.set(stateAtom, { ...walk, started: true });
      if (card !== "gone") return;
      const items = get.once(input.itemsAtom);
      const isGone = goneFrom(items, (atom) => get.once(atom));
      const next = nextCard(walk, items, isGone, key);
      get.set(stateAtom, {
        ...next,
        started: isStarted(items, needsYouOpenKey(next), (atom) => get.once(atom)),
      });
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("needs-you:walk-follow"));
  return Atom.writable(
    (get): NeedsYouWalk | null => {
      get(followAtom);
      return get(stateAtom);
    },
    (ctx, step: NeedsYouStep) => {
      const walk = ctx.get(stateAtom);
      const items = ctx.get(input.itemsAtom);
      const isGone = goneFrom(items, (atom) => ctx.get(atom));
      const next =
        step.type === "open"
          ? needsYouWalkFrom(items, step.key, step.byItself === true, walk)
          : walk === null
            ? null
            : step.type === "next"
              ? nextCard(walk, items, isGone)
              : afterAnswer(walk, items, isGone, step.item);
      ctx.set(
        stateAtom,
        next === null || next.started
          ? next
          : { ...next, started: isStarted(items, needsYouOpenKey(next), (atom) => ctx.get(atom)) },
      );
    },
  ).pipe(Atom.withLabel("needs-you:walk"));
}
