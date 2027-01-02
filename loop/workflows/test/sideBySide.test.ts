// A round's reviews and its tests at once, end to end: each order the two can end in, with a push,
// a conflict or a restart between. Nothing here runs a real agent, box or podman.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  builds,
  dispatches,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type Turn,
  type World,
} from "./harness.ts";

const H1 = sha("first push");
const H2 = sha("second push");
const HEADS = [H1, H2, sha("third push"), sha("fourth push"), sha("fifth push")];
const FIRST = "review/1/reviewer-1";
const SECOND = "review/1/reviewer-2";
const WATCH = "ci/1/beside/1";

type Steps = ReadonlyArray<WorkflowStep>;
type Said = ReturnType<typeof reviews>;
const ACTIONS = { slug: "github-actions" };
const PASSED = { name: "Test", status: "completed", conclusion: "success" };
const FAILED = { name: "Test", status: "completed", conclusion: "failure", id: 11, app: ACTIONS };
const LINT = { name: "Lint", status: "completed", conclusion: "failure", id: 12, app: ACTIONS };
const RUNNING = { name: "Test", status: "in_progress", conclusion: null };

const finding = (summary: string) => [{ summary, file: "a.ts", line: 1 }];
const done = (steps: Steps, name: string) =>
  steps.some((step) => step.name === name && step.status === "completed");
const going = (steps: Steps, name: string) =>
  steps.some((step) => step.name === name && step.status === "running");
/** Whether both reviews are in and the run now only waits for the tests. */
const waitsForTests = (steps: Steps) =>
  steps.some((step) => /^ci\/1\/\d+\/wait$/.test(step.name) && step.status === "running");
const names = (ended: { readonly steps: Steps }) => ended.steps.map((step) => step.name);
const turns = (world: World) => world.turns.map((turn) => turn.step);
const prompt = (world: World, step: string) =>
  world.turns.find((turn) => turn.step === step)!.prompt;

/**
 * What each gate of a run rested on: its round's reviews and CI as last read, each for the head that
 * the round reviewed, and whether a card was open since that read.
 */
const gatesRestOn = (steps: Steps) =>
  steps.flatMap((gate, at) => {
    const round = /^gate\/(\d+)\/\d+$/.exec(gate.name)?.[1];
    if (round === undefined) return [];
    const earlier = steps.slice(0, at);
    const of = (step: WorkflowStep | undefined) =>
      step?.result as { head: string; verdict?: string; state?: string } | undefined;
    const { head } = of(earlier.find((step) => step.name === `head/${round}`))!;
    const read = earlier.findLastIndex((step) => new RegExp(`^ci/${round}/\\d+$`).test(step.name));
    const told = [
      ...earlier.filter((step) => step.name.startsWith(`review/${round}/`)).map(of),
      of(earlier[read]),
    ];
    return [
      [
        ...told.map((one) => (one?.head === head ? (one.verdict ?? one.state) : "another head")),
        ...(earlier.slice(read).some((step) => step.kind === "ask") ? ["a card since"] : []),
      ],
    ];
  });

/**
 * A run whose first head's tests run until `tests` says how they ended, and whose agents each take
 * until `holds` lets them go. `said` changes what a turn's agent returns.
 */
