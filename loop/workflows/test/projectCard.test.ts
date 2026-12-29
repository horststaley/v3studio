import { describe, expect, it } from "vite-plus/test";

import cards from "../../warden/tests/project-cards.json" with { type: "json" };
import { cardBody, cardProblems, type ProjectSettings } from "../lib/projectCard.ts";

const settings = (change: object) => ({ ...cards.settings, ...change }) as ProjectSettings;

// The warden's tests read the same file (`loop/warden/src/project.rs`).
describe("the card of a project's setup, as the warden has it", () => {
  it.each(cards.cards)("shows $name", ({ change, body }) => {
    expect(cardProblems(settings(change))).toEqual([]);
    expect(cardBody(settings(change))).toBe(body.join("\n"));
  });

  it("refuses, at the same choice, what the warden refuses", () => {
    for (const { choice, change } of cards.refused)
      expect(cardProblems(settings(change))[0]?.choice, JSON.stringify(change)).toBe(choice);
  });
});
