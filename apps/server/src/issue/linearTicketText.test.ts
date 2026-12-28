import { describe, expect, it } from "@effect/vitest";

import { filesOf, withAddresses } from "./linearTicketText.ts";

const AT = "https://uploads.linear.app/w/f";

describe("the addresses in a ticket's text", () => {
  it.each([
    ["a picture", `![Plan](${AT}/plan)`, `${AT}/plan`, "Plan", "![Plan](HERE)"],
    [
      "brackets in pairs",
      `![Plan](${AT}/(plan)_2.png)!`,
      `${AT}/(plan)_2.png`,
      "Plan",
      "![Plan](HERE)!",
    ],
    [
      "escaped brackets",
      String.raw`[Plan](${AT}/a\(1\)\).png)`,
      `${AT}/a(1)).png`,
      "Plan",
      "[Plan](HERE)",
    ],
    [
      "quotes",
      `[Plan](${AT}/it's[1].png "Title")`,
      `${AT}/it's[1].png`,
      "Plan",
      '[Plan](HERE "Title")',
    ],
    [
      "brackets in the words",
      String.raw`![Plan \[2\]](${AT}/plan.)`,
      `${AT}/plan.`,
      "plan.",
      String.raw`![Plan \[2\]](HERE)`,
    ],
    [
      "a bare one in brackets",
      `(see ${AT}/plan(2).png).`,
      `${AT}/plan(2).png`,
      "plan(2).png",
      "(see HERE).",
    ],
    [
      "the end of a sentence",
      `See **${AT}/plan**, or not.`,
      `${AT}/plan`,
      "plan",
      "See **HERE**, or not.",
    ],
    ["an autolink", `<${AT}/plan>`, `${AT}/plan`, "plan", "<HERE>"],
  ])("reads and replaces %s", (_, text, address, name, replaced) => {
    expect([...filesOf([text], () => true)]).toEqual([[address, name]]);
    expect(withAddresses(text, new Map([[address, "HERE"]]))).toBe(replaced);
  });

  it("leaves an address it has no other for as it was", () => {
    const text = String.raw`[a](https://a.example/x\(1\)) and https://b.example/y.`;
    expect(withAddresses(text, new Map([[`${AT}/plan`, "HERE"]]))).toBe(text);
  });
});