const round = async ({
  tests,
  holds,
  said,
  project,
  sees,
  gate,
  ...rest
}: Partial<Omit<Scenario, "finishes">> & {
  /** The first head's checks from when this first holds; they run for good where it gives none. */
  readonly tests?: (
    steps: Steps,
    world: World,
  ) => ReadonlyArray<typeof PASSED | typeof FAILED | typeof RUNNING> | undefined;
  /** Whether a turn's agent is still at work. */
  readonly holds?: (step: string, steps: Steps, world: World) => boolean;
  readonly said?: (turn: Turn, output: Said, world: World) => unknown;
  /** Whether the gate lets a head through the so-manieth time it is asked; always by default. */
  readonly gate?: (head: string, asked: number) => boolean;
}) => {
  const waiting = new Map<string, () => void>();
  const gated: Array<string> = [];
  let pushed = 0;
  let latest: Steps = [];
  const ended = await runTicket({
    answer: () => undefined,
    ...rest,
    agent: (turn, world) => {
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build" || turn.step.startsWith("fix/")) {
        const output = builds(world, turn, HEADS[pushed++]!);
        if (turn.step === "build") world.github.checks.set(H1, [RUNNING]);
        return said?.(turn, output as never, world) ?? output;
      }
      const output = reviews(world, turn, "approve");
      return said?.(turn, output, world) ?? output;
    },
    finishes: (turn, world) =>
      holds?.(turn.step, latest, world) === true
        ? new Promise<void>((resolve) => void waiting.set(turn.step, resolve))
        : undefined,
    sees: (steps, world) => {
      latest = steps;
      sees?.(steps, world);
      const now = tests?.(steps, world);
      if (now !== undefined) world.github.checks.set(H1, [...now]);
      for (const [step, go] of waiting) {
        if (holds?.(step, steps, world) === true) continue;
        waiting.delete(step);
        go();
      }
    },
    warden: {
      gate: ({ head }) => {
        gated.push(head);
        return gate?.(head, gated.length) === false
          ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
          : { allow: true, reasons: ["both reviews approve it"] };
      },
    },
    project: { ci: { poll: "60 millis", polls: 1_000 }, ...project },
  });
  for (const rests of gatesRestOn(ended.steps)) {
    expect(rests).toEqual(["approve", "approve", "passing"]);
  }
  return { ...ended, gated };
};
const merged = (ended: { readonly world: World }) =>
  ended.world.github.merges.map((merge) => merge.sha);

