// Which Yes covers a ticket's next run, and how its runs' keys tell them apart.
import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { covers } from "../lib/dispatcherActions.ts";
import * as keys from "../lib/keys.ts";

const issue = { scope: "team", key: "GEN-7" };

describe("what a Yes covers", () => {
  const at = "2026-12-26T10:00:00.000Z";
  const yes = {
    url: "https://linear.app/team/issue/GEN-7",
    title: "Fix the cart",
    body: "",
    sessionId: "owner-session",
    at,
    answered: at,
  };
  const [first, second] = [1, 2].map((n) => keys.ticketRun("example", issue, n)) as [
    string,
    string,
  ];

  it("is one start, after the last run ended", () => {
    const ended = { endedAt: "2026-12-26T09:59:59.999Z" };
    expect(covers(yes, undefined, first)).toBe(true);
    expect(covers(yes, ended, second)).toBe(true);
    // Used by this very start, as when its step runs again; used by another, never.
    expect(covers({ ...yes, used: second }, ended, second)).toBe(true);
    expect(covers({ ...yes, used: first }, ended, second)).toBe(false);
    expect(covers(yes, { endedAt: at }, second)).toBe(false);
    expect(covers(yes, { endedAt: "2026-12-26T10:00:00.001Z" }, second)).toBe(false);
    expect(covers(yes, { endedAt: null }, second)).toBe(false);
    // Kept after the run ended, but answered before, or kept before answers' times were.
    const late = { ...yes, at: "2026-12-26T11:00:00.000Z" };
    expect(covers({ ...late, answered: "2026-12-26T09:00:00.000Z" }, ended, second)).toBe(false);
    expect(covers({ ...late, answered: undefined }, ended, second)).toBe(false);
    // Which still starts a ticket the first time.
    expect(covers({ ...late, answered: undefined }, undefined, first)).toBe(true);
  });
});

describe("a ticket's run keys", () => {
  it("keeps the first run's key, and finds each later run's ticket", () => {
    const first = keys.ticketRun("example", issue);
    expect(first).toBe("loop/ticket/example/team/GEN-7/");
    expect(keys.ticketRun("example", issue, 1)).toBe(first);
    const twelfth = keys.ticketRun("example", issue, 12);
    expect(twelfth.startsWith(first)).toBe(true);
    expect(keys.ticketTry(first)).toEqual({ ticket: first, attempt: 1 });
    expect(keys.ticketTry(twelfth)).toEqual({ ticket: first, attempt: 12 });
    // A repo may be named so that its issue's key looks like a try's.
    const other = keys.ticketRun("example", { scope: "owner/try", key: "2" });
    expect(keys.ticketTry(other)).toEqual({ ticket: other, attempt: 1 });
  });

  it("are never under a dispatcher's questions or proposals, nor those under a ticket's", () => {
    for (const own of [keys.dispatcherQuestions, keys.dispatcherProposals]) {
      for (const name of ["example", "dispatcher-questions", "dispatcher-proposals"]) {
        const tickets = keys.ticketRuns(name);
        expect(own(name).startsWith(tickets)).toBe(false);
        expect(tickets.startsWith(own(name))).toBe(false);
      }
    }
  });
});
