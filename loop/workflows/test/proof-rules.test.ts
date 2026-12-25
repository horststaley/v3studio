// What may go to Aristotle, and how a proof's result reads.
import { describe, expect, it } from "vite-plus/test";

import "./globals.ts";
import {
  contentProblems,
  mergeLine,
  pathProblems,
  provable,
  proofPrompt,
  refutedPoints,
  resultComment,
  resultLine,
  scrub,
  secretsIn,
  sendable,
  since,
} from "../lib/proof.ts";

// Every fake credential here is built from parts, so no whole one is in the source.
const pem = (line: string) => `-----${line} PRIVATE KEY-----`;

const result = {
  status: "COMPLETE",
  updated: null,
  summary: "Assumes n < 8.",
  url: "https://aristotle.test/p-1",
  properties: [
    { id: "1", mark: "3", name: "in_bounds", outcome: "proved" as const, why: "" },
    {
      id: "2",
      mark: "2",
      name: "no_overflow",
      outcome: "refuted" as const,
      why: "n = 2^31 - 1 overflows",
    },
    {
      id: "3",
      mark: "6",
      name: "terminates",
      outcome: "unresolved" as const,
      why: "OUT_OF_BUDGET",
    },
  ],
};

describe("what goes to Aristotle", () => {
  it("has something to prove only in C, C++, Rust or Verilog", () => {
    expect(provable(["a.ts", "README.md", "x.py"])).toBe(false);
    for (const path of ["src/a.c", "a.cpp", "lib.rs", "top.sv", "fifo.v", "include/a.h"]) {
      expect(provable([path])).toBe(true);
    }
  });

  it("takes sources, headers and the build files they need", () => {
    expect(
      pathProblems(
        ["src/ring.c", "crates/q/src/lib.rs"],
        ["src/ring.h", "Makefile", "crates/q/Cargo.toml", "CMakeLists.txt", "rtl/aristotle.f"],
        ["src/ring.c"],
      ),
    ).toEqual([]);
  });

  it("refuses by name: outside the repo, credential-shaped, other kinds, named twice", () => {
    expect(
      pathProblems(
        ["src/ring.c", "../etc/passwd.c", "/abs/a.c", "src/./a.c"],
        [
          "src/.env",
          "id_rsa",
          "certs/server.pem",
          ".ssh/config.h",
          "deploy/.env/keys.h",
          "docs/a.md",
          "src/ring.c",
        ],
        ["src/ring.c"],
      ),
    ).toEqual([
      '"../etc/passwd.c": not a path inside the repo',
      '"/abs/a.c": not a path inside the repo',
      '"src/./a.c": not a path inside the repo',
      "src/.env: named like a file that holds a credential",
      "id_rsa: named like a file that holds a credential",
      "certs/server.pem: named like a file that holds a credential",
      ".ssh/config.h: named like a file that holds a credential",
      "deploy/.env/keys.h: named like a file that holds a credential",
      "docs/a.md: not C, C++, Rust or Verilog, nor a build file they need",
      "src/ring.c: named twice",
    ]);
  });

  it("needs a file the PR changes and a source, and at most 50 files", () => {
    expect(pathProblems(["src/old.c"], [], ["src/new.c"])).toEqual([
      "none of the files to prove is one this pull request changes",
    ]);
    expect(pathProblems(["src/ring.h"], [], ["src/ring.h"])).toEqual([
      "no C, C++, Rust or Verilog source among them",
    ]);
    const many = Array.from({ length: 51 }, (_, index) => `src/f${index}.c`);
    expect(pathProblems(many, [], many)).toEqual(["51 files, more than 50"]);
  });

  it("names the kind of secret a file holds, never its text", () => {
    const token = `ghp_${"x".repeat(36)}`;
    const problems = contentProblems("src/a.c", `const char *t = "${token}";`);
    expect(problems).toEqual(["src/a.c: holds text shaped like a GitHub token"]);
    expect(problems.join()).not.toContain(token);
    expect(
      secretsIn(
        [
          pem("BEGIN RSA"),
          `sk-ant-api03-${"a".repeat(30)}`,
          `AKIA${"A".repeat(16)}`,
          `arstl_${"k".repeat(20)}`,
          `glpat-${"a".repeat(20)}`,
          `xoxe-${"1".repeat(12)}`,
          `xapp-${"1".repeat(12)}`,
          `glrt-${"a".repeat(20)}`,
          `GOCSPX-${"a".repeat(20)}`,
          [`eyJ${"h".repeat(12)}`, `eyJ${"p".repeat(12)}`, "s".repeat(30)].join("."),
        ].join("\n"),
      ),
    ).toEqual([
      "a private key",
      "a GitLab token",
      "an Anthropic key",
      "an AWS key",
      "a Slack token",
      "a Google key",
      "an Aristotle key",
      "a JSON web token",
    ]);
    expect(secretsIn("int ring_push(struct ring *r, int v);")).toEqual([]);
    // Each pattern on its own, where one kind would hide another.
    for (const [text, kind] of [
      [`xoxd-${"a%2F".repeat(4)}`, "a Slack token"],
      [`glrt-${"a".repeat(20)}`, "a GitLab token"],
      [`glffct-${"a".repeat(20)}`, "a GitLab token"],
      [`_gitlab_session=${"0".repeat(32)}`, "a GitLab token"],
      [`whsec_${"a".repeat(24)}`, "a Stripe key"],
    ] as const) {
      expect(secretsIn(text)).toEqual([kind]);
    }
    // A NUL inside a token doesn't hide it, in a file, the prompt or an answer.
    const split = `ghp_${"x".repeat(15)}\u0000${"x".repeat(21)}`;
    expect(secretsIn(split)).toEqual(["a GitHub token"]);
    expect(secretsIn(sendable(split))).toEqual(["a GitHub token"]);
    expect(scrub(`a ${split} b`)).toBe("a [removed] b");
  });

  it("scrubs secret-shaped text from what the CLI says", () => {
    expect(scrub(`bad key arstl_${"k".repeat(20)} refused`)).toBe("bad key [removed] refused");
    expect(scrub(`a\n${pem("BEGIN")}\nMIIEvQ\n${pem("END")}\nb`)).toBe("a\n[removed]\nb");
    expect(scrub(`a ${pem("BEGIN RSA")}\nMIIEvQ`)).toBe("a [removed]");
  });

  it("asks for the properties at the exact commit, and says why", () => {
    const prompt = proofPrompt(
      { repo: "o/r", pr: 7, head: "a".repeat(40), ticket: "GEN-1" },
      {
        files: ["src/ring.c"],
        context: ["src/ring.h"],
        properties: ["never writes past data", "head stays below 8"],
        why: "It indexes an array.",
      },
    );
    expect(prompt).toContain(`src/ring.c, as they are at commit ${"a".repeat(40)} of o/r`);
    expect(prompt).toContain("1. never writes past data\n2. head stays below 8");
    expect(prompt).toContain("Why: It indexes an array.");
  });
});

