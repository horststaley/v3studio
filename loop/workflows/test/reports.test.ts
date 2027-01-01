import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import {
  afterReply,
  BRIEF_MOST,
  factsOf,
  type Held,
  isZone,
  lastDue,
  mark,
  missingIn,
  type Plan,
  reportText,
  timesIn,
} from "../lib/reports.ts";
import {
  type Listed,
  markReport,
  queueReport,
  type Report,
  sentAt,
  take,
  watch,
  type Watched,
} from "../lib/wakes.ts";

const at = (text: string) => Date.parse(text);
const iso = (time: number) => new Date(time).toISOString();
const paris: Plan = { times: ["08:30", "18:00"], zone: "Europe/Paris", day: null };

describe("when a digest or report is due", () => {
  it("reads times of day and time zones", () => {
    expect(timesIn("18:00, 8:30 08:30")).toEqual(["08:30", "18:00"]);
    for (const wrong of ["", "8.30", "24:00", "08:30 soon"]) expect(timesIn(wrong)).toBeUndefined();
    expect([isZone("Europe/Paris"), isZone("UTC"), isZone("Paris time")]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("finds the last time due, in its zone, on its day", () => {
    expect(iso(lastDue(paris, at("2026-12-27T07:29:59Z")))).toBe("2026-12-26T17:00:00.000Z");
    expect(iso(lastDue(paris, at("2026-12-27T07:30:00Z")))).toBe("2026-12-27T07:30:00.000Z");
    // Monday the 28th at 09:00 in Los Angeles, seen on Sunday and Monday there.
    const monday: Plan = { times: ["09:00"], zone: "America/Los_Angeles", day: 1 };
    expect(iso(lastDue(monday, at("2026-12-28T16:59:00Z")))).toBe("2026-12-21T17:00:00.000Z");
    expect(iso(lastDue(monday, at("2026-12-28T17:00:00Z")))).toBe("2026-12-28T17:00:00.000Z");
  });

  it("is due once on the days the clocks change", () => {
    const due = (time: string, from: string) => {
      const plan: Plan = { times: [time], zone: "America/Los_Angeles", day: null };
      const seen = new Set<string>();
      for (let hour = 0; hour < 24 * 4; hour++) {
        seen.add(iso(lastDue(plan, at(from) + hour * 900_000)));
      }
      return [...seen].slice(1);
    };
    // 02:30 is skipped on 8 March, and 01:30 comes twice on 1 November.
    expect(due("02:30", "2026-03-08T08:00:00Z")).toEqual(["2026-03-08T10:30:00.000Z"]);
    expect(due("01:30", "2026-11-01T07:00:00Z")).toEqual(["2026-11-01T08:30:00.000Z"]);
  });

  it("starts when turned on or changed, and is due once however many times went by", () => {
    const now = at("2026-12-27T12:00:00Z");
    const on = mark(undefined, paris, now);
    expect(on).toMatchObject({ due: false, mark: { slot: now, from: now } });
    expect(mark(on.mark, paris, now + 60_000).due).toBe(false);
    const days = mark(on.mark, paris, at("2026-12-30T12:00:00Z"));
    expect(days.due).toBe(true);
    expect(mark(days.mark, paris, at("2026-12-30T12:01:00Z")).due).toBe(false);
    // New times: nothing of today's past, and what ended before the change is still told.
    const later = at("2026-12-30T13:00:00Z");
    const moved = mark(days.mark, { ...paris, times: ["12:30"] }, later);
    expect(moved).toMatchObject({ due: false, mark: { slot: later, from: now } });
    expect(mark(moved.mark, undefined, later)).toEqual({ mark: undefined, due: false });
  });
});

const run = (id: string, status: string, more: Partial<Listed> = {}): Listed => ({
  id,
  key: `loop/ticket/example/shop/${id}/`,
  title: `GEN-${id} A made-up ticket`,
  status,
  detail: null,
  updatedAt: "2026-12-27T07:00:00.000Z",
  endedAt: null,
  pauses: 0,
  question: null,
  ...more,
});
const asks = (title: string) => ({ name: "merge", title, asking: "a1" });
const today = Math.floor(at("2026-12-27T07:31:00Z") / 86_400_000);
const held: Held = {
  kind: "digest",
  from: at("2026-12-26T07:30:00Z"),
  upTo: at("2026-12-27T07:30:00Z"),
  now: at("2026-12-27T07:31:00Z"),
  zone: "Europe/Paris",
  project: "project-1",
  runs: [
    run("1", "completed", {
      detail: "Merged example/shop#7",
      endedAt: "2026-12-26T12:00:00.000Z",
    }),
    run("2", "completed", {
      detail: "Merged example/shop#6",
      endedAt: "2026-12-26T07:30:00.000Z",
    }),
    run("3", "stopped", { detail: "The owner said no", endedAt: "2026-12-26T13:00:00.000Z" }),
    run("4", "running"),
    run("5", "paused", { pauses: 1 }),
    run("6", "waiting", { question: asks("Merge example/shop#8 into main?") }),
  ],
  cards: [
    run("7", "waiting", { title: "Question: Tax", question: asks("The dispatcher asks: Tax") }),
  ],
  ready: ["GEN-8 Sort the orders"],
  warden: {
    daily_floors: { "project-1": 20_000_000 },
    spent: {
      "project-1": [
        { day: today - 8, usd_micros: 90_000_000 },
        { day: today - 7, usd_micros: 1_000_000 },
        { day: today - 1, usd_micros: 12_340_000 },
        { day: today, usd_micros: 3_100_000 },
      ],
    },
  },
};

describe("a digest's facts", () => {
  it("says what waits, ended, is being built, is next and was spent", () => {
    expect(factsOf(held)?.split("\n")).toEqual([
      "As of 08:31 on Sunday 27 December, Europe/Paris time. What ended is since 08:30 on Saturday 26 December.",
      "",
      "**Waiting for you**",
      '- "GEN-6 A made-up ticket" asks: "Merge example/shop#8 into main?" [Open the run](/workflows?run=6)',
      '- "The dispatcher asks: Tax" [Open the run](/workflows?run=7)',
      "",
      "**Merged**",
      '- "GEN-1 A made-up ticket": "example/shop#7" [Open the run](/workflows?run=1)',
      "",
      "**Ended without a merge**",
      '- "GEN-3 A made-up ticket" stopped: "The owner said no" [Open the run](/workflows?run=3)',
      "",
      "**Being built**",
      '- "GEN-4 A made-up ticket" [Open the run](/workflows?run=4)',
      '- "GEN-5 A made-up ticket" is paused, because a step failed [Open the run](/workflows?run=5)',
      "",
      "**Next**",
      '- "GEN-8 Sort the orders"',
      "",
      "**Spent**",
      "- $3.10 so far today, of the $20.00 daily limit. Yesterday: $12.34. Days start at 00:00 UTC.",
    ]);
    expect(factsOf({ ...held, kind: "weekly" })).toContain(
      "- $13.34 in the 7 days before today. $3.10 so far today, of the $20.00 daily limit.",
    );
  });

  it("says nothing of spending the warden can't tell, and has none on a quiet day", () => {
    for (const warden of [
      null,
      { daily_floors: { "project-1": 1 } },
      { ...held.warden, daily_floors: {} },
    ]) {
      expect(factsOf({ ...held, warden })).not.toContain("Spent");
    }
    // Ready tickets and spending alone aren't news; an end told before isn't either.
    const quiet = { ...held, runs: held.runs.slice(1, 2), cards: [] };
    expect(factsOf(quiet)).toBeUndefined();
    // Nor is a night of Aristotle's without a fault; one with a fault, or that didn't finish, is.
    const night = (status: string, detail: string) =>
      run("9", status, {
        title: "shop: Aristotle's night",
        detail,
        endedAt: "2026-12-26T12:00:00.000Z",
      });
    const calm = [night("completed", "Nothing refuted. Changed code: 3 of 3 properties proved")];
    expect(factsOf({ ...quiet, nights: calm })).toBeUndefined();
    expect(factsOf({ ...held, nights: calm })).toContain(
      '**Aristotle\'s nights**\n- "shop: Aristotle\'s night": "Nothing refuted. Changed code: 3 of 3 properties proved" [Open the run]',
    );
    for (const one of [
      night("completed", "1 new fault. Changed code: …"),
      night("completed", "2 new possible faults. Changed code: …"),
      night("stopped", "The night didn't finish. …"),
    ]) {
      expect(factsOf({ ...quiet, nights: [one] })).toContain("**Aristotle's nights**");
    }
    // Weeks of quiet nights go before it without a digest, and it is the one to see.
    const weeks = Array.from({ length: 20 }, (_, at) => ({
      ...calm[0]!,
      endedAt: new Date(Date.UTC(2026, 11, 26, 11, at)).toISOString(),
    }));
    const one = night("completed", "1 new fault. Changed code: …");
    expect(factsOf({ ...quiet, nights: [...weeks, one] })).toContain("1 new fault.");
    const cut = { ...night("cancelled", ""), detail: null };
    expect(factsOf({ ...quiet, nights: [cut] })).toContain("was cancelled before it was read");
  });
});

describe("a digest's reply", () => {
  const facts = factsOf(held) ?? "";
  const asked: Report = { kind: "digest", from: held.from, upTo: held.upTo };
  it("holds every fact, or is asked for once more, then sent as its facts alone", () => {
    const reply = `**Daily digest**\n\nA quiet day.\n\n${facts}\n\n**Good to know**\nNothing.`;
    expect(missingIn(facts, reply)).toEqual([]);
    expect(afterReply(asked, facts, reply)).toBeUndefined();
    const again = afterReply(asked, facts, reply.replace("$3.10", "$2.10"));
    expect(again?.again?.missing).toEqual([expect.stringContaining("$3.10 so far today")]);
    expect(reportText("example", again!, facts, undefined)).toContain("Left out or changed:");
    expect(afterReply(again!, facts, reply)).toBeUndefined();
    const alone = afterReply(again!, facts, "Noted.");
    expect(alone?.again?.missing).toEqual([]);
    expect(reportText("example", alone!, facts, undefined)).toContain("its facts alone");
    expect(afterReply(alone!, facts, "Noted.")).toBeUndefined();
  });
  it("stays well under the server's limit when asked for again, whatever the tickets say", () => {
    const long = `"\\`.repeat(300);
    const many = (count: number, status: string, more: Partial<Listed>) =>
      Array.from({ length: count }, (_, index) =>
        run(`${status}-${index}`, status, { title: long, detail: long, ...more }),
      );
    const endedAt = "2026-12-26T12:00:00.000Z";
    const worst =
      factsOf({
        ...held,
        runs: [
          ...many(20, "waiting", { question: asks(long) }),
          ...many(20, "completed", { endedAt }),
          ...many(20, "stopped", { endedAt }),
          ...many(20, "running", {}),
        ],
        ready: Array.from({ length: 20 }, () => long),
      }) ?? "";
    const again = afterReply(asked, worst, "Noted.")!;
    expect(again.again?.missing.length).toBeGreaterThan(60);
    const text = reportText("example", again, worst, "a".repeat(BRIEF_MOST));
    expect(text).toContain("more.\n\nThe owner reads it on a phone.");
    expect(text.length).toBeLessThan(120_000);
  });
  it("gives the weekly report the owner's brief", () => {
    const text = reportText("example", { ...asked, kind: "weekly" }, facts, "Say it in a poem.");
    expect(text).toContain("Say it in a poem.");
    expect(text).toContain(facts);
  });
});

describe("a digest in the queue", () => {
  const busy = { now: false, number: 2, ready: [] };
  const plan = { plan: "daily", slot: 1, from: 1 };
  const kinds = (state: Watched, runId = "r", n = 1) =>
    take(state, runId, n).events.map((event) => event.kind);
  const quiet = watch(undefined, [], busy, 0).state;
  it("goes in a message of its own, in its place", () => {
    const before = watch(quiet, [run("1", "completed")], busy, 1).state;
    const state = watch(
      markReport(before, "digest", plan, 5),
      [run("1", "completed"), run("2", "completed")],
      busy,
      2,
    ).state;
    const first = take(state, "r", 1);
    expect([first.events.map((event) => event.kind), first.more]).toEqual([["ended"], true]);
    const second = take(sentAt(first.state, 9, { run: "r", n: 1 }), "r", 2);
    expect([second.events.map((event) => event.report), second.more]).toEqual([
      [{ kind: "digest", from: 1, upTo: 5 }],
      true,
    ]);
    expect(kinds(sentAt(second.state, 9, { run: "r", n: 2 }), "r", 3)).toEqual(["ended"]);
  });
  it("gives way to the next of its kind while no batch took it, telling all of its time", () => {
    const late = markReport(quiet, "digest", plan, 5);
    const next = markReport(late, "digest", { ...plan, from: 5 }, 9);
    expect(take(next, "r", 1).events.map((event) => event.report)).toEqual([
      { kind: "digest", from: 1, upTo: 9 },
    ]);
    // One a batch took is on its way: the next comes after it.
    const taken = markReport(take(late, "r", 1).state, "digest", { ...plan, from: 5 }, 9);
    expect(taken.queue.map(({ event }) => event.report?.from)).toEqual([1, 5]);
    // Turned off, both go, and the batch that holds one counts as told.
    const off = markReport(taken, "digest", undefined, undefined);
    expect([off.reports, off.queue, off.delivered]).toEqual([{}, [], taken.batch?.upTo]);
  });
  it("comes after one asked for again, telling only its own time", () => {
    const first = take(markReport(quiet, "digest", plan, 5), "r", 1).state;
    const again = {
      kind: "digest",
      from: 1,
      upTo: 5,
      again: { facts: "a", missing: ["a"] },
    } as const;
    const asked = queueReport(sentAt(first, 6, { run: "r", n: 1 }), again);
    const next = markReport(asked, "digest", { ...plan, from: 5 }, 9);
    expect(take(next, "r", 2).events.map((event) => event.report)).toEqual([again]);
    expect(next.queue.at(-1)?.event.report).toEqual({ kind: "digest", from: 5, upTo: 9 });
  });
});
