import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { needsYouDraftAtom, startedCardBeside } from "./needs-you-drafts";

describe("a started answer in Needs you", () => {
  it("outlasts the card it was typed on", () => {
    // Holds the registry's clean-up of values no card reads, to run it below.
    const cleanUps: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        cleanUps.push(task);
        return () => {};
      },
    });
    const draft = { kind: "reason", for: "Not yet", text: "Wait for spring" } as const;
    const closeCard = registry.mount(needsYouDraftAtom("rain"));
    registry.set(needsYouDraftAtom("rain"), draft);
    closeCard();
    for (const cleanUp of cleanUps.splice(0)) cleanUp();
    expect(registry.get(needsYouDraftAtom("rain"))).toEqual(draft);
    expect(registry.get(needsYouDraftAtom("beds"))).toBeNull();
  });

  const open = { wide: true, listOnTop: true, cardPageOpen: false, open: "rain" };
  const closed = { ...open, wide: false, open: undefined };

  it("goes on when the phone closes, also under a page opened from it", () => {
    const beside = startedCardBeside(null, open);
    expect(startedCardBeside(beside, closed)).toBe("rain");
    const covered = startedCardBeside(beside, { ...closed, listOnTop: false });
    expect(startedCardBeside(covered, closed)).toBe("rain");
  });

  it("leaves the list alone when the open card isn't started", () => {
    const beside = startedCardBeside("rain", { ...open, open: undefined });
    expect(startedCardBeside(beside, closed)).toBeNull();
  });

  it("isn't opened again after Back from its own page", () => {
    const page = { listOnTop: false, cardPageOpen: true };
    const unfolded = startedCardBeside(null, { ...open, ...page });
    const folded = startedCardBeside(unfolded, { ...closed, ...page });
    expect(startedCardBeside(folded, closed)).toBeNull();
    expect(startedCardBeside("rain", { ...closed, ...page })).toBeNull();
  });
});
