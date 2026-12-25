import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  checkpointProblem,
  inputFile,
  readDecision,
  readReport,
  status,
} from "../lib/archimedes.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const signed = (body: string, tag: string) => `${body}${tag} ${sha256(body)}\n`;

describe("the controller's files", () => {
  it("writes every field, with experiments and the candidate as records", () => {
    const text = inputFile({
      run: 7,
      now: 100,
      maxEvidenceAge: 60,
      remainingMicros: 500,
      remainingSeconds: 30,
      spendLimitMicros: 1000,
      elapsedSeconds: 10,
      timeLimitSeconds: 40,
      roundsDone: 1,
      roundLimit: 2,
      roundsWithoutImprovement: 0,
      patienceRounds: 3,
      spentMicros: 500,
      moneyLimitMicros: 1000,
      experiments: [{ id: 1, gain: -5, costMicros: 250, evidenceTime: 100, seconds: 3 }],
      candidate: { verdict: "improvement", evidenceTime: 90, spentMicros: 500 },
    });
    expect(text.split("\n").slice(0, 2)).toEqual(["archimedes-controller 1 input", "run 7"]);
    expect(text).toContain("\nexperiment 1 -5 250 100 3\n");
    expect(text).toContain("\ncandidate 7 improvement exploration 90 500\n");
    expect(text.endsWith("\nend\n")).toBe(true);
  });

  it("reads a decision only whole, for this run", () => {
    const decision = (lines: ReadonlyArray<string>) => `${lines.join("\n")}\n`;
    const good = [
      "archimedes-controller 1 decision",
      "run 7",
      "example 3 ineligible",
      "next 2",
      "stop continue",
      "candidate none",
      "end",
    ];
    expect(readDecision(decision(good), 7)).toEqual({
      next: 2,
      stop: "continue",
      candidate: "none",
    });
    expect(readDecision(decision(good.with(3, "next none")), 7)).toMatchObject({ next: null });
    expect(readDecision(decision(good), 8)).toBe("it is for another run");
    expect(readDecision(decision(good.slice(0, -1)), 7)).toBe("it was cut short");
    expect(readDecision(decision(good.with(4, "stop later")), 7)).toBe(
      "it lacks a next, stop or candidate line",
    );
    expect(readDecision(decision([...good.slice(0, 4), "next 3", ...good.slice(4)]), 7)).toMatch(
      /^it has a line it shouldn't/,
    );
  });
});

describe("the evaluator's report", () => {
  const body = (lines: ReadonlyArray<string>) => `${lines.join("\n")}\n`;
  const accepted = [
    "archimedes-eval-report 1",
    "status accepted",
    "split dev 0 frozen",
    "verdict insufficient evidence too few tasks",
  ];

  it("reads the verdict once the checksum holds", () => {
    // Not the reason: it is the evaluator's own words.
    expect(readReport(signed(body(accepted), "checksum"))).toEqual({
      kind: "accepted",
      verdict: "insufficient",
    });
    expect(readReport(signed(body(accepted.with(1, "status rejected")), "checksum"))).toEqual({
      kind: "rejected",
    });
    // A verdict, or a split, with nothing after its name.
    const bare = accepted.with(2, "split dev").with(3, "verdict improvement");
    expect(readReport(signed(body(bare), "checksum"))).toEqual({
      kind: "accepted",
      verdict: "improvement",
    });
  });

  it("checks the checksum over the file's bytes, whatever characters they make", () => {
    // Written as UTF-8 and read as latin1, as the workflow reads the file.
    const utf8 = body(accepted.with(3, "verdict insufficient evidence gain ≥ 0 — too few"));
    const file = `${utf8}checksum ${sha256(utf8)}\n`;
    expect(readReport(Buffer.from(file, "utf8").toString("latin1"))).toMatchObject({
      kind: "accepted",
      verdict: "insufficient",
    });
  });

  it("refuses a report without its header, or with a status, split or verdict twice", () => {
    expect(readReport(signed(body(accepted.slice(1)), "checksum"))).toMatchObject({
      kind: "invalid",
      why: "the report has no archimedes-eval-report 1 header",
    });
    for (const twice of [
      [...accepted, "verdict regression second"],
      [...accepted, "status rejected"],
      [...accepted, "split dev 1 frozen"],
    ]) {
      expect(readReport(signed(body(twice), "checksum"))).toMatchObject({
        kind: "invalid",
        why: "the report gives a status, split or verdict twice",
      });
    }
  });

  it("refuses a damaged report, another split's, or one with no verdict", () => {
    expect(readReport(signed(body(accepted), "checksum").replace("few", "many"))).toMatchObject({
      kind: "invalid",
    });
    expect(readReport(body(accepted))).toMatchObject({
      kind: "invalid",
      why: "the report has no checksum line",
    });
    expect(
      readReport(signed(body(accepted.with(2, "split confirm 0 frozen")), "checksum")),
    ).toMatchObject({ kind: "invalid" });
    expect(readReport(signed(body(accepted.with(3, "verdict better")), "checksum"))).toMatchObject({
      kind: "invalid",
    });
  });
});

describe("a checkpoint", () => {
  const job = {
    job: "job-0123456789abcdef",
    request: "x-r1",
    seed: 9,
    steps: 2,
    stepCost: 1,
    costLimit: 2,
  };
  const lines = [
    "archimedes-trainer-checkpoint 1",
    `job ${job.job}`,
    "request x-r1",
    "seed 9",
    "steps 2",
    "weights 00",
    "",
  ];

  it("holds only with its checksum and its job's own lines", () => {
    expect(checkpointProblem(signed(lines.join("\n"), "sha256"), job)).toBeUndefined();
    expect(
      checkpointProblem(
        signed(lines.join("\n"), "sha256").replace("weights 00", "weights 01"),
        job,
      ),
    ).toMatch(/damaged/);
    expect(checkpointProblem(signed(lines.with(3, "seed 8").join("\n"), "sha256"), job)).toBe(
      'it should say "seed 9"',
    );
    expect(checkpointProblem(lines.join("\n"), job)).toBe("its last line isn't its checksum");
  });
});

describe("the trainer's status", () => {
  it("is unreadable, not a failure, when the trainer hangs", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "archimedes-trainer-"));
    const trainer = NodePath.join(dir, "trainer");
    NodeFS.writeFileSync(trainer, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    try {
      expect(await status(trainer, dir, "job-0000000000000000", 0, 300)).toMatchObject({
        kind: "damaged",
        why: "the trainer's status was stopped",
      });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
