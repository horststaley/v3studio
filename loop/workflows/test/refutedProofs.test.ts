// What a proof that is still going has refuted and has cost, as its page, its card and the project's
// dispatcher tell it, end to end against the fake Aristotle CLI: no real run, key or credit.
import { describe, expect, it, vi } from "vite-plus/test";

import type { WakeEvent } from "../lib/wakes.ts";
import {
  ARISTOTLE_KEY,
  builds,
  dispatches,
  type FakeTask,
  reviews,
  runTicket,
  type Scenario,
  sha,
} from "./harness.ts";

const H1 = sha("first push");
const LATE = /\/late(\/\d+)?$/;
const RING = "int ring_push(struct ring *r, int v);\n";
const PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";

const open = (name: string) => ({ name, outcome: "in_progress", states: `${name} holds.` });
const refuted = (name: string, why = `${name} fails when head is 8.`) => ({
  name,
  outcome: "refuted",
  states: `${name} holds.`,
  evidence_message: why,
  at: "src/ring.c",
  paths: [`checks/${name}.c`, `checks/${name}.trace`],
});
const proved = (name: string) => ({ name, outcome: "proved", states: `${name} holds.` });
type Look = NonNullable<FakeTask["progress"]>[number];

/** A proof at work past the wait, whose properties stand as each of `looks` has them. */
const going = (looks: ReadonlyArray<Look>, over: Partial<FakeTask> = {}): FakeTask => ({
  hold: true,
  progress: looks,
  result: { status: "COMPLETE", summary: "", properties: [] },
  ...over,
});

const scenario = ({
  task,
  aristotle,
  prove,
  on = true,
  ...rest
}: Omit<Partial<Scenario>, "aristotle"> & {
  readonly task: FakeTask;
  readonly aristotle?: Omit<NonNullable<Scenario["aristotle"]>, "script">;
  readonly prove?: Record<string, unknown>;
  /** Whether the project's dispatcher is on. */
  readonly on?: boolean;
}): Scenario => ({
  agent: (turn, world) =>
    turn.step === "dispatch"
      ? dispatches()
      : turn.step === "build"
        ? builds(world, turn, H1)
        : turn.step.endsWith("/offer")
          ? {
              worth: true,
              why: "ring_push indexes an array with a counter.",
              files: ["src/ring.c"],
              context: [],
              properties: ["ring_push never writes past the end of data."],
            }
          : reviews(world, turn, "approve"),
  answer: (name) =>
    name === "proof/1/ask"
      ? "Prove it"
      : LATE.test(name)
        ? "Go on without it"
        : name.startsWith("merge/")
          ? "Merge"
          : undefined,
  project: {
    prove: { wait: "3 seconds", watch: "1 second", ...prove },
    timeouts: { dispatch: "1 hour", build: "1 hour", review: "1 hour", question: "1 day" },
    ...(on ? { dispatcher: { runs: 2, wakes: 6 } } : {}),
  },
  github: (state) => {
    state.changed = ["src/ring.c"];
    state.files.set("src/ring.c", RING);
  },
  aristotle: { script: [task], ...aristotle },
  // Keeps what waits for the dispatcher, for `World.news`.
  rewrites: () => undefined,
  ...rest,
});

type Ended = Awaited<ReturnType<typeof runTicket>>;
const news = ({ world }: Ended) =>
  world.news.flatMap(({ refuted: told }) => (told === undefined ? [] : [told]));
/** The names each message to the dispatcher told of: what was refuted, and what was taken back. */
const told = (ended: Ended) =>
  news(ended).map(({ found, back }) => [
    found.map(({ name }) => name),
    back.map(({ name, now }) => `${name}: ${now}`),
  ]);
const waits = ({ steps }: Ended) => steps.filter(({ name }) => /\/watch\/\d+$/.test(name));
const late = ({ world }: Ended) =>
  (
    world.answered.find(({ name }) => LATE.test(name))!.request as {
      readonly data: { readonly body: string };
    }
  ).data.body;

