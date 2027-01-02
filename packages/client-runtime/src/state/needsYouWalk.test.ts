import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import type { NeedsYouItem } from "./needsYou.ts";
import { createNeedsYouDrafts, type NeedsYouDraft } from "./needsYouDrafts.ts";
import {
  createNeedsYouWalk,
  needsYouCanSkip,
  needsYouFirst,
  needsYouOpenKey,
  needsYouPlace,
  needsYouUnderWay,
  needsYouWalkOver,
} from "./needsYouWalk.ts";

/** A waiting item; the clock's digit is when it began to wait. */
const item = (key: string, minute: number, onlyYou = false) =>
  ({
    kind: "question",
    key,
    since: `2026-12-20T09:0${minute}:00.000Z`,
    question: { request: { title: key, choices: ["Yes"], data: onlyYou ? { onlyYou } : {} } },
  }) as unknown as NeedsYouItem;

const rain = item("rain", 1);
const beds = item("beds", 2);
const frost = item("frost", 3);
const key = item("key", 0, true);

function walking(...waiting: ReadonlyArray<NeedsYouItem>) {
  // Holds the registry's clean-up of values no page reads, until `unmount`.
  const cleanUps: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      cleanUps.push(task);
      return () => {};
    },
  });
  const items = Atom.make<ReadonlyArray<NeedsYouItem>>(waiting).pipe(Atom.keepAlive);
  const whole = Atom.make(true).pipe(Atom.keepAlive);
  const { draftAtom } = createNeedsYouDrafts({ itemsAtom: items, listIsWhole: () => whole });
  const walkAtom = createNeedsYouWalk({ itemsAtom: items, listIsWhole: () => whole, draftAtom });
  const look = registry.mount(walkAtom);
  const walk = () => registry.get(walkAtom)!;
  return {
    open: (at: NeedsYouItem) => registry.set(walkAtom, { type: "open", key: at.key }),
    skip: () => registry.set(walkAtom, { type: "next" }),
    /** The answer was saved; the list may still hold the card. */
    answer: (at: NeedsYouItem) => registry.set(walkAtom, { type: "answered", item: at }),
    list: (...now: ReadonlyArray<NeedsYouItem>) => registry.set(items, now),
    listIsWhole: (isWhole: boolean) => registry.set(whole, isWhole),
    write: (at: NeedsYouItem, text: string) =>
      registry.set(draftAtom(at.key), { kind: "reason", for: "No", text }),
    written: (at: NeedsYouItem): NeedsYouDraft | null => registry.get(draftAtom(at.key)),
    /** Every page that shows the walk closes, as between a folded phone's two pages. */
    unmount: () => {
      look();
      for (const cleanUp of cleanUps.splice(0)) cleanUp();
    },
    walk,
    opened: () => needsYouOpenKey(walk()),
    place: () => {
      const { place, total } = needsYouPlace(walk());
      return `${place} of ${total}`;
    },
    canSkip: () => needsYouCanSkip(walk(), registry.get(items)),
    first: () => needsYouFirst(registry.get(items), walk())?.key,
  };
}

