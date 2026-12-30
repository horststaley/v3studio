import { describe, expect, it } from "vite-plus/test";

import cards from "../../warden/tests/root-cards.json" with { type: "json" };
import { rootBody, type RootCommand, rootProblem } from "../lib/rootCard.ts";

const command = (change: object) => ({ ...cards.command, ...change }) as RootCommand;

// The warden's tests read the same file (`loop/warden/src/root.rs`).
describe("the card of a command as root, as the warden has it", () => {
  it.each(cards.cards)("shows $name", ({ change, body }) => {
    expect(rootProblem(command(change))).toBeUndefined();
    expect(rootBody(command(change))).toBe(body.join("\n"));
  });

  it("refuses, for the same part, what the warden refuses", () => {
    for (const { part, change } of cards.refused)
      expect(rootProblem(command(change))?.part, JSON.stringify(change)).toBe(part);
  });
});
