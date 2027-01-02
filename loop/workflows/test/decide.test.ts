import { describe, expect, it } from "vite-plus/test";

import {
  afterReviews,
  asksSooner,
  branchOf,
  ciOf,
  gateDescription,
  gateStatusProblem,
  lastCheckOf,
  movesToStarted,
  neverBegan,
  NO_PICTURES_LINE,
  NOT_LOOKED_LINE,
  notOurs,
  PHONE_LINE,
  picturesHold,
  roundStands,
  whoSaw,
} from "../lib/decide.ts";
import { verdictOutcome } from "../lib/words.ts";
import type { Ci, Pull, Verdict } from "../lib/schemas.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const pull = (over: Partial<Pull> = {}): Pull => ({
  number: 7,
  state: "open",
  head: A,
  headRef: "loop/gen-89",
  headRepo: "owner/repo",
  base: "main",
  url: "https://github.com/owner/repo/pull/7",
  ...over,
});
const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  verdict: "approve",
  head: A,
  findings: [],
  ...over,
});

describe("branchOf", () => {
  it("names the branch after the ticket, in letters, digits and dashes", () => {
    const ticket = { tracker: "linear", host: "linear.app", scope: "team", key: "GEN-89" };
    expect(branchOf(ticket)).toMatch(/^loop\/gen-89-[0-9a-f]{8}$/);
    expect(branchOf({ ...ticket, key: "A b/../C" })).toMatch(/^loop\/a-b-c-[0-9a-f]{8}$/);
    expect(branchOf(ticket)).toBe(branchOf({ ...ticket }));
    // Two scopes of one project can share a key; their branches can't.
    expect(branchOf({ ...ticket, scope: "upstream" })).not.toBe(branchOf(ticket));
    // Its first run's branch as it always was, and one of its own for each later run.
    expect(branchOf(ticket, 1)).toBe(branchOf(ticket));
    expect(branchOf(ticket, 2)).toBe(`${branchOf(ticket)}-2`);
  });
});

