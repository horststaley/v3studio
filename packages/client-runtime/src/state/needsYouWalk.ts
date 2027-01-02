import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { needsYouInOrder, type NeedsYouItem } from "./needsYou.ts";
import { answerStarted, draftWords, type NeedsYouDraft } from "./needsYouDrafts.ts";

/** How long a card that opened by itself takes no press, so a double tap can't answer it too. */
export const NEEDS_YOU_REST_MS = 500;

/** Going from one waiting card to the next, through the list as it stood when the first was opened. */
export interface NeedsYouWalk {
  /** The cards' keys in the order they come: from the first opened down, then those above it. */
  readonly cards: ReadonlyArray<string>;
  /** How many of `cards` waited at the start; the rest joined later. */
  readonly waited: number;
  /** Where in the list the first opened card stood, from 0. */
  readonly first: number;
  /** The open card in `cards`; past its end once there is no next one. */
  readonly at: number;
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
  walk?.cards[walk.at];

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
  const keys = waiting.map((item) => item.key);
  return {
    cards: [...keys.slice(first), ...keys.slice(0, first)],
    waited: keys.length,
    first,
    at: 0,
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

/** The cards that wait and aren't in the walk yet: new ones, and a thread that asks again. */
const joining = (walk: NeedsYouWalk, items: ReadonlyArray<NeedsYouItem>) =>
  needsYouInOrder(items).filter((item) =>
    item.key in walk.answered ? !isAnswered(walk, item) : !walk.cards.includes(item.key),
  );

/** The next card that still waits, new ones last; past the end when there is none. */
function nextCard(
  walk: NeedsYouWalk,
  items: ReadonlyArray<NeedsYouItem>,
  passed: string | null = null,
): NeedsYouWalk {
  const joined = joining(walk, items).map((item) => item.key);
  const cards = [...walk.cards, ...joined];
  const answered = Object.fromEntries(
    Object.entries(walk.answered).filter(([key]) => !joined.includes(key)),
  );
  const waiting = new Set(
    items.filter((item) => answered[item.key] !== item.since).map((item) => item.key),
  );
  const next = cards.findIndex((key, index) => index > walk.at && waiting.has(key));
  return {
    ...walk,
    cards,
    answered,
    at: next === -1 ? cards.length : next,
    byItself: true,
    started: false,
    passed,
  };
}

/** The walk once the answer to `item`, given here, was saved. */
function afterAnswer(
  walk: NeedsYouWalk,
  items: ReadonlyArray<NeedsYouItem>,
  item: Waiting,
): NeedsYouWalk {
  const noted = { ...walk, answered: { ...walk.answered, [item.key]: item.since } };
  if (needsYouOpenKey(walk) === item.key) return nextCard(noted, items);
  // The list let go of it before its answer came back, so the walk had already gone on.
  return noted.passed === item.key ? { ...noted, passed: null } : noted;
}

export interface NeedsYouPlace {
  /** The open card's place among those that waited at the start; a later one's comes after them. */
  readonly place: number;
  /** Those that waited at the start and those that joined. It doesn't fall as cards are answered. */
  readonly total: number;
}

export function needsYouPlace(
  walk: NeedsYouWalk,
  items: ReadonlyArray<NeedsYouItem>,
): NeedsYouPlace {
  return {
    place: walk.at < walk.waited ? ((walk.first + walk.at) % walk.waited) + 1 : walk.at + 1,
    total: walk.cards.length + joining(walk, items).length,
  };
}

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
  const followAtom = Atom.make((get) => {
    get.subscribe(openCardAtom, (card) => {
      const walk = get.once(stateAtom);
      const key = needsYouOpenKey(walk);
      if (walk === null || key === undefined || walk.started) return;
      // It stays so: a thread's draft can be dropped just before the list lets go of its card.
      if (card === "started") get.set(stateAtom, { ...walk, started: true });
      if (card !== "gone") return;
      const items = get.once(input.itemsAtom);
      const next = nextCard(walk, items, key);
      get.set(stateAtom, {
        ...next,
        started: isStarted(items, needsYouOpenKey(next), (atom) => get.once(atom)),
      });
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("needs-you:walk-follow"));
  // A draft is dropped once its card stops waiting, and its words stay in sight until the person goes on.
  const writtenAtom = Atom.make((get) => {
    const key = get(openKeyAtom);
    const draft = key === undefined ? null : get(input.draftAtom(key));
    const before = Option.getOrNull(get.self<{ key: string | undefined; words: string }>());
    return draft === null && before?.key === key ? before : { key, words: draftWords(draft) };
  }).pipe(Atom.keepAlive, Atom.withLabel("needs-you:walk-written"));
  const walkAtom = Atom.writable(
    (get): NeedsYouWalk | null => {
      get(followAtom);
      return get(stateAtom);
    },
    (ctx, step: NeedsYouStep) => {
      const walk = ctx.get(stateAtom);
      const items = ctx.get(input.itemsAtom);
      const next =
        step.type === "open"
          ? needsYouWalkFrom(items, step.key, step.byItself === true, walk)
          : walk === null
            ? null
            : step.type === "next"
              ? nextCard(walk, items)
              : afterAnswer(walk, items, step.item);
      ctx.set(
        stateAtom,
        next === null || next.started
          ? next
          : { ...next, started: isStarted(items, needsYouOpenKey(next), (atom) => ctx.get(atom)) },
      );
    },
  ).pipe(Atom.withLabel("needs-you:walk"));
  return {
    walkAtom,
    /** What has been typed on the open card, also once it no longer waits. */
    wordsAtom: Atom.make((get) => get(writtenAtom)?.words ?? ""),
  };
}
