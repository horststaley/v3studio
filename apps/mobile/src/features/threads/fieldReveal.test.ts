import { describe, expect, it } from "vite-plus/test";

import { fieldRevealDelta } from "./fieldReveal";

describe("fieldRevealDelta", () => {
  const room = { top: 116, bottom: 520 };

  it("leaves a field alone that shows", () => {
    expect(fieldRevealDelta({ top: 200, bottom: 280 }, room)).toBe(0);
    expect(fieldRevealDelta({ top: 128, bottom: 508 }, room)).toBe(0);
  });

  it("brings one back from behind the header or the keyboard, no further than it must", () => {
    expect(fieldRevealDelta({ top: 40, bottom: 120 }, room)).toBe(-88);
    expect(fieldRevealDelta({ top: 500, bottom: 580 }, room)).toBe(72);
  });

  it("shows the input, not its label, where both don't fit", () => {
    const low = { top: 100, bottom: 170 };
    for (const field of [
      { top: 60, bottom: 142 },
      { top: 200, bottom: 282 },
    ]) {
      expect(field.bottom - fieldRevealDelta(field, low)).toBe(158);
    }
  });
});
