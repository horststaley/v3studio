// A project's last checks, end to end: a label starts them once a version is about to merge, and one
// check reports them. Nothing here runs a real agent, box or podman.
import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  builds,
  dispatches,
  type GitHubState,
  type PullState,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type World,
} from "./harness.ts";

const H1 = sha("first push");
const H2 = sha("second push");
const LABEL = "last-checks";
const CHECK = "Last checks";
const CARD = "last/1/card";
const ACTIONS = { slug: "github-actions" };
const TEST = { name: "Test", status: "completed", conclusion: "success", id: 1, app: ACTIONS };

type Steps = ReadonlyArray<WorkflowStep>;
type Conclusion = "success" | "failure" | "cancelled" | "skipped";

/** The run that the label starts on `head`: a costly job, and the one that reports it. */
const report = (
  github: GitHubState,
  head: string,
  costly: Conclusion,
  reports: Conclusion = costly === "success" ? "success" : "failure",
) => {
  const ran = (conclusion: Conclusion) =>
    conclusion === "cancelled" || conclusion === "skipped" ? [] : [{ name: "Set up job" }];
  const jobs = [
    { id: 21, name: "Simulator", conclusion: costly, steps: ran(costly) },
    { id: 22, name: CHECK, conclusion: reports, steps: ran(reports) },
  ];
  github.jobs.splice(0, github.jobs.length, jobs);
  github.checks.set(head, [
    TEST,
    ...jobs.map(({ id, name, conclusion }) => ({
      id,
      name,
      conclusion,
      status: "completed",
      app: ACTIONS,
    })),
  ]);
};

/** One look after the label, as the server wakes a run that waits only every ten seconds. */
const ONE_LOOK = { ci: { poll: "60 millis", polls: 1 } };

/** A run of a project with last checks, whose label does on GitHub what `starts` says. */
const run = async ({
  starts,
  refusesFirst,
  onTurn,
  onGate,
  ...rest
}: Partial<Omit<Scenario, "agent">> & {
  readonly starts?: (github: GitHubState, pull: PullState) => unknown;
  /** The gate lets a version through only once the owner said so. */
  readonly refusesFirst?: true;
  readonly onTurn?: (step: string, world: World) => void;
  readonly onGate?: (github: GitHubState) => void;
}) => {
  const gated: Array<string> = [];
  let hub: GitHubState | undefined;
  const ended = await runTicket({
    answer: (name) => (name.startsWith("merge/") ? "Merge" : undefined),
    ...rest,
    agent: (turn, world) => {
      onTurn?.(turn.step, world);
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build") return builds(world, turn, H1);
      if (turn.step.startsWith("fix/")) return builds(world, turn, H2);
      return reviews(world, turn, "approve");
    },
    github: (github) => {
      hub = github;
      for (const head of [H1, H2]) github.checks.set(head, [TEST]);
      github.onLabel = (pull, label) => (label === LABEL ? starts?.(github, pull) : undefined);
      rest.github?.(github);
    },
    warden: {
      gate: ({ head }) => {
        gated.push(head);
        onGate?.(hub!);
        return refusesFirst === true && gated.filter((one) => one === head).length === 1
          ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
          : { allow: true, reasons: ["both reviews approve it"] };
      },
    },
    project: {
      ci: { poll: "60 millis", polls: 8 },
      last_checks: { label: LABEL, check: CHECK },
      ...rest.project,
    },
  });
  return {
    ...ended,
    gated,
    labelled: ended.world.github.labelled,
    merged: ended.world.github.merges.map((merge) => merge.sha),
    turns: ended.world.turns.map((turn) => turn.step),
    asked: ended.world.answered.map(({ name }) => name),
  };
};
const waits = (steps: Steps) =>
  steps.some((step) => /^last\/1\/\d+\/wait$/.test(step.name) && step.status === "running");
const shown = (steps: Steps) =>
  steps
    .filter((step) => step.name.startsWith("last/") && step.bookkeeping !== true)
    .map((step) => step.outcome ?? step.title);