describe("how a result reads", () => {
  it("says in a line what was proved, refuted and left open", () => {
    expect(resultLine(result)).toBe(
      "Aristotle proved 1, refuted 1 and left 1 unresolved of 3 properties.",
    );
    expect(resultLine({ ...result, status: "OUT_OF_BUDGET" })).toBe(
      "Aristotle proved 1, refuted 1 and left 1 unresolved of 3 properties. The run ended out of budget.",
    );
  });

  it("puts each property under its outcome, with the summary's assumptions and the run's page", () => {
    const comment = resultComment({ head: "b".repeat(40), files: ["src/a.c"] }, result);
    expect(comment).toContain(
      "**Proved**, under the assumptions in Aristotle's summary below:\n- in_bounds",
    );
    expect(comment).toContain("**Refuted**:\n- no_overflow: n = 2^31 - 1 overflows");
    expect(comment).toContain("**Unresolved**, so not verified:\n- terminates: OUT_OF_BUDGET");
    expect(comment).toContain("Nothing beyond these properties was verified.");
    expect(comment).toContain("The run on Aristotle: https://aristotle.test/p-1");
    expect(comment).toContain("```text\nAssumes n < 8.\n```");
  });

  it("keeps the comment well under GitHub's limit, however many properties the run has", () => {
    const many = Array.from({ length: 400 }, (_, n) => ({
      id: String(n),
      mark: "2",
      name: `p${n}_${"n".repeat(190)}`,
      outcome: "refuted" as const,
      why: "w".repeat(1000),
    }));
    const comment = resultComment(
      { head: "b".repeat(40), files: ["src/a.c"] },
      { ...result, summary: "s".repeat(6000), properties: many },
    );
    expect(comment.length).toBeLessThan(60_000);
    expect(comment).toContain("- and 375 more, on Aristotle");
  });

  it("tells a continued project's results apart from those that read as before it", () => {
    // in_bounds reads as before; no_overflow is new; terminates reads as before, but the run's
    // events say it changed it.
    const view = since(
      result,
      [
        { id: "1", mark: "3" },
        { id: "3", mark: "6" },
      ],
      ["3"],
    );
    expect(view.properties.map((property) => property.name)).toEqual(["no_overflow", "terminates"]);
    expect(view.earlier?.map((property) => property.name)).toEqual(["in_bounds"]);
    expect(resultLine(view)).toBe(
      "Aristotle proved 0, refuted 1 and left 1 unresolved of 2 properties. 1 proved maybe on an earlier version of the code.",
    );
    // The merge question's title, which is cut at 200 characters, says how the run ended first.
    expect(mergeLine({ ...view, status: "OUT_OF_BUDGET" })).toBe(
      "Aristotle: run ended out of budget; 0 proved, 1 refuted, 1 unresolved; 1 more maybe on an earlier version.",
    );
    // Even with long counts and a long ending, the whole line fits the title after its words.
    const of = (outcome: "proved" | "refuted" | "unresolved") =>
      Array.from({ length: 999 }, (_, n) => ({ ...result.properties[0]!, id: `${n}`, outcome }));
    const longest = mergeLine({
      ...result,
      status: "COMPLETE_WITH_ERRORS",
      properties: [...of("proved"), ...of("refuted"), ...of("unresolved")],
      earlier: of("refuted"),
    });
    expect(
      `Merge GEN-12345's PR? The gate needs your answer. ${longest}`.length,
    ).toBeLessThanOrEqual(200);
    expect(longest).toMatch(
      /^Aristotle: run ended complete with errors; .*, 999 of them refuted\.$/,
    );
    const comment = resultComment({ head: "b".repeat(40), files: ["src/a.c"] }, view);
    expect(comment).toContain("This proof continued the Aristotle project of an earlier one");
    expect(comment).toContain(
      "**Maybe on an earlier version of the code**: these read as they did before this proof, so Aristotle may not have checked them again at this commit:\n- in_bounds: proved",
    );
    // A refutation that reads as before isn't sent back as newly found.
    const stale = since(result, [{ id: "2", mark: "2" }], []);
    expect(refutedPoints(stale)).toEqual([]);
    expect(resultLine(stale)).toContain("1 refuted maybe on an earlier version of the code.");
  });

  it("sends each refuted property back as a point", () => {
    expect(refutedPoints(result)).toEqual([
      { summary: "The property no_overflow doesn't hold: n = 2^31 - 1 overflows" },
    ]);
    // As many as the comment lists, and how many more.
    const many = Array.from({ length: 30 }, (_, n) => ({
      ...result.properties[1]!,
      id: `${n}`,
      name: `p${n}`,
    }));
    const points = refutedPoints({ ...result, properties: many });
    expect(points).toHaveLength(26);
    expect(points.at(-1)).toEqual({ summary: "Aristotle refuted 5 more properties, on Aristotle" });
  });
});
