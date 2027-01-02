import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { spelled, written } from "../lib/briefs.ts";
import {
  mergeBody,
  mergeQuestion,
  mergeWords,
  named,
  paths,
  permitBody,
  pickupPolicy,
} from "../lib/cards.ts";
import { NOT_LOOKED_LINE, PHONE_LINE } from "../lib/decide.ts";
import { questionBody } from "../lib/dispatcherQuestions.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";

describe("the merge question", () => {
  it("is asked under merge/<head>, with exactly the body the warden takes", () => {
    expect(mergeQuestion(HEAD)).toBe(`merge/${HEAD}`);
    expect(mergeQuestion(HEAD, 2)).toBe(`merge/${HEAD}/2`);
    expect(mergeBody("owner/repo#7", "main", HEAD)).toBe(`Merge owner/repo#7 into main at ${HEAD}`);
    expect(mergeBody("my_org/my.repo#7", "release/1.2", HEAD)).toBe(
      `Merge my_org/my.repo#7 into release/1.2 at ${HEAD}`,
    );
  });
  it("can't be asked for a PR or base the apps would show as other text", () => {
    expect(mergeBody("owner/repo#7", "`main`", HEAD)).toBeUndefined();
    expect(mergeBody("owner/repo#7", "_main_", HEAD)).toBeUndefined();
    expect(mergeBody("owner/repo#7", "a__b", HEAD)).toBeUndefined();
    expect(mergeBody("owner/repo#7", "**main**", HEAD)).toBeUndefined();
    expect(mergeBody("owner/repo#7", "ma in\n", HEAD)).toBeUndefined();
  });
  it("gives why it asks whole, in what its yes approves when the title has no room", () => {
    const approves = "CI passed and every reviewer approved. Merges exactly this version.";
    const proof = "Aristotle: 1 refuted earlier, 12 proved, 3 not checked again.";
    const change = { ticket: "GEN-7", title: "Show prices with tax" };
    expect(mergeWords({ ...change, why: "" })).toEqual({
      title: "Merge GEN-7, Show prices with tax?",
      approves,
    });
    expect(mergeWords({ ...change, title: "Why is tax missing?", why: "" }).title).toBe(
      "Merge GEN-7, Why is tax missing?",
    );
    expect(mergeWords({ ...change, why: proof, note: "" })).toEqual({
      title: `Merge GEN-7, Show prices with tax? ${proof}`,
      approves,
    });
    const why = `${PHONE_LINE} ${NOT_LOOKED_LINE} ${proof}`;
    const long = mergeWords({
      ticket: "GEN-12345",
      title: "Show prices with tax ".repeat(9),
      why,
      note: "2 small points.",
    });
    expect(long.title).toHaveLength(200);
    // The ticket's title is cut first, so that why it asks shows.
    expect(long.title).toContain(`…? ${PHONE_LINE.slice(0, 60)}`);
    expect(long.title).not.toContain("12 proved");
    expect(long.approves).toBe(`${approves} 2 small points. ${why}`);
  });
  it("spells out what wouldn't show in why it's asked", () => {
    const why = `No proof: "src/a\u202eb.c": a name the cards can't show. ${"More. ".repeat(40)}`;
    const { title, approves } = mergeWords({ ticket: "GEN-7", title: "a\u202eb", why });
    expect(title).toContain("a<U+202E>b?");
    expect(title).toContain('"src/a<U+202E>b.c"');
    expect(approves).toContain('"src/a<U+202E>b.c"');
  });
  it("names a full commit id", () => {
    expect(mergeBody("owner/repo#7", "main", HEAD.slice(0, 7))).toBeUndefined();
    expect(mergeBody("owner/repo#7", "main", HEAD.toUpperCase())).toBeUndefined();
  });
});

describe("the permit question", () => {
  it("shows the policy verbatim in a cedar block, and nothing else", () => {
    const policy = pickupPolicy("loop-ticket", "Owner/Repo");
    expect(policy).toBe(
      'permit (\n  principal == Loop::Agent::"loop-ticket",\n  action == Loop::Action::"run_workflow",\n  resource == Loop::Repo::"owner/repo"\n);',
    );
    expect(permitBody(policy)).toBe(`\`\`\`cedar\n${policy}\n\`\`\``);
  });
  it("can't show a policy no block shows whole and as written", () => {
    expect(permitBody("permit (principal, action, resource) when { `x` };")).toBeUndefined();
    expect(
      permitBody('permit (principal, action, resource == Loop::Repo::"a__b");'),
    ).toBeUndefined();
    expect(permitBody("permit (principal, action, resource); // **x**")).toBeUndefined();
    expect(permitBody("permit (principal, action, resource); // ‮")).toBeUndefined();
  });
});

describe("an agent's words on a card", () => {
  it("stay as written, in a block no line of theirs closes", () => {
    const text = "Do it.\n\n[//]: # (a note)\n<!-- another -->\n````\n[here](https://example.com)";
    expect(written(text)).toBe(`\`\`\`\`\`\n${text}\n\`\`\`\`\``);
    const runs = "` ".repeat(200_000);
    expect(written(runs)).toBe(`\`\`\`\n${runs}\n\`\`\``);
  });
  it("spell out characters that wouldn't show", () => {
    expect(written("a\u202eb\u200bc\u{e0041}d")).toBe("```\na<U+202E>b<U+200B>c<U+E0041>d\n```");
    expect(spelled("p\u200ddf a\u034fb \u3164 x\ufe01 é\ufe00\ufe01 a\u2028b")).toBe(
      "p<U+200D>df a<U+034F>b <U+3164> x<U+FE01> é\ufe00<U+FE01> a<U+2028>b",
    );
    // What stands beside a joiner or a selector counts as writing only when it shows itself.
    expect(spelled("\u2028\u200d中 中\u200c\u2800 \u2028\ufe0f \u0085\u200d中")).toBe(
      "<U+2028><U+200D>中 中<U+200C><U+2800> <U+2028><U+FE0F> <U+0085><U+200D>中",
    );
  });
  it("show a file name of a run under way that the rule for names would refuse now", () => {
    expect(paths(["src/a.c", "src/\u202ea.c", "src/`b`.c"])).toBe(
      "`src/a.c`, `src/<U+202E>a.c`, `src/<U+0060>b<U+0060>.c`",
    );
    // The title gives a proof's only file the same way.
    expect(named("src/`b\u202e.c")).toBe("src/<U+0060>b<U+202E>.c");
    expect(paths(["src/a\n\tb.c"])).toBe("`src/a<U+000A><U+0009>b.c`");
  });
  it("keep tabs, line ends, emoji and the joiners and selectors writing needs", () => {
    const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
    const text = `a\tb\r\n👩🏽\u200d💻 ❤\ufe0f\u200d🔥 1\ufe0f\u20e3 é ${persian} 葛\u{e0100}城市`;
    expect(spelled(text)).toBe(text);
  });
  it("stay in blocks no word of theirs closes, on a dispatcher's question too", () => {
    const body = questionBody({
      question: "```\nDo it?\u202e",
      choices: [
        { label: "Yes", does: "It goes on." },
        { label: "No", does: "It stops." },
      ],
      about: null,
    });
    expect(body).toBe(
      [
        "````\n```\nDo it?<U+202E>\n````",
        "Its choices, the one it recommends first:",
        "```\n1. Yes\nIt goes on.\n\n2. No\nIt stops.\n```",
      ].join("\n\n"),
    );
  });
});
