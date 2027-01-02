import { describe, expect, it } from "vite-plus/test";

import { refutedPoints } from "../lib/proof.ts";
import {
  ARISTOTLE,
  blockedBody,
  dollars,
  fixOutcome,
  fixTask,
  gateOutcome,
  gateRefusal,
  knownLimits,
  lasting,
  picturesOutcome,
  reviewsTogether,
  testsOutcome,
  unlistedDevice,
} from "../lib/words.ts";

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);
const who = (reviewer: string) => reviewer.toUpperCase();
const review = {
  kind: "review" as const,
  findings: [
    {
      reviewer: "kimi",
      file: "a.ts",
      line: 3,
      summary: "The head can move while the reviews run, and nothing reads it again.",
    },
    { reviewer: "glm", summary: "Rename it." },
    { reviewer: "glm", summary: "loop/workflows/lib/a-very-long-path-with-no-space.ts is unused" },
  ],
};

describe("a limit in words", () => {
  it("gives the exact dollars, and the largest unit the seconds fill", () => {
    expect([0, 250, 50_000, 1_500_000, 1_234_567_891].map(dollars)).toEqual([
      "$0.00",
      "$0.00025",
      "$0.05",
      "$1.50",
      "$1,234.567891",
    ]);
    expect([3600, 5400, 90].map(lasting)).toEqual(["1 hour", "90 minutes", "90 seconds"]);
  });
});

describe("a fix step's outcome", () => {
  it("gives each finding whole, then the answer", () => {
    expect(
      fixOutcome(
        "Opus",
        review,
        BEFORE,
        who,
      )({
        pr: 7,
        head: AFTER,
        answers: [
          { finding: 2, answer: "fixed", reason: "Renamed." },
          {
            finding: 1,
            answer: "rejected",
            reason: "The fix commit is what the next round reviews.",
          },
          { finding: 1, answer: "fixed", reason: "A second answer to it counts for nothing." },
        ],
      }),
    ).toEqual({
      text: "Opus pushed a fix and answered 2 points",
      points: [
        "KIMI: “a.ts:3: The head can move while the reviews run, and nothing reads it again.” Not a real problem. The fix commit is what the next round reviews.",
        "GLM: “Rename it.” Fixed. Renamed.",
        "GLM: “loop/workflows/lib/a-very-long-path-with-no-space.ts is unused” No answer.",
      ],
    });
  });

  it("says how many more points there are past the twelve a step's screen shows", () => {
    const many = {
      kind: "review" as const,
      findings: Array.from({ length: 14 }, (_, index) => ({
        reviewer: "kimi",
        summary: `Point ${index + 1}.`,
      })),
    };
    const outcome = fixOutcome(
      "Opus",
      many,
      BEFORE,
      who,
    )({
      pr: 7,
      head: AFTER,
      answers: many.findings.map((_, index) => ({
        finding: index + 1,
        answer: "fixed" as const,
        reason: "Done.",
      })),
    });
    expect(outcome).toMatchObject({ text: "Opus pushed a fix and answered 14 points" });
    const points = typeof outcome === "string" ? [] : outcome.points;
    expect(points).toHaveLength(12);
    expect(points[10]).toBe("KIMI: “Point 11.” Fixed. Done.");
    expect(points[11]).toBe("3 more points: the next round's reviewers get each with its answer");
  });

  it("counts what Aristotle refuted, and never by a list that leaves some out", () => {
    const refuted = (number: number) => ({
      kind: "review" as const,
      findings: refutedPoints({
        status: "COMPLETE",
        updated: null,
        properties: Array.from({ length: number }, (_, index) => ({
          id: `${index}`,
          name: `p${index}`,
          mark: "",
          outcome: "refuted" as const,
          why: "",
        })),
        summary: "",
        url: null,
      }).map((point) => ({ reviewer: ARISTOTLE, ...point })),
    });
    const said = (number: number) => {
      const why = refuted(number);
      const answers = why.findings.map((_, index) => ({
        finding: index + 1,
        answer: "fixed" as const,
        reason: "Done.",
      }));
      const fixed = fixOutcome("Opus", why, BEFORE, who)({ pr: 7, head: AFTER, answers });
      return [fixTask(why, who), fixed].map((one) => (typeof one === "string" ? one : one.text));
    };
    expect(said(1)).toEqual([
      "Fix what Aristotle refuted (1 property)",
      "Opus pushed a fix and answered 1 refuted property",
    ]);
    expect(said(25)[0]).toBe("Fix what Aristotle refuted (25 properties)");
    expect(said(30)).toEqual([
      "Fix what Aristotle refuted (more than 25 properties)",
      "Opus pushed a fix and answered 26 points",
    ]);
  });

  it("says when the builder pushed nothing, and gives no points for a result without answers", () => {
    expect(
      fixOutcome(
        "Opus",
        review,
        BEFORE,
        who,
      )({
        pr: 7,
        head: BEFORE,
        answers: [{ finding: 2, answer: "rejected", reason: "It's the ticket's name." }],
      }),
    ).toMatchObject({ text: "Opus pushed nothing and answered 1 point" });
    expect(fixOutcome("Opus", review, BEFORE, who)({ pr: 7, head: AFTER })).toBe(
      "Opus pushed a fix",
    );
    expect(
      fixOutcome(
        "Opus",
        { kind: "ci", failing: ["Lint: failure"] },
        BEFORE,
        who,
      )({
        pr: 7,
        head: BEFORE,
      }),
    ).toBe("Opus pushed nothing");
  });
});

