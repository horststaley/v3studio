import { expect, it } from "@effect/vitest";

import cards from "../../../../loop/warden/tests/login-cards.json" with { type: "json" };
import { loginShown, showsAsWritten } from "./loginShown.ts";

it("puts a name on the card as the loop's workflow and the store do", () => {
  expect(cards.shown.length).toBeGreaterThan(5);
  for (const { text, shown } of cards.shown) {
    expect(loginShown(text), text).toBe(shown);
    expect(showsAsWritten(shown), shown).toBe(true);
  }
});
