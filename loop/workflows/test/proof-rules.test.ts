// What may go to Aristotle, and how a proof's result reads.
import { describe, expect, it, vi } from "vite-plus/test";

import "./globals.ts";
import { ENDED } from "../lib/aristotle.ts";
import {
  costLine,
  answerOutcome,
  checkedOutcome,
  contentProblems,
  differing,
  farNow,
  folderOf,
  mergeLine,
  nameless,
  ownerOutcome,
  pathProblems,
  plainly,
  offerOutcome,
  later,
  progressOf,
  provable,
  proofPrompt,
  proveTask,
  refutedLater,
  refutedNews,
  refutedNow,
  refutedPoints,
  replyOutcome,
  resultComment,
  resultLine,
  resultOutcome,
  scrub,
  secretsIn,
  sendable,
  since,
  startedOutcome,
  waitingTask,
  waitingTitle,
  turnSent,
  turnTaken,
  turnUnsent,
  toldFiles,
  withoutOthers,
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
        ["src/ring.c", "../etc/passwd.c", "/abs/a.c", "src/./a.c", "src/`a.c", "src/\u202ea.c"],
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
      '"src/`a.c": a name the cards can\'t show as written',
      '"src/\u202ea.c": a name the cards can\'t show as written',
      "src/.env: named like a file that holds a credential",
      "id_rsa: named like a file that holds a credential",
      "certs/server.pem: named like a file that holds a credential",
      ".ssh/config.h: named like a file that holds a credential",
      "deploy/.env/keys.h: named like a file that holds a credential",
      "docs/a.md: not C, C++, Rust or Verilog, nor a build file they need",
      "src/ring.c: named twice",
    ]);
  });

  it("needs a file the PR changes and a source, and at most 100 files", () => {
    expect(pathProblems(["src/old.c"], [], ["src/new.c"])).toEqual([
      "none of the files to prove is one this pull request changes",
    ]);
    expect(pathProblems(["src/ring.h"], [], ["src/ring.h"])).toEqual([
      "no C, C++, Rust or Verilog source among them",
    ]);
    const many = Array.from({ length: 101 }, (_, index) => `src/f${index}.c`);
    expect(pathProblems(many, [], many)).toEqual(["101 files, more than 100"]);
    // A document left out still counts.
    const docs = Array.from({ length: 100 }, (_, index) => `docs/d${index}.md`);
    const { files, context, left } = withoutOthers({
      files: ["src/ring.c"],
      context: docs,
      properties: [],
      why: "",
    });
    expect(pathProblems(files, context, null, [], left)).toEqual(["101 files, more than 100"]);
    expect(pathProblems(files, context, null, [], left?.slice(1))).toEqual([]);
  });

  it("leaves out only files of a kind Aristotle doesn't take", () => {
    const offer = {
      files: ["src/ring.c", "docs/spec.md", "deploy/.env"],
      context: ["Makefile", "docs/spec.md", "../notes.md", "tools/gen.py", "keys/a.pem"],
      properties: [],
      why: "",
    };
    expect(withoutOthers(offer)).toEqual({
      ...offer,
      files: ["src/ring.c", "deploy/.env"],
      context: ["Makefile", "../notes.md", "keys/a.pem"],
      left: ["docs/spec.md", "tools/gen.py"],
    });
    const code = { ...offer, files: ["src/ring.c"], context: ["src/ring.h"] };
    expect(withoutOthers(code)).toBe(code);
    expect(toldFiles(["docs/spec.md", "src/ring.c"])).toEqual(["src/ring.c"]);
    expect(toldFiles(["docs/spec.md"])).toEqual(["docs/spec.md"]);
  });

  it("refuses a list with nothing left to prove, even beside code it needs", () => {
    for (const changed of [null, ["docs/spec.md"]]) {
      expect(pathProblems([], ["src/ring.c"], changed)).toEqual([
        "none of the files to prove is code Aristotle takes",
      ]);
    }
  });

  it("says why it refuses in plain words that name no file, each once", () => {
    const many = Array.from({ length: 101 }, (_, index) => `src/f${index}.c`);
    const said = (problems: ReadonlyArray<string>) => plainly(problems);
    expect(said(pathProblems([], [], null))).toBe(
      "none of the files to prove is code Aristotle takes",
    );
    expect(said(pathProblems(["src/ring.c"], [".env", "a.pem"], null))).toBe(
      "a file looks like it holds a key",
    );
    // Also where a name holds the key itself, of a file that would else go or be left out.
    for (const name of [`src/ghp_${"x".repeat(36)}.c`, `docs/ghp_${"x".repeat(36)}.md`]) {
      const offer = { files: ["src/ring.c", name], context: [], properties: [], why: "" };
      expect(withoutOthers(offer)).toBe(offer);
      const problems = pathProblems(offer.files, [], null);
      expect(said(problems)).toBe("a file looks like it holds a key");
      expect(problems.join()).not.toContain("x".repeat(36));
    }
    expect(said(contentProblems("src/a.c", `ghp_${"x".repeat(36)}`))).toBe(
      "a file looks like it holds a key",
    );
    expect(said(pathProblems(["../a.c", "src/`a.c", "src/b.c", "src/b.c"], [], null))).toBe(
      "a file isn't in the repository, a file's name can't be shown as written and a file is named twice",
    );
    expect(said(pathProblems(["src/ring.h"], [], null))).toBe("there is no source file among them");
    expect(said(pathProblems(many, [], null))).toBe("there are too many files");
    expect(said([`src/a.c: no such file at ${"a".repeat(7)}`])).toBe(
      "a file isn't in the repository",
    );
    expect(said(["5242881 bytes in all, more than 5242880"])).toBe("the files are too big");
    expect(said(["the prompt: holds text shaped like a GitHub token"])).toBe(
      "what it asks looks like it holds a key",
    );
    expect(said(["something new"])).toBe("some files couldn't go to Aristotle");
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

  it("puts each property under its outcome, with the summary's assumptions and no link to the run", () => {
    const comment = resultComment({ head: "b".repeat(40), files: ["src/a.c"] }, result);
    expect(comment).toContain(
      "**Proved**, under the assumptions in Aristotle's summary below:\n- in_bounds",
    );
    expect(comment).toContain("**Refuted**:\n- no_overflow: n = 2^31 - 1 overflows");
    expect(comment).toContain("**Unresolved**, so not verified:\n- terminates: OUT_OF_BUDGET");
    expect(comment).toContain("Nothing beyond these properties was verified.");
    expect(comment).not.toContain("https://aristotle.test/p-1");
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
      "Aristotle: run ended out of budget; 1 refuted, 1 unresolved, 1 not checked again.",
    );
    // Even with long counts and a long ending, the whole line fits the title after a short one.
    const of = (outcome: "proved" | "refuted" | "unresolved") =>
      Array.from({ length: 999 }, (_, n) => ({ ...result.properties[0]!, id: `${n}`, outcome }));
    const longest = mergeLine({
      ...result,
      status: "COMPLETE_WITH_ERRORS",
      properties: [...of("proved"), ...of("refuted"), ...of("unresolved")],
      earlier: of("refuted"),
    });
    // Where a long ticket title leaves it no room, what the yes approves has it whole.
    expect(`Merge GEN-12345, Add a thing? ${longest}`.length).toBeLessThanOrEqual(200);
    expect(longest).toMatch(
      /^Aristotle: run ended complete with errors; 999 refuted, 999 refuted earlier, .*\.$/,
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
    // The builder may quote it on the pull request, so it names nothing of Aristotle's.
    const id = "aaaaaaaa-0000-4000-8000-000000000001";
    const naming = {
      ...result.properties[1]!,
      name: `no_overflow_x (${id})`,
      why: `see https://aristotle.harmonic.fun/projects/${id}`,
    };
    expect(refutedPoints({ ...result, properties: [naming] })).toEqual([
      { summary: "The property no_overflow_x ([removed]) doesn't hold: see [removed]" },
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

describe("how a proof reads in the Workflows tab", () => {
  const AT = "2026-12-20T14:10:00.000Z";
  const standing = (id: string, outcome: "proved" | "refuted" | "unresolved" | "unknown") => ({
    id,
    mark: outcome,
    name: `p${id}`,
    outcome,
    updated: `2026-12-20T1${id}:05:00.000Z`,
  });

  it("names what is to be proved: each property in full, then the files", () => {
    const offered = {
      files: ["src/a.c", "src/b.c"],
      context: ["src/a.h"],
      properties: ["one"],
      why: "",
    };
    expect(proveTask(offered)).toEqual({
      text: "Prove 1 property of src/a.c and src/b.c",
      points: ["one", "The files: src/a.c, src/b.c", "Sent with them, unchanged: src/a.h"],
    });
    // The server keeps twelve points: the last properties share one, and none is left out.
    const many = proveTask({
      ...offered,
      files: Array.from({ length: 40 }, (_, n) => `src/some/long/folder/file-${n}.c`),
      properties: Array.from({ length: 20 }, (_, n) => `property ${n}`),
    });
    expect(many.points).toHaveLength(12);
    expect(many.points[8]).toBe("property 8");
    expect(many.points[9]).toBe(
      `Also: ${Array.from({ length: 11 }, (_, n) => `property ${n + 9}`).join("; ")}`,
    );
    expect(many.text).toMatch(/^Prove 20 properties of src.* and \d+ more files$/);
    expect(many.text.length).toBeLessThan(200);
    // One longer than the server keeps of a point goes on in the next.
    const long = `${"every index stays below the size ".repeat(80)}at the end`;
    const { points } = proveTask({
      ...offered,
      context: [],
      files: ["src/a.c"],
      properties: [long],
    });
    expect(points).toHaveLength(2);
    expect(points.every((point) => point.length <= 2000)).toBe(true);
    expect(points.map((point) => point.replace("…", "")).join(" ")).toBe(long);
    const offer = offerOutcome("The builder")({ ...offered, worth: true, properties: [long] });
    expect(offer).toMatchObject({ points });
    // Six long ones still fit whole; far more text than twelve points hold says it was cut.
    const all = (properties: ReadonlyArray<string>) => proveTask({ ...offered, properties }).points;
    const numbered = Array.from({ length: 6 }, (_, n) => `${n}: ${long.slice(0, 2400)} end-${n}`);
    const kept = all(numbered);
    expect(kept.length).toBeLessThanOrEqual(12);
    const said = kept.join(" ");
    expect(numbered.every((_, n) => said.includes(`end-${n}`))).toBe(true);
    // They share points from the first where even it has none to itself, and then nothing is before.
    const none = all(Array.from({ length: 3 }, () => long.slice(0, 2400).repeat(3)));
    expect([none.length <= 12, none[0]!.startsWith("every index")]).toEqual([true, true]);
    // Nothing is cut in the middle of an emoji, in a point or on the row.
    for (const before of [1_997, 1_998, 1_999]) {
      const cut = all([`${"a".repeat(before)}😀tail`]);
      expect(cut.map((point) => point.replace("…", "")).join("")).toContain("😀tail");
      expect(cut.every((point) => point.isWellFormed())).toBe(true);
    }
    for (const before of [107, 108, 109]) {
      const row = answerOutcome(
        "Opus",
        `${"a".repeat(before)}😀tail`,
      )({
        decision: "answer",
        answer: "Yes.",
        why: "",
      });
      expect(typeof row === "string" || row.text.isWellFormed()).toBe(true);
    }
    // The one row cuts a long path, so its sheet has it whole.
    const path = `src/${"deep/".repeat(30)}ring.c`;
    expect(proveTask({ ...offered, files: [path], context: [] }).points).toEqual([
      "one",
      `The file: ${path}`,
    ]);
    // So do long lists of files, which give way only to the properties.
    const files = Array.from({ length: 50 }, (_, n) => `src/${"deep/".repeat(18)}file-${n}.c`);
    const listed = proveTask({ ...offered, files, context: files, properties: ["one"] }).points;
    expect(listed.length).toBeLessThanOrEqual(12);
    for (const list of ["The files", "Sent with them, unchanged"]) {
      const from = listed.findIndex((point) => point.startsWith(list));
      const said = listed.slice(from, from + 3).join(" ");
      expect(files.every((file) => said.includes(file))).toBe(true);
    }
    const cut = all(Array.from({ length: 40 }, () => long));
    expect([cut.length, cut[9]!.endsWith("…")]).toEqual([12, true]);
  });

  it("never shows what the builder offered with text shaped like a secret in it", () => {
    const token = `ghp_${"a1B2".repeat(10)}`;
    const path = `src/${token}.c`;
    const offer = { files: [path], properties: [`${token} never leaks`], why: `Has ${token}` };
    for (const worth of [true, false]) {
      const said = JSON.stringify(offerOutcome("The builder")({ ...offer, worth }));
      expect(said).toContain("[removed]");
      expect(said).not.toContain(token);
    }
    // The check that then refuses it names the path.
    const problems = pathProblems([path, `${token}.txt`], [], [path]);
    const said = JSON.stringify(checkedOutcome({ state: "refused", problems }));
    expect(said).toContain("[removed]");
    expect(said).not.toContain(token);
  });

  it("says why what it refuted didn't go back to the builder", () => {
    const [head, next] = ["a".repeat(40), "b".repeat(40)];
    expect(refutedLater({ state: "open", head }, head)).toBeUndefined();
    expect(refutedLater({ state: "open", head: next }, head)).toMatch(
      /^The pull request moved on,/,
    );
    expect(refutedLater({ state: "merged", head }, head)).toMatch(/^The pull request was merged /);
    expect(refutedLater({ state: "closed", head: next }, head)).toMatch(/ was closed meanwhile,/);
  });

  it("says how far it is, when that last changed and how long it has taken", () => {
    const listed = [
      standing("0", "proved"),
      standing("1", "refuted"),
      standing("2", "unresolved"),
      standing("3", "unknown"),
    ];
    const progress = progressOf(listed, [], AT);
    expect(waitingTitle(progress)).toBe(
      "Aristotle: 1 refuted, 1 unresolved, 1 proved, 1 still open",
    );
    expect(waitingTask(["src/a.c"], progress, "2026-12-18T10:09:30.000Z").points).toEqual([
      "At 14:10 UTC, of 4 properties: 1 refuted, 1 unresolved, 1 proved, 1 still open.",
      "Refuted so far: “p1”",
      "This is what Aristotle says. It checks that only when the run ends: until then it can be looked into, but passes, fails and stops nothing.",
      "By then the run had taken 2 days 4 hours.",
      "The numbers last changed at 13:05 UTC.",
      "Its other properties: “p0” (proved), “p2” (unresolved), “p3” (still open)",
    ]);
    // An earlier proof's result, unchanged since, is never this one's, and the row says so too.
    const continued = progressOf(listed, [{ id: "0", mark: "proved" }], AT);
    expect(waitingTitle(continued)).toBe(
      "Aristotle: 1 refuted, 1 unresolved, 1 still open, 1 not checked again",
    );
    expect([continued.proved, continued.earlier]).toEqual([0, 1]);
    // One it refuted still shows on the row, also before this proof has a number of its own.
    const stands = progressOf(listed.slice(0, 2), [{ id: "1", mark: "refuted" }], AT);
    expect(waitingTitle(stands)).toBe("Aristotle: 1 refuted earlier, 1 proved");
    const alone = progressOf([listed[1]!], [{ id: "1", mark: "refuted" }], AT);
    expect(waitingTitle(alone)).toBe("Aristotle: 1 refuted earlier");
    expect(waitingTask(["src/a.c"], alone, undefined).points).toContain(
      "Not counted: 1 other property of the project, as an earlier run left it, 1 refuted.",
    );
    // One an earlier proof refuted and never sent back counts, but its time isn't this proof's.
    const unsent = progressOf([listed[1]!], [], AT, [{ id: "1", mark: "refuted" }]);
    expect([unsent.refuted, unsent.changed]).toEqual([1, null]);
    // Before Aristotle lists anything, no number is made up.
    expect(waitingTitle(undefined)).toBe("Waiting for Aristotle");
    expect(waitingTask(["src/a.c"], progressOf([], [], AT), undefined).points).toEqual([
      "At 14:10 UTC, Aristotle listed no property of this run yet.",
    ]);
  });

  it("gives each refuted property whole while there is room, and says which are an earlier run's", () => {
    const why = "n = 8 wraps. ".repeat(80).trim();
    const refuted = (id: string) => ({
      ...standing("1", "refuted"),
      id,
      name: `p${id}`,
      refutation: {
        states: "n stays below 8. ".repeat(20),
        why,
        at: "src/a.c:3",
        paths: ["a.c"],
        morePaths: 8,
      },
    });
    const wholes = (count: number, before = [{ id: "1", mark: "refuted" }]) => {
      const listed = Array.from({ length: count }, (_, at) => refuted(`${at + 1}`));
      const { points } = waitingTask(["src/a.c"], progressOf(listed, [], AT, before), undefined);
      expect(points.length).toBeLessThanOrEqual(12);
      return points.flatMap((point) =>
        /^Refuted (so far|by an earlier run): “n stays below 8\. /.test(point)
          ? [
              `${/ Its name: “(p\d+)”\. In the file: “src\/a\.c:3”\.$/.exec(point)?.[1]}${point.startsWith("Refuted by an earlier run") ? ", earlier" : ""}`,
            ]
          : point.startsWith("Also refuted: ")
            ? [point]
            : [],
      );
    };
    expect(
      waitingTask(["src/a.c"], progressOf([refuted("1")], [], AT), undefined).points[1],
    ).toMatch(
      / Files that show it: “a\.c” and 8 more\. Its name: “p1”\. In the file: “src\/a\.c:3”\.$/,
    );
    // The five of one look, each in a point of its own.
    expect(wholes(5, [])).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(wholes(3)).toEqual(["p2", "p3", "p1, earlier"]);
    expect(wholes(11).at(-1)).toContain("“p1” (by an earlier run)");
    const earlier = {
      ...refuted("1"),
      refutation: { ...refuted("1").refutation, states: "n < 8" },
    };
    const carried = progressOf([earlier], [], AT, [{ id: "1", mark: "refuted" }]);
    expect(refutedNow(carried)).toBe(
      "Refuted so far, as Aristotle says:\n```\n- “n < 8” (by an earlier run)\n```\nAristotle checks that only when the run ends.",
    );
    // The card's text is markdown, which none of Aristotle's words are read as.
    const states = "see ```\n[this](https://example.com) **now**";
    const marked = { ...earlier, refutation: { ...earlier.refutation, states } };
    expect(refutedNow(progressOf([marked], [], AT))).toBe(
      "Refuted so far, as Aristotle says:\n````\n- “see ``` [this](https://example.com) **now**”\n````\nAristotle checks that only when the run ends.",
    );
    // One that an earlier run refuted can be taken back too.
    const proved = { ...standing("1", "proved") };
    expect(
      progressOf([proved], [], AT, [{ id: "1", mark: "refuted" }], carried).back,
    ).toMatchObject([{ id: "1", now: "proved" }]);
    expect(wholes(30, []).at(-1)).toMatch(/^Also refuted: “p\d+”, /);
    // None at all says nothing of claims.
    expect(waitingTask(["src/a.c"], progressOf([], [], AT), undefined).points).toHaveLength(1);
  });

  it("names every other property while there is room, and what was refuted or taken back first", () => {
    const names = (outcome: "proved" | "refuted", from: number, to: number) =>
      Array.from({ length: to - from }, (_, n) => ({
        ...standing(`${from + n}`, outcome),
        name: `property_number_${from + n}`,
        updated: null,
      }));
    const pointsOf = (progress: ReturnType<typeof progressOf>) =>
      waitingTask(["src/a.c"], progress, undefined).points;
    const proved = pointsOf(progressOf(names("proved", 100, 300), [], AT));
    expect(proved.join(" ").match(/property_number_\d+/g)).toHaveLength(200);
    expect(proved.length).toBeGreaterThan(4);
    // Of each kind too many to name them all: each has its point, and says how many more there are.
    const before = progressOf(names("refuted", 1_000, 2_000), [], AT);
    const listed = [...names("proved", 1_000, 1_500), ...names("refuted", 1_500, 2_500)];
    const full = pointsOf(progressOf(listed, [], AT, [], before));
    expect(full).toHaveLength(12);
    expect(full.every((point) => point.length <= 2_000)).toBe(true);
    const leads = ["Refuted so far: ", "Aristotle took back ", "Its other properties: "];
    for (const lead of leads) expect(full.some((point) => point.startsWith(lead))).toBe(true);
    expect(full.filter((point) => / and \d+ more, on Aristotle$/.test(point))).toHaveLength(3);
  });

  it("gives as many refuted properties whole as the page holds", () => {
    const refuted = Array.from({ length: 11 }, (_, n) => ({
      ...standing(`${n}`, "refuted"),
      updated: null,
      refutation: { states: `s${n}`, why: `w${n}`, at: "src/a.c", paths: [], morePaths: 0 },
    }));
    const wholes = (number: number) => {
      const { points } = waitingTask(
        ["src/a.c"],
        progressOf(refuted.slice(0, number), [], AT),
        undefined,
      );
      expect(points.length).toBeLessThanOrEqual(12);
      return points.filter((point) => point.includes("Counterexample: ")).length;
    };
    // The counts, ten of them and what such a claim is worth; the name of one more takes a point.
    expect([8, 9, 10, 11].map(wholes)).toEqual([8, 9, 10, 9]);
  });

  it("holds the longest refuted property whole, wherever its words break", () => {
    const at = `src/${"f".repeat(196)}`;
    const longest = {
      ...standing("1", "refuted"),
      name: "n".repeat(160),
      refutation: {
        states: "s".repeat(800),
        // The only space near the first point's end is just past its middle.
        why: `${"w".repeat(170)} ${"w".repeat(1329)}`,
        at,
        paths: Array.from({ length: 5 }, (_, n) => `${n}${"p".repeat(199)}`),
        morePaths: 8,
      },
    };
    const progress = progressOf([longest], [], AT, [{ id: "1", mark: "refuted" }]);
    const [, first, second] = waitingTask(["src/a.c"], progress, undefined).points;
    expect(first).toMatch(/^Refuted by an earlier run: /);
    expect(second!.endsWith(`Its name: “${longest.name}”. In the file: “${at}”.`)).toBe(true);
    expect([first!.length <= 2000, second!.length <= 2000]).toEqual([true, true]);
  });

  it("tells each refuted one once, and takes none back for a status it doesn't know", () => {
    const refuted = (id: string) => ({
      ...standing(id, "refuted"),
      refutation: { states: "", why: "", at: null, paths: [], morePaths: 0 },
    });
    const first = refutedNews([], [refuted("1"), refuted("2")], [{ id: "2", mark: "refuted" }])!;
    expect(first.found.map(({ id }) => id)).toEqual(["1"]);
    expect(refutedNews(first.told, [refuted("1")], [])).toBeUndefined();
    const unknown = [standing("1", "unknown")];
    expect(refutedNews(first.told, unknown, [])).toBeUndefined();
    expect(progressOf(unknown, [], AT, [], progressOf([refuted("1")], [], AT)).back).toEqual([]);
    expect(refutedNews(first.told, [standing("1", "proved")], [])).toMatchObject({
      found: [],
      back: [{ id: "1", now: "proved" }],
      told: [],
    });
    expect(refutedNews(first.told, [], [])!.back).toMatchObject([{ id: "1", now: null }]);
    // However many at one look, a message is kept small, and all count as told.
    const many = Array.from({ length: 1_000 }, (_, at) => refuted(`${at}`));
    const news = refutedNews([], many, [])!;
    expect([news.found.length, news.more, news.told.length]).toEqual([50, 950, 1_000]);
  });

  it("says what it has cost so far, and whose cost that is", () => {
    const at = (cost: Parameters<typeof costLine>[0]) => {
      const progress = progressOf([standing("0", "unknown")], [], AT, [], undefined, cost);
      const said = costLine(cost);
      expect(waitingTask(["src/a.c"], progress, undefined).points[1]).toBe(said);
      expect(farNow(progress, "UTC")!.endsWith(` ${said}`)).toBe(true);
      return [waitingTitle(progress), said];
    };
    expect(at({ credits: 9_806_000, of: "run" })).toEqual([
      "Aristotle: 1 still open, 981 credits so far",
      "Aristotle's run has cost 981 credits so far.",
    ]);
    expect(at({ credits: 0, of: "run" })).toEqual([
      "Aristotle: 1 still open, less than 1 credit so far",
      "Aristotle's run has cost less than 1 credit so far.",
    ]);
    expect(at({ credits: 12_350_000, of: "project" })).toEqual([
      "Aristotle: 1 still open, 1,235 credits spent in its project",
      "The runs in its Aristotle project have cost 1,235 credits so far, and this one's share can't be told.",
    ]);
    expect(at(null)).toEqual([
      "Aristotle: 1 still open",
      "What Aristotle's run has cost so far couldn't be read.",
    ]);
  });

  it("keeps what a later look couldn't read as it last was", () => {
    const [less, more] = [10_000, 20_000].map((credits) => ({ credits, of: "run" as const }));
    const numbers = progressOf([standing("1", "proved")], [], AT, [], undefined, less);
    // Nothing read yet, then only a cost, then neither.
    expect(later({}, { cost: null }).cost).toBeNull();
    expect(later(later({}, { cost: less! }), { cost: null }).cost).toEqual(less);
    // The numbers stay, with the cost read since.
    const since = later({ progress: numbers }, { cost: more! }).progress;
    expect(since).toEqual({ ...numbers, cost: more });
    expect(later({ progress: numbers }, { cost: null }).progress).toEqual(numbers);
    // New numbers never have an older cost beside them.
    const unpriced = { ...numbers, cost: null };
    expect(later({ progress: numbers }, { progress: unpriced }).progress).toEqual(unpriced);
    // An older watch's numbers have no cost, which a look since then couldn't read.
    const { cost: _, ...older } = numbers;
    expect(later({ progress: older }, {}).progress).toEqual(older);
    expect(later({ progress: older }, { cost: null }).progress).toEqual({ ...older, cost: null });
  });

  it("keeps the cost in a row that has no room for every count", () => {
    const counts = { proved: 12, refuted: 1, unresolved: 2, open: 15, earlier: 25 };
    const more = { earlierRefuted: 3, changed: null, at: AT };
    const cost = { credits: 9_810_000, of: "run" as const };
    expect(waitingTitle({ ...counts, ...more, cost })).toBe(
      "Aristotle: 1 refuted, 3 refuted earlier, 2 unresolved, 12 proved, 15 still open, 981 credits so far",
    );
  });

  it("says on a card how far it is, with the day, by the clock the settings name", () => {
    const listed = [
      standing("0", "proved"),
      standing("1", "refuted"),
      standing("2", "unresolved"),
      standing("3", "unknown"),
    ];
    const progress = progressOf(listed, [], AT);
    const far = "1 proved, 1 refuted and 2 still open.";
    expect(farNow(progress, "America/Los_Angeles")).toBe(
      `On Dec 20 at 6:10 AM: ${far} The numbers last changed on Dec 20 at 5:05 AM.`,
    );
    expect(farNow(progress, "Asia/Vladivostok")).toBe(
      `On Dec 21 at 12:10 AM: ${far} The numbers last changed on Dec 20 at 11:05 PM.`,
    );
    // UTC is named, so no one takes it for their own clock.
    for (const zone of ["UTC", "Etc/UTC"]) {
      expect(farNow(progress, zone)).toBe(
        `On Dec 20 at 2:10 PM UTC: ${far} The numbers last changed on Dec 20 at 1:05 PM UTC.`,
      );
    }
    expect(farNow(progressOf(listed, [{ id: "0", mark: "proved" }], AT), "UTC")).toBe(
      "On Dec 20 at 2:10 PM UTC: 0 proved, 1 refuted and 2 still open. Not counted: 1 other property the project held before, which reads as it did. The numbers last changed on Dec 20 at 1:05 PM UTC.",
    );
    expect(farNow(progressOf([], [], AT), "UTC")).toBe(
      "On Dec 20 at 2:10 PM UTC, Aristotle listed no property of this run yet.",
    );
    // An older watch didn't ask for the cost, so the card doesn't say that it couldn't be read.
    expect(farNow(undefined, "UTC")).toBe("How far it is couldn't be read.");
    expect(farNow(undefined, "UTC", null)).toBe(
      "How far it is and what it has cost so far couldn't be read.",
    );
    expect(farNow(undefined, "UTC", { credits: 4_120_000, of: "run" })).toBe(
      "How far it is couldn't be read. Aristotle's run has cost 412 credits so far.",
    );
  });

  it.each([
    ["UTC", "On Dec 20 at 2:10 PM UTC:"],
    ["America/Los_Angeles", "On Dec 20 at 6:10 AM PST:"],
  ])("names the server's own zone, %s, on that card where the settings name none", (own, says) => {
    vi.stubEnv("TZ", own);
    try {
      expect(farNow(progressOf([standing("0", "proved")], [], AT), undefined)).toContain(says);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("says who answered each question, or that no one did", () => {
    const question = `Is ${"x".repeat(300)} ever freed?`;
    const builder = answerOutcome(
      "The builder",
      question,
    )({
      decision: "answer",
      answer: "Never.",
      why: "",
    }) as { text: string; points: ReadonlyArray<string> };
    expect(builder.text).toMatch(/^The builder answered Aristotle: “Is x+…”$/);
    expect(builder.text.length).toBeLessThan(200);
    expect(builder.points).toEqual([
      `Aristotle asked: ${question}`,
      "The builder answered: Never.",
    ]);
    expect(ownerOutcome("Why?", "Because.").text).toBe("You answered Aristotle: “Why?”");
    expect(ownerOutcome("Why?", undefined)).toEqual({
      text: "No one answered Aristotle: “Why?”",
      points: ["Aristotle asked: Why?", expect.stringContaining("may go on without an answer")],
    });
    // One longer than a point goes on in the next ones, and loses nothing: here 4,000 and 9,000.
    const long = ownerOutcome("why ".repeat(1_000), "so ".repeat(3_000)).points;
    expect(long.every((point) => point.length <= 2_000)).toBe(true);
    expect(long.join(" ").match(/why/g)).toHaveLength(1_000);
    expect(long.join(" ").match(/\bso\b/g)).toHaveLength(3_000);
    // The longest there can be still leaves its reason a place, and says it was cut.
    const longest = answerOutcome(
      "Opus",
      "q".repeat(4_000),
    )({
      decision: "answer",
      answer: "a".repeat(20_000),
      why: "The ticket says so.",
    }) as { points: ReadonlyArray<string> };
    expect(longest.points.length).toBeLessThanOrEqual(12);
    expect(longest.points.at(-1)).toBe("Why: The ticket says so.");
    expect(longest.points.at(-2)).toMatch(/a…$/);
    // An answer that didn't get there says so.
    expect(["closed", "unsure", "unsent", "ended", "secret"].map(replyOutcome("Why?"))).toEqual([
      "Aristotle had stopped waiting for the answer to “Why?”",
      "Aristotle may not have got the answer to “Why?”",
      "Aristotle couldn't be sent the answer to “Why?”",
      "Not sent, as the run had ended: the answer to “Why?”",
      "Not sent, as it held text shaped like a secret: the answer to “Why?”",
    ]);
  });

  it("gives the counts, each property with its status, and the summary", () => {
    expect(resultOutcome(result)).toEqual({
      text: "Aristotle: 1 refuted, 1 unresolved, 1 proved",
      points: [
        "Refuted: no_overflow. Aristotle found: n = 2^31 - 1 overflows",
        "Unresolved: terminates. Why: the budget ran out first",
        "Proved: in_bounds",
        "Aristotle's summary, with the assumptions its proofs rest on: Assumes n < 8.",
      ],
    });
    // A reason that isn't one of Aristotle's names reads as it is, whatever it is.
    const odd = { ...result.properties[2]!, outcome: "unresolved" as const, why: "constructor" };
    expect(resultOutcome({ ...result, properties: [odd] })).toMatchObject({
      points: [`Unresolved: ${odd.name}. Why: constructor`, expect.any(String)],
    });
    // The longest summary the run keeps is shown to its end, where the assumptions may be.
    const summary = `${"It holds. ".repeat(590)}Assumes n < 8.`;
    const { points } = resultOutcome({ ...result, summary });
    expect(points.every((point) => point.length <= 2_000)).toBe(true);
    expect(
      points
        .join(" ")
        .replaceAll(" …", " ")
        .match(/It holds\./g),
    ).toHaveLength(590);
    expect(points.at(-1)).toMatch(/^….*Assumes n < 8\.$/);
    // A refuted one that came without a reason says that, not nothing.
    expect(
      resultOutcome({ ...result, properties: [{ ...result.properties[1]!, why: "" }] }).points[0],
    ).toBe("Refuted: no_overflow. Aristotle didn't say what it found; its page may.");
    // What an earlier proof left counts apart, and its refutations still come before what's proved.
    const [holds, fails] = [result.properties[0]!, result.properties[1]!];
    expect(resultOutcome({ ...result, properties: [holds], earlier: [holds, fails] }).text).toBe(
      "Aristotle: 1 refuted earlier, 1 proved, 1 not checked again",
    );
    expect(resultOutcome({ ...result, properties: [] }).text).toBe(
      "Aristotle: no property has a result",
    );
    // However many there are, each is named with its status while twelve points hold the names.
    const of = (outcome: "proved" | "refuted" | "unresolved", length: number, long = "") =>
      Array.from({ length }, (_, n) => ({
        ...result.properties[0]!,
        id: `${outcome}${n}`,
        name: `${outcome}_${n}${long}`,
        outcome,
      }));
    const pointsOf = (parts: Partial<Parameters<typeof resultOutcome>[0]>) => {
      const { points } = resultOutcome({ ...result, summary: "", ...parts });
      expect(points.length).toBeLessThanOrEqual(12);
      expect(points.every((point) => point.length <= 2_000)).toBe(true);
      return points;
    };
    const many = pointsOf({
      status: "FAILED",
      properties: [...of("proved", 40), ...of("unresolved", 5), ...of("refuted", 30)],
      earlier: of("refuted", 1),
    });
    expect(many.filter((point) => point.startsWith("Refuted: refuted_"))).toHaveLength(7);
    expect(many.slice(8)).toEqual([
      expect.stringMatching(/^Also refuted: refuted_7, .*refuted_29$/),
      "Unresolved: unresolved_0, unresolved_1, unresolved_2, unresolved_3, unresolved_4",
      expect.stringMatching(/^Proved: proved_0, .*proved_39$/),
      "Not checked again, so maybe on an earlier version of the code: refuted_0 (refuted)",
    ]);
    // Long names go on in the next points rather than being cut while there is room.
    const long = "_x".repeat(100);
    for (const parts of [
      { properties: of("proved", 20, long) },
      { properties: of("proved", 1), earlier: of("proved", 20, long) },
    ]) {
      const said = pointsOf(parts).join(" ");
      for (let n = 0; n < 20; n++) expect(said).toContain(`proved_${n}${long}`);
      expect(said).not.toContain("more, on Aristotle");
    }
    // Past that the names left out are counted, and what was found stays.
    const past = pointsOf({ properties: [...of("proved", 3_000), ...of("refuted", 30)] });
    expect(past.filter((point) => point.startsWith("Refuted: refuted_"))).toHaveLength(9);
    expect(past.at(-1)).toMatch(/ and \d+ more, on Aristotle$/);
  });

  it("says how many questions a proof left unanswered, and what they asked", () => {
    const one = resultOutcome({ ...result, left: ["May I fix it?"] });
    expect(one.text).toBe("Aristotle: 1 refuted, 1 unresolved, 1 proved, 1 question unanswered");
    expect(one.points.slice(3)).toEqual([
      "Not answered: May I fix it?",
      expect.stringContaining("Aristotle's summary"),
    ]);
    expect(resultOutcome({ ...result, properties: [], left: ["a?", "b?"] }).text).toBe(
      "Aristotle: no property has a result, 2 questions unanswered",
    );
    // The merge question's line and the pull request's comment say how many, and no more.
    const left = { ...result, left: ["May I fix it?"] };
    expect(mergeLine(left)).toBe(`${mergeLine(result)} It asked 1 question nobody answered.`);
    const comment = resultComment(
      { head: "b".repeat(40), files: ["src/a.c"] },
      { ...left, left: ["May I fix it?", "Why?"], status: "OUT_OF_BUDGET" },
    );
    expect(comment).toContain(
      "of 3 properties. The run ended out of budget. It asked 2 questions nobody answered.\n",
    );
    expect(comment).not.toContain("May I fix it?");
    // With no room to spare, each is still there, and so is what the first refuted one came to.
    const full = resultOutcome({
      ...left,
      status: "FAILED",
      summary: "It holds. ".repeat(590),
      properties: Array.from({ length: 60 }, (_, n) => ({
        ...result.properties[n % 3]!,
        name: `p_${n}_`,
      })),
      earlier: [result.properties[0]!],
      left: Array.from({ length: 9 }, (_, n) => `question ${n}?`),
    }).points;
    expect(full.length).toBeLessThanOrEqual(12);
    const said = full.join(" ");
    for (let n = 0; n < 9; n++) expect(said).toContain(`question ${n}?`);
    for (let n = 0; n < 60; n++) expect(said).toContain(`p_${n}_`);
    expect(said).toContain("Aristotle found: ");
  });

  it("says that a proof never ran only once it's looked for no more, and not of a first send", () => {
    const says = (settled: boolean, again: boolean) => {
      const said = startedOutcome(["a.c"], "proof", { settled, again })({ state: "absent" });
      return typeof said === "string" ? [said] : [said.text, ...said.points];
    };
    const never = "Aristotle has no such project, so it didn't start";
    const first = "The first send may still have started it, and used credits.";
    expect(says(true, false)).toEqual([never, "Nothing ran, so it used no credits."]);
    expect(says(true, true)).toEqual([
      "Aristotle has no project of the second send, which didn't start it",
      "Nothing ran this time, so it used no credits.",
      first,
    ]);
    for (const again of [false, true]) {
      expect(says(false, again)).toEqual([
        "Aristotle doesn't show it yet, so it's looked for again",
        "If it did start, it may have used credits.",
      ]);
    }
  });

  it("says why each run that stopped early did, and that it may have used credits", () => {
    const early = [...ENDED].filter((status) => status !== "COMPLETE");
    expect(early.length).toBeGreaterThan(3);
    for (const status of early) {
      const { text, points } = resultOutcome({ ...result, status });
      expect(text).toMatch(/^(Stopped early|Ended with errors): 1 refuted, 1 unresolved, 1 proved/);
      expect(text).not.toContain(status);
      expect(points[0]).toMatch(/ It may have used credits\.$/);
    }
  });
});

describe("the Aristotle project of a code folder", () => {
  const named = [
    { folder: ".", id: "all", name: "All" },
    { folder: "src/net", id: "net", name: "Net" },
    { folder: "src", id: "src", name: "Src" },
  ];

  it("is the innermost folder's, only where every file has the same one", () => {
    expect(folderOf(named, ["src/net/a.c"])?.id).toBe("net");
    expect(folderOf(named, ["src/a.c", "src/ui/b.c"])?.id).toBe("src");
    expect(folderOf(named, ["lib/a.c"])?.id).toBe("all");
    expect(folderOf(named, ["src/a.c", "src/net/a.c"])).toBeUndefined();
    // Beside it, not in it.
    expect(folderOf(named.slice(1), ["src/network/a.c"])?.id).toBe("src");
    expect(folderOf(named.slice(1), ["srcs/a.c"])).toBeUndefined();
    expect(folderOf(named.slice(1), ["src/a.c", "lib/a.c"])).toBeUndefined();
    expect(folderOf([], ["src/a.c"])).toBeUndefined();
  });

  it("holds files that are older, gone from the head, or no code, each told apart", () => {
    const held = {
      "src/same.c": "1",
      "src/old.c": "1",
      "src/sent.c": "1",
      Makefile: "1",
      "CMakeLists.txt": "1",
      "src/gone.c": "1",
      "src/Proof.lean": "1",
      "docs/a.md": "1",
      ".env": "1",
      "src/id_rsa.c": "1",
    };
    const head = {
      "src/same.c": "1",
      "src/old.c": "2",
      "src/sent.c": "2",
      Makefile: "2",
      "docs/a.md": "2",
      ".env": "2",
      "src/id_rsa.c": "2",
      "src/new.c": "1",
    };
    expect(differing(held, head, ["src/sent.c"])).toEqual({
      older: ["Makefile", "src/old.c"],
      absent: ["CMakeLists.txt", "src/gone.c"],
      // One named like a credential never goes, whatever it is.
      stale: [".env", "docs/a.md"],
      // Code all the same, so what a proof there says may be of other code than the head's.
      barred: ["src/id_rsa.c"],
    });
  });

  it("is named nowhere public: no link and no id of Aristotle's", () => {
    const id = "0f0e0d0c-1111-4222-8333-444455556666";
    expect(
      nameless(
        `See https://aristotle.harmonic.fun/projects/${id}, or project ${id}. In aristotle.toml.`,
      ),
    ).toBe("See [removed] or project [removed]. In aristotle.toml.");
    expect(nameless("Ask your admin to allow aristotle.harmonic.fun.")).toBe(
      "Ask your admin to allow [removed]",
    );
  });
});

describe("the turns in an Aristotle project", () => {
  const [a, b, c] = ["A", "B", "C"].map((name) => ({ run: `run-${name}`, ticket: `GEN-${name}` }));

  it("puts the run first, and keeps one paused in its turn, which takes it back", () => {
    expect(turnTaken([], a!)).toEqual([a]);
    expect(turnTaken([a!, b!, c!], a!)).toEqual([a, b, c]);
    // A paused in its turn, so B got it.
    expect(turnTaken([a!, b!, c!], b!)).toEqual([b, a, c]);
  });

  it("marks the others once the run sends, until each takes a turn of its own", () => {
    const sent = turnSent([b!, a!], b!.run);
    expect(sent).toEqual([b, { ...a, overtaken: true }]);
    expect(turnTaken(sent, a!)).toEqual([a, b]);
    expect(turnSent(sent, a!.run)).toEqual([{ ...b, overtaken: true }, a]);
  });

  it("takes back only the marks of a send that was refused", () => {
    const were = [c!, { ...a!, overtaken: true }, b!];
    expect(turnUnsent(turnSent(were, c!.run), were)).toEqual(were);
  });
});
