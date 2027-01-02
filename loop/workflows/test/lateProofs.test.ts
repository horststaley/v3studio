// The cards that ask whether to wait on for a proof, or for another run in its project, while what
// they wait for goes on, end to end against the fake Aristotle CLI: no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  builds,
  dispatches,
  type FakeTask,
  reviews,
  runTicket,
  type Scenario,
  sha,
  type World,
} from "./harness.ts";

const H1 = sha("first push");
const ON = "Wait on";
const WITHOUT = "Go on without it";
const RING = "int ring_push(struct ring *r, int v);\n";
const PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";

const HALF = [
  { name: "ring_push_in_bounds", outcome: "proved" },
  { name: "ring_pop_in_bounds", outcome: "in_progress" },
  { name: "ring_keeps_order", outcome: "in_progress" },
];
/** A proof at work past the wait, which ends only as `over` says. */
const long = (over: Partial<FakeTask> = {}): FakeTask => ({
  hold: true,
  progress: [HALF],
  result: {
    status: "COMPLETE",
    summary: "Proved all three.",
    properties: HALF.map(({ name }) => ({ name, outcome: "proved" })),
  },
  ...over,
});
const QUESTIONS = [{ id: "q-1", content: "Overwrite or refuse?" }];

const LATE = /\/late(\/\d+)?$/;

const scenario = ({
  task,
  answer,
  aristotle,
  prove,
  asks,
  timeout = "1 day",
  ...rest
}: Omit<Partial<Scenario>, "aristotle"> & {
  readonly task: FakeTask;
  readonly aristotle?: Omit<NonNullable<Scenario["aristotle"]>, "script">;
  readonly prove?: Record<string, unknown>;
  /** The ticket asks for a check before the build, in place of the builder's offer. */
  readonly asks?: boolean;
  /** How long a question waits for its answer. */
  readonly timeout?: string;
}): Scenario => {
  let gates = 0;
  const files = ["src/ring.c"];
  return {
    agent: (turn, world) =>
      turn.step === "dispatch"
        ? {
            ...dispatches(),
            ...(asks === true
              ? { spec: { files, context: [], properties: ["It stays in bounds."] } }
              : {}),
          }
        : turn.step === "build"
          ? builds(world, turn, H1)
          : turn.step.endsWith("/offer")
            ? {
                worth: asks !== true,
                why: "ring_push indexes an array with a counter.",
                files,
                context: [],
                properties: ["ring_push never writes past the end of data."],
              }
            : turn.step.includes("/answer/")
              ? { decision: "answer", answer: "Refuse it.", why: "The ticket says so." }
              : reviews(world, turn, "approve"),
    answer: async (name, world, ticket) => {
      const own = await answer?.(name, world, ticket);
      if (own !== undefined) return own;
      if (name === "proof/1/ask") return "Prove it";
      if (name === "spec/ask") return "Check it";
      // Left open, unless the test says otherwise.
      return LATE.test(name) ? null : name.startsWith("merge/") ? "Merge" : undefined;
    },
    project: {
      prove: { wait: "1 second", watch: "1 second", ...prove },
      timeouts: { dispatch: "1 hour", build: "1 hour", review: "1 hour", question: timeout },
    },
    // The merge is the owner's to answer, so its question is there to read.
    warden: {
      gate: () =>
        ++gates === 1
          ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
          : { allow: true, reasons: ["the owner answered merge"] },
    },
    github: (state) => {
      state.changed = files;
      state.files.set("src/ring.c", RING);
    },
    aristotle: { script: [task], ...aristotle },
    ...rest,
  };
};

type Ended = Awaited<ReturnType<typeof runTicket>>;
const taskOf = (world: World) => world.aristotle()?.projects[0]?.tasks.at(-1);
const looksAt = (world: World) => taskOf(world)?.looks ?? 0;
/** Each card that asked whether to wait on: why it was taken back, or what it was answered. */
const lateCards = (ended: Ended) =>
  ended.steps
    .filter(({ name }) => LATE.test(name))
    .map(({ result }) => {
      const { withdrawn, choice } = Object(result) as {
        readonly withdrawn?: { readonly reason: string };
        readonly choice?: string;
      };
      return withdrawn?.reason ?? choice ?? "no answer";
    });
