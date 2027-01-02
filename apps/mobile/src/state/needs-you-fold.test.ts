import { describe, expect, it } from "vite-plus/test";

import { startedCardBeside } from "./needs-you-fold";

describe("the card beside the list as the phone folds", () => {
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