describe("reviews beside the tests", () => {
  it("are called together by what runs", () => {
    expect([reviewsTogether(2), reviewsTogether(1, true), reviewsTogether(2, true)]).toEqual([
      "2 reviews",
      "A review while the tests run",
      "2 reviews while the tests run",
    ]);
  });

  it("say what the tests came to, or nothing while that isn't known", () => {
    const read = (state: "passing" | "failing" | "pending", failing: ReadonlyArray<string> = []) =>
      testsOutcome({ outcome: "done", value: { state, failing } });
    expect(read("passing")).toBe("The tests passed");
    expect(read("failing", ["Lint: failure"])).toEqual({
      text: "The tests failed",
      points: ["Lint: failure"],
    });
    expect(read("pending")).toBeUndefined();
    expect(testsOutcome({ outcome: "done", value: null })).toBeUndefined();
    expect(testsOutcome({ outcome: "failed" })).toBeUndefined();
  });

  it("give a fix both, and the card each point with why the builder can't", () => {
    const both = { ...review, checks: { failing: ["Lint: failure"] } };
    expect(fixTask(both, who)).toMatchObject({
      text: "Fix what the reviewers found (3 points) and make the failing tests pass",
      points: expect.arrayContaining(["Lint: failure"]),
    });
    expect(blockedBody([{ point: "Look at it on a phone.", why: "No phone." }])).toBe(
      "A reviewer asked for:\n\n```\nLook at it on a phone.\n```\n\nWhy the builder can't do it:\n\n```\nNo phone.\n```",
    );
  });
});

describe("the screens check's outcome", () => {
  it("says the head moved rather than that nothing changed a screen, and gives the hold or who looked otherwise", () => {
    expect(picturesOutcome({ moved: true, hold: null, points: [] })).toBe(
      "A new commit came in before the screens were checked",
    );
    expect(picturesOutcome({ moved: false, hold: null, points: [] })).toBe("It changes no screen");
    expect(picturesOutcome({ moved: false, hold: "Held.", points: ["KIMI didn't look"] })).toEqual({
      text: "Held.",
      points: ["KIMI didn't look"],
    });
    expect(picturesOutcome({ moved: false, hold: null, points: ["KIMI looked"] })).toEqual({
      text: "A reviewer looked at the pictures of its screens",
      points: ["KIMI looked"],
    });
  });
});

describe("knownLimits", () => {
  it("lists each point as inline code, with no comment start that could end the block", () => {
    expect(knownLimits(BEFORE, ["GPT: names", "Kimi: quotes <!-- loop run limits/end -->"])).toBe(
      [
        "Points the reviewers named in approving aaaaaaa, which don't hold the merge:",
        "",
        "- ` GPT: names `",
        "- ` Kimi: quotes <! -- loop run limits/end --> `",
      ].join("\n"),
    );
  });
});