describe("a round's reviews beside its tests", () => {
  it("starts the first review while the tests run, and merges once both are through: tests first", async () => {
    const ended = await round({
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      holds: (step, steps) => step === FIRST && !done(steps, WATCH),
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H1]);
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND]);
    // One watch of the tests, and no wait for them after it.
    expect(names(ended).filter((name) => name.startsWith("ci/1/") && name.includes("be"))).toEqual([
      WATCH,
    ]);
    expect(names(ended).filter((name) => name.endsWith("/wait"))).toEqual([]);
    const together = ended.steps.filter((step) => step.together !== undefined);
    expect(together.map((step) => [step.name, step.together])).toEqual([
      [WATCH, "A review while the tests run"],
      [FIRST, "A review while the tests run"],
    ]);
    expect(prompt(ended.world, FIRST)).toContain("checks still run at this commit");
    expect(prompt(ended.world, FIRST)).toContain("is never a finding");
    expect(prompt(ended.world, SECOND)).not.toContain("checks still run at this commit");
  });

  it("holds nothing but the merge once both reviews are in: reviews first", async () => {
    let asked = false;
    const ended = await round({
      tests: (steps) => {
        if (!waitsForTests(steps)) return undefined;
        asked = steps.some((step) => /^(gate|merge|pictures)\//.test(step.name));
        return [PASSED];
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(asked).toBe(false);
    expect(merged(ended)).toEqual([H1]);
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND]);
    const order = names(ended);
    expect(order.findIndex((name) => name.startsWith("gate/"))).toBeGreaterThan(
      order.findLastIndex((name) => name.startsWith("ci/1/")),
    );
  });

  it("gives the builder a finding at once, and nobody else the head", async () => {
    const ended = await round({
      said: (turn, output) =>
        turn.step === FIRST
          ? { ...output, verdict: "changes", findings: finding("It rounds twice.") }
          : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.gated).toEqual([H2]);
    expect(turns(ended.world)).toEqual([
      "dispatch",
      "build",
      FIRST,
      "fix/1",
      "review/2/reviewer-1",
      "review/2/reviewer-2",
    ]);
    const fix = prompt(ended.world, "fix/1");
    expect(fix).toContain("It rounds twice.");
    expect(fix).not.toContain("Checks have also failed");
    // The first head's tests never ended, and nothing waited for them.
    expect(names(ended).filter((name) => name.endsWith("/wait"))).toEqual([]);
  });

  it("gives the builder a finding and the tests that failed during the review in one fix", async () => {
    const ended = await round({
      tests: (steps, { github }) => {
        if (!going(steps, FIRST)) return undefined;
        github.logs.set(11, "expected 3 to be 4\n");
        return [FAILED];
      },
      holds: (step, steps) => step === FIRST && !done(steps, WATCH),
      said: (turn, output) =>
        turn.step === FIRST
          ? { ...output, verdict: "changes", findings: finding("It rounds twice.") }
          : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world).filter((step) => step.startsWith("fix/"))).toEqual(["fix/1"]);
    expect(turns(ended.world)).not.toContain(SECOND);
    const fix = prompt(ended.world, "fix/1");
    expect(fix).toContain("It rounds twice.");
    expect(fix).toContain("Checks have also failed on that version");
    expect(fix).toContain("expected 3 to be 4");
  });

  it("lets the review end when the tests fail during it, then starts no other on that head", async () => {
    const ended = await round({
      tests: (steps) => (going(steps, FIRST) ? [FAILED] : undefined),
      holds: (step, steps) => step === FIRST && !done(steps, WATCH),
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world)).toEqual([
      "dispatch",
      "build",
      FIRST,
      "fix/1",
      "review/2/reviewer-1",
      "review/2/reviewer-2",
    ]);
    expect(prompt(ended.world, "fix/1")).toContain("CI failed on the pull request's last push");
  });

  it("tells a reviewer what failed so far, and asks the next only once a rerun passed", async () => {
    let reran = false;
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step === "build") github.checks.set(H1, [RUNNING, LINT]);
      },
      tests: (steps) => {
        if (reran || !waitsForTests(steps)) return undefined;
        reran = true;
        return [PASSED, { ...PASSED, name: "Lint" }];
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H1]);
    expect(prompt(ended.world, FIRST)).toContain("Failed so far:");
    expect(prompt(ended.world, FIRST)).toContain("Lint");
    const order = names(ended);
    const waited = order.findIndex((name) => /^ci\/1\/\d+\/wait$/.test(name));
    expect(order.indexOf(FIRST)).toBeLessThan(waited);
    expect(waited).toBeLessThan(order.indexOf(SECOND));
  });

  it("never merges a head that lists no tests at all, whatever its reviews say", async () => {
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step === "build") github.checks.set(H1, []);
      },
      project: { ci: { poll: "60 millis", polls: 1 } },
    });
    expect(ended.run.status).toBe("stopped");
    expect(ended.run.detail).toContain("CI didn't finish in time");
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND]);
    expect([...merged(ended), ...ended.gated]).toEqual([]);
  });

  it.each(["a conflict", "failed tests"])(
    "starts no review on a head with %s as the round starts",
    async (what) => {
      const ended = await round({
        said: (turn, _, { github }) => {
          if (turn.step !== "build") return;
          if (what === "a conflict") github.pulls.get(7)!.conflicted = true;
          else github.checks.set(H1, [FAILED]);
        },
      });
      expect(ended.run.status).toBe("completed");
      expect(merged(ended)).toEqual([H2]);
      expect(turns(ended.world)).toEqual([
        "dispatch",
        "build",
        "fix/1",
        "review/2/reviewer-1",
        "review/2/reviewer-2",
      ]);
    },
  );

  it("starts no review on a head that passed before its base moved into a conflict", async () => {
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step !== "build") return;
        github.checks.set(H1, [PASSED]);
        github.pulls.get(7)!.conflicted = true;
        github.keepsChecks = true;
        github.unknown.set(7, 1);
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world)).not.toContain(FIRST);
    expect(prompt(ended.world, "fix/1")).toContain("no longer merges cleanly into `main`");
  });

  it("starts no review until GitHub says whether the head conflicts", async () => {
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step !== "build") return;
        github.pulls.get(7)!.conflicted = true;
        github.unknown.set(7, 1);
      },
      // The looks for that come on top of the ones the project gives the tests.
      project: { ci: { poll: "60 millis", polls: 1 } },
    });
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world)).not.toContain(FIRST);
  });

  it("sends a conflict that comes during the review back, and asks no other reviewer", async () => {
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step === FIRST) github.pulls.get(7)!.conflicted = true;
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world)).not.toContain(SECOND);
    expect(prompt(ended.world, "fix/1")).toContain("no longer merges cleanly into `main`");
  });

  it("drops a head once another is pushed during both: nothing of it goes on or counts", async () => {
    let late = 0;
    const ended = await round({
      said: (turn, _, { github }) => {
        if (turn.step !== FIRST) return;
        github.afterChecksRead = (commit) => {
          if (commit === H1 && github.pulls.get(7)!.head !== H1) late++;
        };
      },
      holds: (step, steps) => step === FIRST && !done(steps, WATCH),
      sees: (steps, { github }) => {
        if (going(steps, WATCH)) github.push(7, H2);
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.gated).toEqual([H2]);
    expect(turns(ended.world)).toEqual([
      "dispatch",
      "build",
      FIRST,
      "review/2/reviewer-1",
      "review/2/reviewer-2",
    ]);
    // At most the look under way as the push came.
    expect(late).toBeLessThanOrEqual(1);
  });

  it("reviews a head pushed while it waits for the tests at once, not after that head's tests", async () => {
    const ended = await round({
      sees: (steps, { github }) => {
        if (waitsForTests(steps) && github.pulls.get(7)!.head === H1) {
          github.checks.set(H2, [RUNNING]);
          github.push(7, H2);
        }
        if (going(steps, "review/2/reviewer-1")) github.checks.set(H2, [PASSED]);
      },
    });
    expect(ended.run.status).toBe("completed");
    expect([ended.gated, merged(ended)]).toEqual([[H2], [H2]]);
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain("checks still run at this commit");
  });

  it("runs every review and the tests at once where the project asks for that", async () => {
    let all = false;
    const ended = await round({
      project: { review_order: "together" },
      tests: () => (all ? [PASSED] : undefined),
      holds: (step, steps) => {
        all ||= [FIRST, SECOND, WATCH].every((name) => going(steps, name));
        return step.startsWith("review/1/") && !all;
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(all).toBe(true);
    expect(merged(ended)).toEqual([H1]);
  });

  it.each<{
    readonly when: string;
    readonly at: (steps: Steps) => boolean;
    /** The review at work at the restart, which goes on after it. */
    readonly working?: string;
    /** The tests end before the restart, not after it. */
    readonly ended?: true;
  }>([
    {
      when: "both run",
      at: (steps) => going(steps, FIRST) && going(steps, WATCH),
      working: FIRST,
    },
    {
      when: "the review runs and the tests ended",
      at: (steps) => done(steps, WATCH),
      working: FIRST,
      ended: true,
    },
    {
      when: "the second review and the tests run",
      at: (steps) => going(steps, SECOND) && going(steps, "ci/1/beside/2"),
      working: SECOND,
    },
    { when: "only the tests run", at: waitsForTests },
  ])("asks nobody twice after a restart while $when", async ({ at, working, ended: first }) => {
    const ended = await round({
      restart: { at },
      tests: (steps, { restarted }) =>
        restarted === true || (first === true && going(steps, FIRST)) ? [PASSED] : undefined,
      holds: (step, _, { restarted }) => step === working && restarted !== true,
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.world.restarted).toBe(true);
    expect(merged(ended)).toEqual([H1]);
    expect(ended.gated).toEqual([H1]);
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND]);
    expect(ended.steps.filter((step) => step.status !== "completed")).toEqual([]);
  });
});

describe("the tests read again after a proof", () => {
  const proved = (during: (world: World) => void, outcome = "proved") => {
    const file = "src/ring.c";
    return round({
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      project: { prove: { wait: "1 minute", watch: "1 second" } },
      github: (state) => {
        state.changed = [file];
        state.files.set(file, "int ring_push(struct ring *r, int v);\n");
      },
      aristotle: {
        script: [
          {
            result: {
              status: "COMPLETE",
              summary: "Proved it.",
              properties: [{ name: "ring_push_in_bounds", outcome }],
            },
          },
        ],
      },
      answer: (name, world) => {
        if (!/^proof\/\d+\/ask$/.test(name)) return undefined;
        if (name === "proof/1/ask") during(world);
        return name === "proof/1/ask" ? "Prove it" : "Skip it";
      },
      said: (turn) =>
        turn.step.endsWith("/offer")
          ? {
              worth: turn.step === "proof/1/offer",
              why: "ring_push indexes an array with a counter.",
              files: [file],
              context: [],
              properties: ["ring_push never writes past the end of data."],
            }
          : undefined,
    });
  };

  it("sends a check that failed meanwhile to the builder, and never merges that head", async () => {
    const ended = await proved(({ github }) => void github.checks.set(H1, [FAILED]));
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.gated).toEqual([H2]);
    expect(prompt(ended.world, "fix/1")).toContain("CI failed on the pull request's last push");
  });

  it("sends it with what the proof refuted, in one fix", async () => {
    const ended = await proved(({ github }) => void github.checks.set(H1, [FAILED]), "refuted");
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(turns(ended.world).filter((step) => step.startsWith("fix/"))).toEqual(["fix/1"]);
    expect(prompt(ended.world, "fix/1")).toContain("ring_push_in_bounds");
    expect(prompt(ended.world, "fix/1")).toContain("Checks have also failed on that version");
  });

  it("reviews a head pushed meanwhile afresh", async () => {
    const ended = await proved(({ github }) => github.push(7, H2));
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.gated).toEqual([H2]);
    expect(turns(ended.world)).toContain("review/2/reviewer-2");
  });
});