const outcomeOf = (ended: Ended, name: string) =>
  ended.steps.find((step) => step.name === name)?.outcome;
/** Waits until the fake Aristotle's state is so. */
const once = (holds: () => boolean) =>
  vi.waitFor(() => expect(holds()).toBe(true), { timeout: 30_000, interval: 20 });
/** One run was sent, and after it nothing went to Aristotle but looks and answers. */
const onlyLooked = (world: World) => {
  const calls = world.aristotle()!.calls.filter((call) => !call.includes("--dry-run"));
  const sent = calls.findIndex(([command]) => command === "submit" || command === "continue");
  const after = calls.slice(sent + 1).map(([command]) => command!);
  expect(
    after.filter((command) => !["show", "properties", "questions", "balance"].includes(command)),
  ).toEqual([]);
};
const merge = (ended: Ended) =>
  ended.steps.find(({ name }) => name === `merge/${H1}`)!.request as { readonly title: string };
const comments = (world: World) =>
  (world.github.comments.get(7) ?? []).filter(({ body }) => body.startsWith("Aristotle checked"));
/** The run ended well, with the proof's whole result told once. */
const counted = (ended: Ended) => {
  expect(ended.run.status).toBe("completed");
  expect(comments(ended.world)).toHaveLength(1);
  expect(merge(ended).title).toContain("Aristotle: 3 proved.");
  onlyLooked(ended.world);
};

