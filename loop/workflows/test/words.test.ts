import { describe, expect, it } from "vite-plus/test";

import { fixOutcome, knownLimits, picturesOutcome } from "../lib/words.ts";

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

describe("a fix step's outcome", () => {
  it("names each finding by its first words, cut at a word's end, then gives the answer", () => {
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
        "KIMI, “The head can move while the…”: not a real problem. The fix commit is what the next round reviews.",
        "GLM, “Rename it.”: fixed. Renamed.",
        "GLM, “loop/workflows/lib/a-very-long-p…”: no answer.",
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
    expect(points[10]).toBe("KIMI, “Point 11.”: fixed. Done.");
    expect(points[11]).toBe("3 more points: the next round's reviewers get each with its answer");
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
      text: "A reviewer who can read images looked at the screens",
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