describe("the tests read again after a merge card, which can wait for days", () => {
  /** Runs to the merge card of the first head, where `meanwhile` happens before the owner's Merge. */
  const carded = (
    meanwhile: (world: World) => void,
    over: Partial<Parameters<typeof round>[0]> = {},
  ) =>
    round({
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      gate: (_, asked) => asked > 1,
      answer: (name, world) => {
        if (!name.startsWith("merge/")) return undefined;
        if (name === `merge/${H1}`) meanwhile(world);
        return "Merge";
      },
      ...over,
    });

  it("sends a check that failed by then to the builder, and asks no gate for that head", async () => {
    const ended = await carded(({ github }) => void github.checks.set(H1, [FAILED]));
    expect(ended.run.status).toBe("completed");
    expect(ended.gated).toEqual([H1, H2]);
    expect(merged(ended)).toEqual([H2]);
    expect(prompt(ended.world, "fix/1")).toContain("CI failed on the pull request's last push");
  });

  it("does so too where the owner was asked before any gate", async () => {
    const ended = await carded(({ github }) => void github.checks.set(H1, [FAILED]), {
      gate: () => true,
      project: { pictures: { paths: ["a.ts"] } },
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.gated).toEqual([H2]);
    expect(merged(ended)).toEqual([H2]);
  });

  it("waits for a check that runs again, then merges the same head", async () => {
    const ended = await carded(({ github }) => void github.checks.set(H1, [RUNNING]), {
      tests: (steps) => (going(steps, FIRST) || waitsForTests(steps) ? [PASSED] : undefined),
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.gated).toEqual([H1, H1]);
    expect(merged(ended)).toEqual([H1]);
  });

  it("sends a conflict by then back", async () => {
    const ended = await carded(({ github }) => {
      github.pulls.get(7)!.conflicted = true;
      github.keepsChecks = true;
    });
    expect([ended.gated, merged(ended)]).toEqual([[H1, H2], [H2]]);
    expect(prompt(ended.world, "fix/1")).toContain("no longer merges cleanly into `main`");
  });

  it("reviews a head pushed by then", async () => {
    const ended = await carded(({ github }) => github.push(7, H2));
    expect([ended.gated, merged(ended)]).toEqual([[H1, H2], [H2]]);
    expect(turns(ended.world)).not.toContain("fix/1");
  });

  it("reviews it at once, also while its tests still run", async () => {
    const ended = await carded(
      ({ github }) => {
        github.checks.set(H2, [RUNNING]);
        github.push(7, H2);
      },
      {
        sees: (steps, { github }) => {
          if (going(steps, "review/2/reviewer-1")) github.checks.set(H2, [PASSED]);
        },
      },
    );
    expect(ended.run.status).toBe("completed");
    expect([ended.gated, merged(ended)]).toEqual([[H1, H2], [H2]]);
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain("checks still run at this commit");
  });

  it("asks the owner nothing about a head with a check that failed while the gate said no", async () => {
    let world: World | undefined;
    const ended = await round({
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      said: (_, __, now) => void (world = now),
      gate: (head) => {
        if (head !== H1) return true;
        world!.github.checks.set(H1, [FAILED]);
        return false;
      },
      answer: () => "Merge",
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered).toEqual([]);
    expect([ended.gated, merged(ended)]).toEqual([[H1, H2], [H2]]);
    expect(prompt(ended.world, "fix/1")).toContain("CI failed on the pull request's last push");
  });
});

describe("the pictures of a check that ends after the reviews began", () => {
  const LOOK = "pictures/1/check/reviewer-1";
  const PAGE = sha("page");
  const url = `https://github.com/owner/repo/tree/${PAGE}`;
  const status = (state: string, description: string, target_url?: string) => ({
    context: "iPhone check",
    state,
    description,
    creator: { login: "owner" },
    ...(target_url === undefined ? {} : { target_url }),
  });
  const walked = ({ github }: World, head = H1) => {
    github.status(head, status("success", "Passed in 90 min", url));
    github.pages.set(PAGE, {
      message: `iPhone check of pull request 7, commit ${head}\n`,
      files: {
        "files/differs.txt": "1 of 90 pictures\nnew duo-open/1-rain-dark.png",
        "files/differs/duo-open/1-rain-dark.png": "picture",
      },
    });
  };
  /** The tests pass at once, and the walk ends once `ends` holds: with both reviews in by default. */
  const walking = (
    over: Partial<Parameters<typeof round>[0]> = {},
    ends: (steps: Steps) => boolean = waitsForTests,
    seeing = "first",
  ) =>
    round({
      tests: (steps, world) => {
        if (ends(steps)) walked(world);
        return [PASSED];
      },
      project: {
        pictures: {
          paths: ["apps/web/**"],
          phone: ["a.ts"],
          seeing: [seeing],
          check: { name: "iPhone check" },
        },
      },
      pictures: ({ turns: had }) => ({
        pictures: [{ step: "pictures/1/check", role: "iPhone check", commit: H1 }],
        viewed: had.map(({ step }) => step).filter((step) => step === LOOK),
        shown: had.flatMap(({ step }) => (step === LOOK ? [{ step, of: "pictures/1/check" }] : [])),
      }),
      answer: (name) => (name.startsWith("merge/") ? "Merge" : undefined),
      ...over,
    });

  it("reach a reviewer in a look of their own, before the owner is asked or the gate", async () => {
    const ended = await walking({
      said: (turn, output) =>
        turn.step === LOOK ? { ...output, saw: "The rain page is new." } : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H1]);
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND, LOOK]);
    const order = names(ended);
    expect(order.findLastIndex((name) => name.endsWith("/wait"))).toBeLessThan(
      order.indexOf("pictures/1/check"),
    );
    expect(order.indexOf(LOOK)).toBeLessThan(order.indexOf("pictures/1"));
    expect(ended.steps.find((step) => step.name === LOOK)).toMatchObject({
      points: ["In the pictures: The rain page is new."],
    });
    expect(prompt(ended.world, FIRST)).toContain("`iPhone check` takes of this commit come later");
    expect(prompt(ended.world, FIRST)).not.toContain(url);
    expect(prompt(ended.world, SECOND)).not.toContain("come later");
    expect(prompt(ended.world, LOOK)).toContain("look at the pictures alone");
    expect(prompt(ended.world, LOOK)).toContain(url);
    expect(JSON.stringify(ended.world.answered[0]!.request)).toContain(
      "This changes the phone app: see the iPhone check's pictures below.",
    );
    expect(JSON.stringify(ended.world.answered[0]!.request)).not.toContain("No reviewer set");
  });

  it("send the head back for what that look finds", async () => {
    const ended = await walking({
      said: (turn, output, world) => {
        if (turn.step === "fix/1") world.github.status(H2, status("success", "Nothing to run"));
        return turn.step === LOOK
          ? { ...output, verdict: "changes", findings: finding("The title is cut off.") }
          : undefined;
      },
    });
    expect(ended.run.status).toBe("completed");
    expect([ended.gated, merged(ended)]).toEqual([[H2], [H2]]);
    expect(prompt(ended.world, "fix/1")).toContain("The title is cut off.");
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain("The title is cut off.");
  });

  it("send nothing back of a head that another push replaced during that look", async () => {
    const ended = await walking({
      said: (turn, output, world) => {
        if (turn.step !== LOOK) return undefined;
        world.github.status(H2, status("success", "Nothing to run"));
        world.github.push(7, H2);
        return { ...output, verdict: "changes", findings: finding("The title is cut off.") };
      },
    });
    expect(ended.run.status).toBe("completed");
    expect([ended.gated, merged(ended)]).toEqual([[H2], [H2]]);
    expect(turns(ended.world)).not.toContain("fix/1");
  });

  it("are in the brief of a later review instead, where that reviewer looks at pictures", async () => {
    const ended = await walking(
      { holds: (step, steps) => step === FIRST && !done(steps, WATCH) },
      (steps) => going(steps, FIRST),
      "second",
    );
    expect(ended.run.status).toBe("completed");
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND]);
    expect(prompt(ended.world, SECOND)).toContain(url);
    expect(prompt(ended.world, SECOND)).not.toContain("look at the pictures alone");
  });

  it("are looked at once, also after a restart during that look", async () => {
    const ended = await walking({
      restart: { at: (steps) => going(steps, LOOK) },
      holds: (step, _, { restarted }) => step === LOOK && restarted !== true,
    });
    expect(ended.run.status).toBe("completed");
    expect(ended.world.restarted).toBe(true);
    expect(merged(ended)).toEqual([H1]);
    expect(turns(ended.world)).toEqual(["dispatch", "build", FIRST, SECOND, LOOK]);
    expect(ended.world.brought).toHaveLength(1);
  });
});

