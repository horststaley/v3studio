import { describe, expect, it } from "vite-plus/test";

import cards from "../../warden/tests/login-cards.json" with { type: "json" };
import { readSignedQuestion } from "../../../packages/client-runtime/src/signedAnswer.ts";
import { loginBody, loginProblem, loginShown, type LoginUse } from "../lib/loginCard.ts";

const use = (change: object) => ({ ...cards.use, ...change }) as LoginUse;

// The warden's and the store's tests read the same file.
describe("the card of a stored login's use, as the warden has it", () => {
  it.each(cards.cards)("shows $name, as a phone can sign it", ({ change, body }) => {
    expect(loginProblem(use(change))).toBeUndefined();
    const shown = loginBody(use(change));
    expect(shown).toBe(body.join("\n"));
    const read = readSignedQuestion({
      runId: "run-1",
      name: "login",
      asking: "asking-1",
      request: { title: "Use it?", choices: ["Yes, once", "No"], data: { body: shown } },
      askedAt: "2026-12-29T10:00:00.000Z",
      thread: null,
      signed: { server: "garden-server" },
    });
    expect(read?.body).toBe(shown);
  });

  it("refuses, for the same part, what the warden refuses", () => {
    for (const { part, change } of cards.refused)
      expect(loginProblem(use(change)), JSON.stringify(change)).toBe(part);
  });

  it("puts any name on a card as the store does", () => {
    for (const { text, shown } of cards.shown) {
      expect(loginShown(text), JSON.stringify(text)).toBe(shown);
      expect(loginShown(shown)).toBe(shown);
      expect(loginProblem(use({ name: shown }))).toBeUndefined();
    }
  });
});