describe("a project's last checks", () => {
  it("start once every reviewer approved, and the merge card says that they passed", async () => {
    let before: Array<string> = [];
    const ended = await run({
      refusesFirst: true,
      // The base requires their check too, which isn't there before the label.
      onTurn: (step, { github }) => {
        if (step === "review/1/reviewer-1") github.pulls.get(7)!.requires = CHECK;
      },
      starts: (github, { head }) => report(github, head, "success"),
      sees: (steps, { github }) => {
        if (github.labelled.length === 0) before = steps.map((step) => step.name);
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
    expect(before).toContain("review/1/reviewer-2");
    const names = ended.steps.map((step) => step.name);
    expect(names.indexOf("gate/1/1")).toBeGreaterThan(names.indexOf("last/1/label"));
    expect(ended.asked).toEqual([`merge/${H1}`]);
    expect(JSON.stringify(ended.world.answered[0]!.request)).toContain(
      "CI and the last checks passed, and every reviewer approved. Merges exactly this version.",
    );
    expect(shown(ended.steps)).toEqual([
      "Asked GitHub for the last checks",
      "The last checks passed",
    ]);
    const own = ended.steps.filter((step) => step.name.startsWith("last/"));
    expect(new Set(own.map((step) => step.section))).toEqual(new Set(["Last checks"]));
  });

  it("that fail go to the builder, with the label off before its push and on for the new one", async () => {
    const labels: Record<string, ReadonlyArray<string> | undefined> = {};
    const ended = await run({
      starts: (github, { head }) => {
        github.logs.set(21, "the button is off the screen\n");
        report(github, head, head === H1 ? "failure" : "success");
      },
      onTurn: (step, { github }) => void (labels[step] = github.pulls.get(7)?.labels),
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H2]);
    expect(ended.gated).toEqual([H2]);
    expect(labels["fix/1"]).toEqual([]);
    expect(ended.labelled).toEqual([`on ${LABEL}`, `off ${LABEL}`, `on ${LABEL}`]);
    expect(ended.turns.slice(4)).toEqual(["fix/1", "review/2/reviewer-1", "review/2/reviewer-2"]);
    const fix = ended.world.turns.find((turn) => turn.step === "fix/1")!.prompt;
    expect(fix).toContain("the button is off the screen");
    expect(shown(ended.steps)).toContain("The last checks failed");
  });

  it("that never appear ask the owner, and Ask again puts the label on anew", async () => {
    let times = 0;
    const ended = await run({
      project: ONE_LOOK,
      answer: (name) => (name === CARD ? "Ask again" : undefined),
      starts: (github, { head }) => (++times === 2 ? report(github, head, "success") : undefined),
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H1]);
    expect(ended.asked).toEqual([CARD]);
    expect(ended.labelled).toEqual([`on ${LABEL}`, `off ${LABEL}`, `on ${LABEL}`]);
    const card = JSON.stringify(ended.world.answered[0]!.request);
    expect(card).toContain("never appeared on this version");
    expect(card).toContain("Nothing merges without them.");
    expect(card).not.toContain("Merge");
  });

  it("that never appear merge nothing when the owner stops", async () => {
    const ended = await run({
      project: ONE_LOOK,
      answer: (name) => (name === CARD ? "Stop" : undefined),
    });
    expect(ended.run.status).toBe("stopped");
    expect([ended.merged, ended.gated, ended.asked]).toEqual([[], [], [CARD]]);
  });

  it("cancelled before they began wait for someone to start them again, and fault no one", async () => {
    const ended = await run({
      starts: (github, { head }) => report(github, head, "cancelled"),
      sees: (steps, { github }) => {
        if (shown(steps).some((text) => text?.startsWith("GitHub cancelled"))) {
          report(github, H1, "success");
        }
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H1]);
    expect(ended.turns).not.toContain("fix/1");
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
    expect(shown(ended.steps)).toEqual([
      "Asked GitHub for the last checks",
      "GitHub cancelled the last checks before they did anything: start them again there, with “Re-run failed jobs”",
      "The last checks passed",
    ]);
  });

  it("cancelled for good ask the owner, without a label that would start a second run", async () => {
    const ended = await run({
      project: ONE_LOOK,
      answer: (name, { github }) => {
        if (name !== CARD) return undefined;
        report(github, H1, "success");
        return "Ask again";
      },
      starts: (github, { head }) => report(github, head, "cancelled"),
    });
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
    expect(JSON.stringify(ended.world.answered[0]!.request)).toContain("nobody started them again");
  });

  it("cancelled before their time hold up no round", async () => {
    const ended = await run({
      onTurn: (step, { github }) => {
        // Somebody put the label on by hand, and GitHub cancelled what it started.
        if (step === "review/1/reviewer-1") report(github, H1, "cancelled");
      },
      sees: (steps, { github }) => {
        if (shown(steps).some((text) => text?.startsWith("GitHub cancelled"))) {
          report(github, H1, "success");
        }
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H1]);
    expect(ended.turns).toContain("review/1/reviewer-2");
    expect(ended.turns).not.toContain("fix/1");
  });

  it("that GitHub skipped ask the owner at once, and no new label is spent on them", async () => {
    const ended = await run({
      starts: (github, { head }) => report(github, head, "success", "skipped"),
      answer: (name) => (name === CARD ? "Stop" : undefined),
    });
    expect(ended.run.status).toBe("stopped");
    expect([ended.merged, ended.gated, ended.asked]).toEqual([[], [], [CARD]]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
    const card = JSON.stringify(ended.world.answered[0]!.request);
    expect(card).toContain("was skipped or ended as neutral");
    expect(card).not.toContain("never appeared");
  });

  it("that turn skipped while the merge card is open merge nothing until they pass again", async () => {
    const ended = await run({
      refusesFirst: true,
      starts: (github, { head }) => report(github, head, "success"),
      answer: (name, { github }) => {
        if (name.startsWith("merge/")) {
          report(github, H1, "success", "skipped");
          return "Merge";
        }
        if (name !== CARD) return undefined;
        expect(github.merges).toEqual([]);
        report(github, H1, "success");
        return "Ask again";
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.asked).toEqual([`merge/${H1}`, CARD]);
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
  });

  it("that turn skipped as the gate answers aren't merged by it", async () => {
    let gates = 0;
    const ended = await run({
      starts: (github, { head }) => report(github, head, "success"),
      onGate: (github) => {
        if (++gates === 1) report(github, H1, "success", "skipped");
      },
      answer: (name, { github }) => {
        if (name !== CARD) return undefined;
        expect(github.merges).toEqual([]);
        report(github, H1, "success");
        return "Ask again";
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.asked).toEqual([CARD]);
    expect([ended.merged, ended.gated]).toEqual([[H1], [H1, H1]]);
  });

  it("say so when it is other checks that still run, which hold the merge too", async () => {
    const ended = await run({
      project: ONE_LOOK,
      refusesFirst: true,
      starts: (github, { head }) => report(github, head, "success"),
      answer: (name, { github }) => {
        if (name.startsWith("merge/")) {
          // Somebody runs the tests again while the card is open.
          github.unfinished.add(H1);
          return "Merge";
        }
        if (name !== CARD) return undefined;
        expect(github.merges).toEqual([]);
        github.unfinished.delete(H1);
        return "Ask again";
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.asked).toEqual([`merge/${H1}`, CARD]);
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
    const card = JSON.stringify(ended.world.answered[1]!.request);
    expect(card).toContain("checks are still running. Wait for them again?");
    expect(card).not.toContain("last checks didn't come through");
  });

  it("drop a version that another push replaced during the wait", async () => {
    const ended = await run({
      starts: (github, { head }) => (head === H2 ? report(github, head, "success") : undefined),
      sees: (steps, { github }) => {
        if (waits(steps) && github.pulls.get(7)!.head === H1) {
          github.push(7, H2);
          // What the older version's checks come to changes nothing any more.
          report(github, H1, "success");
        }
      },
    });
    expect(ended.run.status).toBe("completed");
    expect([ended.merged, ended.gated]).toEqual([[H2], [H2]]);
    expect(ended.turns).toContain("review/2/reviewer-2");
    expect(ended.labelled).toEqual([`on ${LABEL}`, `off ${LABEL}`, `on ${LABEL}`]);
  });

  it("go on over a restart during the wait, with the label put on once", async () => {
    const ended = await run({
      restart: { at: waits },
      sees: (steps, world) => {
        if (world.restarted && waits(steps)) report(world.github, H1, "success");
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
  });

  it("are asked for once when a restart cuts off the step that puts the label on", async () => {
    const back = Promise.withResolvers<void>();
    const ended = await run({
      restart: { at: (_, { github }) => github.labelled.length > 0 },
      // GitHub has the label, and its answer never reaches the server that asked.
      starts: async (github, { head }) => {
        report(github, head, "success");
        await back.promise;
      },
      sees: (_, { restarted }) => {
        if (restarted) back.resolve();
      },
    });
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`on ${LABEL}`]);
  });

  it("don't count a label that someone else put on", async () => {
    const ended = await run({
      onTurn: (step, { github }) => {
        // On for the version before, whose checks passed: GitHub starts nothing for it here.
        if (step === "review/1/reviewer-1") github.pulls.get(7)!.labels = [LABEL];
      },
      starts: (github, { head }) => report(github, head, "success"),
    });
    expect(ended.merged).toEqual([H1]);
    expect(ended.labelled).toEqual([`off ${LABEL}`, `on ${LABEL}`]);
  });

  it("aren't there for a project that names none", async () => {
    const ended = await run({ refusesFirst: true, project: { last_checks: undefined } });
    expect(ended.merged).toEqual([H1]);
    expect(ended.steps.filter((step) => step.name.includes("last"))).toEqual([]);
    expect(ended.world.github.calls.filter((call) => call.includes("labels"))).toEqual([]);
    expect(JSON.stringify(ended.world.answered[0]!.request)).toContain(
      "CI passed and every reviewer approved. Merges exactly this version.",
    );
  });
});
