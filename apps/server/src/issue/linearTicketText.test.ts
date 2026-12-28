import { describe, expect, it } from "@effect/vitest";

import { ticketFileUrl } from "@t3tools/shared/ticketFiles";

import { filesOf, withFiles } from "./linearTicketText.ts";

const AT = "https://uploads.linear.app/w/f";
const FILE = { attachmentId: "ticket-files-1", fileName: "plan.png" };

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
      "(see [plan.png](HERE)).",
    ],
    [
      "the end of a sentence",
      `See **${AT}/plan**, or not.`,
      `${AT}/plan`,
      "plan",
      "See **[plan.png](HERE)**, or not.",
    ],
    ["an autolink", `<${AT}/plan>`, `${AT}/plan`, "plan", "<HERE>"],
    ["marks in an autolink", `<${AT}/plan_>`, `${AT}/plan_`, "plan_", "<HERE>"],
    [
      "a link in angle brackets",
      `[plan](<${AT}/a).png> "Title")`,
      `${AT}/a).png`,
      "plan",
      '[plan](<HERE> "Title")',
    ],
    ["a character reference", `![](${AT}/a&amp;b)`, `${AT}/a&b`, "a&b", "![](HERE)"],
    [
      "a picture in a link",
      `[![Plan](${AT}/plan)](/x)`,
      `${AT}/plan`,
      "Plan",
      "[![Plan](HERE)](/x)",
    ],
    [
      "a link with its address for words",
      `[${AT}/plan](${AT}/plan)`,
      `${AT}/plan`,
      "https:  uploads.linear.app w f plan",
      `[${AT}/plan](HERE)`,
    ],
    ["marks in a definition", `[1]: ${AT}/plan_`, `${AT}/plan_`, "plan_", "[1]: HERE"],
    ["marks in a tag", `<img src="${AT}/plan_">`, `${AT}/plan_`, "plan_", '<img src="HERE">'],
    [
      "one in a footnote",
      `x[^1]\n\n[^1]: ${AT}/plan.`,
      `${AT}/plan`,
      "plan",
      "x[^1]\n\n[^1]: [plan.png](HERE).",
    ],
    ["one after a byte order mark", `\uFEFF<${AT}/plan_>`, `${AT}/plan_`, "plan_", "\uFEFF<HERE>"],
    [
      "capitals",
      `![Plan](${AT.replace("https", "HTTPS")}/plan)`,
      `${AT.replace("https", "HTTPS")}/plan`,
      "Plan",
      "![Plan](HERE)",
    ],
    [
      "capitals in a bare one",
      `See ${AT.replace("https", "Https")}/plan.`,
      `${AT.replace("https", "Https")}/plan`,
      "plan",
      "See [plan.png](HERE).",
    ],
    ["marks in code", `\`${AT}/plan_.\``, `${AT}/plan_.`, "plan_.", "`HERE`"],
    ["marks in a command", `    curl ${AT}/plan_; ls`, `${AT}/plan_`, "plan_", "    curl HERE; ls"],
    ["one in code", `\`${AT}/plan\``, `${AT}/plan`, "plan", "`HERE`"],
    ["one in spaced code", `\` ${AT}/plan \``, `${AT}/plan`, "plan", "` HERE `"],
    [
      "one in a code block",
      `~~~sh\ncurl ${AT}/plan\n~~~`,
      `${AT}/plan`,
      "plan",
      "~~~sh\ncurl HERE\n~~~",
    ],
    ["one in indented code", `Try:\n\n    ${AT}/plan`, `${AT}/plan`, "plan", "Try:\n\n    HERE"],
    [
      "a bare one with square brackets",
      `[see ${AT}/a[1].png]`,
      `${AT}/a[1].png`,
      "a[1].png",
      "[see [plan.png](HERE)]",
    ],
    [
      "a bare one with brackets in brackets",
      `[see ${AT}/a[1[2]]-(3(4[5])).png]`,
      `${AT}/a[1[2]]-(3(4[5])).png`,
      "a[1[2]]-(3(4[5])).png",
      "[see [plan.png](HERE)]",
    ],
    [
      "a link with brackets in brackets",
      `[plan](${AT}/a(1(2)).png)`,
      `${AT}/a(1(2)).png`,
      "plan",
      "[plan](HERE)",
    ],
    ["one in square brackets", `[see ${AT}/plan]`, `${AT}/plan`, "plan", "[see [plan.png](HERE)]"],
    ["full-width marks", `見（${AT}/plan）。`, `${AT}/plan`, "plan", "見（[plan.png](HERE)）。"],
    ["one in quotes", `See "${AT}/plan".`, `${AT}/plan`, "plan", 'See "[plan.png](HERE)".'],
    ["one in a list", `- ${AT}/plan`, `${AT}/plan`, "plan", "- [plan.png](HERE)"],
    ["one in a tag", `<img src="${AT}/plan">`, `${AT}/plan`, "plan", '<img src="HERE">'],
    ["a definition", `[1]: ${AT}/plan`, `${AT}/plan`, "plan", "[1]: HERE"],
  ])("reads and replaces %s", (_, text, address, name, replaced) => {
    expect([...filesOf([text], () => true)]).toEqual([[address, name]]);
    expect(withFiles(text, new Map([[address, FILE]]))).toBe(
      replaced.replace("HERE", ticketFileUrl(FILE)),
    );
  });

  it("cuts a long name without leaving half a character, which no address can hold", () => {
    const text = `![${"a".repeat(199)}\u{1f331}](${AT}/plan)`;
    const fileName = "a".repeat(199);
    expect([...filesOf([text], () => true).values()]).toEqual([fileName]);
    expect(withFiles(text, new Map([[`${AT}/plan`, { ...FILE, fileName }]]))).toContain(fileName);
  });

  it("reads each of two addresses with only a mark or a link between them", () => {
    expect([...filesOf([`${AT}/one、${AT}/two`], () => true).keys()]).toEqual([
      `${AT}/one`,
      `${AT}/two`,
    ]);
    const joined = `${AT}/one[2](${AT}/two)`;
    expect([...filesOf([joined], () => true).keys()]).toEqual([`${AT}/one`, `${AT}/two`]);
    expect(withFiles(joined, new Map([[`${AT}/two`, FILE]]))).toBe(
      `${AT}/one[2](${ticketFileUrl(FILE)})`,
    );
  });

  it("leaves an address it has no other for as it was", () => {
    const text = String.raw`[a](https://a.example/x\(1\)) and https://b.example/y.`;
    expect(withFiles(text, new Map([[`${AT}/plan`, FILE]]))).toBe(text);
  });
});
