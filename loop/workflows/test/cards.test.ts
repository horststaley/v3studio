import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { mergeBody, mergeQuestion, permitBody, pickupPolicy } from "../lib/cards.ts";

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
