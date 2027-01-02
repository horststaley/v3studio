import { describe, expect, it } from "vite-plus/test";

import { goesOnFromBeside } from "./needs-you-fold";

describe("the card beside the list as the phone folds", () => {
  const open = { wide: true, listOnTop: true, cardPageOpen: false, underWay: true };
  const closed = { ...open, wide: false };

  it("goes on when the phone closes, also under a page opened from it", () => {
    const beside = goesOnFromBeside(false, open);
    expect(goesOnFromBeside(beside, closed)).toBe(true);
    const covered = goesOnFromBeside(beside, { ...closed, listOnTop: false });
    expect(goesOnFromBeside(covered, closed)).toBe(true);
  });

  it("leaves the list alone when the open card isn't under way", () => {
    const beside = goesOnFromBeside(true, { ...open, underWay: false });
    expect(goesOnFromBeside(beside, closed)).toBe(false);
  });

  it("isn't opened again after Back from its own page", () => {
    const page = { listOnTop: false, cardPageOpen: true };
    const unfolded = goesOnFromBeside(false, { ...open, ...page });
    const folded = goesOnFromBeside(unfolded, { ...closed, ...page });
    expect(goesOnFromBeside(folded, closed)).toBe(false);
    expect(goesOnFromBeside(true, { ...closed, ...page })).toBe(false);
  });
});
