// The ticket run's proof steps end to end, against a fake Aristotle CLI: no real run, key or
// credit. The run's own steps, GitHub, the warden and the tracker are the harness's stand-ins.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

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

const RING = "int ring_push(struct ring *r, int v) { r->data[r->head++] = v; return 0; }\n";
const HEADER = "struct ring { int head; int data[8]; };\n";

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
    .filter((call) => !call.includes("--dry-run"))
    .map((call) => call[0]);
const prComments = (world: World) => (world.github.comments.get(7) ?? []).map((c) => c.body);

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

  it("sends nothing when the owner skips, and asks no more in that run", async () => {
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
    expect(ask.title).toBe(
      "Have Aristotle prove src/ring.c for GEN-89? It uses Aristotle credits.",
    );
    expect(ask.choices).toEqual(["Prove it", "Skip"]);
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
    expect(task.prompt).toContain(`at commit ${H1}`);
    expect(task.prompt).toContain("1. ring_push never writes past the end of data.");
    expect(steps(ended).indexOf("proof/1/ask")).toBeLessThan(steps(ended).indexOf("proof/1/start"));
    // The CLI found the key in its login folder, and ran with nothing of the server's environment.
    expect(fake.authed.every(Boolean)).toBe(true);
    for (const env of fake.envs) {
      expect(env).not.toContain("ARISTOTLE_API_KEY");
      expect(env).not.toContain("LOOP_PROJECTS");
      expect(env).toContain("XDG_CONFIG_HOME");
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
    expect(merge.title).toContain(
      "Aristotle proved 1, refuted 0 and left 0 unresolved of 1 property.",
    );
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    keyNowhere(ended);
  });

  it("sends a refuted property back like a reviewer's point, and proves the fix only after a new yes", async () => {
    const ended = await runTicket(proving({ script: [refuted, proved()] }));
    expect(ended.run.status).toBe("completed");
    const fix = ended.world.turns.find((turn) => turn.step === "fix/1")!;
    expect(fix.prompt).toContain(
      "Aristotle: The property ring_push_in_bounds doesn't hold: head = 8 writes data[8]",
    );
    // The fix is reviewed again, offered again, and the owner says yes again.
    expect(ended.world.turns.map((turn) => turn.step)).toEqual([
      "dispatch",
      "build",
      "review/1/first",
      "review/1/second",
      "proof/1/offer",
      "fix/1",
      "review/2/first",
      "review/2/second",
      "proof/2/offer",
    ]);
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      "proof/2/ask",
    ]);
    // The second proof continues the first one's project, at the fixed head.
    const fake = ended.world.aristotle()!;
    expect(commands(ended.world)).toEqual(["submit", "show", "continue", "show"]);
    expect(fake.projects).toHaveLength(1);
    expect(fake.projects[0]!.tasks[1]!.prompt).toContain(`at commit ${H2}`);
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
    expect(answer.role).toBe("reviewer");
    expect(ended.world.answered.map((answered) => answered.name)).toEqual(["proof/1/ask"]);
    expect(ended.world.aristotle()!.projects[0]!.tasks[0]!.answers).toEqual({
      "q-1": "No: head starts at 0.",
    });
    expect(prComments(ended.world).some((body) => body.startsWith("Aristotle checked"))).toBe(true);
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

  it("asks whether to wait on once the wait runs out, and going on leaves the proof running", async () => {
    const ended = await runTicket(
      proving({
        script: [{ hold: true }],
        prove: { wait: "1 second", watch: "1 second" },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name.startsWith("proof/1/late/")
              ? "Go on without it"
              : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered.map((answered) => answered.name)).toEqual([
      "proof/1/ask",
      "proof/1/late/1",
    ]);
    // Nothing cancelled it, and nothing went on the PR as its result.
    expect(commands(ended.world)).toEqual(["submit", "show"]);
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
          when: (world) => (world.aristotle()?.projects[0]?.tasks[0]?.watches ?? 0) >= 1,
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

  it("finds a start whose reply was lost by its name, and never sends it twice", async () => {
    const ended = await runTicket(proving({ aristotle: { script: [proved()], loseSubmit: true } }));
    expect(ended.run.status).toBe("completed");
    const fake = ended.world.aristotle()!;
    expect(fake.projects).toHaveLength(1);
    expect(commands(ended.world)).toEqual(["submit", "show", "show"]);
    expect(
      prComments(ended.world).filter((body) => body.startsWith("Aristotle checked")),
    ).toHaveLength(1);
  });

  it("refuses a file holding text shaped like a secret, by name, and asks and sends nothing", async () => {
    const ended = await runTicket(
      proving({
        github: (state) => {
          state.changed = ["src/ring.c"];
          state.files.set("src/ring.c", `// token ghp_${"a".repeat(36)}\n${RING}`);
          state.files.set("src/ring.h", HEADER);
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.answered).toEqual([]);
    expect(commands(ended.world)).toEqual([]);
    const check = ended.steps.find((step) => step.name === "proof/1/check")!;
    expect(check.points).toEqual(["src/ring.c: holds text shaped like a GitHub token"]);
    expect(JSON.stringify(ended.steps)).not.toContain("a".repeat(36));
  });

  it("refuses a file of a kind it doesn't send, or named like a credential", async () => {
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
      "notes.md: not C, C++, Rust or Verilog, nor a build file they need",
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
    [/\n {4}const proofs = proving\.proofsOf\([\s\S]*?\n {4}\}\);\n/, "\n"],
    [/proving\.mergeWhy\(proofs, head, ("The gate needs your answer\.")\)/, "$1"],
    [
      /\n {6}if \(proofs !== undefined\) \{[\s\S]*?\n {6}\}\n(?= {6}const landed = yield\* gateAndLand)/,
      "\n",
    ],
    [/\n {2}yield\* store\.entry\(keys\.proofStarts\(end\.id\)[^\n]*/, ""],
  ]);
  const settings = cut(NodePath.join("lib", "projects.ts"), [
    [/\n {2}prove: Schema\.optional\([^\n]*/, ""],
  ]);
  if (/proving|proofs/.test(ticket) || /\bprove:/.test(settings)) {
    throw new Error("The copy still proves.");
  }
  return folder;
};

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
        "review/1/first",
        "review/1/second",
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
