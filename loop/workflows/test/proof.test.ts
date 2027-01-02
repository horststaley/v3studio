// The ticket run's proof steps end to end, against a fake Aristotle CLI: no real run, key or
// credit. The run's own steps, GitHub, the warden and the tracker are the harness's stand-ins.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { WorkflowAgentRole } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { readOnlyStep } from "../../../apps/server/src/mcp/workflowRoles.ts";
import {
  ARISTOTLE_KEY,
  builds,
  dispatches,
  type FakeTask,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type Turn,
  type World,
} from "./harness.ts";

const H1 = sha("first push");
const H2 = sha("second push");
const H3 = sha("third push");

const RING = "int ring_push(struct ring *r, int v) { r->data[r->head++] = v; return 0; }\n";
const FIXED =
  "int ring_push(struct ring *r, int v) { if (r->head >= 8) return -1; r->data[r->head++] = v; return 0; }\n";
// A BOM and U+FFFD itself in a comment: still text, and sent as it is.
const HEADER = "\uFEFFstruct ring { int head; int data[8]; }; /* \uFFFD */\n";

const OFFER = {
  worth: true,
  why: "ring_push indexes an array with a counter.",
  files: ["src/ring.c"],
  context: ["src/ring.h"],
  properties: ["ring_push never writes past the end of data."],
};

const proved = (name = "ring_push_in_bounds"): FakeTask => ({
  result: {
    status: "COMPLETE",
    summary: "Assumes head starts below 8. Proved ring_push stays in bounds.",
    properties: [{ name, outcome: "proved" }],
  },
});

const refuted: FakeTask = {
  result: {
    status: "COMPLETE",
    summary: "ring_push writes data[8] when head is 8.",
    properties: [
      {
        name: "ring_push_in_bounds",
        outcome: "refuted",
        evidence_message: "head = 8 writes data[8]",
      },
    ],
  },
};

type Agent = (turn: Turn, world: World) => unknown;

/**
 * A project that proves: the PR changes a C file, the builder offers it, the reviewers approve.
 * `agent` answers first where it returns something.
 */
const proving = (
  over: Partial<Scenario> & {
    readonly script?: ReadonlyArray<FakeTask>;
    readonly agent?: Agent;
    readonly prove?: Record<string, string>;
  },
): Scenario => {
  const heads = [H1, H2];
  let pushed = 0;
  const { script, agent, prove, ...rest } = over;
  return {
    agent: (turn, world) => {
      const own = agent?.(turn, world);
      if (own !== undefined) return own;
      if (turn.step === "dispatch") return dispatches();
      if (turn.step === "build" || turn.step.startsWith("fix/"))
        return builds(world, turn, heads[pushed++]!);
      if (/^proof\/\d+\/offer$/.test(turn.step)) return OFFER;
      return reviews(world, turn, "approve");
    },
    answer: (name) => (/^proof\/\d+\/ask$/.test(name) ? "Prove it" : undefined),
    project: { prove: { wait: "1 hour", ...prove } },
    github: (state) => {
      state.changed = ["src/ring.c", "README.md"];
      state.files.set("src/ring.c", RING);
      state.files.set("src/ring.h", HEADER);
    },
    aristotle: { script: script ?? [proved()] },
    ...rest,
  };
};

const steps = (ended: { steps: ReadonlyArray<{ name: string }> }) =>
  ended.steps.map((step) => step.name);
const commands = (world: World) =>
  (world.aristotle()?.calls ?? [])
    // Less the dry run, and each read of the balance, or of the questions that answers none.
    .filter((call) => !call.includes("--dry-run") && call[0] !== "balance")
    .filter((call) => call[0] !== "questions" || call.includes("--answer"))
    .map((call) => call[0]);
const prComments = (world: World) => (world.github.comments.get(7) ?? []).map((c) => c.body);
const asked = (world: World, name: string) =>
  world.answered.find((answered) => answered.name === name)!.request as {
    title: string;
    choices: Array<string>;
    data: { body: string; onlyYou?: boolean };
  };
/** The fix the builder pushes for round 1 changes the C file. */
const fixing: Agent = (turn, world) => {
  if (turn.step === "fix/1") world.github.files.set("src/ring.c", FIXED);
  return undefined;
};