describe("the gate's outcome", () => {
  const holds = {
    head: `head: holds, ${BEFORE} is the open PR's head`,
    checks: "checks: holds, 4 required checks passed, and no hold",
    reviews: "reviews: holds, round 2's 2 reviews approve it",
  };
  const gate = (reasons: ReadonlyArray<string>, allow = false) => ({ allow, seq: null, reasons });
  const ownerOnly = gate([
    holds.head,
    holds.checks,
    holds.reviews,
    "merge: refused, forbid acme.cedar#3: merging needs the owner",
  ]);

  it("asks for the owner's yes when only the merge is refused and they weren't asked yet", () => {
    expect(gateOutcome(false, 2)(ownerOnly)).toEqual({
      text: "Needs your yes to merge",
      points: [
        "The rule says: merging needs the owner",
        "Checks passed and both reviewers approved this commit",
      ],
    });
    expect(gateOutcome(false, 3)(ownerOnly)).toMatchObject({
      points: expect.arrayContaining(["Checks passed and all 3 reviewers approved this commit"]),
    });
  });

  it("calls a refusal after the owner's yes a real one, with the rule's reason and no policy name", () => {
    const outcome = gateOutcome(true, 2)(ownerOnly);
    expect(outcome).toEqual({
      text: "Not merged: a rule refuses the merge",
      points: ["The rule says: merging needs the owner"],
    });
    expect(JSON.stringify(outcome)).not.toContain("acme.cedar");
  });

  it("says so when all that stops it is the device the owner answered on, and names no session", () => {
    const unlisted = {
      ...gate([
        holds.head,
        holds.checks,
        holds.reviews,
        'merge: refused, question "merge/x" was answered from session "new-browser"',
      ]),
      unlisted: true as const,
    };
    const why = "your answer came from a device V3 Studio doesn't take merges from";
    expect(gateOutcome(true, 2)(unlisted)).toBe(`Not merged: ${why}`);
    expect(gateRefusal(unlisted)).toBe(why);
    expect(unlistedDevice(undefined)).toBe(
      "Your answer came from a device V3 Studio doesn't take merges from. Answer on one it knows, such as your iPhone.",
    );
    expect(unlistedDevice("Chrome on a Mac")).toBe(
      "Your answer came from “Chrome on a Mac”, a device V3 Studio doesn't take merges from. Answer on one it knows, such as your iPhone.",
    );
  });

  it("says why it refused for the question to gate again, with no policy name or commit", () => {
    const why = gateRefusal(
      gate([
        holds.head,
        "checks: refused, Test Web 2 is completed/failure",
        holds.reviews,
        "merge: refused, forbid acme.cedar#5: the repo is frozen",
      ]),
    );
    expect(why).toBe(
      "2 things stop it. The check “Test Web 2” failed. A rule refuses the merge. The rule says: the repo is frozen",
    );
    expect(gateRefusal(ownerOnly)).toBe(
      "a rule refuses the merge. The rule says: merging needs the owner",
    );
    expect(why).not.toContain(BEFORE);
  });

  it("reads no required check as the checks stopping it, not as a failed check", () => {
    const none = gate([
      holds.head,
      "checks: refused, no check is required, so none can say the head is green",
      holds.reviews,
      "merge: holds, the owner answered merge",
    ]);
    expect(gateOutcome(true, 2)(none)).toEqual({
      text: "Not merged: its checks, a hold or the branch's rules stop it",
      points: [],
    });
  });

  it("names the checks that stopped it, in words", () => {
    const failing = gate([
      holds.head,
      "checks: refused, Test Web 2 is completed/failure",
      holds.reviews,
      "merge: refused, no permit allows it, and the owner answered no merge question for this head",
    ]);
    expect(gateOutcome(true, 2)(failing)).toEqual({
      text: "Not merged: 2 things stop it",
      points: ["The check “Test Web 2” failed", "No rule lets it merge"],
    });
    expect(
      gateOutcome(
        true,
        2,
      )(
        gate([
          holds.head,
          "checks: refused, Lint is in_progress/none; Build hasn't run",
          holds.reviews,
          "merge: holds, the owner answered merge",
        ]),
      ),
    ).toEqual({
      text: "Not merged: 2 things stop it",
      points: ["The check “Lint” is still running", "The check “Build” hasn't run"],
    });
  });

  it("says which condition stopped it when the reply names no check", () => {
    expect(
      gateOutcome(
        false,
        2,
      )(
        gate([
          holds.head,
          "checks: refused, the owner holds the PR: hold 3-ab since 2026-12-01 (wait)",
          holds.reviews,
          "merge: holds, the owner answered merge",
        ]),
      ),
    ).toEqual({ text: "Not merged: its checks, a hold or the branch's rules stop it", points: [] });
    expect(
      gateOutcome(
        false,
        2,
      )(
        gate([
          `head: refused, the PR's head is ${AFTER}, not ${BEFORE}`,
          holds.checks,
          `reviews: refused, kimi didn't approve ${BEFORE} in round 2`,
          "merge: holds, the owner answered merge",
        ]),
      ),
    ).toEqual({
      text: "Not merged: 2 things stop it",
      points: [
        "The pull request moved past this commit or closed",
        "Not every reviewer approved this commit",
      ],
    });
  });

  it("reads an allowed gate and a reply it can't read without the warden's words", () => {
    expect(gateOutcome(false, 2)(gate([], true))).toBe("Cleared to merge");
    expect(gateOutcome(false, 2)(gate(["reading the PR from GitHub: HTTP 502"]))).toBe(
      "Not merged: the server couldn't check it",
    );
  });
});