describe("notOurs", () => {
  const want = { repo: "owner/repo", branch: "loop/gen-89", base: "main" };
  it("takes the PR from the named branch in the repo into its base", () => {
    expect(notOurs(pull(), want)).toBeUndefined();
    expect(notOurs(pull({ headRepo: "Owner/Repo" }), want)).toBeUndefined();
  });
  it("refuses a PR from a fork, another branch or into another base", () => {
    expect(notOurs(pull({ headRepo: "someone/repo" }), want)).toMatch(/isn't in owner\/repo/);
    expect(notOurs(pull({ headRepo: null }), want)).toMatch(/isn't in owner\/repo/);
    expect(notOurs(pull({ headRef: "feature" }), want)).toMatch(/is from feature/);
    expect(notOurs(pull({ base: "release" }), want)).toMatch(/merges into release/);
  });
});

describe("ciOf", () => {
  const done = (name: string, conclusion: string) => ({ name, status: "completed", conclusion });
  it("passes only when everything finished and passed", () => {
    expect(
      ciOf(
        A,
        [done("Lint", "success"), done("Docs", "skipped")],
        [{ context: "ci", state: "success" }],
      ),
    ).toEqual({
      head: A,
      state: "passing",
      failing: [],
    });
  });
  it("waits while anything runs, or before anything is listed", () => {
    expect(
      ciOf(
        A,
        [done("Lint", "failure"), { name: "Test", status: "in_progress", conclusion: null }],
        [],
      ).state,
    ).toBe("pending");
    expect(ciOf(A, [], [{ context: "ci", state: "pending" }]).state).toBe("pending");
    expect(ciOf(A, [], []).state).toBe("pending");
  });
  it("names every failure", () => {
    expect(
      ciOf(
        A,
        [done("Lint", "failure"), done("Test", "timed_out")],
        [{ context: "ci", state: "error" }],
      ),
    ).toEqual({
      head: A,
      state: "failing",
      failing: ["Lint: failure", "Test: timed_out", "ci: error"],
    });
  });
  it("counts a stale run, or any conclusion it doesn't know, as failing", () => {
    expect(ciOf(A, [done("Lint", "success"), done("Old", "stale")], [])).toEqual({
      head: A,
      state: "failing",
      failing: ["Old: stale"],
    });
    expect(ciOf(A, [done("New", "something_new")], []).state).toBe("failing");
  });
  it("says what a machine of the owner's waits for, and how its check failed", () => {
    const check = {
      context: "Phones",
      description: "Waiting for Newton: another run is going there",
    };
    expect(ciOf(A, [done("Lint", "success")], [{ ...check, state: "pending" }])).toEqual({
      head: A,
      state: "pending",
      failing: [],
      waiting: ["Phones: Waiting for Newton: another run is going there"],
    });
    const failed = { context: "Phones", state: "failure", description: "Failed in 31 min" };
    expect(ciOf(A, [], [{ ...failed, target_url: "https://example.com/files" }]).failing).toEqual([
      "Phones: failure (Failed in 31 min, https://example.com/files)",
    ]);
  });
  it("waits for a check that a label asks for, also before its machine took it up", () => {
    const labels = ["loop", "loop-check:Phones"];
    const lint = [done("Lint", "success")];
    expect(ciOf(A, lint, [], labels)).toEqual({
      head: A,
      state: "pending",
      failing: [],
      waiting: ["Phones: Asked for, and not taken up yet"],
    });
    expect(ciOf(A, lint, [{ context: "Phones", state: "success" }], labels).state).toBe("passing");
    // Anyone who may label can write anything: only a check's name is one.
    expect(ciOf(A, lint, [], ["loop-check:@someone", "loop-check:[a](b)"]).state).toBe("passing");
    expect(ciOf(A, lint, [{ context: "Phones", state: "error" }], labels).state).toBe("failing");
  });
  it("sends a check's own ask for its label back, and waits once the label is on", () => {
    const label = "loop-check:iPhone check";
    const description = `Add the label ${label}: this pull request needs a run`;
    const asks = [{ context: "iPhone check", state: "pending", description }];
    const lint = [done("Lint", "success")];
    expect(ciOf(A, lint, asks, ["loop"])).toEqual({
      head: A,
      state: "failing",
      failing: [`iPhone check: ${description}`],
    });
    // All the failures of a head go back at once.
    expect(ciOf(A, [{ name: "Test", status: "queued", conclusion: null }], asks, []).state).toBe(
      "pending",
    );
    const waiting = ["iPhone check: Asked for, and not taken up yet"];
    expect(ciOf(A, lint, asks, [label])).toMatchObject({ state: "pending", waiting });
    // Where no labels were read, the check is one that hasn't passed yet.
    expect(ciOf(A, lint, asks)).toMatchObject({
      state: "pending",
      waiting: [`iPhone check: ${description}`],
    });
  });
  it("waits for a check that answers every pull request until it has", () => {
    const lint = [done("Lint", "success")];
    expect(ciOf(A, lint, [], [], "iPhone check")).toMatchObject({
      state: "pending",
      waiting: ["iPhone check: No answer from its machine yet"],
    });
    expect(ciOf(A, lint, [], ["loop-check:iPhone check"], "iPhone check").waiting).toEqual([
      "iPhone check: Asked for, and not taken up yet",
    ]);
    const passed = [{ context: "iPhone check", state: "success" }];
    expect(ciOf(A, lint, passed, [], "iPhone check").state).toBe("passing");
  });
  it("leaves the warden's loop/gate out of CI", () => {
    expect(
      ciOf(A, [done("Lint", "success")], [{ context: "loop/gate", state: "pending" }]).state,
    ).toBe("passing");
    expect(ciOf(A, [], [{ context: "loop/gate", state: "success" }]).state).toBe("pending");
  });
});

describe("lastCheckOf", () => {
  const ran = (conclusion: string | null, name = "Last checks") => ({
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
  });
  it("counts the project's own check alone, and every one of that name", () => {
    const of = (...runs: Array<ReturnType<typeof ran>>) => lastCheckOf("Last checks", runs, []);
    expect(of(ran("failure", "Test"), ran("success", "last checks"))).toBe("absent");
    expect(of(ran("success"))).toBe("passed");
    expect(of(ran("success"), ran(null))).toBe("running");
    expect(of(ran("success"), ran("failure"))).toBe("failed");
    expect(of(ran("success"), ran("cancelled"))).toBe("failed");
  });
  it("never takes a skipped one for a pass, as the warden's gate doesn't", () => {
    const both = [ran("success"), ran("skipped")];
    expect(lastCheckOf("Last checks", both, [])).toBe("skipped");
    expect(lastCheckOf("Last checks", [ran("neutral")], [])).toBe("skipped");
  });
  it("reads one that another service reports as a commit status", () => {
    const of = (state: string) => lastCheckOf("Farm", [], [{ context: "Farm", state }]);
    expect(["pending", "success", "failure"].map(of)).toEqual(["running", "passed", "failed"]);
  });
});

describe("neverBegan", () => {
  const job = (id: number, conclusion: string, steps = 0) => ({
    id,
    conclusion,
    steps: Array.from({ length: steps }, () => ({})),
  });
  it("faults no one for jobs cancelled before they did anything, nor for the one reporting them", () => {
    expect(
      neverBegan(9, [job(1, "success", 4), job(2, "cancelled"), job(9, "failure", 2)]),
    ).toEqual([2, 9]);
    expect(neverBegan(9, [job(1, "skipped"), job(9, "cancelled")])).toEqual([9]);
  });
  it("leaves the builder a job that failed, was cut off at work, or failed in reporting", () => {
    for (const other of [job(3, "failure", 4), job(3, "cancelled", 4), job(3, "timed_out", 4)]) {
      expect(neverBegan(9, [job(2, "cancelled"), other, job(9, "failure", 2)])).toEqual([]);
    }
    expect(neverBegan(9, [job(1, "success", 4), job(9, "failure", 2)])).toEqual([]);
  });
});

describe("afterReviews", () => {
  const both = (first: Verdict, second: Verdict) => [
    { reviewer: "first", verdict: first },
    { reviewer: "second", verdict: second },
  ];
  it("approves when both approve the head that is still the PR's", () => {
    expect(afterReviews(A, pull(), both(verdict(), verdict()))).toEqual({ kind: "approved" });
  });
  it("reviews again when the head moved while they read", () => {
    expect(afterReviews(A, pull({ head: B }), both(verdict(), verdict()))).toEqual({
      kind: "moved",
    });
  });
  it("stops on a closed or merged PR", () => {
    expect(afterReviews(A, pull({ state: "closed" }), both(verdict(), verdict()))).toEqual({
      kind: "closed",
    });
    expect(afterReviews(A, pull({ state: "merged" }), both(verdict(), verdict()))).toEqual({
      kind: "closed",
    });
  });
  it("sends back each finding, and counts no approval of another head", () => {
    const next = afterReviews(
      A,
      pull(),
      both(
        verdict({ head: B }),
        verdict({
          verdict: "changes",
          findings: [{ summary: "off by one", file: "a.ts", line: 3 }],
        }),
      ),
    );
    expect(next).toEqual({
      kind: "changes",
      findings: [
        { reviewer: "first", summary: `reviewed ${B}, not ${A}; review again` },
        { reviewer: "second", summary: "off by one", file: "a.ts", line: 3 },
      ],
    });
  });
  it("sends back a request for changes that names none", () => {
    expect(afterReviews(A, pull(), both(verdict(), verdict({ verdict: "changes" })))).toEqual({
      kind: "changes",
      findings: [{ reviewer: "second", summary: "asked for changes without naming any" }],
    });
  });
  it("sends back only what holds the merge, and small points where changes name nothing else", () => {
    const sent = (over: Partial<Verdict>) =>
      afterReviews(A, pull(), both(verdict(), verdict({ verdict: "changes", ...over })));
    const small = [{ summary: "a long comment" }];
    expect(sent({ findings: [{ summary: "off by one" }], small })).toEqual({
      kind: "changes",
      findings: [{ reviewer: "second", summary: "off by one" }],
    });
    expect(sent({ small })).toEqual({
      kind: "changes",
      findings: [{ reviewer: "second", summary: "a long comment" }],
    });
    expect(afterReviews(A, pull(), both(verdict({ small }), verdict()))).toEqual({
      kind: "approved",
    });
  });
});

describe("roundStands", () => {
  const ci = (over: Partial<Ci> = {}): Ci => ({ head: A, state: "pending", failing: [], ...over });
  const said = (...verdicts: ReadonlyArray<Verdict>) => verdicts.map((one) => ({ verdict: one }));
  const yes = verdict();
  const no = verdict({ verdict: "changes", findings: [{ summary: "It rounds twice." }] });
  const other = verdict({ head: B });

  it("passes a head only with every test passed and every reviewer's approval, all for it", () => {
    const heads = [A, B];
    const states = ["pending", "passing", "failing", "closed", "conflict"] as const;
    const failures = [[], ["Lint: failure"]];
    // Every list of up to three verdicts, in every order they can come in.
    const lists: Array<ReadonlyArray<Verdict>> = [[]];
    for (let at = 0; lists[at]!.length < 3; at++) {
      for (const one of [yes, no, other]) lists.push([...lists[at]!, one]);
    }
    let passed = 0;
    for (const head of heads) {
      for (const state of states) {
        for (const failing of failures) {
          for (const verdicts of lists) {
            for (const reviewers of [1, 2, 3]) {
              if (verdicts.length > reviewers) continue;
              const stands = roundStands(
                A,
                ci({ head, state, failing }),
                said(...verdicts),
                reviewers,
              );
              const whole =
                head === A &&
                state === "passing" &&
                verdicts.length === reviewers &&
                verdicts.every((one) => one === yes);
              expect([stands === "passed", head, state, verdicts.length]).toEqual([
                whole,
                head,
                state,
                verdicts.length,
              ]);
              if (whole) passed++;
              // No reviewer starts on a head that is gone, conflicts or already failed, nor a next
              // one once a check failed or a reviewer found something.
              if (stands === "review") {
                expect(head).toBe(A);
                expect(["pending", "passing"]).toContain(state);
                expect(verdicts.every((one) => one === yes)).toBe(true);
                if (verdicts.length > 0) expect(failing).toEqual([]);
              }
            }
          }
        }
      }
    }
    expect(passed).toBe(6);
  });

  it("starts the first review while the tests run, and the next once it found nothing", () => {
    expect(roundStands(A, ci(), [], 2)).toBe("review");
    expect(roundStands(A, ci({ failing: ["Lint: failure"] }), [], 2)).toBe("review");
    expect(roundStands(A, ci(), said(yes), 2)).toBe("review");
    expect(roundStands(A, ci({ failing: ["Lint: failure"] }), said(yes), 2)).toBe("wait");
    expect(roundStands(A, ci(), said(yes, yes), 2)).toBe("wait");
  });

  it("sends a finding back at once, beside tests that run or failed", () => {
    for (const state of ["pending", "passing", "failing", "conflict"] as const) {
      expect(roundStands(A, ci({ state }), said(no), 2)).toBe("changes");
    }
  });

  it("drops the round once the head moved or the pull request closed, whatever was found", () => {
    expect(roundStands(A, ci({ head: B, state: "passing" }), said(yes, yes), 2)).toBe("moved");
    expect(roundStands(A, ci({ head: B, state: "failing" }), said(no), 2)).toBe("moved");
    expect(roundStands(A, ci({ state: "closed" }), said(no), 2)).toBe("closed");
  });
});

describe("gateStatusProblem", () => {
  const gated = { seq: 12, pr: "owner/repo#7", base: "main", run: "run-1", app: "loop-gate[bot]" };
  const status = (
    over: Partial<{
      context: string;
      state: string;
      description: string | null;
      creator: string | null;
    }> = {},
  ) => ({
    context: "loop/gate",
    state: "success",
    description: gateDescription(gated),
    creator: "loop-gate[bot]",
    ...over,
  });
  it("lets the PR merge on the warden's own status for it, this run and this base", () => {
    expect(gateDescription(gated)).toBe("warden record 12: owner/repo#7 into main, run run-1");
    expect(gateStatusProblem([{ ...status(), context: "ci" }, status()], gated)).toBeUndefined();
  });
  it("doesn't let another PR at the same commit merge on it", () => {
    const other = { ...gated, pr: "owner/repo#8" };
    expect(gateStatusProblem([status()], other)).toMatch(/not "warden record 12: owner\/repo#8/);
  });
  it("counts only the newest loop/gate, which a gate for another PR replaces", () => {
    const newer = status({
      description: gateDescription({ ...gated, seq: 13, pr: "owner/repo#8" }),
    });
    expect(gateStatusProblem([newer, status()], gated)).toMatch(/owner\/repo#8/);
  });
  it("refuses another run's record, another base, another writer, or no success", () => {
    expect(gateStatusProblem([status()], { ...gated, run: "run-2" })).toBeDefined();
    expect(gateStatusProblem([status()], { ...gated, seq: 11 })).toBeDefined();
    expect(gateStatusProblem([status()], { ...gated, base: "release" })).toBeDefined();
    expect(gateStatusProblem([status({ creator: "someone" })], gated)).toMatch(/from someone/);
    expect(gateStatusProblem([status({ state: "failure" })], gated)).toMatch(/is failure/);
    expect(gateStatusProblem([], gated)).toMatch(/no loop\/gate/);
  });
  it("refuses a description the warden would clip", () => {
    const long = { ...gated, run: "r".repeat(100) };
    expect(gateStatusProblem([status({ description: gateDescription(long) })], long)).toMatch(
      /clips/,
    );
  });
  it("counts characters as the warden does, not UTF-16 units", () => {
    // Within 120 characters, past 120 UTF-16 units: the warden posts it whole.
    const wide = { ...gated, run: "r".repeat(36), base: "\u{1F680}".repeat(22) };
    const want = gateDescription(wide);
    expect(want.length).toBeGreaterThan(120);
    expect([...want].length).toBeLessThanOrEqual(120);
    expect(gateStatusProblem([status({ description: want })], wide)).toBeUndefined();
  });
});

describe("movesToStarted", () => {
  const states = [
    { category: "open", name: "Backlog" },
    { category: "open", name: "Todo" },
    { category: "open", name: "In Progress" },
    { category: "open", name: "In Review" },
    { category: "closed", name: "Done" },
    { category: "closed", name: "Canceled" },
  ];
  const at = (name: string) => ({
    state: states.find((state) => state.name === name) ?? { category: "open", name },
    states,
  });
  it("moves forward from a state before it", () => {
    expect(movesToStarted(at("Backlog"), "In Progress", "Done")).toBe(true);
    expect(movesToStarted(at("Todo"), "In Progress", "Done")).toBe(true);
  });
  it("never moves back, nor from the state itself, done or a closed state", () => {
    for (const name of ["In Progress", "In Review", "Done", "Canceled"]) {
      expect(movesToStarted(at(name), "In Progress", "Done")).toBe(false);
    }
    // Done by name, wherever the tracker lists it.
    expect(movesToStarted(at("Todo"), "In Progress", "Todo")).toBe(false);
  });
  it("leaves a state the list doesn't place, and never moves to a closed state", () => {
    expect(movesToStarted({ ...at("Todo"), states: [] }, "In Progress", "Done")).toBe(false);
    expect(movesToStarted(at("Blocked"), "In Progress", "Done")).toBe(false);
    expect(movesToStarted(at("Todo"), "Canceled", "Done")).toBe(false);
  });
  it("leaves a started state the list lacks to the tracker to refuse", () => {
    expect(movesToStarted(at("Todo"), "Doing", "Done")).toBe(true);
  });
});

describe("a review's outcome", () => {
  it("says what the round takes from a verdict, as afterReviews does", () => {
    const outcome = verdictOutcome("GPT", A);
    expect(outcome(verdict())).toBe("GPT approved");
    // A verdict on another commit counts as changes, whatever it says, and its points are not this
    // commit's.
    expect(outcome(verdict({ head: B }))).toBe(
      "GPT reviewed another commit, which counts as changes",
    );
    expect(outcome(verdict({ verdict: "changes", head: B, findings: [{ summary: "x" }] }))).toBe(
      "GPT reviewed another commit, which counts as changes",
    );
    expect(outcome(verdict({ verdict: "changes", findings: [] }))).toBe(
      "GPT asked for changes without naming any",
    );
    expect(
      outcome(
        verdict({ verdict: "changes", findings: [{ file: "a.ts", line: 3, summary: "off" }] }),
      ),
    ).toEqual({ text: "GPT asked for 1 change", points: ["a.ts:3: off"] });
    // What it saw in a check's pictures comes after its points.
    const saw = "The sky turned green.";
    expect(outcome(verdict({ saw }))).toEqual({
      text: "GPT approved",
      points: [`In the pictures: ${saw}`],
    });
    expect(
      outcome(verdict({ verdict: "changes", findings: [{ summary: "off" }], saw })),
    ).toMatchObject({ points: ["off", `In the pictures: ${saw}`] });
    // An approval's small points are shown, and it stays an approval.
    expect(outcome(verdict({ findings: [{ summary: "naming" }] }))).toEqual({
      text: "GPT approved, with 1 small point that doesn't hold the merge",
      points: ["naming"],
    });
    // Beside what it asks for, small points are told apart.
    const findings = [{ summary: "off" }];
    expect(
      outcome(verdict({ verdict: "changes", findings, small: [{ summary: "naming" }] })),
    ).toEqual({
      text: "GPT asked for 1 change, and named 1 small point that doesn't hold the merge",
      points: ["off", "Small: naming"],
    });
  });
});

describe("afterReviews with small points", () => {
  it("approves when every approval names points that don't hold the merge", () => {
    const small = verdict({ findings: [{ summary: "naming" }] });
    expect(afterReviews(A, pull(), [{ reviewer: "glm", verdict: small }])).toEqual({
      kind: "approved",
    });
  });
});

describe("asksSooner", () => {
  const tally = (...points: ReadonlyArray<number>) => points.map((count) => ({ points: count }));
  it("asks from round 5 when the last three rounds' points aren't each fewer", () => {
    expect(asksSooner(4, tally(3, 3, 3, 3), undefined)).toBe(false);
    expect(asksSooner(5, tally(3, 3, 3, 3, 3), undefined)).toBe(true);
    expect(asksSooner(5, tally(9, 8, 7, 6, 5), undefined)).toBe(false);
    // Points that come back, or stall, haven't fallen.
    expect(asksSooner(5, tally(6, 5, 4, 3, 5), undefined)).toBe(true);
    expect(asksSooner(5, tally(9, 8, 7, 5, 5), undefined)).toBe(true);
    // Rounds that weren't reviewed, such as CI's, aren't counted.
    expect(asksSooner(6, tally(4, 4), undefined)).toBe(false);
  });

  it("asks again only five rounds after it last asked", () => {
    expect(asksSooner(9, tally(3, 3, 3, 3, 3, 3, 3, 3, 3), 5)).toBe(false);
    expect(asksSooner(10, tally(3, 3, 3, 3, 3, 3, 3, 3, 3, 3), 5)).toBe(true);
  });
});

describe("picturesHold", () => {
  const held = (over: Partial<Parameters<typeof picturesHold>[0]> = {}) =>
    picturesHold({
      files: ["apps/web/src/page.tsx"],
      complete: true,
      paths: ["apps/web/**"],
      phone: ["apps/mobile/**"],
      pictures: 2,
      viewed: ["review/1/kimi"],
      reviewers: ["kimi", "glm"],
      seeing: ["kimi"],
      round: 1,
      who: (name) => name.toUpperCase(),
      ...over,
    });

  it("lets a screen change pass once a reviewer set to look at pictures was shown them", () => {
    expect(held()).toEqual({
      hold: null,
      points: ["KIMI looked at the pictures", "GLM isn't set to look at pictures"],
    });
  });

  it("says of a phone change what the project's check has of it, and still asks", () => {
    const phone = (
      check: { differ: number; kept: number } | undefined,
      viewed = ["review/1/kimi"],
    ) =>
      held({
        files: ["apps/mobile/App.tsx"],
        pictures: 0,
        // Having seen the builder's pictures says nothing of the check's.
        check: check && { name: "iPhone check", viewed, ...check },
      }).hold;
    expect(phone(undefined)).toBe(PHONE_LINE);
    expect(phone({ differ: 30, kept: 24 })).toBe(
      "This changes the phone app: see the iPhone check's pictures below.",
    );
    expect(phone({ differ: 30, kept: 24 }, [])).toBe(
      "This changes the phone app: see the iPhone check's pictures below. No reviewer set to look at pictures saw them.",
    );
    expect(phone({ differ: 3, kept: 0 })).toContain("only on its page");
    expect(phone({ differ: 0, kept: 0 })).toBe(
      "This changes the phone app, and no picture of the iPhone check looks different.",
    );
  });

  it("tells who saw the agents' pictures from who saw the check's", () => {
    const seen = {
      viewed: ["before", "both", "check", "earlier", "screens"],
      shown: [
        { step: "before", of: "pictures/1/check" },
        { step: "both", of: "build" },
        { step: "both", of: "pictures/2/check" },
        { step: "check", of: "pictures/2/check" },
        { step: "screens", of: "build" },
      ],
    };
    // One noted before the server told whose it was shown counts as having seen the agents'. One that
    // was shown only what the check took of an earlier head saw neither.
    expect(whoSaw(seen, "pictures/2/check")).toEqual({
      check: ["both", "check"],
      agents: ["both", "earlier", "screens"],
    });
  });

  it("holds a screen change with no pictures, or none a reviewer who can see was shown", () => {
    expect(held({ pictures: 0 }).hold).toBe(NO_PICTURES_LINE);
    expect(held({ viewed: [] }).hold).toBe(NOT_LOOKED_LINE);
    // Shown in an earlier round, or to a reviewer not set to look at pictures, doesn't count.
    expect(held({ viewed: ["review/0/kimi", "review/1/glm", "build"] }).hold).toBe(NOT_LOOKED_LINE);
    expect(held({ seeing: [] }).hold).toBe(NOT_LOOKED_LINE);
    expect(held({ viewed: [] }).points).toEqual([
      "KIMI didn't look at the pictures",
      "GLM isn't set to look at pictures",
    ]);
  });

  it("always holds a phone app's change, with the screens' line too when they weren't seen", () => {
    expect(held({ files: ["apps/mobile/App.tsx"] }).hold).toBe(PHONE_LINE);
    expect(held({ files: ["apps/mobile/App.tsx", "apps/web/x.tsx"], pictures: 0 }).hold).toBe(
      `${PHONE_LINE} ${NO_PICTURES_LINE}`,
    );
  });

  it("passes a change that touches no screen, by its globs, and says nothing of the reviewers", () => {
    expect(held({ files: ["apps/website/page.tsx", "apps/server/web.ts"], pictures: 0 })).toEqual({
      hold: null,
      points: [],
    });
  });

  it("counts a list of files GitHub cut short as changing a screen", () => {
    expect(held({ files: ["lib/a.ts"], complete: false, pictures: 0 }).hold).toBe(NO_PICTURES_LINE);
  });
});
