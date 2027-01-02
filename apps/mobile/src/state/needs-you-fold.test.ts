import { describe, expect, it } from "vite-plus/test";

import { goesOnFromBeside } from "./needs-you-fold";

describe("the card beside the list as the phone folds", () => {
  const open = { wide: true, cardPageOpen: false, underWay: true, reading: false };
  const closed = { ...open, wide: false };

  it("goes on when the phone closes, and until Back uncovers the list", () => {
    const beside = goesOnFromBeside(false, open);
    expect(goesOnFromBeside(beside, closed)).toBe(true);
    expect(goesOnFromBeside(goesOnFromBeside(beside, closed), closed)).toBe(true);
  });

  it("goes on when the walk got under way while a page covered the list", () => {
    const first = goesOnFromBeside(false, { ...open, underWay: false });
    expect(first).toBe(false);
    expect(goesOnFromBeside(goesOnFromBeside(first, open), closed)).toBe(true);
  });

  it("leaves the list alone when the open card isn't under way", () => {
    const beside = goesOnFromBeside(true, { ...open, underWay: false });
    expect(goesOnFromBeside(beside, closed)).toBe(false);
  });

  it("isn't opened again after Back from its own page", () => {
    const page = { cardPageOpen: true };
    const unfolded = goesOnFromBeside(false, { ...open, ...page });
    const folded = goesOnFromBeside(unfolded, { ...closed, ...page });
    expect(goesOnFromBeside(folded, closed)).toBe(false);
    expect(goesOnFromBeside(true, { ...closed, ...page })).toBe(false);
  });

  it("stays in the list when a message was open in its place", () => {
    const reading = goesOnFromBeside(goesOnFromBeside(false, open), { ...open, reading: true });
    expect(goesOnFromBeside(reading, closed)).toBe(false);
  });
});