describe("going from one waiting card to the next", () => {
  it("opens the next card in the list's order once an answer is saved", () => {
    const app = walking(key, rain, beds);
    app.open(rain);
    expect([app.opened(), app.place(), app.walk().byItself]).toEqual(["rain", "1 of 3", false]);
    app.answer(rain);
    expect([app.opened(), app.place(), app.walk().byItself]).toEqual(["beds", "2 of 3", true]);
    app.list(key, beds);
    app.answer(beds);
    // What only the owner can do comes after the decisions, though it has waited longest.
    expect([app.opened(), app.place()]).toEqual(["key", "3 of 3"]);
    app.answer(key);
    expect(needsYouWalkOver(app.walk())).toBe(true);
  });

  it("goes on above the card that was opened first, whose place is the one in the list", () => {
    const app = walking(rain, beds, frost);
    app.open(beds);
    expect(app.place()).toBe("2 of 3");
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["frost", "3 of 3"]);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["rain", "1 of 3"]);
    app.skip();
    expect(app.opened()).toBeUndefined();
  });

  it("leaves a skipped card waiting, with what was typed on it", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.write(rain, "Wait for spring");
    app.skip();
    expect(app.opened()).toBe("beds");
    app.answer(beds);
    app.list(rain);
    expect(app.opened()).toBeUndefined();
    expect(app.first()).toBe("rain");
    expect(app.written(rain)).toEqual({ kind: "reason", for: "No", text: "Wait for spring" });
  });

  it("has nothing to skip to on the only card that waits", () => {
    const app = walking(rain, beds);
    app.open(rain);
    expect(app.canSkip()).toBe(true);
    app.answer(rain);
    // The list hasn't let go of the answered card yet.
    expect([app.opened(), app.canSkip()]).toEqual(["beds", false]);
  });

  it("ends after the last card, and doesn't open one just answered again", () => {
    const app = walking(rain);
    app.open(rain);
    app.answer(rain);
    expect(app.opened()).toBeUndefined();
    expect(app.first()).toBeUndefined();
    app.list();
    expect(app.opened()).toBeUndefined();
  });

  it("puts a card that came meanwhile at the end, also when it would stand higher in the list", () => {
    const early = item("early", 0);
    const app = walking(rain, beds);
    app.open(rain);
    app.list(early, rain, beds);
    expect(app.place()).toBe("1 of 3");
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 3"]);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["early", "3 of 3"]);
  });

  it("takes new cards in the order they come", () => {
    const app = walking(rain);
    app.open(rain);
    app.list(rain, frost);
    app.list(rain, beds, frost);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["frost", "2 of 3"]);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["beds", "3 of 3"]);
  });

  it("still counts a new card that went away again", () => {
    const app = walking(rain);
    app.open(rain);
    app.list(rain, frost);
    app.list(rain);
    expect(app.place()).toBe("1 of 2");
  });

  it("passes over a card that was answered elsewhere, without counting down", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.list(rain, frost);
    expect(app.place()).toBe("1 of 3");
    app.answer(rain);
    expect([app.opened(), app.place(), app.walk().passed]).toEqual(["frost", "3 of 3", null]);
  });

  it("goes on when the open card is withdrawn, and says which went", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.list(beds);
    expect([app.opened(), app.walk().passed]).toEqual(["beds", "rain"]);
    app.list();
    expect(app.opened()).toBeUndefined();
  });

  it("stays on a withdrawn card that has been written on, until the person goes on", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.write(rain, "Wait for spring");
    app.list(beds);
    expect([app.opened(), app.written(rain)]).toEqual(["rain", null]);
    app.unmount();
    expect([app.opened(), needsYouUnderWay(app.walk())]).toEqual(["rain", true]);
    app.skip();
    expect(app.opened()).toBe("beds");
  });

  it("stays on a card that the list lacks only because its server isn't connected", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.listIsWhole(false);
    app.list();
    expect(app.opened()).toBe("rain");
    app.list(beds);
    app.listIsWhole(true);
    expect([app.opened(), app.walk().passed]).toEqual(["beds", "rain"]);
  });

  it("moves on once when the list lets go of a card before its answer comes back", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.list(beds, frost);
    app.answer(rain);
    expect([app.opened(), app.walk().passed]).toEqual(["beds", null]);
  });

  it("moves on once when an answer comes back twice", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.answer(rain);
    app.answer(rain);
    expect(app.opened()).toBe("beds");
  });

  it("takes a thread that asks again as a new card at the end", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.answer(rain);
    app.list(beds, item("rain", 9));
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 3"]);
    app.answer(beds);
    expect([app.opened(), app.place()]).toEqual(["rain", "3 of 3"]);
  });

  it("takes a thread that asks again as new, also when it was answered elsewhere before its turn", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.list(rain, frost);
    app.list(rain, frost, item("beds", 9));
    expect(app.place()).toBe("1 of 4");
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["frost", "3 of 4"]);
    app.list(rain, item("beds", 9));
    expect([app.opened(), app.place()]).toEqual(["beds", "4 of 4"]);
  });

  it("shows a thread once that asks again after an answer to it out of turn", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.answer(beds);
    app.list(rain, frost, item("beds", 9));
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["frost", "3 of 4"]);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["beds", "4 of 4"]);
    app.skip();
    expect(app.opened()).toBeUndefined();
  });

  it("counts a thread once whose approval waits while the thread goes on", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.list(rain, item("beds", 7));
    app.list(rain, item("beds", 8));
    expect(app.place()).toBe("1 of 2");
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 2"]);
  });

  it("keeps a card's place when only the connection was lost", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.listIsWhole(false);
    app.list(rain);
    app.list(rain, beds, frost);
    app.listIsWhole(true);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 3"]);
  });

  it("takes a thread that asks again before its answer came back", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.list(beds);
    app.list(beds, item("rain", 9));
    app.answer(rain);
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 3"]);
    app.skip();
    expect([app.opened(), app.place()]).toEqual(["rain", "3 of 3"]);
    app.skip();
    expect(app.opened()).toBeUndefined();
  });

  it("counts every opening, also of the same card in the next walk", () => {
    const app = walking(rain);
    app.open(rain);
    const before = app.walk();
    app.answer(rain);
    app.list(item("rain", 9));
    app.open(rain);
    const now = app.walk();
    expect([now.at, app.opened()]).toEqual([before.at, "rain"]);
    expect(now.opening).toBeGreaterThan(before.opening);
  });

  it("keeps its place while no page shows it, as when a phone folds in the middle", () => {
    const app = walking(rain, beds, frost);
    app.open(rain);
    app.answer(rain);
    app.unmount();
    expect([app.opened(), app.place()]).toEqual(["beds", "2 of 3"]);
    app.answer(beds);
    expect([app.opened(), app.place()]).toEqual(["frost", "3 of 3"]);
  });

  it("goes on alone from the second card, or from a first one that is begun", () => {
    const app = walking(rain, beds);
    const underWay = () => needsYouUnderWay(app.walk());
    app.open(rain);
    expect(underWay()).toBe(false);
    app.write(rain, "Wait for spring");
    expect(underWay()).toBe(true);
    app.open(beds);
    expect(underWay()).toBe(false);
    app.skip();
    expect(underWay()).toBe(true);
    app.skip();
    expect(underWay()).toBe(false);
  });

  it("passes over a card that is withdrawn while no page shows the walk", () => {
    const app = walking(rain, beds);
    app.open(rain);
    app.unmount();
    app.list(beds);
    expect([app.opened(), app.walk().passed]).toEqual(["beds", "rain"]);
  });

  it("doesn't take an old answer on a thread that now asks for an approval as started", () => {
    const thread = {
      kind: "thread",
      key: "thread",
      since: "2026-12-20T09:01:00.000Z",
      request: "approval",
    } as unknown as NeedsYouItem;
    const app = walking(thread, beds);
    app.write(thread, "Wait for spring");
    app.open(thread);
    app.list(beds);
    expect(app.opened()).toBe("beds");
  });
});
