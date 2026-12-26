import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import {
  mergeBody,
  mergeQuestion,
  mergeWords,
  permitBody,
  pickupPolicy,
  written,
} from "../lib/cards.ts";
import { NOT_LOOKED_LINE, PHONE_LINE } from "../lib/decide.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";

describe("the merge question", () => {
  it("is asked under merge/<head>, with exactly the body the warden takes", () => {
    expect(mergeQuestion(HEAD)).toBe(`merge/${HEAD}`);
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
    const approves =
      "CI passed and both reviewers approved this head. Merge it once the gate passes.";
    const proof = "Aristotle: 1 refuted earlier, 12 proved, 3 not checked again.";
    const short = { ticket: "GEN-7", why: `The gate needs your answer. ${proof}`, note: "" };
    expect(mergeWords(short)).toEqual({ title: `Merge GEN-7's PR? ${short.why}`, approves });
    const why = `${PHONE_LINE} ${NOT_LOOKED_LINE} ${proof}`;
    const long = mergeWords({ ticket: "GEN-12345", why, note: "2 small points." });
    expect(long.title).toHaveLength(200);
    expect(long.title).not.toContain("12 proved");
    expect(long.approves).toBe(`${approves} 2 small points. ${why}`);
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
  });
  it("spell out characters no app shows, and keep tabs, line ends and emoji", () => {
    expect(written("a\u202eb\u200bc\u{e0041}d")).toBe("```\na<U+202E>b<U+200B>c<U+E0041>d\n```");
    const plain = "a\tb\r\n👩‍💻 é ✔️";
    expect(written(plain)).toBe(`\`\`\`\n${plain}\n\`\`\``);
  });
});
