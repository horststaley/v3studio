import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import { dispatcherSteps, whyWoken } from "../lib/dispatcherWords.ts";
import { reportText } from "../lib/reports.ts";
import { wakeText, type WakeEvent } from "../lib/wakes.ts";

const event = (kind: WakeEvent["kind"], more: Partial<WakeEvent> = {}): WakeEvent => ({
  id: "1",
  kind,
  runId: "r1",
  title: 'GEN-249 Show the "week" view',
  detail: null,
  status: null,
  pauses: 0,
  ...more,
});
/** As a batch step keeps its result, with the message the wake sent. */
const batch = (...events: ReadonlyArray<WakeEvent>) => ({
  count: events.length,
  text: wakeText("example", events, { going: 1, number: 2 }),
});
const why = (kind: WakeEvent["kind"], more?: Partial<WakeEvent>) =>
  whyWoken(batch(event(kind, more)));

describe("a dispatcher's run, in words", () => {
  it("says why each wake came, read back from the message it sent", () => {
    const merged = { status: "completed", detail: "Merged example/shop#91" };
    expect(why("ended", merged)).toBe("GEN-249 merged");
    expect(why("ended", { status: "stopped", detail: "Taken back" })).toBe("GEN-249 stopped");
    expect(why("ended", { status: "cancelled" })).toBe("GEN-249 was cancelled");
    expect(why("failed", { pauses: 2, detail: "build: boom" })).toBe(
      "GEN-249 paused: a step failed",
    );
    expect(why("asks", { detail: "Merge it?" })).toBe("GEN-249 asks you a question");
    const reviews = { round: 2, found: [{ said: "Reviewer 1 (GLM) approved", points: [] }] };
    expect(why("reviewed", { reviews })).toBe("GEN-249's reviews are in");
    expect(why("reviewed", { reviews: { ...reviews, unasked: ["Reviewer 2 (Kimi)"] } })).toBe(
      "GEN-249's reviews are in",
    );
    const fault = { name: "a", at: null, states: "", why: "", before: [], near: "file" } as const;
    expect(why("night", { night: { all: 1, first: 1, unsure: false, faults: [fault] } })).toBe(
      "Aristotle's nightly review found something",
    );
    const claim = { name: "a", states: "", why: "", at: null, paths: [], morePaths: 0 };
    const refuted = { of: "a proof", found: [claim], back: [], cost: "" };
    expect(why("refuted", { refuted })).toBe("Aristotle refuted something in GEN-249");
    const back = [{ name: "a", now: "proved" }];
    expect(why("refuted", { refuted: { ...refuted, found: [], back } })).toBe(
      "Aristotle took back what it refuted in GEN-249",
    );
    expect(why("edited")).toBe("GEN-249 was edited without your Yes");
    expect(why("again")).toBe("GEN-249 is reviewed once more: you changed its ticket");
    expect(why("unsettled", { detail: "Go on?" })).toBe("GEN-249's review isn't settling");
    // An experiment's run its workflow gave no title is known by its workflow and its key.
    const untitled = `price-check loop/dispatcher-experiments/project-1/${"0a".repeat(16)}/`;
    expect(why("asks", { title: untitled, detail: "Go on?" })).toBe(
      "Price check asks you a question",
    );
    expect(why("ended", { title: untitled, status: "completed" })).toBe("Price check ended");
    expect(why("ready", { runId: null, detail: "1 of 2" })).toBe("Tickets wait to be started");
    expect(why("idle", { runId: null, detail: "0 of 2" })).toBe("No ticket is left to start");
    // The second is how a wake-up was titled before; such runs may still be going.
    for (const title of ["Wake-up: Look at the queue again.", "Wake-up for example's dispatcher"]) {
      expect(why("ended", { title, status: "completed", detail: "Look at the queue again." })).toBe(
        "Its own reminder: Look at the queue again.",
      );
    }
    expect(
      why("ended", {
        title: "Proposal: Sort the orders",
        status: "completed",
        detail: "Filed GEN-7, approved",
      }),
    ).toBe("Filed GEN-7, approved");
    expect(
      why("ended", {
        title: "Experiment: Try the cheap arm",
        status: "completed",
        detail: `Started, to spend at most $0.05. You get a message when it ends: run ${"0a".repeat(16)}`,
      }),
    ).toBe("Experiment started: Try the cheap arm");
    expect(
      why("answered", {
        answer: { title: 'Which "one"?', question: "Q", about: null, choice: null, words: "B" },
      }),
    ).toBe('You answered: Which "one"?');
    expect(whyWoken(batch(event("ended", merged), event("idle")))).toBe(
      "GEN-249 merged, and 1 more thing",
    );
    const report = { kind: "weekly", from: 0, upTo: 1 } as const;
    // A project's own name can read as the other report's.
    for (const project of ["example", "daily digest"]) {
      for (const again of [
        undefined,
        { facts: "Facts", missing: [] },
        { facts: "Facts", missing: ["a fact"] },
      ]) {
        const text = reportText(project, { ...report, again }, "Facts", undefined);
        expect(whyWoken({ count: 1, text })).toBe("Weekly report");
      }
      const text = wakeText(project, [event("ended", merged)], { going: 1, number: 2 });
      expect(whyWoken({ count: 1, text })).toBe("GEN-249 merged");
    }
  });

  it("reads a long message from the start of it the server kept, and one it can't read as news", () => {
    const merged = event("ended", { status: "completed", detail: "Merged example/shop#91" });
    const long = JSON.stringify(batch(merged, event("ended", { title: "x".repeat(300) })));
    expect(whyWoken(`${long.slice(0, 420)}…`)).toBe("GEN-249 merged, and 1 more thing");
    expect(whyWoken(null)).toBe("News for it");
  });

  it("gives each wake its answer, hides a try at a busy chat, and names every other step", () => {
    const results: Record<string, unknown> = {
      "batch/3": batch(event("asks")),
      "wake/3/1": "\n## **Two** things\n\nMore.",
    };
    const words = (name: string, more: object = {}) =>
      dispatcherSteps({
        name,
        kind: "agent",
        status: "completed",
        detail: null,
        resultOf: (of) => (results[of] ?? null) as never,
        ...more,
      });
    expect(words("wake/3/1")).toEqual({
      title: "GEN-249 asks you a question",
      outcome: "Two things",
      bookkeeping: false,
    });
    // One that left out a question it had advised on is named by what it told.
    results["wake/3/1/news"] = batch(event("ended", { status: "stopped" }));
    expect(words("wake/3/1")?.title).toBe("GEN-249 stopped");
    delete results["wake/3/1/news"];
    // Only a heading's or list's mark goes, not a ticket's or a number's.
    for (const [said, kept] of [
      ["#42 is merged", "#42 is merged"],
      ["-1 ticket is left", "-1 ticket is left"],
      ["- **Two** left", "Two left"],
    ]) {
      results["wake/3/1"] = said;
      expect(words("wake/3/1")?.outcome).toBe(kept);
    }
    const busy = { status: "failed", detail: "The thread has a turn queued or running." };
    expect(words("wake/3/0", busy)?.bookkeeping).toBe(true);
    expect(words("wake/3/0", { status: "failed", detail: "No credit left" })?.bookkeeping).toBe(
      false,
    );
    expect(words("thread")?.title).toBe("Started");
    // Every other step its workflow takes, by a name of each shape.
    for (const name of [
      "ours",
      "dispatcher",
      "thread/earlier",
      "thread/brief",
      "thread/clock",
      "thread/again/1/cap",
      "thread/new/still",
      "thread/2/busy",
      "thread/rest",
      "thread/sent",
      "thread/kept",
      "events/9",
      "still/9",
      "held/9/clock",
      "batch/9",
      "wake/9/0/still",
      "wake/9/0/news",
      "wake/9/rest",
      "sent/9",
    ]) {
      expect(words(name), name).toMatchObject({ bookkeeping: true });
      expect(words(name)?.title, name).not.toContain("/");
    }
  });
});