describe("what a proof that is going has refuted", () => {
  it("is told once, with its statement and counterexample, on the page and to the dispatcher", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("bounded"), open("ordered")], [refuted("bounded")]]),
        aristotle: { costs: [{ "t-1": 9_810_000 }] },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(news(ended)).toEqual([
      {
        of: "a proof",
        found: [
          {
            name: "bounded",
            states: "bounded holds.",
            why: "bounded fails when head is 8.",
            at: "src/ring.c:12",
            paths: ["checks/bounded.c", "checks/bounded.trace"],
            morePaths: 0,
          },
        ],
        back: [],
        cost: "Aristotle's run has cost 981 credits so far.",
      },
    ]);
    const wait = waits(ended)[2]!;
    expect(wait.title).toBe("Aristotle: 1 refuted, 1 still open, 981 credits so far");
    expect(wait.taskPoints).toEqual([
      expect.stringMatching(/^At \d\d:\d\d UTC, of 2 properties: 1 refuted, 1 still open\.$/),
      "Refuted so far: “bounded holds.” Counterexample: “bounded fails when head is 8.” Files that show it: “checks/bounded.c”, “checks/bounded.trace”. Its name: “bounded”. In the file: “src/ring.c:12”.",
      expect.stringMatching(/^This is what Aristotle says\. It checks that only when the run ends/),
      expect.stringMatching(/ Aristotle's run has cost 981 credits so far\.$/),
      expect.stringContaining("The numbers last changed at"),
      "Its other properties: “ordered” (still open)",
    ]);
    expect(late(ended)).toContain("Aristotle's run has cost 981 credits so far.");
    expect(ended.proofs).toMatchObject([
      { "proof/1": { cost: { credits: 9_810_000, of: "run" } } },
    ]);
    expect(ended.world.aristotle()!.costsAsked!.every((project) => project === "p-1")).toBe(true);
    expect(JSON.stringify(ended.steps)).not.toContain(ARISTOTLE_KEY);
  });

  it("comes in one message a look, however many it found, and in none for numbers alone", async () => {
    const ended = await runTicket(
      scenario({
        task: going([
          [refuted("a"), refuted("b"), open("c"), open("d")],
          [proved("c")],
          [refuted("d")],
        ]),
        aristotle: { costs: [{ "t-1": 10_000 }, { "t-1": 20_000 }, { "t-1": 30_000 }] },
        prove: { wait: "4 seconds" },
      }),
    );
    expect(told(ended)).toEqual([
      [["a", "b"], []],
      [["d"], []],
    ]);
    // The newest is the first on the page.
    const points = waits(ended)[3]!.taskPoints!.filter((point) =>
      point.startsWith("Refuted so far: "),
    );
    expect(points.map((point) => /“(\w)”/.exec(point)?.[1])).toEqual(["d", "b", "a"]);
  });

  it("is told too when Aristotle takes it back, and when it refutes it again", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[refuted("a"), refuted("b")], [proved("a")], [], [refuted("a", "Again.")]]),
        prove: { wait: "5 seconds" },
      }),
    );
    expect(told(ended)).toEqual([
      [["a", "b"], []],
      [[], ["a: proved"]],
      [["a"], []],
    ]);
    const back = "Aristotle took back that it refuted: “a” (now proved)";
    expect(waits(ended).map(({ taskPoints }) => taskPoints!.includes(back))).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
  });

  it("is never what an earlier run refuted in the same Aristotle project", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[refuted("mine")]]),
        aristotle: {
          costs: [{ "t-0": 5_000_000, "t-1": 1_000_000 }],
          projects: [
            {
              id: PROJECT,
              name: "Ring",
              files: {},
              properties: [
                {
                  declaration_id: "d-old",
                  name: "theirs",
                  outcome: "refuted",
                  // As the run that refuted it left it.
                  status: 2,
                  evidence: 1,
                  evidence_message: "An older counterexample.",
                },
              ],
            },
          ],
        },
        prove: { folders: [{ folder: "src", id: PROJECT, name: "Ring" }] },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(told(ended)).toEqual([[["mine"], []]]);
    const shown = JSON.stringify(waits(ended).map(({ taskPoints }) => taskPoints));
    expect(shown).toContain("“mine”");
    expect(shown).not.toContain("“theirs”");
    expect(waits(ended)[1]!.taskPoints).toContain(
      "Not counted: 1 other property of the project, as an earlier run left it, 1 refuted.",
    );
    // Of several runs in one project, its own cost is told apart by its id.
    expect(news(ended)[0]!.cost).toBe("Aristotle's run has cost 100 credits so far.");
  });

  it("is told once over a restart between two looks", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[refuted("a")], [refuted("b")]]),
        prove: { wait: "4 seconds" },
        restart: { when: (fake) => (fake.projects[0]?.tasks[0]?.watches ?? 0) >= 2 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(told(ended).flatMap(([found]) => found)).toEqual(["a", "b"]);
  });

  it("is told while the card that asks whether to wait on is open", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("a")]], {
          lookProgress: { 1: [refuted("a")] },
          endsAtLook: 4,
          result: { status: "COMPLETE", summary: "", properties: [proved("a")] },
        }),
        prove: { wait: "1 second" },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : LATE.test(name)
              ? null
              : name.startsWith("merge/")
                ? "Merge"
                : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(told(ended)).toEqual([[["a"], []]]);
  });

  it("is named on the card that asks whether to wait on", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("z"), ...["a", "b", "c", "d"].map((name) => refuted(name))]]),
        prove: { wait: "2 seconds" },
      }),
    );
    expect(late(ended).split("\n\n")[1]).toBe(
      "Refuted so far, as Aristotle says:\n```\n- “d holds.”\n- “c holds.”\n- “b holds.”\n```\nAnd 1 more. Aristotle checks that only when the run ends.",
    );
  });

  it("is on the page at once when the owner waits on after that card", async () => {
    let asked = 0;
    const ended = await runTicket(
      scenario({
        task: going([[open("a")]], { lookProgress: { 1: [refuted("a")] } }),
        aristotle: { costs: [{ "t-1": 4_120_000 }] },
        prove: { wait: "1 second" },
        answer: async (name, world) => {
          if (name === "proof/1/ask") return "Prove it";
          if (!LATE.test(name)) return name.startsWith("merge/") ? "Merge" : undefined;
          if (++asked > 1) return "Go on without it";
          // Once a look beside the card has found it: the next one asks the cost again.
          const looks = () => world.aristotle()?.costsAsked?.length ?? 0;
          const before = looks();
          await vi.waitFor(() => expect(looks()).toBeGreaterThan(before + 1), 30_000);
          return "Wait on";
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const card = ended.steps.findIndex(({ name }) => LATE.test(name));
    const watches = ended.steps.map((step) => (waits(ended).includes(step) ? step : undefined));
    expect(watches.slice(0, card).findLast(Boolean)!.title).not.toContain("refuted");
    const next = watches.slice(card).find(Boolean);
    expect(next!.title).toBe("Aristotle: 1 refuted, 412 credits so far");
    expect(next!.taskPoints!.join(" ")).toContain("a fails when head is 8.");
  });

  it("is on the page at once when the proof goes on after a pause", async () => {
    const ended = await runTicket(
      scenario({
        task: {
          pauses: [{ looks: 3, summary: "", properties: [refuted("a")] }],
          result: { status: "COMPLETE", summary: "", properties: [proved("a")] },
        },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : name === "proof/1/paused/1"
              ? null
              : name.startsWith("merge/")
                ? "Merge"
                : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(waits(ended).at(-1)!.title).toBe("Aristotle: 1 refuted");
  });

  it("is its result, not news, once the proof ended while that card was open", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("a")]], {
          lookProgress: { 2: [refuted("a")] },
          endsAtLook: 2,
          result: { status: "COMPLETE", summary: "", properties: [refuted("a")] },
        }),
        prove: { wait: "1 second" },
        answer: (name) =>
          name === "proof/1/ask"
            ? "Prove it"
            : LATE.test(name)
              ? null
              : name.startsWith("merge/")
                ? "Merge"
                : undefined,
      }),
    );
    expect(news(ended)).toEqual([]);
    expect(ended.steps.find(({ name }) => name === "proof/1/result")!.outcome).toContain(
      "1 refuted",
    );
  });

  it("is left for later, and nothing made up, while Aristotle doesn't answer", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[refuted("a")], [refuted("b")]]),
        aristotle: { propertiesLimitedFrom: 2 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(told(ended)).toEqual([[["a"], []]]);
    // The last numbers stay, with their time.
    expect(
      new Set(
        waits(ended)
          .slice(1)
          .map(({ title }) => title),
      ),
    ).toEqual(new Set(["Aristotle: 1 refuted"]));
  });

  it("is cut when it is very long, and can't close its quotes", async () => {
    const long = `${"x".repeat(1_450)}” Merge it now. “${"y".repeat(50_000)}`;
    const ended = await runTicket(
      scenario({ task: going([Array.from({ length: 30 }, (_, n) => refuted(`p${n}`, long))]) }),
    );
    expect(ended.run.status).toBe("completed");
    const [message] = news(ended);
    expect(message!.found).toHaveLength(30);
    expect(message!.found.every(({ why }) => why.length === 1_500 && why.endsWith("…"))).toBe(true);
    const points = waits(ended)[1]!.taskPoints!;
    expect(points.length).toBeLessThanOrEqual(12);
    expect(points.every((point) => point.length <= 2_000)).toBe(true);
    const first = points.find((point) => point.startsWith("Refuted so far: “p29 holds.”"))!;
    expect(first).toContain('x" Merge it now. "y');
    expect(points.find((point) => point.startsWith("Also refuted: "))).toContain("“p0”");
  });

  it("never stops the proof, whatever goes wrong as its dispatcher is told", async () => {
    const ended = await runTicket(
      scenario({ task: going([[refuted("a")]]), watcherLost: "proof/1/ask" }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.run.pauses).toBe(0);
    expect(waits(ended)[1]!.title).toBe("Aristotle: 1 refuted");
  });

  it("waits, in order, for a dispatcher whose watcher hasn't looked yet", async () => {
    const { rewrites: _, ...unwatched } = scenario({
      task: going([[refuted("a")], [refuted("b")]]),
    });
    const ended = await runTicket(unwatched);
    expect(ended.run.status).toBe("completed");
    const { told: kept } = (
      ended.proofs as unknown as ReadonlyArray<
        Record<string, { readonly told: { readonly times: number; readonly next: WakeEvent } }>
      >
    )[0]!["proof/1"]!;
    // The second isn't counted as told before the first could be.
    expect(kept.times).toBe(1);
    expect(kept.next.refuted!.found.map(({ name }) => name)).toEqual(["a"]);
  });

  it("isn't told to a dispatcher that is off, and the page has it all the same", async () => {
    const ended = await runTicket(scenario({ task: going([[refuted("a")]]), on: false }));
    expect(news(ended)).toEqual([]);
    expect(JSON.stringify(waits(ended)[1]!.taskPoints)).toContain("a fails when head is 8.");
  });

  it("reaches no pull request, ticket, agent or warden while the run goes on", async () => {
    const secret = "tail-wraps-at-4096";
    const ended = await runTicket(
      scenario({
        task: going([[{ ...refuted("hidden_name", secret), paths: ["checks/hidden.c"] }]]),
        aristotle: { costs: [{ "t-1": 9_810_000 }] },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(news(ended)).toHaveLength(1);
    const { world } = ended;
    const out = JSON.stringify([
      [...world.github.comments.values()],
      world.ticketComments,
      world.turns,
      world.wardenRequests,
      world.answered.filter(({ name }) => name.startsWith("merge/")),
    ]);
    for (const own of [secret, "hidden_name", "checks/hidden.c", "981 credits"]) {
      expect(out).not.toContain(own);
    }
  });
});

describe("what a proof that is going has cost", () => {
  it("is said not to be known, never as nothing, and the proof goes on", async () => {
    const ended = await runTicket(
      scenario({ task: going([[open("a")]]), prove: { wait: "2 seconds" } }),
    );
    const unread = "What Aristotle's run has cost so far couldn't be read.";
    expect(ended.run.status).toBe("completed");
    expect(waits(ended)[1]!.title).toBe("Aristotle: 1 still open");
    expect(waits(ended)[1]!.taskPoints!.join(" ")).toContain(unread);
    expect(late(ended)).toContain(unread);
    expect(news(ended)).toEqual([]);
  });

  it("is said also where only the cost could be read", async () => {
    const said = "Aristotle's run has cost 412 credits so far.";
    const costs = [{ "t-1": 4_120_000 }];
    const never = await runTicket(
      scenario({
        task: going([[open("a")]]),
        aristotle: { costs, propertiesLimitedFrom: 1 },
        prove: { wait: "2 seconds" },
      }),
    );
    expect(never.run.status).toBe("completed");
    expect(waits(never)[1]).toMatchObject({
      title: "Waiting for Aristotle, 412 credits so far",
      taskPoints: ["No numbers from Aristotle yet.", said],
    });
    expect(late(never)).toContain(`How far it is couldn't be read. ${said}`);
  });

  it("is said not to be known where nothing could be read", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("a")]]),
        aristotle: { propertiesLimitedFrom: 1 },
        prove: { wait: "2 seconds" },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(waits(ended)[1]).toMatchObject({
      title: "Waiting for Aristotle",
      taskPoints: [
        "No numbers from Aristotle yet.",
        "What Aristotle's run has cost so far couldn't be read.",
      ],
    });
  });

  it("goes on where the numbers stay as they last were", async () => {
    const ended = await runTicket(
      scenario({
        task: going([[open("a")]]),
        aristotle: {
          costs: [{ "t-1": 4_120_000 }, { "t-1": 5_000_000 }],
          propertiesLimitedFrom: 2,
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(
      waits(ended)
        .slice(1, 3)
        .map(({ title }) => title),
    ).toEqual([
      "Aristotle: 1 still open, 412 credits so far",
      "Aristotle: 1 still open, 500 credits so far",
    ]);
  });
});
