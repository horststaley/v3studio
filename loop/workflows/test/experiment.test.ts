// The Archimedes experiment end to end, on a test V3 Studio with a stub agent and stand-ins for
// Archimedes' three programs. Nothing here runs Archimedes, an agent or a box.
import { describe, expect, it } from "vite-plus/test";

import { experiment, KEY, runExperiment, SERVER_ONLY, termsOf } from "./experiment-harness.ts";

type Ended = Awaited<ReturnType<typeof runExperiment>>;
const step = (ended: Ended, name: string) => ended.steps.find((one) => one.name === name);
const resultOf = (ended: Ended, name: string) =>
  step(ended, name)?.result as Record<string, unknown> | undefined;
const callsOf = (ended: Ended, tool: string, command?: string) =>
  ended.calls.filter(
    (call) => call.tool === tool && (command === undefined || call.args[1] === command),
  );
const stopped = (ended: Ended) => (ended.run.result as { stopped: string } | null)?.stopped;

describe("the Archimedes experiment", () => {
  it("says what a run is held to, which a dispatcher's card shows the owner", async () => {
    const input = {
      project: "example",
      objective: "Raise success",
      change: "decision",
      candidates: ["baseline"],
      step_cost_micros: 250,
      poll_seconds: 10,
      limits: {
        time_seconds: 3600,
        rounds: 3,
        money_micros: 50_000,
        patience_rounds: 1,
        max_evidence_age_seconds: 3600,
      },
    };
    expect(await termsOf(input)).toEqual({
      version: 1,
      title: "Archimedes experiment",
      input,
      project: "example",
      micros: 50_000,
      stops: [
        "after 3 rounds",
        "after 1 hour",
        "before training would cost more than $0.05",
        "after 1 round in a row without an improvement",
      ],
      note: "The trainer is a stand-in that trains nothing, so its price is pretend.",
    });
    const { money_micros: _, ...unlimited } = input.limits;
    expect(await termsOf({ ...input, limits: unlimited })).toHaveProperty("problem");
  });

  it("runs two rounds with two hypotheses, then writes its report", async () => {
    const ended = await runExperiment({ script: { instant: true } });
    expect(ended.run.status).toBe("completed");
    expect(stopped(ended)).toBe("the rounds limit, after round 2");
    expect(ended.turns.map((turn) => [turn.step, turn.role])).toEqual([
      ["hypothesis/1", "dispatch"],
      ["hypothesis/2", "dispatch"],
    ]);
    expect(ended.turns[0]!.workspace).toEqual({
      type: "worktree",
      baseRef: "main",
      startFromOrigin: true,
    });
    // The second agent hears what the first round tried and got.
    expect(ended.turns[1]!.prompt).toContain('Round 1: baseline, "Probe the cheapest arm first"');
    expect(
      callsOf(ended, "evaluator").map((call) => call.args[call.args.indexOf("--candidate") + 1]),
    ).toEqual(["baseline", "bad"]);
    expect(ended.jobs).toHaveLength(2);
    const report = ended.report!;
    expect(resultOf(ended, "report") as unknown).toBe(report);
    expect(report).toContain("stand-in that trains nothing");
    expect(report).toContain("built-in example policies");
    expect(report).toContain(`Archimedes at ${ended.commit}`);
    expect(report).toContain("- Change tried: Probe the cheapest arm first");
    expect(report).toContain("- Change tried: Scale up the arm with the best prior");
    expect(report).toContain("predicted gain 100000 millionths");
    expect(report).toContain("Limits: 600 seconds, 2 rounds, 1000000 micro-dollars");
    expect(report).toMatch(/seed \d+, 2 steps at 250, cost limit 1000000/);
    expect(report).toContain("Evaluation: improvement\n");
    expect(report).toContain("Spent on the stand-in trainer: 1000 micro-dollars");
    // The checkpoints go once the run ends; the jobs and their charges stay.
    expect(ended.checkpoints).toEqual([]);
    expect(ended.stored).toEqual([]);
    // The task keys reach no step, no agent and no report, and no program gets the server's environment.
    expect(ended.everything).not.toContain(KEY);
    expect(report).not.toContain(KEY);
    expect(ended.calls.every((call) => !call.env.includes(SERVER_ONLY))).toBe(true);
  });

  it.each([
    [
      "refuses the workflow's input",
      { reads: 3 },
      "The workflow and the pinned Archimedes commit don't match: the workflow speaks version 2 of the controller's files, and the controller at the pinned commit speaks version 3",
    ],
    [
      "writes a version 1 decision",
      { writes: 1 },
      "The controller's decision: the workflow and the pinned Archimedes commit don't match: the workflow speaks version 2 of the controller's files, and the controller at the pinned commit speaks version 1",
    ],
  ] as const)(
    "pauses before any agent or job, in plain words, when the controller %s",
    async (_, controller, says) => {
      const ended = await runExperiment({ script: { instant: true, controller } });
      expect(ended.run.status).toBe("paused");
      expect(ended.run.detail).toContain(says);
      expect(step(ended, "decide/0")?.status).toBe("failed");
      expect(ended.turns).toEqual([]);
      expect(callsOf(ended, "trainer")).toEqual([]);
    },
  );

  it("finds its one job again after a restart between submitting it and reading its result", async () => {
    const ended = await runExperiment({
      script: {},
      limits: { rounds: 1 },
      restartWhen: (calls) =>
        calls.some((call) => call.tool === "trainer" && call.args[1] === "submit"),
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.jobs).toHaveLength(1);
    const requests = new Set(
      callsOf(ended, "trainer", "submit").map(
        (call) => call.args[call.args.indexOf("--request") + 1],
      ),
    );
    expect(requests.size).toBe(1);
    expect(ended.report).toContain("charged 500 micro-dollars");
    expect(ended.report).toContain("Spent on the stand-in trainer: 500 micro-dollars");
  });

  it("asks the trainer again after a lost reply, and takes one job", async () => {
    const ended = await runExperiment({
      script: { instant: true, faults: { "1": "lost-reply" } },
      limits: { rounds: 1 },
    });
    expect(ended.run.status).toBe("completed");
    expect(callsOf(ended, "trainer", "submit")).toHaveLength(2);
    expect(ended.jobs).toHaveLength(1);
    expect(ended.report).toContain("Spent on the stand-in trainer: 500 micro-dollars");
  });

  it("stops at the time limit, cancelling the job it was running", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" } },
      // The job's deadline, 3 steps + 1 + 2 polls after its record, is never before the time limit.
      payload: { poll_seconds: 2 },
      limits: { time_seconds: 8 },
      agent: () => ({ experiments: [experiment("Three steps", "baseline", 3)] }),
    });
    expect(stopped(ended)).toBe("the time limit, after round 1");
    expect(callsOf(ended, "trainer", "cancel").length).toBeGreaterThan(0);
    expect(ended.report).toContain("Job ended cancelled at the time limit");
    expect(callsOf(ended, "evaluator")).toEqual([]);
  });

  it("cancels a job that runs past its deadline, and evaluates nothing", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" } },
      limits: { rounds: 1 },
      agent: () => ({ experiments: [experiment("One step", "baseline", 1)] }),
    });
    expect(ended.report).toContain("Job ended cancelled past its deadline");
    expect(callsOf(ended, "evaluator")).toEqual([]);
  });

  it("stops once the money is spent", async () => {
    const spent = await runExperiment({ script: { instant: true }, limits: { money_micros: 500 } });
    expect(stopped(spent)).toBe("the money limit, after round 1");
    expect(spent.turns).toHaveLength(1);
    // Each job's cost limit is the money left, so the trainer itself refuses more.
    const submitted = callsOf(spent, "trainer", "submit")[0]!.args;
    expect(submitted[submitted.indexOf("--cost-limit") + 1]).toBe("500");
  });

  it("never plans past the money left", async () => {
    const tooDear = await runExperiment({
      limits: { money_micros: 400 },
      agent: () => ({ experiments: [experiment("Too many steps", "baseline", 2)] }),
    });
    expect(stopped(tooDear)).toBe("no proposed experiment fits the money and time left");
    expect(callsOf(tooDear, "trainer")).toEqual([]);
  });

  it("starts no round with no money", async () => {
    const none = await runExperiment({ limits: { money_micros: 0 } });
    expect(stopped(none)).toBe("the money limit, before any round");
    expect(none.turns).toEqual([]);
  });

  it("stops once rounds go without improvement for its patience", async () => {
    const ended = await runExperiment({
      script: { instant: true, verdicts: { baseline: "regression" } },
      limits: { patience_rounds: 1, rounds: 5 },
    });
    expect(stopped(ended)).toBe("the no_improvement limit, after round 1");
    expect(ended.report).toContain("Evaluation: regression");
  });

  it("refuses more rounds than the dev split's looks, before the run starts", async () => {
    await expect(runExperiment({ limits: { rounds: 11 } })).rejects.toThrow();
  });

  it("cleans up a cancelled run: its job, its checkpoint record and its boxes", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" } },
      limits: { rounds: 1 },
      agent: () => ({ experiments: [experiment("Many steps", "baseline", 100)] }),
      cancelWhen: (calls) =>
        calls.some((call) => call.tool === "trainer" && call.args[1] === "status"),
    });
    expect(ended.run.status).toBe("cancelled");
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(callsOf(ended, "trainer", "cancel")).toHaveLength(1);
    expect(callsOf(ended, "trainer", "delete")).toHaveLength(1);
    expect(ended.jobs.map((job) => typeof job["cancelledAt"])).toEqual(["number"]);
    expect(ended.boxes).toEqual([`clean ${ended.run.runId}`]);
    expect(ended.stored).toEqual([]);
  });

  it("cancels a job whose state the trainer can't read when the run is cancelled", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, damagedStatus: 1000 },
      limits: { rounds: 1 },
      agent: () => ({ experiments: [experiment("Many steps", "baseline", 100)] }),
      cancelWhen: (calls) =>
        calls.some((call) => call.tool === "trainer" && call.args[1] === "status"),
    });
    expect(ended.run.status).toBe("cancelled");
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(callsOf(ended, "trainer", "cancel")).toHaveLength(1);
    expect(callsOf(ended, "trainer", "delete")).toHaveLength(1);
    expect(ended.jobs.map((job) => typeof job["cancelledAt"])).toEqual(["number"]);
    expect(ended.stored).toEqual([]);
  });

  it("ends every job when the run is cancelled, though an earlier one's cleanup fails", async () => {
    const requestOf = (call: { readonly args: ReadonlyArray<string> }) =>
      call.args[call.args.indexOf("--request") + 1] ?? "";
    const ended = await runExperiment({
      script: { faults: { "2": "overrun" }, failDelete: ["1"] },
      agent: (turn) =>
        turn.step === "hypothesis/1"
          ? { experiments: [experiment("Probe the cheapest arm first", "baseline")] }
          : { experiments: [experiment("Many steps", "bad", 100)] },
      cancelWhen: (calls) =>
        calls.some(
          (call) =>
            call.tool === "trainer" && call.args[1] === "submit" && requestOf(call).endsWith("-r2"),
        ),
    });
    expect(ended.run.status).toBe("cancelled");
    expect(step(ended, "onEnd")?.status).toBe("failed");
    // Round 2's job is cancelled and removed although round 1's checkpoint can't be.
    const jobOf = (round: string) =>
      ended.jobs.find((job) => String(job["request"]).endsWith(`-r${round}`));
    expect(jobOf("2")?.["cancelledAt"]).toEqual(expect.any(Number));
    expect(jobOf("2")?.["deleted"]).toBe(true);
    expect(jobOf("1")?.["deleted"]).toBeUndefined();
    expect(ended.boxes).toEqual([`clean ${ended.run.runId}`]);
    // Only round 1's job keeps its record.
    const kept = ended.stored.flatMap((entry) => entry.value as ReadonlyArray<{ request: string }>);
    expect(kept.map((job) => job.request)).toEqual([expect.stringMatching(/-r1$/)]);
  });

  it.each(["no-result", "partial", "bad-checkpoint", "damaged-result"])(
    "evaluates no missing, failed or damaged result: %s",
    async (fault) => {
      const ended = await runExperiment({
        script: { instant: true, faults: { "1": fault } },
        limits: { rounds: 1 },
      });
      expect(ended.run.status).toBe("completed");
      expect(callsOf(ended, "evaluator")).toEqual([]);
      expect(ended.report).toContain("Evaluation: not evaluated");
      // The controller hears of no candidate from a round with no evidence.
      expect(resultOf(ended, "decide/1")?.["candidate"]).toBe("none");
    },
  );

  it.each([
    ["rejected", "the evaluator refused the evidence"],
    ["no-report", "no evidence: the evaluator left no report"],
    ["bad-checksum", "no evidence: the report's checksum doesn't match"],
    ["crash", "no evidence: the evaluator exited 1"],
  ] as const)("uses no evaluation that was %s", async (plays, says) => {
    const ended = await runExperiment({
      script: { instant: true, verdicts: { baseline: plays } },
      limits: { rounds: 1 },
    });
    expect(ended.report).toContain(`Evaluation: ${says}`);
    expect(resultOf(ended, "decide/1")?.["candidate"]).toBe("none");
    expect(ended.everything).not.toContain(KEY);
  });

  it("reads a job again after one unreadable status, without asking the owner", async () => {
    const ended = await runExperiment({
      script: { instant: true, damagedStatus: 1 },
      limits: { rounds: 1 },
    });
    expect(ended.answered).toEqual([]);
    expect(ended.report).toContain("Evaluation: improvement");
  });

  it("asks the owner when the trainer can't read its job three times, and goes on when told", async () => {
    const ended = await runExperiment({
      script: { instant: true, damagedStatus: 3 },
      limits: { rounds: 1 },
      // A job long enough that its deadline doesn't come before the third read.
      agent: () => ({ experiments: [experiment("Thirty steps", "baseline", 30)] }),
      answer: () => "Try again",
    });
    expect(ended.answered).toEqual(["trainer/1/3: Try again"]);
    expect(ended.report).toContain("Evaluation: improvement");
  });

  it("cancels a job it can't read at the time limit", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, damagedStatus: 1000 },
      payload: { poll_seconds: 2 },
      limits: { time_seconds: 8 },
      agent: () => ({ experiments: [experiment("Three steps", "baseline", 3)] }),
      answer: () => "Try again",
    });
    // Once at the time limit, and again by the cleanup, which can't read the job either.
    expect(callsOf(ended, "trainer", "cancel")).toHaveLength(2);
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(ended.run.status).toBe("completed");
    expect(ended.stored).toEqual([]);
    expect(ended.report).toContain("Job ended cancelled at the time limit");
    expect(callsOf(ended, "evaluator")).toEqual([]);
  });

  it("cancels at the time limit a job whose status exits as the trainer never does", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, damagedStatus: 1000, statusExit: 7 },
      payload: { poll_seconds: 2 },
      limits: { time_seconds: 8 },
      agent: () => ({ experiments: [experiment("Three steps", "baseline", 3)] }),
      answer: () => "Try again",
    });
    expect(ended.report).toContain("Job ended cancelled at the time limit");
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(ended.run.status).toBe("completed");
  });

  it("cancels at the time limit on a slow read's answer, not at the next read", async () => {
    const ended = await runExperiment({
      // The second read starts before the time limit (the engine's sleeps can wake late) and
      // answers after it; the deadline, 15 + 1 + 2 polls after the record, is never before it.
      script: { faults: { "1": "overrun" }, slowStatus: { read: 2, seconds: 25 } },
      payload: { poll_seconds: 2 },
      limits: { time_seconds: 20 },
      agent: () => ({ experiments: [experiment("Fifteen steps", "baseline", 15)] }),
    });
    expect(ended.report).toContain("Job ended cancelled at the time limit");
    expect(ended.steps.filter((one) => /^status\/1\/\d+$/.test(one.name))).toHaveLength(2);
    expect(step(ended, "onEnd")?.status).toBe("completed");
  });

  it("stops at a cancel that fails, and its cleanup ends the job", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, cancelFails: 1 },
      limits: { rounds: 1 },
      agent: () => ({ experiments: [experiment("One step", "baseline", 1)] }),
    });
    expect(ended.report).toMatch(/- Stopped: the trainer couldn't cancel job job-[0-9a-f]{16}/);
    expect(callsOf(ended, "trainer", "cancel")).toHaveLength(2);
    expect(ended.jobs.map((job) => typeof job["cancelledAt"])).toEqual(["number"]);
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(ended.run.status).toBe("completed");
    expect(ended.stored).toEqual([]);
  });

  it("lets no job run past the time limit while the trainer question waits", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, damagedStatus: 1000 },
      // Room for three unreadable reads before the limit; the deadline, 19 + 1 + 2 polls after
      // the record, is never before it.
      payload: { poll_seconds: 2 },
      limits: { time_seconds: 24 },
      agent: () => ({ experiments: [experiment("Nineteen steps", "baseline", 19)] }),
      answer: () => null,
    });
    expect(stopped(ended)).toMatch(/^the trainer couldn't read job job-[0-9a-f]{16}/);
    // The question closed at the time limit, not the project's day, and the cleanup cancelled the
    // job then: the engine's sweep, every 15 seconds, closes an unanswered question.
    const job = ended.jobs[0]!;
    expect(Number(job["cancelledAt"]) - Number(job["at"])).toBeLessThanOrEqual(24 + 15 + 5);
    expect(step(ended, "onEnd")?.status).toBe("completed");
    expect(ended.stored).toEqual([]);
  });

  it("stops when the owner says so after three unreadable reads", async () => {
    const ended = await runExperiment({
      script: { instant: true, damagedStatus: 3 },
      limits: { rounds: 1 },
      // A job long enough that its deadline doesn't come before the third read.
      agent: () => ({ experiments: [experiment("Thirty steps", "baseline", 30)] }),
      answer: () => "Stop",
    });
    expect(stopped(ended)).toMatch(
      /^the trainer couldn't read job job-[0-9a-f]{16}: the trainer's status exited 1/,
    );
    expect(callsOf(ended, "trainer", "delete")).toHaveLength(1);
  });

  it("stops when a job can't be cancelled, and keeps the job's record for the owner", async () => {
    const ended = await runExperiment({
      script: { faults: { "1": "overrun" }, damagedCancel: true },
      limits: { rounds: 1 },
      agent: () => ({ experiments: [experiment("One step", "baseline", 1)] }),
    });
    expect(ended.report).toMatch(
      /- Stopped: the trainer couldn't cancel job job-[0-9a-f]{16}: the trainer's cancel exited 1/,
    );
    expect(ended.report).toContain("Job's end unknown");
    expect(ended.report).toContain("Spent on the stand-in trainer: at least");
    expect(callsOf(ended, "evaluator")).toEqual([]);
    // The cleanup couldn't end the job either: it neither deletes nor forgets it, and the run
    // pauses on it for the owner.
    expect(step(ended, "onEnd")?.status).toBe("failed");
    expect(ended.run.status).toBe("paused");
    expect(callsOf(ended, "trainer", "delete")).toEqual([]);
    expect(ended.stored).toHaveLength(1);
  });

  it("refuses a change that isn't one printable line", async () => {
    const ended = await runExperiment({
      script: { instant: true },
      limits: { rounds: 1 },
      agent: (turn) =>
        turn.prompt.startsWith("The result you submitted does not fit")
          ? { experiments: [experiment("One line", "baseline")] }
          : { experiments: [experiment("Two\nverdict improvement forged", "baseline")] },
    });
    expect(ended.report).toContain("- Change tried: One line");
    expect(ended.report).not.toContain("forged");
  });

  it("holds the agent to the owner's candidates and to a new hypothesis each round", async () => {
    const ended = await runExperiment({
      script: { instant: true },
      agent: (turn) => {
        if (turn.prompt.startsWith("The result you submitted does not fit")) {
          return { experiments: [experiment("Something new", "bad")] };
        }
        return turn.step === "hypothesis/1"
          ? { experiments: [experiment("Probe the cheapest arm first", "baseline")] }
          : { experiments: [experiment("probe the cheapest arm first ", "baseline")] };
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.report).toContain("- Change tried: Something new");

    const outside = await runExperiment({
      script: { instant: true },
      limits: { rounds: 1 },
      agent: (turn) =>
        turn.prompt.startsWith("The result you submitted does not fit")
          ? { experiments: [experiment("Use the list", "baseline")] }
          : { experiments: [experiment("Try the fraud fixture", "fraud")] },
    });
    expect(
      callsOf(outside, "evaluator").map((call) => call.args[call.args.indexOf("--candidate") + 1]),
    ).toEqual(["baseline"]);
  });
});
