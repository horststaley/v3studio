import { describe, expect, it } from "@effect/vitest";

import cards from "../../../loop/warden/tests/login-cards.json" with { type: "json" };
import { LOGIN_ONCE, loginsAlike, loginShown, loginTabCard, showsAsWritten } from "./logins.ts";

describe("logins", () => {
  it("puts a name on the card as the loop's workflow and the store do", () => {
    expect(cards.shown.length).toBeGreaterThan(5);
    for (const { text, shown } of cards.shown) {
      expect(loginShown(text), text).toBe(shown);
      expect(showsAsWritten(shown), shown).toBe(true);
    }
  });

  it("builds a tab's card to the letter", () => {
    const tabs = cards.cards.filter(
      (card) => card.body !== undefined && !("server" in (card.change.target ?? {})),
    );
    expect(tabs.length).toBeGreaterThan(1);
    for (const { change, body } of tabs) {
      const use = { ...cards.use, ...change } as typeof cards.use;
      expect(loginTabCard(use).body).toBe(body?.join("\n"));
    }
    expect(loginTabCard(cards.use)).toMatchObject({
      question: "login",
      title: 'Let an agent sign in to shop.example with "Garden shop"?',
      choices: [{ value: LOGIN_ONCE }, { value: "Yes, for this thread" }, { value: "No" }],
    });
  });

  it("finds the logins for the same site and user name, and no other", () => {
    const login = (id: number, userName: string, ...sites: ReadonlyArray<string>) => ({
      id,
      name: "Shop",
      userName,
      sites,
      hasCode: false,
    });
    const logins = [
      login(1, "Ana@example.com", "shop.example", "pay.example"),
      login(2, "ben@example.com", "shop.example"),
      login(3, "", "shop.example"),
    ];
    const alike = (userName: string, ...sites: ReadonlyArray<string>) =>
      loginsAlike(logins, { userName, sites }).map(({ id }) => id);
    expect(alike(" ana@example.com", "https://Pay.example/login")).toEqual([1]);
    expect(alike("", "shop.example")).toEqual([3]);
    expect(alike("ana@example.com", "www.shop.example", "not a site")).toEqual([]);
  });
});