describe("a ticket changed before its proof", () => {
  it("is reviewed again before a proof is offered, which then has the new text", async () => {
    const ended = await runTicket(
      proving({
        rewrites: (at) =>
          at === "review/1/reviewer-1" ? [{ body: "Bound the ring at 7." }] : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(steps(ended).filter((name) => /^proof\/\d+\/offer$/.test(name))).toEqual([
      "proof/2/offer",
    ]);
    const offer = ended.world.turns.find((turn) => turn.step === "proof/2/offer")?.prompt;
    expect(offer).toContain("## The owner changed the ticket");
    expect(offer).toContain("```text\nBound the ring at 7.\n```");
  });
});

/** Nothing the run keeps, shows or sends anywhere shows the key. */
const keyNowhere = (ended: Awaited<ReturnType<typeof runTicket>>) => {
  const kept = JSON.stringify({
    run: ended.run,
    steps: ended.steps,
    turns: ended.world.turns,
    answered: ended.world.answered,
    pr: prComments(ended.world),
    ticket: ended.world.ticketComments,
  });
  expect(kept).not.toContain(ARISTOTLE_KEY);
  expect(kept).not.toContain("arstl_");
};

describe("proving a PR with Aristotle", () => {
  it("asks nothing when the builder finds nothing worth proving", async () => {
    const ended = await runTicket(
      proving({
        agent: (turn) =>
          turn.step === "proof/1/offer"
            ? { worth: false, why: "Only a rename.", files: [], context: [], properties: [] }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered).toEqual([]);
    expect(commands(ended.world)).toEqual([]);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    const offer = ended.steps.find((step) => step.name === "proof/1/offer");
    expect(offer?.outcome).toMatch(/found nothing worth proving: Only a rename\.$/);
  });

  it("asks for no proof and merges where Aristotle reviews the base each night, and says so to the builder", async () => {
    const ended = await runTicket(proving({ prove: { each: "night" } }));
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered).toEqual([]);
    expect(steps(ended).filter((name) => name.startsWith("proof/"))).toEqual([]);
    expect(commands(ended.world)).toEqual([]);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    const build = ended.world.turns.find((turn) => turn.step === "build");
    expect(build?.prompt).toContain("keep how to set it off out of the pull request");
  });

  it("doesn't ask the builder when the PR changes no C, C++, Rust or Verilog", async () => {
    const ended = await runTicket(
      proving({
        github: (state) => {
          state.changed = ["a.ts", "README.md"];
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.turns.map((turn) => turn.step)).not.toContain("proof/1/offer");
    expect(steps(ended)).toContain("proof/1/files");
    expect(commands(ended.world)).toEqual([]);
  });

  it("sends nothing when the owner skips, and the merge question says so", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        answer: (name) =>
          name === "proof/1/ask" ? "Skip" : name === `merge/${H1}` ? "Merge" : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual([]);
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      `merge/${H1}`,
    ]);
    const ask = ended.world.answered[0]!.request as { title: string; choices: Array<string> };
    expect(ask.title).toBe("Use Aristotle credits to prove src/ring.c for GEN-89?");
    expect(ask.choices).toEqual(["Prove it", "Skip"]);
    expect(asked(ended.world, "proof/1/ask").data.body).toContain(
      "It starts a new Aristotle project: it's the run's first proof.",
    );
    // The builder's words are in blocks of their own, and the loop's line stands outside them.
    expect(asked(ended.world, "proof/1/ask").data.body).toMatch(
      /^To prove, in `src\/ring\.c`:\n```\n- [^`]+\n```\n(\nSent with them, unchanged: (`[^`]+`(, )?)+\.\n)?\nWhy:\n```\n[^`]+\n```\n\nIt starts/,
    );
    const merge = ended.world.answered[1]!.request as { title: string };
    expect(merge.title).toContain("You skipped the proof.");
  });

  it("proves the reviewed head, puts the result on the PR, and the merge question says how it ended", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        answer: (name) =>
          name === "proof/1/ask" ? "Prove it" : name === `merge/${H1}` ? "Merge" : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    expect(commands(ended.world)).toEqual(["submit", "show"]);
    // Just the offered files, as they are at the reviewed head, and nothing sent before the yes.
    const task = fake.projects[0]!.tasks[0]!;
    expect(task.files).toEqual({ "src/ring.c": RING, "src/ring.h": HEADER });
    // Every file was read at the reviewed head.
    expect(new Set(ended.world.github.refs)).toEqual(new Set([H1]));
    expect(task.prompt).toContain(`at commit ${H1}`);
    expect(task.prompt).toContain("1. ring_push never writes past the end of data.");
    expect(steps(ended).indexOf("proof/1/ask")).toBeLessThan(steps(ended).indexOf("proof/1/start"));
    // The CLI found the key in its login folder, and ran with nothing of the server's environment.
    expect(fake.authed.every(Boolean)).toBe(true);
    // Exactly what the run gave it, past what the fake's own launcher, `sh`, adds.
    for (const env of fake.envs) {
      expect(env.filter((name) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name))).toEqual([
        "HOME",
        "LANG",
        "NO_COLOR",
        "PATH",
        "XDG_CONFIG_HOME",
      ]);
    }
    for (const call of fake.calls) expect(call.join(" ")).not.toContain(ARISTOTLE_KEY);
    const comment = prComments(ended.world).find((body) => body.startsWith("Aristotle checked"));
    expect(comment).toContain(`Aristotle checked src/ring.c at ${H1}.`);
    expect(comment).toContain(
      "**Proved**, under the assumptions in Aristotle's summary below:\n- ring_push_in_bounds",
    );
    expect(comment).toContain("Assumes head starts below 8.");
    expect(comment).toContain("**Refuted**:\nNone.");
    const merge = ended.world.answered.find((answered) => answered.name === `merge/${H1}`)!
      .request as { title: string };
    expect(merge.title).toContain("Aristotle: 1 proved.");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    keyNowhere(ended);
  });

  it("sends a refuted property back like a reviewer's point, and proves the fix only after a new yes", async () => {
    const ended = await runTicket(proving({ script: [refuted, proved()], agent: fixing }));
    expect(ended.run.status).toBe("completed");
    const fix = ended.world.turns.find((turn) => turn.step === "fix/1")!;
    expect(fix.prompt).toContain("Finding 1, from Aristotle:");
    expect(fix.prompt).toContain(
      "The property ring_push_in_bounds doesn't hold: head = 8 writes data[8]",
    );
    // The fix is reviewed again, offered again, and the owner says yes again.
    expect(ended.world.turns.map((turn) => turn.step)).toEqual([
      "dispatch",
      "build",
      "review/1/reviewer-1",
      "review/1/reviewer-2",
      "proof/1/offer",
      "fix/1",
      "review/2/reviewer-1",
      "review/2/reviewer-2",
      "proof/2/offer",
    ]);
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      "proof/2/ask",
    ]);
    expect(steps(ended).indexOf("proof/2/ask")).toBeLessThan(steps(ended).indexOf("proof/2/start"));
    // The second proof continues the first one's project, which holds the same files, and the
    // owner's question says so.
    expect(asked(ended.world, "proof/2/ask").data.body).toContain(
      "It continues the last run's Aristotle project, which holds these files already, so it usually costs less.",
    );
    const fake = ended.world.aristotle()!;
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "show",
      "show",
    ]);
    // It asks Aristotle to check the project's earlier properties again.
    expect(fake.projects[0]!.tasks[1]!.prompt).toContain(
      "Check every property the project already holds against these files again",
    );
    expect(fake.projects).toHaveLength(1);
    expect(fake.projects[0]!.tasks[1]!.prompt).toContain(`at commit ${H2}`);
    expect(fake.projects[0]!.tasks[1]!.files).toEqual({
      "src/ring.c": FIXED,
      "src/ring.h": HEADER,
    });
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
    const comments = prComments(ended.world).filter((body) => body.startsWith("Aristotle checked"));
    expect(comments).toHaveLength(2);
    expect(comments[0]).toContain("**Refuted**:\n- ring_push_in_bounds: head = 8 writes data[8]");
  });

  it("puts a question the ticket answers to the builder, and sends Aristotle its answer", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            ...proved(),
            questions: [{ id: "q-1", content: "May head start at 8?", suggestions: ["Yes", "No"] }],
          },
        ],
        agent: (turn) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "answer", answer: "No: head starts at 0.", why: "The ticket says so." }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const answer = ended.world.turns.find((turn) => turn.step === "proof/1/answer/1")!;
    expect(answer.prompt).toContain("May head start at 8?");
    expect(answer.role).toBe("dispatch");
    expect(answer.prompt).toContain("Never ask Aristotle to fix or change the code");
    expect(ended.world.answered.map((answered) => answered.name)).toEqual(["proof/1/ask"]);
    expect(ended.world.aristotle()!.projects[0]!.tasks[0]!.answers).toEqual({
      "q-1": "No: head starts at 0.",
    });
    expect(prComments(ended.world).some((body) => body.startsWith("Aristotle checked"))).toBe(true);
  });

  // Each kind of project ends its own way: only a conversation project's proof still gives its
  // questions with its end, and would go on again for an answer.
  const KINDS = [
    ["a conversation project's", { conversation: "new" }],
    ["a project with tasks'", {}],
  ] as const;
  const OPEN = [
    { id: "q-1", content: "May I fix ring_push?", suggestions: ["Fix it"] },
    { id: "q-2", content: "Is data ever freed?" },
  ];
  /** What a run did with a proof that ended with `open` unanswered. */
  const leftAlone = (ended: Awaited<ReturnType<typeof runTicket>>, open = OPEN) => {
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).not.toContain("questions");
    const task = ended.world.aristotle()!.projects[0]!.tasks[0]!;
    expect([task.answers, task.again]).toEqual([{}, undefined]);
    const result = ended.steps.find((step) => step.name === "proof/1/result")!;
    expect(result.points).toEqual(
      expect.arrayContaining(open.map(({ content }) => `Not answered: ${content}`)),
    );
    return result.outcome;
  };

  it.each(KINDS)(
    "takes the result of %s proof that ended with questions open, and answers none",
    async (_, kind) => {
      const ended = await runTicket(
        proving({
          aristotle: {
            ...kind,
            script: [{ ...refuted, questions: OPEN, endsAsking: 0 }, proved()],
          },
          agent: fixing,
        }),
      );
      expect(leftAlone(ended)).toBe("Aristotle: 1 refuted, 2 questions unanswered");
      expect(ended.world.turns.map((turn) => turn.step)).not.toContain("proof/1/answer/1");
      // What it refuted goes to the builder, and the questions stay in the first proof's row.
      expect(ended.world.turns.find((turn) => turn.step === "fix/1")!.prompt).toContain(
        "head = 8 writes data[8]",
      );
      expect(ended.steps.find((step) => step.name === "proof/2/result")!.outcome).toBe(
        "Aristotle: 1 proved",
      );
    },
  );

  it.each(KINDS)(
    "sends no answer to %s proof that ended while the answer was written",
    async (_, kind) => {
      const ended = await runTicket(
        proving({
          aristotle: { ...kind, script: [{ ...proved(), questions: OPEN, endsAsking: 1 }] },
          agent: (turn) =>
            turn.step.startsWith("proof/1/answer/")
              ? { decision: "answer", answer: "Leave it.", why: "The ticket says so." }
              : undefined,
        }),
      );
      expect(leftAlone(ended)).toBe("Aristotle: 1 proved, 2 questions unanswered");
      // The run says so once, and writes no answer to the other question.
      const reply = ended.steps.find((step) => step.name === "proof/1/reply/1")!;
      expect(reply.outcome).toBe(
        "Not sent, as the run had ended: the answer to “May I fix ring_push?”",
      );
      expect(reply.bookkeeping).not.toBe(true);
      expect(steps(ended)).not.toContain("proof/1/answer/2");
    },
  );

  it("takes the result of a proof that ended while the answer was written, as the wait ran out", async () => {
    const ended = await runTicket(
      proving({
        aristotle: {
          conversation: "new",
          script: [{ ...proved(), questions: OPEN, endsAsking: 1, asksLate: true }],
        },
        prove: { wait: "1 second", watch: "1 second" },
        agent: (turn) =>
          turn.step.startsWith("proof/1/answer/")
            ? { decision: "answer", answer: "Leave it.", why: "The ticket says so." }
            : undefined,
        // A later watch may run out on a slow machine; the one that learned of the end never asks.
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : /^proof\/1\/late\/([2-9]|\d\d)$/.test(name)
              ? "Wait on"
              : undefined,
      }),
    );
    expect(leftAlone(ended)).toBe("Aristotle: 1 proved, 2 questions unanswered");
    expect(steps(ended)).not.toContain("proof/1/late/1");
  });

  it("answers a proof that only stopped halfway to wait for the answer", async () => {
    const ended = await runTicket(
      proving({
        aristotle: {
          conversation: "new",
          script: [
            {
              ...proved(),
              questions: [{ id: "q-1", content: "May head start at 8?" }],
              stopsToWait: true,
              progress: [[{ name: "ring_push_in_bounds", outcome: "in_progress" }]],
            },
          ],
        },
        agent: (turn) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "answer", answer: "No.", why: "The ticket says so." }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.aristotle()!.projects[0]!.tasks[0]!.answers).toEqual({ "q-1": "No." });
    expect(ended.steps.find((step) => step.name === "proof/1/result")!.outcome).toBe(
      "Aristotle: 1 proved",
    );
  });

  describe("a second proof in a project whose first left every property decided", () => {
    const ASKS = [{ id: "q-1", content: "May head start at 8?" }];
    /** Two proofs, the second as given; `move` makes the project a conversation at its continue. */
    const second = (
      task: FakeTask,
      over: Omit<Parameters<typeof proving>[0], "aristotle" | "script"> & {
        readonly conversation?: "new" | "move";
      } = {},
    ) => {
      const { conversation = "new", agent, answer, ...rest } = over;
      let gates = 0;
      return runTicket(
        proving({
          aristotle: { conversation, script: [refuted, task] },
          prove: { watch: "1 second" },
          agent: (turn, world) =>
            agent?.(turn, world) ??
            (turn.step === "proof/2/answer/1"
              ? { decision: "answer", answer: "No.", why: "The ticket says so." }
              : fixing(turn, world)),
          answer: (name, world, ticket) =>
            answer?.(name, world, ticket) ??
            (/^proof\/\d+\/ask$/.test(name)
              ? "Prove it"
              : name === `merge/${H2}`
                ? "Merge"
                : undefined),
          warden: {
            gate: () =>
              ++gates === 1
                ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
                : { allow: true, reasons: ["the owner answered merge"] },
          },
          ...rest,
        }),
      );
    };
    const secondTask = (world: World) => world.aristotle()!.projects[0]!.tasks[1]!;

    it.each(["new", "move"] as const)(
      "brings its question to the builder when it stops to ask (%s)",
      async (conversation) => {
        const ended = await second(
          { ...proved("ring_pop_in_bounds"), questions: ASKS, stopsToWait: true },
          { conversation },
        );
        expect(ended.run.status).toBe("completed");
        expect(secondTask(ended.world).answers).toEqual({ "q-1": "No." });
        expect(asked(ended.world, `merge/${H2}`).title).toContain(
          "Aristotle: 1 refuted earlier, 1 proved.",
        );
      },
    );

    it("brings its question to the owner when the ticket leaves it open", async () => {
      const ended = await second(
        { ...proved("ring_pop_in_bounds"), questions: ASKS, stopsToWait: true },
        {
          agent: (turn) =>
            turn.step === "proof/2/answer/1"
              ? { decision: "owner", answer: "No.", why: "The ticket doesn't say." }
              : undefined,
          answer: (name) => (name === "proof/2/owner/1" ? "Recommended" : undefined),
        },
      );
      expect(ended.run.status).toBe("completed");
      expect(secondTask(ended.world).answers).toEqual({ "q-1": "No." });
    });

    it("counts one that finished with a question open as finished, and answers nothing", async () => {
      const ended = await second({
        ...proved("ring_pop_in_bounds"),
        questions: ASKS,
        endsAsking: 0,
      });
      expect(ended.run.status).toBe("completed");
      expect(steps(ended)).not.toContain("proof/2/answer/1");
      expect(secondTask(ended.world).answers).toEqual({});
      expect(asked(ended.world, `merge/${H2}`).title).toContain(
        "Aristotle: 1 refuted earlier, 1 proved. It asked 1 question nobody answered.",
      );
    });

    it("brings up the question of one that stops with a refutation the PR moved past unchanged", async () => {
      const ended = await second(
        { ...proved("ring_pop_in_bounds"), questions: ASKS, stopsToWait: true },
        {
          agent: (turn) =>
            turn.step.startsWith("fix/")
              ? {
                  pr: 7,
                  head: H2,
                  answers: [{ finding: 1, answer: "rejected", reason: "Not at this head." }],
                }
              : undefined,
          answer: (name, world) => {
            if (name === "proof/1/ask") world.github.push(7, H2);
            return undefined;
          },
        },
      );
      expect(ended.run.status).toBe("completed");
      // It counts as the second proof's result, and never as its work.
      expect(secondTask(ended.world).answers).toEqual({ "q-1": "No." });
      expect(asked(ended.world, `merge/${H2}`).title).toContain("Aristotle: 1 refuted, 1 proved.");
    });

    /** The workflow as it was when it judged a second proof by every property of the project. */
    const judgingAll = () =>
      olderVersion([
        [
          "aristotle.ts",
          "const own = before === undefined ? listed : changedSince(",
          "const own = Date.now() > 0 ? listed : changedSince(",
        ],
      ]);

    it("leaves a second proof an older version read as finished as it was", async () => {
      const before = judgingAll();
      try {
        const ended = await second(
          { ...proved("ring_pop_in_bounds"), questions: ASKS, stopsToWait: true },
          { upgrade: { from: NodePath.join(before, "ticket.ts"), at: `merge/${H2}` } },
        );
        expect(ended.run.status).toBe("completed");
        expect(steps(ended)).not.toContain("proof/2/answer/1");
        expect(secondTask(ended.world).answers).toEqual({});
        expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
      } finally {
        NodeFS.rmSync(before, { recursive: true, force: true });
      }
    });

    it("goes on with a second proof an older version was asking the owner about", async () => {
      const before = judgingAll();
      const at = "proof/2/owner/1";
      try {
        const ended = await second(
          { ...proved("ring_pop_in_bounds"), questions: ASKS },
          {
            upgrade: { from: NodePath.join(before, "ticket.ts"), at },
            agent: (turn) =>
              turn.step === "proof/2/answer/1"
                ? { decision: "owner", answer: "No.", why: "The ticket doesn't say." }
                : undefined,
            answer: (name) => (name === at ? "Recommended" : undefined),
          },
        );
        expect(ended.run.status).toBe("completed");
        expect(secondTask(ended.world).answers).toEqual({ "q-1": "No." });
        // No step that was done ran again.
        expect(ended.world.agentStarts.filter((step) => step.startsWith("proof/2/"))).toEqual([
          "proof/2/offer",
          "proof/2/answer/1",
        ]);
      } finally {
        NodeFS.rmSync(before, { recursive: true, force: true });
      }
    });
  });

  const MARKS = '...(read.state === "asked" ? { looks: "once" as const } : {}),';

  /** The workflow in a folder of its own, with each text of a file in `lib` as it was before. */
  const olderVersion = (
    changes: ReadonlyArray<readonly [file: string, now: string, before: string]>,
  ) => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    const here = NodePath.join(import.meta.dirname, "..");
    NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(folder, "ticket.ts"));
    for (const [file, now, before] of changes) {
      const path = NodePath.join(folder, "lib", file);
      const source = NodeFS.readFileSync(path, "utf8");
      if (!source.includes(now)) throw new Error(`${file} no longer has ${now}`);
      NodeFS.writeFileSync(path, source.replace(now, before));
    }
    return folder;
  };

  /** The workflow as it was before an ended proof counted as ended with a question open. */
  const answeringEnded = () =>
    olderVersion([
      [
        "aristotle.ts",
        'if (WORKING.has(status)) return { state: "asked", questions };',
        'return { state: "asked", questions };',
      ],
      // Nor did its watches say that the next one looks before the owner is asked to wait on.
      ["proving.ts", MARKS, ""],
    ]);

  it.each([
    ["ended while the owner is asked", 1, false],
    ["had ended before an older version of the run asked the owner", 0, true],
  ] as const)("sends no owner's answer to a proof that %s", async (_, endsAsking, older) => {
    const before = answeringEnded();
    try {
      const ended = await runTicket(
        proving({
          ...(older
            ? { upgrade: { from: NodePath.join(before, "ticket.ts"), at: "proof/1/owner/1" } }
            : {}),
          aristotle: {
            conversation: "new",
            script: [{ ...proved(), questions: OPEN, endsAsking }],
          },
          agent: (turn) =>
            turn.step.startsWith("proof/1/answer/")
              ? { decision: "owner", answer: "Leave it.", why: "The ticket doesn't say." }
              : undefined,
          answer: (name) =>
            name === "proof/1/ask"
              ? "Prove it"
              : name === "proof/1/owner/1"
                ? "Choice 2"
                : undefined,
        }),
      );
      expect(leftAlone(ended)).toBe("Aristotle: 1 proved, 2 questions unanswered");
      // The owner had chosen "Fix it".
      const owner = ended.steps.find((step) => step.name === "proof/1/owner/1")!;
      expect(owner.points).toContain("You, the owner, answered: Fix it");
      expect(ended.steps.find((step) => step.name === "proof/1/reply/1")!.outcome).toMatch(
        /^Not sent, as the run had ended: /,
      );
      // No step that was done ran again.
      expect(ended.world.agentStarts.filter((step) => step.startsWith("proof/"))).toEqual([
        "proof/1/offer",
        "proof/1/answer/1",
      ]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  /** A proof that ends while the owner leaves its question unanswered, as the wait runs out. */
  const unanswered = (upgrade?: Scenario["upgrade"]) =>
    runTicket(
      proving({
        ...(upgrade === undefined ? {} : { upgrade }),
        aristotle: {
          conversation: "new",
          script: [{ ...proved(), questions: OPEN.slice(0, 1), endsAsking: 1, asksLate: true }],
        },
        project: {
          prove: { wait: "1 second", watch: "1 second" },
          timeouts: {
            dispatch: "1 hour",
            build: "1 hour",
            review: "1 hour",
            question: "5 seconds",
          },
        },
        agent: (turn) =>
          turn.step.startsWith("proof/1/answer/")
            ? { decision: "owner", answer: "Leave it.", why: "The ticket doesn't say." }
            : undefined,
        // A later watch may run out on a slow machine; the one that asked is always followed by a look.
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/owner/1"
              ? null
              : name === "proof/1/late/1"
                ? "Go on without it"
                : name.startsWith("proof/1/late/")
                  ? "Wait on"
                  : undefined,
      }),
    );

  it("takes the result of a proof that ended while the owner didn't answer, as the wait ran out", async () => {
    const ended = await unanswered();
    expect(leftAlone(ended, OPEN.slice(0, 1))).toBe("Aristotle: 1 proved, 1 question unanswered");
    expect(steps(ended)).not.toContain("proof/1/late/1");
    expect(steps(ended)).not.toContain("proof/1/reply/1");
  });

  it("asks whether to wait on once a wait has run out, also of a proof that keeps asking", async () => {
    const late: Array<string> = [];
    const ended = await runTicket(
      proving({
        aristotle: { script: [{ ...proved(), asksAnew: 60 }] },
        prove: { wait: "1 second", watch: "1 second" },
        agent: (turn) =>
          turn.step.startsWith("proof/1/answer/")
            ? { decision: "answer", answer: "No.", why: "The ticket says so." }
            : undefined,
        answer: (name) => {
          if (name === "proof/1/ask") return "Prove it";
          if (!name.startsWith("proof/1/late/")) return undefined;
          late.push(name);
          // The first time it waits on, for another whole wait.
          return late.length === 1 ? "Wait on" : "Go on without it";
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(late).toHaveLength(2);
    const answers = ended.world.turns.filter((turn) => turn.step.startsWith("proof/1/answer/"));
    expect(answers.length).toBeGreaterThan(2);
    expect(answers.length).toBeLessThan(60);
  });

  it("asks nothing new of a run whose older version put the wait off at every question", async () => {
    const before = olderVersion([["proving.ts", MARKS, MARKS.replace('"once"', "true")]]);
    try {
      const at = "proof/1/owner/7";
      const ended = await runTicket(
        proving({
          upgrade: { from: NodePath.join(before, "ticket.ts"), at },
          aristotle: { script: [{ ...proved(), asksAnew: 60 }] },
          prove: { wait: "1 second", watch: "1 second" },
          agent: (turn) =>
            turn.step.startsWith("proof/1/answer/")
              ? {
                  decision: turn.step === "proof/1/answer/7" ? "owner" : "answer",
                  answer: "No.",
                  why: "The ticket says so.",
                }
              : undefined,
          answer: (name) =>
            name === "proof/1/ask"
              ? "Prove it"
              : name === at
                ? "Recommended"
                : name.startsWith("proof/1/late/")
                  ? "Go on without it"
                  : undefined,
        }),
      );
      expect(ended.run.status).toBe("completed");
      // The question it was waiting on comes first; the wait's own comes from a later watch.
      const asked = ended.world.answered.map((answer) => answer.name);
      const late = asked.filter((name) => name.startsWith("proof/1/late/"));
      expect(late).toHaveLength(1);
      expect(Number(late[0]!.split("/").at(-1))).toBeGreaterThan(7);
      expect(asked.indexOf(at)).toBeLessThan(asked.indexOf(late[0]!));
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("goes on with a run that an older version asked whether to wait on", async () => {
    const before = answeringEnded();
    try {
      const at = "proof/1/late/1";
      const ended = await unanswered({ from: NodePath.join(before, "ticket.ts"), at });
      expect(ended.run.status).toBe("completed");
      expect(steps(ended)).toContain(at);
      expect(steps(ended)).not.toContain("proof/1/watch/2");
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("puts a design decision the ticket leaves open to the owner, and sends the owner's answer", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            ...proved(),
            questions: [
              {
                id: "q-1",
                content: "On a full ring, overwrite or refuse?",
                suggestions: ["Overwrite"],
              },
            ],
          },
        ],
        agent: (turn) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "owner", answer: "Refuse the push.", why: "The ticket doesn't say." }
            : undefined,
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/owner/1"
              ? { choice: "Answer", reason: "Overwrite the oldest." }
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const asked = ended.world.answered.find((answered) => answered.name === "proof/1/owner/1")!
      .request as { title: string; choices: Array<string> };
    expect(asked.title).toBe("Aristotle asks about GEN-89: On a full ring, overwrite or refuse?");
    expect(asked.choices).toEqual(["Recommended", "Choice 2", "Answer"]);
    expect(ended.world.aristotle()!.projects[0]!.tasks[0]!.answers).toEqual({
      "q-1": "Overwrite the oldest.",
    });
  });

  it("asks the owner when the builder's answer is empty", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            ...proved(),
            questions: [
              { id: "q-1", content: "Overwrite or refuse?", suggestions: ["\u0000", "Overwrite"] },
            ],
          },
        ],
        agent: (turn) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "answer", answer: " \u0000", why: "No idea." }
            : undefined,
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/owner/1"
              ? { choice: "Answer", reason: "Refuse." }
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.aristotle()!.projects[0]!.tasks[0]!.answers).toEqual({ "q-1": "Refuse." });
    // The card offers only choices that would send something.
    expect(asked(ended.world, "proof/1/owner/1").choices).toEqual(["Choice 1", "Answer"]);
  });

  it("asks whether to wait on once the wait runs out, and going on leaves the proof running", async () => {
    const ended = await runTicket(
      proving({
        script: [{ hold: true }],
        prove: { wait: "1 second", watch: "1 second" },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/late/1"
              ? "Wait on"
              : name.startsWith("proof/1/late/")
                ? "Go on without it"
                : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      "proof/1/late/1",
      "proof/1/late/2",
    ]);
    // Nothing cancelled it, and nothing went on the PR as its result.
    const look = ["show", "properties"];
    // Each watch looks how far it is, and so does the run once the owner waits on.
    expect(commands(ended.world)).toEqual(["submit", ...look, ...look, ...look]);
    expect(prComments(ended.world).some((body) => body.startsWith("Aristotle checked"))).toBe(
      false,
    );
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
  });

  it("a restart while it waits for the result starts no second run and loses none", async () => {
    const ended = await runTicket(
      proving({
        script: [{ ...proved(), hold: true, endOnWatch: 2 }],
        restart: {
          when: (fake) => (fake.projects[0]?.tasks[0]?.watches ?? 0) >= 1,
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    expect(fake.projects).toHaveLength(1);
    expect(fake.projects[0]!.tasks).toHaveLength(1);
    expect(commands(ended.world)).toEqual(["submit", "show", "show"]);
    expect(
      prComments(ended.world).filter((body) => body.startsWith("Aristotle checked")),
    ).toHaveLength(1);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
  });

  it("starts a new project when the last one holds a file this proof doesn't send", async () => {
    const ended = await runTicket(
      proving({
        script: [refuted, proved()],
        agent: (turn, world) =>
          turn.step === "proof/2/offer" ? { ...OFFER, context: [] } : fixing(turn, world),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world, "proof/2/ask").data.body).toContain(
      "It starts a new Aristotle project: the last one holds `src/ring.h`, which this proof doesn't send, and Aristotle never deletes a file.",
    );
    const fake = ended.world.aristotle()!;
    expect(commands(ended.world)).toEqual(["submit", "show", "submit", "show"]);
    expect(fake.projects.map((project) => Object.keys(project.files))).toEqual([
      ["src/ring.c", "src/ring.h"],
      ["src/ring.c"],
    ]);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("counts a continue into a conversation project once its files show there, finding a lost reply by the new task", async () => {
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], conversation: "move", loseContinue: true },
        agent: fixing,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    // The continue went in once; its task, the project's own id now, is what the lookup found.
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "tasks",
      "download",
      "show",
      "show",
    ]);
    expect(fake.projects).toHaveLength(1);
    expect(fake.projects[0]!.conversation).toBe(true);
    expect(fake.calls.findLast((call) => call.includes("--non-interactive"))).toEqual([
      "show",
      "p-1",
      "--task",
      "p-1",
      "--non-interactive",
      "--json",
    ]);
    const confirmed = ended.steps.find((step) => step.name === "proof/2/confirm")!;
    expect(confirmed.outcome).toBe("Aristotle has them");
    const comments = prComments(ended.world).filter((body) => body.startsWith("Aristotle checked"));
    expect(comments).toHaveLength(2);
    expect(comments[1]).toContain(`at ${H2}. Aristotle proved 1`);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("keeps a continued project's properties that read as before apart, and sends no old refutation back", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        script: [
          {
            result: {
              status: "COMPLETE",
              summary: "",
              properties: [
                { name: "ring_push_in_bounds", outcome: "refuted", evidence_message: "head = 8" },
                { name: "ring_init_zeroes", outcome: "proved" },
              ],
            },
          },
          {
            result: {
              status: "COMPLETE",
              summary: "",
              // ring_init_zeroes reads as before: the run records it modified, not re-checked.
              properties: [
                { name: "ring_pop_in_bounds", outcome: "proved" },
                { name: "ring_init_zeroes", outcome: "proved" },
              ],
            },
          },
        ],
        agent: fixing,
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H2}`
              ? "Merge"
              : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // The second run left round 1's two as they were: neither counts as this proof's, and the
    // refutation isn't sent back again.
    expect(ended.world.turns.map((turn) => turn.step)).not.toContain("fix/2");
    expect(asked(ended.world, `merge/${H2}`).title).toContain(
      "Aristotle: 1 refuted earlier, 1 proved, 1 not checked again.",
    );
    const comment = prComments(ended.world).filter((body) =>
      body.startsWith("Aristotle checked"),
    )[1]!;
    expect(comment).toContain(
      "**Proved**, under the assumptions in Aristotle's summary below:\n- ring_pop_in_bounds",
    );
    expect(comment).toContain(
      "may not have checked them again at this commit:\n- ring_push_in_bounds: refuted\n- ring_init_zeroes: proved",
    );
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("waits past a conversation project's last result, and confirms a continue Aristotle doesn't count", async () => {
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], conversation: "new", staleFirstWatch: true },
        agent: fixing,
        prove: { watch: "1 second" },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // files_applied was null, so the files were read back; the first watch still showed round
    // 1's refutation, which the run didn't take for round 2's.
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "download",
      "show",
      "show",
    ]);
    expect(ended.world.turns.map((turn) => turn.step)).not.toContain("fix/2");
    const comments = prComments(ended.world).filter((body) => body.startsWith("Aristotle checked"));
    expect(comments).toHaveLength(2);
    expect(comments[1]).toContain(`at ${H2}. Aristotle proved 1, refuted 0`);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("goes on with no proof when Aristotle's CLI would send none of the files", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        aristotle: { script: [proved()], dryRunRefused: true },
        answer: (name) =>
          name === "proof/1/ask" ? "Prove it" : name === `merge/${H1}` ? "Merge" : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual([]);
    expect(asked(ended.world, `merge/${H1}`).title).toContain(
      "No proof: Aristotle's CLI refused the files: Error: no code to verify in the folder.",
    );
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
  });

  it("asks the builder when GitHub's list of changed files is cut short", async () => {
    const ended = await runTicket(
      proving({
        github: (state) => {
          state.changed = [
            ...Array.from({ length: 3000 }, (_, n) => `docs/page-${n}.md`),
            "src/ring.c",
          ];
          state.files.set("src/ring.c", RING);
          state.files.set("src/ring.h", HEADER);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.turns.map((turn) => turn.step)).toContain("proof/1/offer");
    // src/ring.c isn't among the 3,000 GitHub listed, so it's refused by name, not sent.
    expect(commands(ended.world)).toEqual([]);
  });

  it("asks the owner once the wait runs out while a conversation project still shows its last result", async () => {
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], conversation: "new", staleAlways: true },
        agent: fixing,
        prove: { watch: "1 second", wait: "2 seconds" },
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name.startsWith("proof/2/late/")
              ? "Go on without it"
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      "proof/2/ask",
      expect.stringMatching(/^proof\/2\/late\/\d+$/),
    ]);
    // Round 1's refutation, shown again, never counted as round 2's result.
    const comments = prComments(ended.world).filter((body) => body.startsWith("Aristotle checked"));
    expect(comments).toHaveLength(1);
    expect(ended.world.turns.map((turn) => turn.step)).not.toContain("fix/2");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("takes a continue Aristotle refuses, as for a project gone since, as sent nowhere", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], goneProject: true },
        agent: fixing,
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H2}`
              ? "Merge"
              : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // No lookups and no "lost" question: the CLI says nothing went.
    expect(commands(ended.world)).toEqual(["submit", "show", "tasks", "properties", "continue"]);
    expect(ended.world.answered.map((answered) => answered.name)).not.toContain("proof/2/lost");
    expect(asked(ended.world, `merge/${H2}`).title).toContain(
      "No proof: Aristotle's CLI continue exited 4: Project p-1 not found.",
    );
  });

  it("counts no continue taken without its files as a proof of the head, tells the owner, and sends nothing more", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], oldServer: true },
        agent: fixing,
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H2}`
              ? "Merge"
              : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    // Aristotle's task ran on the project's older file; the run neither watched it nor sent again.
    expect(commands(ended.world)).toEqual(["submit", "show", "tasks", "properties", "continue"]);
    expect(fake.projects[0]!.tasks[1]!.files["src/ring.c"]).toBe(RING);
    const told = prComments(ended.world).find((body) => body.includes("proof didn't reach"))!;
    expect(told).toContain(
      `GEN-89's proof didn't reach src/ring.c at ${H2}: Aristotle took the prompt without the files.`,
    );
    expect(told).toContain("which uses credits");
    expect(asked(ended.world, `merge/${H2}`).title).toContain(
      "No proof of this head: Aristotle ran on its project's older files, which may have used credits.",
    );
    expect(
      prComments(ended.world).filter((body) => body.startsWith("Aristotle checked")),
    ).toHaveLength(1);
  });

  it("asks the owner about a lost continue it can't find, and never sends it again by itself", async () => {
    const ended = await runTicket(
      proving({
        aristotle: { script: [refuted, proved()], conversation: "new", loseContinue: true },
        agent: fixing,
        prove: { watch: "1 second" },
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === "proof/2/lost"
              ? "Go on without it"
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    // A conversation project's prompt keeps its one task, so nothing the docs promise shows it.
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "tasks",
      "tasks",
      "tasks",
      "tasks",
    ]);
    expect(asked(ended.world, "proof/2/lost").data.body).toBe(
      "Look on Aristotle at the project p-1 for this proof's prompt before you answer.",
    );
    // The last step of the proof's row, so what the folded row says.
    const last = ended.steps.filter((step) => step.section !== undefined).at(-1);
    expect([last?.name, last?.outcome]).toEqual([
      "proof/2/lost",
      "Went on without the proof, which may have started and used credits",
    ]);
    expect(ended.world.aristotle()!.projects).toHaveLength(1);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("sends a refuted property back for the builder's answer, and an answer that pushes nothing leaves it refuted", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        script: [refuted],
        agent: (turn) =>
          turn.step === "fix/1"
            ? {
                pr: 7,
                head: H1,
                answers: [
                  {
                    finding: 1,
                    answer: "rejected",
                    reason: "Not a real problem: head never reaches 8.",
                  },
                ],
              }
            : undefined,
        answer: (name) =>
          name === "proof/1/ask" ? "Prove it" : name === `merge/${H1}` ? "Merge" : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // The next round's reviewers read Aristotle's point with the builder's answer.
    const review = ended.world.turns.find((turn) => turn.step === "review/2/reviewer-1")!;
    expect(review.prompt).toContain("from Aristotle");
    expect(review.prompt).toContain("Not a real problem: head never reaches 8.");
    // The same head isn't proved again, and the merge question still says what was refuted.
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      `merge/${H1}`,
    ]);
    expect(asked(ended.world, `merge/${H1}`).title).toContain("Aristotle: 1 refuted.");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
  });

  it("sends nothing back from a head the PR moved past, and the next proof continues and sends it", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        // Round 2's run proves another property and leaves round 1's refutation as it was.
        script: [refuted, proved("ring_pop_in_bounds")],
        agent: (turn) =>
          turn.step.startsWith("fix/")
            ? {
                pr: 7,
                head: H2,
                answers: [
                  { finding: 1, answer: "rejected", reason: "Not a real problem at this head." },
                ],
              }
            : undefined,
        answer: (name, world) => {
          if (name === "proof/1/ask") world.github.push(7, H2);
          return /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H2}`
              ? "Merge"
              : undefined;
        },
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // H1's result goes on the PR, but nothing goes back for it: the new head is reviewed.
    expect(ended.world.turns.map((turn) => turn.step).slice(0, 8)).toEqual([
      "dispatch",
      "build",
      "review/1/reviewer-1",
      "review/1/reviewer-2",
      "proof/1/offer",
      "review/2/reviewer-1",
      "review/2/reviewer-2",
      "proof/2/offer",
    ]);
    const comments = prComments(ended.world).filter((body) => body.startsWith("Aristotle checked"));
    expect(comments[0]).toContain(`at ${H1}.`);
    // H2's proof continues the same project, as the owner chose, and counts the unsent
    // refutation as its own, so it reaches the builder, saying where it may come from.
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "show",
      "show",
    ]);
    expect(ended.world.aristotle()!.projects).toHaveLength(1);
    const fix = ended.world.turns.find((turn) => turn.step.startsWith("fix/"))!;
    expect(fix.prompt).toContain("The property ring_push_in_bounds doesn't hold");
    expect(fix.prompt).toContain(
      "Aristotle first refuted it at an earlier head the pull request moved past",
    );
    expect(asked(ended.world, `merge/${H2}`).title).toContain("Aristotle: 1 refuted, 1 proved.");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
    // So does the dispatcher's look at it, while it goes.
    expect(ended.proofs).toEqual([
      expect.objectContaining({
        "proof/2": expect.objectContaining({
          on: expect.objectContaining({
            before: expect.objectContaining({ carried: [expect.any(String)] }),
          }),
        }),
      }),
    ]);
  });

  it("carries only what is still refuted when the PR moves twice", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        script: [
          refuted,
          // At H2, round 1's refutation is proved, and another property refuted.
          {
            result: {
              status: "COMPLETE",
              summary: "",
              properties: [
                { name: "ring_push_in_bounds", outcome: "proved" },
                { name: "ring_pop_in_bounds", outcome: "refuted", evidence_message: "empty ring" },
              ],
            },
          },
          proved("ring_init_zeroes"),
        ],
        agent: (turn) =>
          turn.step.startsWith("fix/")
            ? {
                pr: 7,
                head: H3,
                answers: [{ finding: 1, answer: "rejected", reason: "Not a real problem." }],
              }
            : undefined,
        answer: (name, world) => {
          if (name === "proof/1/ask") world.github.push(7, H2);
          if (name === "proof/2/ask") world.github.push(7, H3);
          // Four rounds: H1, H2, H3 refuted, and H3 again after the builder's answer.
          if (name.startsWith("stuck/")) return "More rounds";
          return /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H3}`
              ? "Merge"
              : undefined;
        },
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.aristotle()!.projects).toHaveLength(1);
    // H2's proof of round 1's refutation, untouched at H3, reads as maybe earlier; H2's own
    // refutation, never sent back, counts at H3 and reaches the builder.
    expect(asked(ended.world, `merge/${H3}`).title).toContain(
      "Aristotle: 1 refuted, 1 proved, 1 not checked again.",
    );
    const fix = ended.world.turns.find((turn) => turn.step.startsWith("fix/"))!;
    expect(fix.prompt).toContain("The property ring_pop_in_bounds doesn't hold");
    expect(fix.prompt).not.toContain("The property ring_push_in_bounds doesn't hold");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H3, method: "squash" }]);
  });

  it("asks again where trying again would start another project than the owner said yes to", async () => {
    const ended = await runTicket(
      proving({
        aristotle: {
          script: [refuted, proved()],
          outOfCredits: { sends: 1 },
          refusesAfter: 1,
          // The last project reads before the first try of round 2, and not before the second.
          propertiesLimitedFrom: 2,
        },
        agent: fixing,
        prove: { watch: "1 second" },
        answer: (name) =>
          /^proof\/\d+\/ask(\/\d+)?$/.test(name)
            ? name === "proof/2/ask/2"
              ? "Skip"
              : "Prove it"
            : name === "proof/2/absent"
              ? "Try again"
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(asked(ended.world, "proof/2/ask").data.body).toContain("continues the last run's");
    expect(asked(ended.world, "proof/2/ask/2").data.body).toContain(
      "starts a new Aristotle project",
    );
    expect(ended.world.aristotle()!.projects).toHaveLength(1);
  });

  it("sends a lost continue again to a new project only on the owner's word, and reads it as a new project", async () => {
    const ended = await runTicket(
      proving({
        aristotle: {
          script: [refuted, proved(), proved()],
          conversation: "new",
          loseContinue: true,
        },
        agent: fixing,
        prove: { watch: "1 second" },
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === "proof/2/lost"
              ? "Send again"
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "tasks",
      "properties",
      "continue",
      "tasks",
      "tasks",
      "tasks",
      "tasks",
      "submit",
      "show",
    ]);
    const fake = ended.world.aristotle()!;
    expect(fake.projects.map((project) => project.name)).toEqual([
      expect.stringMatching(/ proof\/1\/start$/),
      expect.stringMatching(/ proof\/2\/again$/),
    ]);
    expect(ended.steps.find((step) => step.name === "proof/2/lost")?.outcome).toBe(
      "Sending it once more",
    );
    // The project the lost one went into may hold what it did there.
    expect(ended.proofs).toEqual([
      expect.objectContaining({
        "proof/2": expect.objectContaining({
          state: "ended",
          lost: { into: fake.projects[0]!.id, at: expect.any(String) },
        }),
      }),
    ]);
    // A new project's result is all its own: nothing in it reads as a continued one's.
    const comment = prComments(ended.world).filter((body) =>
      body.startsWith("Aristotle checked"),
    )[1]!;
    expect(comment).not.toContain("continued");
    expect(comment).not.toContain("earlier version");
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H2, method: "squash" }]);
  });

  it("finds a start whose reply was lost by its name, and never sends it twice", async () => {
    const ended = await runTicket(proving({ aristotle: { script: [proved()], loseSubmit: true } }));
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    expect(fake.projects).toHaveLength(1);
    // Found by its name, then its files read back, as the lookup doesn't say they went up.
    expect(commands(ended.world)).toEqual(["submit", "show", "download", "show"]);
    expect(
      prComments(ended.world).filter((body) => body.startsWith("Aristotle checked")),
    ).toHaveLength(1);
  });

  describe("a proof that never started", () => {
    const start = (
      aristotle: Omit<NonNullable<Scenario["aristotle"]>, "script">,
      answers: Readonly<Record<string, string>>,
    ) => {
      let gates = 0;
      return runTicket(
        proving({
          aristotle: { script: [proved()], ...aristotle },
          prove: { watch: "1 second" },
          answer: (name) =>
            name === "proof/1/ask" ? "Prove it" : name === `merge/${H1}` ? "Merge" : answers[name],
          warden: {
            gate: () =>
              ++gates === 1
                ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
                : { allow: true, reasons: ["the owner answered merge"] },
          },
        }),
      );
    };
    const merge = (ended: Awaited<ReturnType<typeof start>>) =>
      asked(ended.world, `merge/${H1}`).title;
    const result = (ended: Awaited<ReturnType<typeof start>>, name: string) =>
      ended.steps.find((step) => step.name === name);

    it.each([["new"], [undefined]] as const)(
      "says that credits ran out, and goes on without it (account: %s)",
      async (conversation) => {
        const ended = await start(
          {
            outOfCredits: { sends: 1 },
            ...(conversation === undefined ? {} : { conversation }),
          },
          { "proof/1/absent": "Go on without it" },
        );
        expect(ended.run.status).toBe("completed");
        // Refused outright, so nothing is looked for.
        expect(commands(ended.world)).toEqual(["submit"]);
        const card = asked(ended.world, "proof/1/absent");
        expect(card.title).toBe(
          "GEN-89's proof didn't start: Aristotle had no credits left. Try again?",
        );
        expect(card.data).toMatchObject({ onlyYou: true });
        expect(merge(ended)).toContain("No proof: Aristotle had no credits left.");
        // The account's name is in the step for the owner alone.
        expect(JSON.stringify(result(ended, "proof/1/start")?.result)).toContain("Acme Orchard");
        expect(JSON.stringify([card, merge(ended), prComments(ended.world)])).not.toContain("Acme");
      },
    );

    it("is sent once more when the owner says so, without asking to prove it again", async () => {
      const ended = await start(
        { outOfCredits: { sends: 2, scope: "member" }, conversation: "new" },
        { "proof/1/absent": "Try again", "proof/1/absent/2": "Try again" },
      );
      expect(ended.run.status).toBe("completed");
      expect(asked(ended.world, "proof/1/absent/2").title).toContain("monthly credit budget");
      expect(steps(ended).filter((name) => name.startsWith("proof/1/ask"))).toEqual([
        "proof/1/ask",
      ]);
      expect(ended.world.aristotle()!.projects.map(({ name }) => name)).toEqual([
        expect.stringMatching(/ proof\/1\/start\/3$/),
      ]);
      expect(merge(ended)).toContain("1 proved");
      expect(ended.proofs).toEqual([
        {
          "proof/1": expect.objectContaining({
            state: "ended",
            ticket: "GEN-89",
            head: H1,
            on: expect.objectContaining({ project: "p-1" }),
            result: expect.objectContaining({
              properties: [expect.objectContaining({ outcome: "proved" })],
            }),
          }),
        },
      ]);
      expect(JSON.stringify(ended.proofs)).not.toContain("credit budget");
    });

    it("is said of one Aristotle has no project of, with what the send said", async () => {
      const ended = await start(
        { dropSubmits: 1, credits: [0] },
        { "proof/1/absent": "Go on without it" },
      );
      expect(ended.run.status).toBe("completed");
      expect(steps(ended)).not.toContain("proof/1/lost");
      // Every look is made first, as a project can take minutes to show.
      expect(result(ended, "proof/1/start/look/3")?.result).toMatchObject({ state: "absent" });
      // Its first line alone.
      expect(result(ended, "proof/1/start")?.result).toMatchObject({
        said: "Aristotle closed the connection.",
      });
      expect(merge(ended)).toContain("No proof: Aristotle had no credits left.");
      expect(ended.proofs).toEqual([
        {
          "proof/1": expect.objectContaining({
            state: "never",
            why: "Aristotle had no credits left",
          }),
        },
      ]);
    });

    it("goes by what the send said for whose credits ran out", async () => {
      const ended = await start(
        {
          outOfCredits: { sends: 1, scope: "member", again: "ReadTimeout on POST /projects" },
          conversation: "new",
          credits: [0],
        },
        { "proof/1/absent": "Go on without it" },
      );
      expect(ended.run.status).toBe("completed");
      expect(result(ended, "proof/1/start/look/3")?.result).toMatchObject({
        state: "absent",
        short: "member",
      });
      expect(asked(ended.world, "proof/1/absent").title).toContain("monthly credit budget");
      expect(merge(ended)).toContain("monthly credit budget");
    });

    it("isn't said of one Aristotle can't be asked about", async () => {
      const unasked = await start(
        { dropSubmits: 1, lookupBlocked: true },
        { "proof/1/lost": "Go on without it" },
      );
      expect(steps(unasked)).not.toContain("proof/1/absent");
      expect(asked(unasked.world, "proof/1/lost").title).toContain("may have started");
      expect(unasked.proofs).toEqual([
        {
          "proof/1": expect.objectContaining({
            state: "sending",
            why: "the send failed, and its step has what the command line said",
          }),
        },
      ]);
    });

    it("is no longer on record once a look after it can't tell", async () => {
      // The send's own look and the three after it are answered, the one after the card isn't.
      const ended = await start(
        { dropSubmits: 1, credits: [0], blockedAfterLookups: 4 },
        { "proof/1/absent": "Try again", "proof/1/lost": "Go on without it" },
      );
      expect(ended.run.status).toBe("completed");
      expect(steps(ended)).toContain("proof/1/lost");
      expect(ended.proofs).toEqual([
        { "proof/1": expect.objectContaining({ state: "sending", sent: expect.anything() }) },
      ]);
      expect(JSON.stringify(ended.proofs)).not.toContain('"why"');
    });

    it("keeps the account's name to the step where it can't tell", async () => {
      const ended = await start(
        {
          outOfCredits: { sends: 1, again: "ReadTimeout on POST /projects" },
          conversation: "new",
          lookupBlocked: true,
        },
        { "proof/1/lost": "Go on without it" },
      );
      expect(JSON.stringify(result(ended, "proof/1/start")?.result)).toContain("Acme Orchard");
      expect(ended.proofs).toEqual([
        {
          "proof/1": expect.objectContaining({
            state: "sending",
            why: "the send failed, as Aristotle had no credits left",
          }),
        },
      ]);
    });

    it("isn't said where a second send is refused after a first that may have started", async () => {
      // The first was made, but cut off before it got the name it is looked for by.
      const ended = await start(
        { loseSubmit: true, unnamed: true, outOfCredits: { sends: 1 }, refusesAfter: 1 },
        { "proof/1/lost": "Send again" },
      );
      expect(ended.run.status).toBe("completed");
      expect(steps(ended)).not.toContain("proof/1/absent");
      expect(merge(ended)).toContain(
        "No proof: Aristotle had no credits left, and the first send may have reached Aristotle.",
      );
      expect(result(ended, "proof/1/again")?.outcome).toBe(
        "The second send didn't start it: Aristotle had no credits left",
      );
      expect(result(ended, "proof/1/again")?.points).toContain(
        "The first send may still have started it, and used credits.",
      );
      expect(ended.proofs).toEqual([
        {
          "proof/1": expect.objectContaining({
            state: "sending",
            why: "Aristotle had no credits left, but an earlier send may have reached it",
          }),
        },
      ]);
    });

    it("isn't said of one that went in, where the CLI's read after it was refused", async () => {
      const ended = await start({ blockedAfter: "submit", conversation: "new" }, {});
      expect(ended.run.status).toBe("completed");
      expect(commands(ended.world).filter((command) => command === "submit")).toHaveLength(1);
      expect(merge(ended)).toContain("1 proved");
      expect(ended.proofs).toEqual([{ "proof/1": expect.objectContaining({ state: "ended" }) }]);
    });

    it("is never sent twice where it shows up late, even after the owner tries again", async () => {
      // The send's own look and the three after it find nothing.
      const late = await start(
        { loseSubmit: true, showsAtLookup: 5 },
        { "proof/1/absent": "Try again" },
      );
      expect(late.run.status).toBe("completed");
      expect(asked(late.world, "proof/1/absent").data.body).toContain("the reply was lost");
      expect(commands(late.world).filter((command) => command === "submit")).toHaveLength(1);
      expect(merge(late)).toContain("1 proved");
      // Only once the run stops looking does a step say that nothing ran.
      const said = (step: string) => {
        const { outcome, points } = result(late, step)!;
        return [outcome, ...(points ?? [])].join("\n");
      };
      for (const step of ["start", "start/look/1", "start/look/2"]) {
        expect(said(`proof/1/${step}`)).toContain("doesn't show it yet, so it's looked for again");
        expect(said(`proof/1/${step}`)).toContain("it may have used credits");
      }
      expect(said("proof/1/start/look/3")).toContain("it didn't start");
      expect(said("proof/1/start/look/3")).toContain("it used no credits");
    });
  });

  it("says a new project whose files don't read back holds no proof, without calling them older", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        aristotle: { script: [proved()], loseSubmit: true, dropUploads: true },
        prove: { wait: "1 second", watch: "1 second" },
        answer: (name) =>
          name === "proof/1/ask" ? "Prove it" : name === `merge/${H1}` ? "Merge" : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // Looked for until the wait ran out, then not watched, and nothing sent again.
    expect(commands(ended.world)).toEqual(["submit", "show", "download", "show", "download"]);
    const told = prComments(ended.world).find((body) => body.includes("proof didn't reach"))!;
    expect(told).toContain("Aristotle may have run on what reached its new project instead");
    expect(asked(ended.world, `merge/${H1}`).title).toContain(
      "No proof of this head: Aristotle's new project doesn't show its files, and the run may have used credits. That run was still working at the last look.",
    );
  });

  describe("waiting for Aristotle to show a second proof's files", () => {
    const PAGE = "https://aristotle.test/p-1";
    const LOST =
      "No proof of this head: Aristotle ran on its project's older files, which may have used credits.";
    const looks = (world: World) =>
      commands(world).filter((command) => command === "download").length;

    /** Two proofs in one conversation project, whose files show as `downloads` says. */
    const twice = (
      over: Omit<Parameters<typeof proving>[0], "aristotle" | "script"> & {
        readonly downloads: NonNullable<NonNullable<Scenario["aristotle"]>["downloads"]>;
        readonly second?: FakeTask;
        readonly looks?: "limited";
      },
    ) => {
      const { downloads, second = proved(), looks: answers, prove, answer, ...rest } = over;
      let gates = 0;
      return runTicket(
        proving({
          aristotle: {
            script: [refuted, second],
            conversation: "new",
            downloads,
            ...(answers === undefined ? {} : { looks: answers }),
          },
          agent: fixing,
          prove: { watch: "1 second", ...prove },
          answer: (name, world, ticket) =>
            answer?.(name, world, ticket) ??
            (/^proof\/\d+\/ask$/.test(name)
              ? "Prove it"
              : name === `merge/${H2}`
                ? "Merge"
                : undefined),
          warden: {
            gate: () =>
              ++gates === 1
                ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
                : { allow: true, reasons: ["the owner answered merge"] },
          },
          ...rest,
        }),
      );
    };
    const confirm = (ended: Awaited<ReturnType<typeof runTicket>>) => {
      const found = ended.steps.filter((step) => step.name.startsWith("proof/2/confirm"));
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    /** The second proof was sent once, followed to its end, and counts everywhere. */
    const counted = (ended: Awaited<ReturnType<typeof runTicket>>) => {
      expect(ended.run.status).toBe("completed");
      expect(confirm(ended).outcome).toBe("Aristotle has them");
      expect(commands(ended.world).filter((command) => command === "continue")).toHaveLength(1);
      expect(prComments(ended.world).at(-1)).toContain(`at ${H2}. Aristotle proved 1`);
      expect(asked(ended.world, `merge/${H2}`).title).toContain("Aristotle: 1 proved.");
    };
    /** It was given up, and nothing was sent again. */
    const lost = (ended: Awaited<ReturnType<typeof runTicket>>) => {
      expect(ended.run.status).toBe("completed");
      expect(commands(ended.world).filter((command) => command === "continue")).toHaveLength(1);
      expect(
        prComments(ended.world).filter((body) => body.startsWith("Aristotle checked")),
      ).toHaveLength(1);
      return asked(ended.world, `merge/${H2}`) as ReturnType<typeof asked> & {
        links: ReadonlyArray<{ readonly url: string }>;
      };
    };

    it("follows it once they show, at the third look, after another version of a file", async () => {
      const ended = await twice({ downloads: ["before", "before", "sent"] });
      counted(ended);
      expect(looks(ended.world)).toBe(3);
    });

    it("takes a refusal, a rate limit and a cut-off look as not known yet", async () => {
      const ended = await twice({ downloads: ["refused", "limited", "cut", "sent"] });
      counted(ended);
      expect(looks(ended.world)).toBe(4);
    });

    it.each([
      ["still works", {}, "That run was still working at the last look."],
      [
        "ended meanwhile",
        { second: { ...proved(), endsAsking: 0 } },
        "That run had ended by the last look.",
      ],
      [
        "ended with no property",
        { second: { result: { ...proved().result!, properties: [] }, endsAsking: 0 } },
        "That run had ended by the last look.",
      ],
      [
        "Aristotle paused",
        {
          second: {
            ...proved(),
            pauses: [{ looks: 1000, summary: "Aristotle paused.", properties: [] }],
          },
        },
        "That run was paused on Aristotle at the last look.",
      ],
      [
        // It reads COMPLETE, over the first proof's settled properties.
        "stopped for an answer",
        {
          second: {
            ...proved(),
            stopsToWait: true,
            questions: [{ id: "q-1", content: "Overwrite or refuse?" }],
          },
        },
        "Aristotle didn't say whether that run is still working.",
      ],
      [
        "Aristotle says nothing of",
        { looks: "limited" },
        "Aristotle didn't say whether that run is still working.",
      ],
    ] as const)("gives up one that %s once the time runs out", async (_, how, stands) => {
      const ended = await twice({ downloads: ["before"], prove: { wait: "2 seconds" }, ...how });
      const question = lost(ended);
      expect(looks(ended.world)).toBeGreaterThan(1);
      // The last look at the files comes after the last at the proof.
      expect(commands(ended.world).slice(-2)).toEqual(["show", "download"]);
      expect(confirm(ended).points).toEqual([
        "Aristotle's project holds another src/ring.c",
        stands,
      ]);
      expect(question.title).toContain(`${LOST} ${stands}`);
      expect(question.links.map((link) => link.url)).toEqual([PAGE]);
      expect(prComments(ended.world).at(-1)).toContain("proof didn't reach src/ring.c");
    });

    it("never says the files are older when Aristotle didn't answer", async () => {
      const ended = await twice({ downloads: ["limited"], prove: { wait: "1 second" } });
      const question = lost(ended);
      expect(confirm(ended).outcome).toBe("Aristotle didn't say whether it has them");
      expect(question.title).toContain(
        "No proof: Aristotle didn't say whether it has this head's files, and the run may have used credits.",
      );
      const told = prComments(ended.world).at(-1)!;
      expect(told).toContain("can't be confirmed to have reached src/ring.c");
      expect(told).not.toContain("older files");
      // The CLI's own words can name an account, so only the owner reads them.
      expect(confirm(ended).points?.[0]).toContain("Error: ");
      expect(told).toContain(": Aristotle's CLI couldn't read them back.");
      expect(told).not.toContain("Error: ");
    });

    it("a restart during the wait sends nothing again and finds the files", async () => {
      const ended = await twice({
        downloads: ["before", "before", "before", "sent"],
        restart: {
          when: (fake) => fake.calls.filter((call) => call[0] === "download").length === 2,
        },
      });
      counted(ended);
    });

    it("a restart during the wait goes on with the time that was left", async () => {
      const ended = await twice({
        downloads: ["before"],
        prove: { wait: "6 seconds" },
        restart: {
          when: (fake) => fake.calls.filter((call) => call[0] === "download").length === 5,
        },
      });
      lost(ended);
      // At most seven looks a second apart, and two more for the look and the pause the restart cut
      // short. Six seconds from zero again would make at least ten.
      expect(looks(ended.world)).toBeLessThan(10);
    });

    /** The workflow as it was when it looked once. */
    const lookingOnce = () =>
      olderVersion([
        [
          "proving.ts",
          "  const most = shorter(CONFIRM, ctx.wait);\n",
          '  const once = yield* aristotle.holds(ctx.config, sent.project, gathered.read);\n  if (once.state !== "none") return once.state === "held" ? null : once.why;\n  const most = shorter(CONFIRM, ctx.wait);\n',
        ],
      ]);

    it("leaves a proof an older version gave up as it was", async () => {
      const before = lookingOnce();
      try {
        const ended = await twice({
          downloads: ["before", "sent"],
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: `merge/${H2}` },
        });
        expect(lost(ended).title).toMatch(/may have used credits\.$/);
        expect(looks(ended.world)).toBe(1);
        expect(confirm(ended).result).toBe("Aristotle's project holds another src/ring.c");
      } finally {
        NodeFS.rmSync(before, { recursive: true, force: true });
      }
    });

    it("goes on with a proof an older version confirmed", async () => {
      const before = lookingOnce();
      const at = "proof/2/owner/1";
      try {
        const ended = await twice({
          downloads: ["sent"],
          second: { ...proved(), questions: [{ id: "q-1", content: "Overwrite or refuse?" }] },
          upgrade: { from: NodePath.join(before, "ticket.ts"), at },
          agent: (turn, world) =>
            turn.step === "proof/2/answer/1"
              ? { decision: "owner", answer: "Refuse.", why: "The ticket doesn't say." }
              : fixing(turn, world),
          answer: (name) => (name === at ? "Recommended" : undefined),
        });
        counted(ended);
        expect(looks(ended.world)).toBe(1);
      } finally {
        NodeFS.rmSync(before, { recursive: true, force: true });
      }
    });
  });

  it("refuses a file holding text shaped like a secret, or too big to read, by name, and asks and sends nothing", async () => {
    const ended = await runTicket(
      proving({
        github: (state) => {
          state.changed = ["src/ring.c"];
          state.files.set("src/ring.c", `// token ghp_${"a".repeat(36)}\n${RING}`);
          state.files.set("src/ring.h", `${HEADER}// ${"x".repeat(1_000_000)}\n`);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered).toEqual([]);
    expect(commands(ended.world)).toEqual([]);
    const check = ended.steps.find((step) => step.name === "proof/1/check")!;
    expect(check.points).toEqual([
      "src/ring.h: larger than the 1 MB GitHub's contents API gives",
      "src/ring.c: holds text shaped like a GitHub token",
    ]);
    expect(JSON.stringify(ended.steps)).not.toContain("a".repeat(36));
  });

  it("leaves a document out of the builder's offer, and the card, the page and the prompt name it", async () => {
    const ended = await runTicket(
      proving({
        agent: (turn) =>
          turn.step === "proof/1/offer"
            ? {
                ...OFFER,
                files: ["src/ring.c", "docs/spec.md"],
                context: ["src/ring.h", "notes.md"],
              }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual(["submit", "show"]);
    const check = ended.steps.find((step) => step.name === "proof/1/check")!;
    expect(check.bookkeeping).not.toBe(true);
    expect(check.outcome).toBe(
      "Left out docs/spec.md and notes.md, which aren't code Aristotle takes",
    );
    const card = asked(ended.world, "proof/1/ask");
    expect(card.title).toContain("prove src/ring.c for");
    expect(card.data.body).toContain(
      "Left out, as Aristotle takes only code and build files: `docs/spec.md`, `notes.md`.",
    );
    const [task] = ended.world.aristotle()!.projects[0]!.tasks;
    expect(task!.prompt).toContain("Prove these properties of src/ring.c, as they are");
    expect(task!.prompt).toContain(
      "not sent, as they aren't code you take: docs/spec.md, notes.md.",
    );
    expect(Object.keys(ended.world.aristotle()!.projects[0]!.files).toSorted()).toEqual([
      "src/ring.c",
      "src/ring.h",
    ]);
  });

  it("refuses an offer whose only changed file is a document, as none of the rest is changed", async () => {
    const ended = await runTicket(
      proving({
        github: (state) => {
          state.changed = ["src/other.c", "docs/spec.md"];
          state.files.set("src/ring.c", RING);
          state.files.set("src/ring.h", HEADER);
        },
        agent: (turn) =>
          turn.step === "proof/1/offer"
            ? { ...OFFER, files: ["src/ring.c", "docs/spec.md"] }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual([]);
    expect(ended.steps.find((step) => step.name === "proof/1/check")!.points).toEqual([
      "none of the files to prove is one this pull request changes",
      "Left out: docs/spec.md, which isn't code Aristotle takes",
    ]);
  });

  it("refuses a whole offer with a file named like a credential, whatever else is left out", async () => {
    const ended = await runTicket(
      proving({
        agent: (turn) =>
          turn.step === "proof/1/offer"
            ? { ...OFFER, context: ["src/ring.h", "deploy/.env", "keys/server.pem", "notes.md"] }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(commands(ended.world)).toEqual([]);
    expect(ended.steps.find((step) => step.name === "proof/1/check")!.points).toEqual([
      "deploy/.env: named like a file that holds a credential",
      "keys/server.pem: named like a file that holds a credential",
      "Left out: notes.md, which isn't code Aristotle takes",
    ]);
  });
});

/** The ticket workflow as it was before the proof steps: its ticket.ts and its settings. */
const withoutProofs = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.join(import.meta.dirname, "..");
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
  const cut = (path: string, cuts: ReadonlyArray<readonly [RegExp, string]>) => {
    const source = NodeFS.readFileSync(NodePath.join(here, path), "utf8");
    const before = cuts.reduce((text, [pattern, by]) => {
      const next = text.replace(pattern, by);
      if (next === text)
        throw new Error(`${path} no longer has what this test takes out: ${pattern}`);
      return next;
    }, source);
    NodeFS.writeFileSync(NodePath.join(folder, path), before);
    return before;
  };
  const ticket = cut("ticket.ts", [
    [/\nimport \* as proving from "\.\/lib\/proving\.ts";/, ""],
    [/\n {4}const asksProof = [\s\S]*?proving\.beforeBuild\([^\n]*\n/, "\n"],
    [/\n {6}spec,\n {6}proves: [^\n]*/, ""],
    [/\n {14}spec,/, ""],
    [/\n {2}yield\* proving\.leaveTurns\([^\n]*/, ""],
    [/proving\.mergeWhy\(proofs, head, reason\)/, "reason"],
    [/proving\.mergeWhy\(proofs, head, first\)/, "first"],
    [/\n {10}links: proving\.mergeLinks\(proofs, head\),/, ""],
    [
      /\n {6}if \(proofs !== undefined && proving\.provesHead\(proofs\)\) \{[\s\S]*?\n {6}\}\n(?= {6}const held = yield\* screensSeen)/,
      "\n",
    ],
    [/\n {2}yield\* store\.entry\(keys\.proofStarts\(end\.id\)[^\n]*/, ""],
  ]);
  // Settings come through the app's declaration now: before proving, a project carried none.
  const settings = cut(NodePath.join("lib", "projects.ts"), [
    [/\n {2}prove: Schema\.optional\([\s\S]*?\n {2}\),/, ""],
    [/\n {8}\.\.\.\(prove === undefined[^\n]*/, ""],
  ]);
  if (/proving|proofs/.test(ticket) || /\{ prove, aristotle/.test(settings)) {
    throw new Error("The copy still proves.");
  }
  return folder;
};

describe("the owner's instructions", () => {
  it("reach the builder's proof offer too", async () => {
    const heads = Array.from({ length: 8 }, (_, index) => sha(`proof push ${index + 1}`));
    let pushed = 0;
    const ended = await runTicket(
      proving({
        agent: (turn, world) => {
          if (turn.step === "build" || turn.step.startsWith("fix/"))
            return builds(world, turn, heads[pushed++]!);
          if (/^review\/[1-5]\/reviewer-2$/.test(turn.step)) return reviews(world, turn, "changes");
          if (turn.step === "proof/6/offer") {
            return {
              worth: false,
              why: "Nothing to prove.",
              files: [],
              context: [],
              properties: [],
            };
          }
          return undefined;
        },
        project: { prove: { wait: "1 hour" }, rounds: 12 },
        answer: (name) =>
          name === "unsettled/5"
            ? { choice: "Go on with an instruction", reason: "Only the parser." }
            : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const offer = ended.world.turns.find((turn) => turn.step === "proof/6/offer")!;
    expect(offer.prompt).toContain("## The owner's instructions");
    expect(offer.prompt).toContain("After round 5:\n\n```text\nOnly the parser.\n```");
  });
});

/** The model `projects.example.json` gives the builder, which no reviewer of its has. */
const BUILDER = "claude-opus-5-6";
/** A box's model route is its role's image's: the reviewers' provider lacks the builder's model. */
const misrouted = (turn: Turn) =>
  turn.role === "reviewer" && turn.model === BUILDER
    ? `400: ${BUILDER} isn't served here`
    : undefined;

/** The ticket workflow as it was when its proof agents ran as reviewers. */
const provingAsReviewer = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.join(import.meta.dirname, "..");
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(folder, "ticket.ts"));
  const path = NodePath.join(folder, "lib", "proving.ts");
  const parts = NodeFS.readFileSync(path, "utf8").split('role: "dispatch",');
  if (parts.length !== 3) throw new Error("proving.ts no longer has two agents that dispatch.");
  NodeFS.writeFileSync(path, parts.join('role: "reviewer",'));
  return folder;
};

describe("the role the builder's model runs in", () => {
  it("is never a reviewer's, and the proof steps' can only read", async () => {
    const question = { id: "q-1", content: "May head start at 8?" };
    const ended = await runTicket(
      proving({
        script: [{ ...refuted, questions: [question] }, proved()],
        dies: misrouted,
        agent: (turn, world) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "answer", answer: "No: head starts at 0.", why: "The ticket says so." }
            : fixing(turn, world),
      }),
    );
    expect(ended.run.status).toBe("completed");
    const builders = ended.world.turns.filter((turn) => turn.model === BUILDER);
    expect(builders.map((turn) => [turn.step, turn.role])).toEqual([
      ["build", "builder"],
      ["proof/1/offer", "dispatch"],
      ["proof/1/answer/1", "dispatch"],
      ["fix/1", "builder"],
      ["proof/2/offer", "dispatch"],
    ]);
    for (const turn of ended.world.turns.filter((turn) => turn.step.startsWith("proof/"))) {
      expect(readOnlyStep({ workflowRole: turn.role as WorkflowAgentRole })).toBe(true);
    }
  });

  it("lets a run paused at its offer go on from there once resumed, its earlier steps kept", async () => {
    const before = provingAsReviewer();
    const heads = [H1, H2, H3];
    let pushed = 0;
    try {
      const ended = await runTicket(
        proving({
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: "proof/3/offer" },
          dies: misrouted,
          agent: (turn, world) => {
            if (turn.step === "build" || turn.step.startsWith("fix/"))
              return builds(world, turn, heads[pushed++]!);
            return /^review\/[12]\/reviewer-2$/.test(turn.step)
              ? reviews(world, turn, "changes")
              : undefined;
          },
        }),
      );
      const paused = ended.world.paused!;
      expect(paused.run.detail).toContain(`400: ${BUILDER} isn't served here`);
      expect(ended.run.status).toBe("completed");
      // The offer died twice as a reviewer, which paused the run; no step before it ran again.
      expect(ended.world.turns.map((turn) => [turn.step, turn.role])).toEqual([
        ["dispatch", "dispatch"],
        ["build", "builder"],
        ["review/1/reviewer-1", "reviewer"],
        ["review/1/reviewer-2", "reviewer"],
        ["fix/1", "builder"],
        ["review/2/reviewer-1", "reviewer"],
        ["review/2/reviewer-2", "reviewer"],
        ["fix/2", "builder"],
        ["review/3/reviewer-1", "reviewer"],
        ["review/3/reviewer-2", "reviewer"],
        ["proof/3/offer", "reviewer"],
        ["proof/3/offer", "reviewer"],
        ["proof/3/offer", "dispatch"],
      ]);
      expect(ended.world.agentStarts).toEqual(ended.world.turns.map((turn) => turn.step));
      const kept = paused.steps.filter((step) => step.name !== "proof/3/offer");
      expect(kept.map((step) => step.name)).toContain("proof/3/files");
      expect(ended.steps.slice(0, kept.length)).toEqual(kept);
      expect(commands(ended.world)).toEqual(["submit", "show"]);
      expect(ended.world.github.merges).toEqual([{ number: 7, sha: H3, method: "squash" }]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });
});

describe("runs in flight when the proof steps land", () => {
  it("a run past its reviews goes on to the merge without proving", async () => {
    const before = withoutProofs();
    let gates = 0;
    try {
      const ended = await runTicket(
        proving({
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: `merge/${H1}` },
          answer: (name) => (name === `merge/${H1}` ? "Merge" : undefined),
          warden: {
            gate: () =>
              ++gates === 1
                ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
                : { allow: true, reasons: ["the owner answered merge"] },
          },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(ended.world.turns.map((turn) => turn.step)).toEqual([
        "dispatch",
        "build",
        "review/1/reviewer-1",
        "review/1/reviewer-2",
      ]);
      expect(ended.world.agentStarts).toEqual(ended.world.turns.map((turn) => turn.step));
      expect(steps(ended).some((name) => name.startsWith("proof/"))).toBe(false);
      expect(commands(ended.world)).toEqual([]);
      expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });
});

/**
 * The ticket workflow as it was before its proof steps kept a page, a time or how far a run is, or
 * folded: also what it does on a server from before those.
 */
const withoutProgress = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
  const here = NodePath.join(import.meta.dirname, "..");
  NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
  NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(folder, "ticket.ts"));
  const path = NodePath.join(folder, "lib", "proving.ts");
  const cuts: ReadonlyArray<readonly [string, string]> = [
    ['const SHOWS = typeof T3.link === "function";', "const SHOWS = false;"],
    ["const label = { section: {", "const label = { sections: {"],
    [
      "return { ...started, at: yield* nowIso };",
      "const { url: _, ...old } = started; return old;",
    ],
    [
      "const read = { ...watched, waited: Duration.toMillis(took), given: ms, ...seen };",
      "const { url: _, ...old } = { url: null, ...watched }; const read = { ...old, waited: Duration.toMillis(took) };",
    ],
    [
      "const now = yield* lookAt(ctx, job, sent, before);",
      "const now = { listed: null, cost: undefined };",
    ],
  ];
  const before = cuts.reduce(
    (source, [now, then]) => {
      if (!source.includes(now)) throw new Error(`proving.ts no longer has ${now}`);
      return source.replace(now, then);
    },
    NodeFS.readFileSync(path, "utf8"),
  );
  NodeFS.writeFileSync(path, before);
  return folder;
};

describe("what the Workflows tab shows of a proof", () => {
  const PAGE = "https://aristotle.test/p-1";
  const named = (ended: Awaited<ReturnType<typeof runTicket>>, name: string) => {
    const found = ended.steps.find((step) => step.name === name);
    if (found === undefined) throw new Error(`The run has no step ${name}.`);
    return found;
  };
  /** The proof's rows as a finished run reads, without "Show all steps". */
  const rows = (ended: Awaited<ReturnType<typeof runTicket>>, round = 1) =>
    ended.steps
      .filter((step) => step.name.startsWith(`proof/${round}/`) && step.bookkeeping !== true)
      .map((step) => step.outcome ?? step.title);
  /** Its page, and the steps that link to it. */
  const page = (ended: Awaited<ReturnType<typeof runTicket>>) =>
    ended.references.find((reference) => reference.url === PAGE);
  /** The steps of a proof that fold into its one row, bookkeeping too, and that row's words. */
  const folds = (ended: Awaited<ReturnType<typeof runTicket>>, round = 1) => {
    const inside = ended.steps.filter((step) => step.section !== undefined);
    const own = inside.filter((step) => step.name.startsWith(`proof/${round}/`));
    return {
      words: [...new Set(own.flatMap((step) => [step.section, step.sectionStopped]))],
      steps: own.map((step) => step.name.replace(`proof/${round}/`, "")),
      elsewhere: inside.filter((step) => !step.name.startsWith("proof/")),
    };
  };
  const open = (name: string) => ({ name, outcome: "in_progress" });
  const done = (name: string) => ({ name, outcome: "proved" });
  const TOKEN = `ghp_${"a1B2".repeat(10)}`;

  it("a run with a question, a long wait and a refuted property reads from start to finish", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        script: [
          {
            questions: [{ id: "q-1", content: `May head start at 8? ${TOKEN}` }],
            hold: true,
            endOnWatch: 4,
            progress: [
              [open("push_in_bounds"), open("pop_in_bounds")],
              [done("pop_in_bounds"), open("push_in_bounds"), open("terminates")],
            ],
            result: {
              status: "COMPLETE",
              summary: `Assumes head starts below 8. ${TOKEN}`,
              properties: [
                done("pop_in_bounds"),
                {
                  name: "push_in_bounds",
                  outcome: "refuted",
                  evidence_message: `head = 8 writes data[8] ${TOKEN}`,
                },
                { name: "terminates", outcome: "unresolved" },
              ],
            },
          },
          proved("push_in_bounds"),
        ],
        prove: { watch: "1 second" },
        agent: (turn, world) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "answer", answer: "No: head starts at 0.", why: "The ticket says so." }
            : fixing(turn, world),
        answer: (name) =>
          /^proof\/\d+\/ask$/.test(name)
            ? "Prove it"
            : name === `merge/${H2}`
              ? "Merge"
              : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    // One entry for the question, none for a wait that's over.
    expect(rows(ended)).toEqual([
      expect.stringContaining("offered 1 property of src/ring.c to prove"),
      "Asks you whether to prove it",
      "Aristotle started the proof of src/ring.c",
      "Opus answered Aristotle: “May head start at 8? [removed]”",
      "Aristotle: 1 refuted, 1 unresolved, 1 proved",
    ]);
    const start = named(ended, "proof/1/start");
    expect(start.task).toBe("Prove 1 property of src/ring.c");
    expect(start.taskPoints).toEqual([
      "ring_push never writes past the end of data.",
      "Sent with them, unchanged: src/ring.h",
    ]);
    expect(named(ended, "proof/1/answer/1").points).toEqual([
      "Aristotle asked: May head start at 8? [removed]",
      "Opus, the builder, answered: No: head starts at 0.",
      "Why: The ticket says so.",
    ]);
    // What each wait said while it ran: the numbers the look before it read.
    const waits = ended.steps.filter((step) => /^proof\/1\/watch\/\d+$/.test(step.name));
    expect(waits.map((step) => step.title)).toEqual([
      "Waiting for Aristotle",
      "Aristotle: 2 still open",
      "Aristotle: 1 proved, 2 still open",
      "Aristotle: 1 proved, 2 still open",
    ]);
    expect(waits.every((step) => step.bookkeeping === true)).toBe(true);
    expect(waits[0]!.taskPoints).toEqual(["No numbers from Aristotle yet."]);
    expect(waits[2]!.taskPoints).toEqual([
      expect.stringMatching(/^At \d\d:\d\d UTC, of 3 properties: 1 proved, 2 still open\.$/),
      expect.stringMatching(/^By then the run had taken .+\.$/),
      expect.stringMatching(/^The numbers last changed at .*\d\d:\d\d UTC\.$/),
      "Its other properties: “push_in_bounds” (still open), “pop_in_bounds” (proved), “terminates” (still open)",
    ]);
    expect(named(ended, "proof/1/result").points).toEqual([
      "Refuted: push_in_bounds. Aristotle found: head = 8 writes data[8] [removed]",
      "Unresolved: terminates",
      "Proved: pop_in_bounds",
      "Aristotle's summary, with the assumptions its proofs rest on: Assumes head starts below 8. [removed]",
    ]);
    // From the owner's yes to its result it's one row; the offer, the question before it and what
    // comes after are their own.
    expect(folds(ended)).toEqual({
      words: ["Aristotle is proving src/ring.c", "Aristotle's proof of src/ring.c stopped"],
      steps: expect.arrayContaining(["start", "watch/1", "answer/1", "answer/1/kept", "result"]),
      elsewhere: [],
    });
    const apart = ["files", "offer", "offer/kept", "check", "ask", "after"];
    expect(apart.filter((name) => folds(ended).steps.includes(name))).toEqual([]);
    const all = ended.steps.map((step) => step.name);
    const [from, to] = [all.indexOf("proof/1/start"), all.indexOf("proof/1/result")];
    expect(folds(ended).steps).toHaveLength(to - from + 1);
    // What the builder did about the refuted one is the next entry.
    const fix = named(ended, "fix/1");
    expect(fix.task).toBe("Fix what Aristotle refuted (1 property)");
    // The page, from the start on, on the run, each wait and the merge question.
    expect(page(ended)?.title).toBe("The run on Aristotle");
    expect(page(ended)?.steps.filter((step) => step.startsWith("proof/1/"))).toEqual([
      "proof/1/start",
      "proof/1/watch/1",
      "proof/1/watch/2",
      "proof/1/watch/3",
      "proof/1/watch/4",
      "proof/1/result",
    ]);
    const merge = ended.world.answered.find((answered) => answered.name === `merge/${H2}`)!;
    expect(merge.request).toMatchObject({
      links: [{ label: "The run on Aristotle", url: PAGE }],
    });
    // Looking starts, continues and answers nothing.
    expect(commands(ended.world)).toEqual([
      "submit",
      "show",
      "properties",
      // The look right before the answer, then the answer.
      "show",
      "questions",
      "show",
      "properties",
      "show",
      "properties",
      "show",
      "tasks",
      "properties",
      "continue",
      "show",
      "show",
    ]);
    expect(JSON.stringify([ended.steps, ended.world.answered])).not.toContain(TOKEN);
    keyNowhere(ended);
  });

  it("a question the owner answered is one entry too", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            ...proved(),
            questions: [
              { id: "q-1", content: "On a full ring, overwrite or refuse?" },
              { id: "q-2", content: "Is data ever freed?" },
            ],
          },
        ],
        agent: (turn) =>
          turn.step.startsWith("proof/1/answer/")
            ? { decision: "owner", answer: "Refuse the push.", why: "The ticket doesn't say." }
            : undefined,
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/owner/1"
              ? { choice: "Answer", reason: "Overwrite the oldest." }
              : name === "proof/1/owner/2"
                ? "Recommended"
                : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(rows(ended).slice(3)).toEqual([
      "You answered Aristotle: “On a full ring, overwrite or refuse?”",
      "You answered Aristotle: “Is data ever freed?”",
      "Aristotle: 1 proved",
    ]);
    expect(named(ended, "proof/1/owner/1").points).toEqual([
      "Aristotle asked: On a full ring, overwrite or refuse?",
      "You, the owner, answered: Overwrite the oldest.",
    ]);
    // A choice reads as the text it stands for.
    expect(named(ended, "proof/1/owner/2").points![1]).toBe(
      "You, the owner, answered: Refuse the push.",
    );
  });

  it("a question no one answers in time is one entry that says so", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            ...proved(),
            questions: [{ id: "q-1", content: "Is data ever freed?" }],
            goesOnAfter: 1,
          },
        ],
        project: {
          prove: { wait: "1 hour", watch: "1 second" },
          timeouts: {
            dispatch: "1 hour",
            build: "1 hour",
            review: "1 hour",
            question: "5 seconds",
          },
        },
        agent: (turn) =>
          turn.step === "proof/1/answer/1"
            ? { decision: "owner", answer: "Never.", why: "The ticket doesn't say." }
            : undefined,
        answer: (name) =>
          name === "proof/1/ask" ? "Prove it" : name === "proof/1/owner/1" ? null : undefined,
      }),
    );
    const asked = named(ended, "proof/1/owner/1");
    expect(asked.outcome).toBe("No one answered Aristotle: “Is data ever freed?”");
    expect(asked.points![0]).toBe("Aristotle asked: Is data ever freed?");
    expect(asked.points![1]).toMatch(
      /^No one answered here\. Aristotle may go on without an answer/,
    );
    // Nothing went to Aristotle in the owner's name: `questions` is the command that answers.
    expect(commands(ended.world)).not.toContain("questions");
    expect(ended.run.status).toBe("completed");
  });

  it("keeps the last numbers with their time while Aristotle doesn't answer, and goes on", async () => {
    const ended = await runTicket(
      proving({
        aristotle: {
          script: [{ ...proved(), hold: true, endOnWatch: 4, progress: [[open("a"), done("b")]] }],
          propertiesLimitedFrom: 2,
        },
        prove: { watch: "1 second" },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const [first, ...later] = ended.steps
      .filter((step) => /^proof\/1\/watch\/[234]$/.test(step.name))
      .map(({ title, taskPoints }) => ({ title, taskPoints }));
    expect(first!.title).toBe("Aristotle: 1 proved, 1 still open");
    expect(later).toEqual([first, first]);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
  });

  it("counts a continued project's earlier results apart while the new proof runs", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            result: {
              status: "COMPLETE",
              summary: "",
              properties: [done("init_zeroes"), { ...open("push_in_bounds"), outcome: "refuted" }],
            },
          },
          {
            ...proved("push_in_bounds"),
            hold: true,
            endOnWatch: 2,
            progress: [[open("push_in_bounds")]],
          },
        ],
        prove: { watch: "1 second" },
        agent: fixing,
      }),
    );
    expect(ended.run.status).toBe("completed");
    const wait = named(ended, "proof/2/watch/2");
    // The proof of init_zeroes is the first run's, which this one hasn't checked again.
    expect(wait.title).toBe("Aristotle: 1 still open, 1 not checked again");
    expect(wait.taskPoints).toContain(
      "Not counted: 1 other property of the project, as an earlier run left it.",
    );
    expect(named(ended, "proof/2/result").outcome).toBe("Aristotle: 1 proved, 1 not checked again");
    expect(named(ended, "proof/2/result").points).toEqual([
      "Proved: push_in_bounds",
      "Not checked again, so maybe on an earlier version of the code: init_zeroes (proved)",
      expect.stringContaining("Aristotle's summary"),
    ]);
  });

  it("says why a run stopped early, and that it may have used credits", async () => {
    const ended = await runTicket(
      proving({
        script: [
          {
            result: {
              status: "OUT_OF_BUDGET",
              summary: "",
              properties: [done("a"), { name: "b", outcome: "unresolved" }],
            },
          },
        ],
      }),
    );
    const result = named(ended, "proof/1/result");
    expect(result.outcome).toBe("Stopped early: 1 unresolved, 1 proved (out of budget)");
    expect(result.points![0]).toBe(
      "It stopped early: the run's budget or your credits ran out. It may have used credits.",
    );
  });

  it("says a proof the owner went on without keeps running, and links it on the merge", async () => {
    let gates = 0;
    const ended = await runTicket(
      proving({
        script: [{ hold: true }],
        prove: { wait: "1 second", watch: "1 second" },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/late/1"
              ? "Go on without it"
              : name === `merge/${H1}`
                ? "Merge"
                : undefined,
        warden: {
          gate: () =>
            ++gates === 1
              ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
              : { allow: true, reasons: ["the owner answered merge"] },
        },
      }),
    );
    expect(rows(ended).at(-1)).toBe(
      "Went on without the proof, which keeps running and may use more credits",
    );
    const merge = ended.world.answered.find((answered) => answered.name === `merge/${H1}`)!;
    expect(merge.request).toMatchObject({ links: [{ url: PAGE }] });
  });

  it("a proof under way when this lands goes on, with its page and result shown from there", async () => {
    const before = withoutProgress();
    try {
      const ended = await runTicket(
        proving({
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: "proof/1/owner/1" },
          script: [
            {
              ...proved(),
              questions: [{ id: "q-1", content: "Overwrite or refuse?" }],
              hold: true,
              endOnWatch: 3,
              progress: [[open("ring_push_in_bounds")]],
            },
          ],
          prove: { watch: "1 second" },
          agent: (turn) =>
            turn.step === "proof/1/answer/1"
              ? { decision: "owner", answer: "Refuse.", why: "The ticket doesn't say." }
              : undefined,
          answer: (name) =>
            name === "proof/1/ask"
              ? "Prove it"
              : name === "proof/1/owner/1"
                ? "Recommended"
                : undefined,
        }),
      );
      expect(ended.run.status).toBe("completed");
      const kept = named(ended, "proof/1/start").result as Record<string, unknown>;
      expect(Object.keys(kept)).not.toContain("url");
      // Nothing was sent or asked twice, and no step that was done ran again.
      expect(ended.world.aristotle()!.projects.map((project) => project.tasks.length)).toEqual([1]);
      expect(ended.world.turns.filter((turn) => turn.step.startsWith("proof/"))).toHaveLength(2);
      expect(page(ended)?.steps).toEqual(["proof/1/watch/2", "proof/1/watch/3", "proof/1/result"]);
      // Those before it are rows of their own still, and the ones since fold.
      expect(folds(ended).steps).not.toContain("start");
      expect(folds(ended).steps).toEqual(expect.arrayContaining(["watch/2", "watch/3", "result"]));
      // It doesn't know when the run began, so it doesn't say how long it has taken.
      const points = named(ended, "proof/1/watch/3").taskPoints!;
      expect(points[0]).toMatch(/^At \d\d:\d\d UTC, of 1 property: 1 still open\.$/);
      expect(points.join(" ")).not.toContain("had taken");
      expect(named(ended, "proof/1/result").points).toContain("Proved: ring_push_in_bounds");
      expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("an update that lands during a wait goes on with the same run, and shows its numbers", async () => {
    const before = withoutProgress();
    try {
      const ended = await runTicket(
        proving({
          script: [
            {
              ...proved(),
              hold: true,
              endOnWatch: 4,
              progress: [[open("ring_push_in_bounds")]],
            },
          ],
          prove: { watch: "1 second" },
          restart: {
            from: NodePath.join(before, "ticket.ts"),
            when: (fake) => (fake.projects[0]?.tasks[0]?.watches ?? 0) >= 2,
          },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(ended.world.aristotle()!.projects.map((project) => project.tasks.length)).toEqual([1]);
      expect(commands(ended.world).filter((command) => command === "submit")).toHaveLength(1);
      // The wait it stopped may end under the old code, so the numbers show from the one after.
      const waits = ended.steps.filter((step) => /^proof\/1\/watch\/\d+$/.test(step.name));
      expect(waits.at(-1)!.title).toBe("Aristotle: 1 still open");
      expect(page(ended)?.steps).toContain("proof/1/result");
      expect(named(ended, "proof/1/result").points).toContain("Proved: ring_push_in_bounds");
      expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });
});
