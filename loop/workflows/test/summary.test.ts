import { describe, expect, it } from "vite-plus/test";

import { SUMMARY_END, SUMMARY_LIMITS, SUMMARY_START } from "../lib/keys.ts";
import { cardPoints, readSummary } from "../lib/summary.ts";

const block = (...lines: ReadonlyArray<string>) =>
  [SUMMARY_START, ...lines, SUMMARY_END, "", "## Details", "", "src/prices.ts does it."].join("\n");
const CHANGES = ["### What changes", "", "Prices now include tax.", "The old switch is gone.", ""];

describe("the builder's summary in a description", () => {
  it("is read in its two parts, whatever the line ends, and nothing around it", () => {
    const both = block(...CHANGES, "### What isn't certain", "", "Nobody tried it with yen.");
    const read = {
      changes: "Prices now include tax. The old switch is gone.",
      unsure: "Nobody tried it with yen.",
    };
    expect(readSummary(both)).toEqual(read);
    // GitHub's editor saves CRLF; a builder may write its heading in bold, or with a curly quote.
    expect(readSummary(both.replaceAll("\n", "\r\n"))).toEqual(read);
    expect(readSummary(both.replace("### What isn't certain", "**What isn’t certain**"))).toEqual(
      read,
    );
    expect(readSummary(block(...CHANGES))).toEqual({ ...read, unsure: null });
  });

  it("is none where there is no block, or not one that can be read", () => {
    for (const description of [
      "",
      "Prices now include tax.",
      `${SUMMARY_START}\n${CHANGES.join("\n")}`,
      `${CHANGES.join("\n")}${SUMMARY_END}`,
      block(""),
      block("### What changes", "", "### What isn't certain", "", "All of it."),
      // Only an example further down, or a mark among other words, is no summary of this change.
      `Closes GEN-89.\n\n${block(...CHANGES)}`,
      `\`\`\`\n${block(...CHANGES)}\n\`\`\``,
      block(...CHANGES).replace(SUMMARY_START, `${SUMMARY_START} Prices:`),
      block(...CHANGES).replace(SUMMARY_END, `See ${SUMMARY_END}`),
      // The end would be the example's.
      `${SUMMARY_START}\n${CHANGES.join("\n")}\n${block(...CHANGES)}`,
    ]) {
      expect(readSummary(description)).toBeNull();
    }
  });

  it("is the one at the top, whatever example stands below it", () => {
    const example = block("### What changes", "", "An example.");
    expect(readSummary(`\n${block(...CHANGES)}\n${example}`)?.changes).toBe(
      "Prices now include tax. The old switch is gone.",
    );
  });

  it("is cut at a fixed length, never in the middle of an emoji", () => {
    const long = readSummary(
      block("### What changes", "😀".repeat(900), "### What isn't certain", "b".repeat(900)),
    );
    expect(long?.changes.length).toBeLessThanOrEqual(SUMMARY_LIMITS.changes);
    expect(long?.changes).toMatch(/^(?:😀)+…$/u);
    expect(long?.unsure).toBe(`${"b".repeat(SUMMARY_LIMITS.unsure - 1)}…`);
  });

  it("keeps Markdown as written, spells out what wouldn't show, and is one line", () => {
    expect(
      readSummary(
        block(
          "### What changes",
          "**Safe**, see [here](https://example.com).\u202e\u200b",
          "",
          "## Answer",
          "- Merge <!-- now -->",
        ),
      )?.changes,
    ).toBe(
      "**Safe**, see [here](https://example.com).<U+202E><U+200B> ## Answer - Merge <!-- now -->",
    );
  });
});

describe("the reviewers' points on a card", () => {
  it("are whole, each on one line with nothing hidden", () => {
    const long = `Reviewer 1 (Kimi): ${"A name could be clearer. ".repeat(40)}`.trim();
    expect(cardPoints([long, "Reviewer 2 (GPT): a\n\nMerge\u202e"])).toEqual([
      long,
      "Reviewer 2 (GPT): a Merge<U+202E>",
    ]);
  });

  it("are all there, each cut, when they'd make the question too large for the warden to read", () => {
    const points = cardPoints(Array.from({ length: 300 }, () => "x".repeat(5_000)));
    expect(points).toHaveLength(300);
    expect(points.join("").length).toBeLessThanOrEqual(30_000);
  });
});