describe("a check that a label asks for late", () => {
  const phones = (state: string) => ({
    context: "Phones",
    state,
    description: "Passed",
    creator: { login: "owner" },
  });

  it.each([
    ["the first review", FIRST],
    ["the last review", SECOND],
  ])("holds the head when the label comes during %s", async (_, during) => {
    let asked: boolean | undefined;
    const ended = await round({
      tests: (steps, { github }) => {
        if (waitsForTests(steps) && asked === undefined) {
          asked = steps.some((step) => /^(gate|merge|land)\//.test(step.name));
          github.status(H1, phones("success"));
        }
        return [PASSED];
      },
      said: (turn, __, { github }) => {
        if (turn.step === during) github.pulls.get(7)!.labels = ["loop-check:Phones"];
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(asked).toBe(false);
    expect([ended.gated, merged(ended)]).toEqual([[H1], [H1]]);
  });

  it("holds the head when the label comes while the merge card is open", async () => {
    let waited = false;
    const ended = await round({
      tests: (steps, { github }) => {
        if (waitsForTests(steps)) {
          waited = true;
          github.status(H1, phones("success"));
        }
        return [PASSED];
      },
      gate: (_, asked) => asked > 1,
      answer: (name, { github }) => {
        if (!name.startsWith("merge/")) return undefined;
        github.pulls.get(7)!.labels = ["loop-check:Phones"];
        return "Merge";
      },
    });
    expect(ended.run.status).toBe("completed");
    expect(waited).toBe(true);
    expect([ended.gated, merged(ended)]).toEqual([[H1, H1], [H1]]);
  });
});

/** The workflow as it was before a review started while the tests ran. */
const before = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.join(import.meta.dirname, "..");
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
  const source = NodeFS.readFileSync(NodePath.join(here, "ticket.ts"), "utf8");
  const old = source.replace("          beside: true as const,\n", "");
  if (old === source) throw new Error("ticket.ts no longer marks its runs.");
  NodeFS.writeFileSync(NodePath.join(folder, "ticket.ts"), old);
  return folder;
};

describe("a run from before reviews started with the tests", () => {
  it("keeps its order to its end: no review until the tests passed", async () => {
    const folder = before();
    try {
      const ended = await round({
        restart: { from: NodePath.join(folder, "ticket.ts"), at: waitsForTests },
        tests: (steps, world) =>
          world.restarted === true && waitsForTests(steps) ? [PASSED] : undefined,
      });
      expect(ended.run.status).toBe("completed");
      expect(merged(ended)).toEqual([H1]);
      const order = names(ended);
      expect(order.findLastIndex((name) => name.startsWith("ci/1/"))).toBeLessThan(
        order.indexOf(FIRST),
      );
      expect(order.filter((name) => name.includes("/beside/"))).toEqual([]);
      expect(prompt(ended.world, FIRST)).not.toContain("checks still run at this commit");
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("a point the builder can't settle from its box", () => {
  const POINT = "The app must be looked at on a real phone.";
  const blocked = (answer: Scenario["answer"]) =>
    round({
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      answer,
      said: (turn, output) =>
        turn.step === FIRST
          ? { ...output, verdict: "changes", findings: finding(POINT) }
          : turn.step === "fix/1"
            ? {
                ...output,
                answers: [{ finding: 1, answer: "blocked", reason: "This box has no phone." }],
              }
            : undefined,
    });

  it("goes to the owner once, whose word every later reviewer gets", async () => {
    const ended = await blocked((name) => (name === "blocked/1" ? "Go on without it" : undefined));
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.world.answered.map(({ name }) => name)).toEqual(["blocked/1"]);
    const body = JSON.stringify(ended.world.answered[0]!.request);
    expect(body).toContain(POINT);
    expect(body).toContain("This box has no phone.");
    for (const step of ["review/2/reviewer-1", "review/2/reviewer-2"]) {
      expect(prompt(ended.world, step)).toContain("## Points the owner settled");
      expect(prompt(ended.world, step)).toContain("Don't raise a point the owner settled");
    }
  });

  it("isn't settled by an instruction from no signed-in app", async () => {
    const ended = await blocked((name) =>
      name === "blocked/1"
        ? { choice: "Go on with an instruction", reason: "Use the spare phone.", unsigned: true }
        : undefined,
    );
    expect(ended.run.status).toBe("completed");
    for (const step of ["review/2/reviewer-1", "review/2/reviewer-2"]) {
      expect(prompt(ended.world, step)).not.toContain("the owner settled");
      expect(prompt(ended.world, step)).not.toContain("Use the spare phone.");
    }
  });

  it("stops the run on the owner's word", async () => {
    const ended = await blocked((name) => (name === "blocked/1" ? "Stop" : undefined));
    expect(ended.run.status).toBe("stopped");
    expect(merged(ended)).toEqual([]);
  });
});

describe("a late round", () => {
  it("tells its reviewers what still holds the merge, from the round the project sets", async () => {
    const ended = await round({
      project: { late_round: 2 },
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      said: (turn, output) =>
        turn.step === FIRST
          ? { ...output, verdict: "changes", findings: finding("It rounds twice.") }
          : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect(prompt(ended.world, FIRST)).not.toContain("less holds the merge");
    expect(prompt(ended.world, "review/2/reviewer-1")).toContain(
      "This is round 2, and from round 2 on less holds the merge.",
    );
  });

  it("keeps small points from the builder, and gives them to the next reviewers", async () => {
    const ended = await round({
      project: { late_round: 1 },
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      // Nothing it can't settle is asked about a point it never got.
      answer: () => "Stop",
      said: (turn, output) =>
        turn.step === FIRST
          ? {
              ...output,
              verdict: "changes",
              findings: finding("It rounds twice."),
              small: finding("A comment is long."),
            }
          : turn.step === "review/2/reviewer-1"
            ? { ...output, small: finding("The comment is still long.") }
            : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect(merged(ended)).toEqual([H2]);
    expect(ended.world.answered).toEqual([]);
    expect(prompt(ended.world, "fix/1")).toContain("It rounds twice.");
    expect(prompt(ended.world, "fix/1")).not.toContain("A comment is long.");
    for (const step of ["review/2/reviewer-1", "review/2/reviewer-2"]) {
      const text = prompt(ended.world, step);
      expect(text.slice(text.indexOf("which the builder wasn't asked to fix"))).toContain(
        "A comment is long.",
      );
    }
    const body = ended.world.github.pulls.get(7)!.body;
    expect(body).toContain("The comment is still long.");
    expect(body).not.toContain("A comment is long.");
  });

  it("is held by changes that name only small points, which the builder then gets", async () => {
    const ended = await round({
      project: { late_round: 1 },
      tests: (steps) => (going(steps, FIRST) ? [PASSED] : undefined),
      said: (turn, output) =>
        turn.step === FIRST
          ? { ...output, verdict: "changes", small: finding("A comment is long.") }
          : undefined,
    });
    expect(ended.run.status).toBe("completed");
    expect([ended.gated, merged(ended)]).toEqual([[H2], [H2]]);
    expect(prompt(ended.world, "fix/1")).toContain("A comment is long.");
  });
});