describe("the card that asks whether to wait on for a proof", () => {
  it.each([
    ["in a project with tasks", {}],
    ["in a conversation project", { conversation: "new" }],
  ] as const)("goes away once the proof %s ends, whose result counts", async (_, aristotle) => {
    const ended = await runTicket(scenario({ task: long({ endsAtLook: 3 }), aristotle }));
    counted(ended);
    expect(lateCards(ended)).toEqual(["The proof finished"]);
    // Its row says nothing of going on without the proof.
    expect(outcomeOf(ended, "proof/1/late/1")).toBeUndefined();
    expect(looksAt(ended.world)).toBe(3);
  });

  it("goes away once a check before the build ends, and the builder gets what it found", async () => {
    const ended = await runTicket(scenario({ task: long({ endsAtLook: 2 }), asks: true }));
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual(["The check before the build finished"]);
    const build = ended.world.turns.find((turn) => turn.step === "build")!.prompt;
    expect(build).toContain("ring_keeps_order");
    onlyLooked(ended.world);
  });

  it("goes away once the proof pauses, and the card about the pause comes", async () => {
    const ended = await runTicket(
      scenario({
        task: long({
          pausesAfter: 1,
          pauses: [{ looks: 100_000, summary: "", scope: "organization", properties: HALF }],
        }),
        answer: (name) => (/\/paused\/\d+$/.test(name) ? "Go on without the rest" : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual(["Aristotle paused the proof"]);
    expect(ended.steps.filter(({ name }) => /\/paused\/\d+$/.test(name))).toHaveLength(1);
    expect(merge(ended).title).toContain("stopped before its end, paused");
    onlyLooked(ended.world);
  });

  it.each([
    ["", {}, {}],
    [", also where it stopped to wait for the answer", { stopsToWait: true }, "new"],
  ] as const)("goes away once the proof asks, which is answered%s", async (_, how, kind) => {
    const ended = await runTicket(
      scenario({
        task: long({ questions: QUESTIONS, asksAtLook: 2, endOnWatch: 3, ...how }),
        aristotle: kind === "new" ? { conversation: kind } : {},
      }),
    );
    counted(ended);
    expect(lateCards(ended)[0]).toBe("Aristotle asked something about the proof");
    expect(taskOf(ended.world)!.answers).toEqual({ "q-1": "Refuse it." });
  });

  it("stays over a question the run has dealt with already", async () => {
    const ended = await runTicket(
      scenario({
        // Too late for the answer, and still listed as open.
        task: long({ questions: QUESTIONS, closed: true }),
        answer: async (name, world) => {
          if (!LATE.test(name)) return undefined;
          const seen = looksAt(world);
          await once(() => looksAt(world) >= seen + 3);
          return WITHOUT;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual([WITHOUT]);
    expect(merge(ended).title).toContain("still running");
  });

  it("goes away once, as the proof ends with a question it takes no answer to", async () => {
    const ended = await runTicket(
      scenario({ task: long({ questions: QUESTIONS, closed: true, endsAtLook: 4 }) }),
    );
    counted(ended);
    expect(lateCards(ended)).toEqual(["The proof finished"]);
  });

  it("stays over a proof that stopped halfway with its questions closed", async () => {
    const ended = await runTicket(
      scenario({
        // The watch finds no end in it either, so a card taken back would only come again.
        task: long({
          questions: QUESTIONS,
          endsAsking: 0,
          closes: true,
          closed: true,
          result: { status: "COMPLETE", summary: "", properties: HALF },
        }),
        aristotle: { conversation: "new" },
        answer: async (name, world) => {
          if (!LATE.test(name)) return undefined;
          const seen = looksAt(world);
          await once(() => looksAt(world) >= seen + 3);
          return WITHOUT;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual([WITHOUT]);
  });

  it("stays while Aristotle can't be read, however long and whatever the error", async () => {
    const ended = await runTicket(
      scenario({
        task: long({ lookExits: { 1: 6, 2: 3, 3: 4, 4: 5, 5: 5, 6: 5 }, endsAtLook: 7 }),
      }),
    );
    counted(ended);
    expect(lateCards(ended)).toEqual(["The proof finished"]);
    expect(looksAt(ended.world)).toBe(7);
  });

  it.each([
    [ON, "Aristotle: 3 proved."],
    [WITHOUT, "still running"],
  ])("counts the answer “%s” that comes just as the proof ends, once", async (choice, says) => {
    const ended = await runTicket(
      scenario({
        // The look that finds its end answers only after the owner did.
        task: long({ endsAtLook: 1, lookTakes: 1500 }),
        answer: async (name, world) => {
          if (!LATE.test(name)) return undefined;
          await once(() => taskOf(world)?.ended === true);
          return choice;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual([choice]);
    expect(merge(ended).title).toContain(says);
    expect(comments(ended.world)).toHaveLength(choice === ON ? 1 : 0);
    onlyLooked(ended.world);
  });

  it("goes on without the proof when no one answers in the question's time, and says so", async () => {
    const ended = await runTicket(scenario({ task: long(), timeout: "3 seconds" }));
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual(["no answer"]);
    expect(ended.steps.find(({ name }) => name === "proof/1/late/1/look")).toMatchObject({
      outcome: "Went on without the proof, which keeps running and may use more credits",
    });
    expect(merge(ended).title).toContain("still running");
    onlyLooked(ended.world);
  });

  it("says how far the proof is, when that last changed, its cost, and that it can jump", async () => {
    const ended = await runTicket(
      scenario({
        task: long(),
        aristotle: { costs: [{ "t-1": 9_810_000 }] },
        answer: (name) => (LATE.test(name) ? WITHOUT : undefined),
      }),
    );
    const late = ended.world.answered.find(({ name }) => LATE.test(name))!.request as {
      readonly title: string;
      readonly data: { readonly body: string };
      readonly links: ReadonlyArray<unknown>;
    };
    expect(late.links).toEqual([
      { label: "The run on Aristotle", url: "https://aristotle.test/p-1" },
    ]);
    expect(late.title).toMatch(/^Aristotle hasn't finished \S+'s proof in 1 second\. Wait on\?$/);
    expect(late.data.body.split("\n\n")).toEqual([
      expect.stringMatching(
        /^On [A-Z][a-z]{2} \d+ at \d+:\d\d [AP]M \S+: 1 proved, 0 refuted and 2 still open\. The numbers last changed on [A-Z][a-z]{2} \d+ at \d+:\d\d [AP]M \S+\. Aristotle's run has cost 981 credits so far\.$/,
      ),
      "The numbers can stand still for hours and then jump.",
      "This card goes away once the proof finishes, pauses or asks something.",
    ]);
  });

  it("says when how far the proof is couldn't be read", async () => {
    const ended = await runTicket(
      scenario({
        task: long(),
        aristotle: { propertiesLimitedFrom: 1 },
        answer: (name) => (LATE.test(name) ? WITHOUT : undefined),
      }),
    );
    const late = ended.world.answered.find(({ name }) => LATE.test(name))!.request as {
      readonly data: { readonly body: string };
    };
    expect(late.data.body).toMatch(
      /^How far it is and what it has cost so far couldn't be read\.\n\n/,
    );
  });
});

describe("a restart while that card is open", () => {
  it("keeps the card, and still takes it back once the proof ends", async () => {
    const ended = await runTicket(
      scenario({
        task: long({ endsAtLook: 5 }),
        restart: { when: (_, world) => looksAt(world) >= 2 },
      }),
    );
    counted(ended);
    expect(lateCards(ended)).toEqual(["The proof finished"]);
  });

  it("keeps the card, which its owner can still answer", async () => {
    let restarted = false;
    const ended = await runTicket(
      scenario({
        task: long(),
        answer: (name) => (LATE.test(name) && restarted ? WITHOUT : undefined),
        restart: { when: (_, world) => (restarted ||= looksAt(world) >= 2) },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual([WITHOUT]);
    onlyLooked(ended.world);
  });

  it("takes the result once, where it came just as the proof ended", async () => {
    const ended = await runTicket(
      scenario({
        task: long({ endsAtLook: 2 }),
        restart: { when: (_, world) => taskOf(world)?.ended === true },
      }),
    );
    counted(ended);
    expect(lateCards(ended)).toEqual(["The proof finished"]);
  });

  /** The ticket workflow as before the looks: it only asked, and its card said nothing. */
  const onlyAsked = (edits: ReadonlyArray<readonly [string, string, string]> = []) => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    const here = NodePath.join(import.meta.dirname, "..");
    NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(folder, "ticket.ts"));
    for (const [file, now, then] of [
      [
        "proving.ts",
        "  const [on, end] = yield* Effect.all(\n    [\n      ask,",
        "  if (Date.now() > 0) return (yield* ask) ?? false;\n  const [on, end] = yield* Effect.all(\n    [\n      ask,",
      ],
      [
        "proving.ts",
        "      if (on === false) {\n        // The card can close",
        '      if (on === false) return { kind: "left", sent };\n      if (on === false) {\n        // The card can close',
      ],
      [
        "cards.ts",
        "        body: [\n          asked.far ??",
        '        body: "", was: [\n          asked.far ??',
      ],
      ...edits,
    ] as const) {
      const path = NodePath.join(folder, "lib", file);
      const source = NodeFS.readFileSync(path, "utf8");
      if (!source.includes(now)) throw new Error(`${file} no longer has ${now}`);
      NodeFS.writeFileSync(path, source.replace(now, then));
    }
    return folder;
  };
  const noRecords = [
    "proving.ts",
    "  const at = yield* nowIso;\n",
    "  if (ctx !== undefined) return;\n  const at = yield* nowIso;\n",
  ] as const;

  it.each([
    ["takes that back too", undefined, "The proof finished", "ended"],
    ["shows its dispatcher the proof, which runs on", WITHOUT, WITHOUT, "started"],
  ])("looks at a proof whose card an older version put up, and %s", async (_, says, end, state) => {
    const before = onlyAsked([noRecords]);
    try {
      const ended = await runTicket(
        scenario({
          task: long(says === undefined ? { endsAtLook: 3 } : {}),
          answer: async (name, world) => {
            if (!LATE.test(name) || says === undefined) return undefined;
            await once(() => looksAt(world) >= 1);
            return says;
          },
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: "proof/1/late/1" },
        }),
      );
      if (says === undefined) counted(ended);
      expect(ended.run.status).toBe("completed");
      expect(lateCards(ended)).toEqual([end]);
      expect(ended.proofs).toMatchObject([{ "proof/1": { state, on: { project: "p-1" } } }]);
      // It stayed up as it was asked.
      const { request } = ended.steps.find(({ name }) => LATE.test(name))!;
      expect(request).toMatchObject({ data: { body: "" } });
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it.each([
    ["right after the update, before the first look", "proof/1/late/1"],
    ["before the update", `merge/${H1}`],
  ])("shows its dispatcher a proof left %s", async (_, at) => {
    const before = onlyAsked([noRecords]);
    try {
      const ended = await runTicket(
        scenario({
          task: long(),
          // The first look comes 5 seconds after the update.
          prove: { watch: "1 minute" },
          answer: (name) => (LATE.test(name) ? WITHOUT : undefined),
          upgrade: { from: NodePath.join(before, "ticket.ts"), at },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(lateCards(ended)).toEqual([WITHOUT]);
      expect(looksAt(ended.world)).toBe(0);
      expect(ended.proofs).toMatchObject([
        { "proof/1": { state: "started", on: { project: "p-1" } } },
      ]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("leaves a proof as it ended where an older version's card was answered before", async () => {
    const before = onlyAsked();
    try {
      const ended = await runTicket(
        scenario({
          task: long({ endOnWatch: 4 }),
          answer: (name) => (LATE.test(name) ? ON : undefined),
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: `merge/${H1}` },
        }),
      );
      counted(ended);
      expect(new Set(lateCards(ended))).toEqual(new Set([ON]));
      expect(ended.steps.find(({ name }) => name === "proof/1/late/1/look")).toMatchObject({
        result: "answered",
      });
      expect(ended.proofs).toMatchObject([{ "proof/1": { state: "ended" } }]);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });
});

describe("the card about another run in the proof's project", () => {
  const project = (looks: number, status?: string) => ({
    id: PROJECT,
    name: "Ring proofs",
    files: { "src/ring.c": RING },
    otherRun: { looks, ...(status === undefined ? {} : { status }) },
  });
  const named = (looks: number, over: Partial<Parameters<typeof scenario>[0]> = {}) =>
    scenario({
      task: { ...long(), hold: false },
      aristotle: { projects: [project(looks)] },
      prove: { folders: [{ folder: "src", id: PROJECT, name: "Ring proofs" }] },
      ...over,
    });

  it.each([
    ["ends", undefined],
    ["its owner stopped ends", "PAUSED"],
  ])("goes away once the run that %s, and the proof goes there", async (_, status) => {
    const ended = await runTicket(named(6, { aristotle: { projects: [project(6, status)] } }));
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual(["The other run is over"]);
    expect(merge(ended).title).toContain("Aristotle: 3 proved.");
    onlyLooked(ended.world);
  });

  it("says that it goes away, and stays while the run goes on", async () => {
    const ended = await runTicket(
      named(100_000, {
        answer: async (name, world) => {
          if (!LATE.test(name)) return undefined;
          const shows = () =>
            world.aristotle()!.calls.filter(([command]) => command === "show").length;
          const seen = shows();
          await once(() => shows() >= seen + 3);
          return WITHOUT;
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(lateCards(ended)).toEqual([WITHOUT]);
    const late = ended.world.answered.find(({ name }) => LATE.test(name))!.request as {
      readonly data: { readonly body: string };
    };
    expect(late.data.body).toContain("This card goes away once that run is over.");
    expect(merge(ended).title).toContain("another run was still going");
  });
});
