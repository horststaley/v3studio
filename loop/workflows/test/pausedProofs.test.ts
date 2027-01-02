// Proofs Aristotle pauses, and the balance the owner hears of before one is sent, end to end
// against the fake Aristotle CLI: no real run, key or credit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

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
const PAGE = "https://aristotle.test/p-1";
const WAIT = "Go on waiting";
const WITHOUT = "Go on without the rest";

const NO_CREDITS =
  "Aristotle paused because your organization ran out of credits. It keeps what it did. Nothing runs until the organization has credits and you resume the project, or you cancel it.";
const CHECK_IN =
  "Aristotle paused at a credit check-in after using 500 credits. Nothing runs until you resume the project or cancel it.";

const HALF = [
  { name: "ring_push_in_bounds", outcome: "proved" },
  { name: "ring_pop_in_bounds", outcome: "in_progress" },
  { name: "ring_keeps_order", outcome: "in_progress" },
];
const WHOLE = HALF.map(({ name }) => ({ name, outcome: "proved" }));
/** More looks than any test makes: its owner never continues it. */
const FOR_GOOD = 100_000;

const noCredits = (looks: number, properties = HALF) =>
  ({ looks, summary: NO_CREDITS, scope: "organization", properties }) as const;
const pausing = (...pauses: NonNullable<FakeTask["pauses"]>): FakeTask => ({
  pauses,
  result: { status: "COMPLETE", summary: "Proved all three.", properties: WHOLE },
});

const scenario = ({
  script,
  answer,
  aristotle,
  prove,
  asks,
  files = ["src/ring.c"],
  ...rest
}: Omit<Partial<Scenario>, "aristotle"> & {
  readonly script: ReadonlyArray<FakeTask>;
  readonly aristotle?: Omit<NonNullable<Scenario["aristotle"]>, "script">;
  readonly prove?: Record<string, string>;
  /** The ticket asks for a check before the build, in place of the builder's offer or beside it. */
  readonly asks?: boolean | "too";
  /** What the ticket and the builder name to prove. */
  readonly files?: ReadonlyArray<string>;
}): Scenario => {
  let gates = 0;
  return {
    agent: (turn, world) =>
      turn.step === "dispatch"
        ? {
            ...dispatches(),
            ...(asks === true || asks === "too"
              ? {
                  spec: { files, context: [], properties: ["It stays in bounds."] },
                }
              : {}),
          }
        : turn.step === "build"
          ? builds(world, turn, H1)
          : /^proof\/\d+\/offer$/.test(turn.step)
            ? {
                worth: asks !== true,
                why: "ring_push indexes an array with a counter.",
                files,
                context: [],
                properties: ["ring_push never writes past the end of data."],
              }
            : turn.step.startsWith("proof/1/answer/")
              ? { decision: "answer", answer: "Refuse it.", why: "The ticket says so." }
              : reviews(world, turn, "approve"),
    answer: (name, world, ticket) => {
      const own = answer?.(name, world, ticket);
      if (own !== undefined) return own;
      if (name === "proof/1/ask") return "Prove it";
      if (name === "spec/ask") return "Check it";
      return name.startsWith("merge/") ? "Merge" : undefined;
    },
    project: { prove: { wait: "1 hour", watch: "1 second", ...prove } },
    // The merge is the owner's to answer, so its question is there to read.
    warden: {
      gate: () =>
        ++gates === 1
          ? { allow: false, reasons: ["the owner answered no merge question for this head"] }
          : { allow: true, reasons: ["the owner answered merge"] },
    },
    github: (state) => {
      state.changed = ["src/ring.c"];
      state.files.set("src/ring.c", "int ring_push(struct ring *r, int v);\n");
    },
    aristotle: { script, ...aristotle },
    ...rest,
  };
};

type Ended = Awaited<ReturnType<typeof runTicket>>;
const task = (world: World) => world.aristotle()!.projects[0]?.tasks[0];
/** The questions about a pause that came up, answered or not. */
const pauseCards = (ended: Ended) => ended.steps.filter((step) => /\/paused\/\d+$/.test(step.name));
const card = (world: World, name: string | RegExp) =>
  world.answered.find((each) =>
    typeof name === "string" ? each.name === name : name.test(each.name),
  )!.request as {
    title: string;
    choices: ReadonlyArray<string>;
    choiceDetails: ReadonlyArray<{ value: string; description: string }>;
    data: { body: string };
    links?: ReadonlyArray<{ label: string; url: string }>;
  };
const PAUSED = /\/paused\/\d+$/;
/** The run is the one that was sent, once, and nothing but looks went to Aristotle after it. */
const onlyLooked = (world: World) => {
  const calls = world.aristotle()!.calls.filter((call) => !call.includes("--dry-run"));
  const sent = calls.findIndex(([command]) => command === "submit");
  const after = calls.slice(sent + 1).filter((call) => !call.includes("--answer"));
  expect(after).toHaveLength(calls.length - sent - 1);
  expect(
    after.filter(([command]) => !["show", "properties", "questions", "balance"].includes(command!)),
  ).toEqual([]);
};
/** What the run kept of its proof for the project's dispatcher. */
const recorded = (ended: Ended) =>
  (ended.proofs[0] as Readonly<Record<string, unknown>> | undefined)?.["proof/1"];
const comments = (world: World) =>
  (world.github.comments.get(7) ?? [])
    .map(({ body }) => body)
    .filter((body) => body.startsWith("Aristotle checked"));

describe("a proof Aristotle pauses", () => {
  it("asks the owner, says how far it got, and once they continue it takes its whole result", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(4))],
        aristotle: { credits: [1000, 0] },
        answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    // Asked once, though it stayed paused after the answer.
    expect(pauseCards(ended).map((step) => step.name)).toEqual(["proof/1/paused/1"]);
    const asked = card(ended.world, PAUSED);
    expect(asked.title).toMatch(
      /^Aristotle paused [A-Z]+-\d+'s proof: the credits were used up\. Go on waiting for it\?$/,
    );
    expect(asked.choices).toEqual([WAIT, WITHOUT]);
    expect(asked.data.body).toBe(
      [
        "Your organization's Aristotle credits were used up. Aristotle keeps what it did.",
        "",
        "So far: 1 proved, 0 refuted and 2 still open.",
        "",
        "To let it finish, add credits if needed, then continue it on Aristotle's page. This card goes away once it works again.",
      ].join("\n"),
    );
    expect(asked.links).toEqual([{ label: "The run on Aristotle", url: PAGE }]);
    // The apps show two lines of each, and the end of the second says what it costs.
    expect(asked.choiceDetails[1]!.description).toBe(
      "Go on to the merge with what it found. Continuing the run later uses credits, but its result isn't read.",
    );
    for (const { description } of asked.choiceDetails) {
      expect(description.length).toBeLessThanOrEqual(110);
    }
    expect(comments(ended.world)).toEqual([
      expect.stringContaining("Aristotle proved 3, refuted 0 and left 0 unresolved"),
    ]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    // Its dispatcher's look goes by this.
    expect(recorded(ended)).toMatchObject({ state: "ended", result: { status: "COMPLETE" } });
    onlyLooked(ended.world);
  });

  it("goes on with what it found when the owner says so, and the merge question says it stopped early", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(FOR_GOOD))],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(1);
    expect(card(ended.world, `merge/${H1}`).title).toContain(
      "Aristotle: run stopped before its end, paused; 2 unresolved, 1 proved.",
    );
    expect(comments(ended.world)).toEqual([
      expect.stringContaining("The run stopped before its end, paused."),
    ]);
    expect(ended.steps.find((step) => step.name === "proof/1/result")?.outcome).toBe(
      "Stopped early: 2 unresolved, 1 proved (paused)",
    );
    // As paused, so the dispatcher's look asks Aristotle whether it went on since.
    expect(recorded(ended)).toMatchObject({
      state: "ended",
      on: { project: "p-1" },
      result: { status: "PAUSED", left: [] },
    });
    onlyLooked(ended.world);
  });

  it.each([
    [
      "a check-in",
      { summary: CHECK_IN },
      / at a credit check-in\. Go on/,
      "It stopped at a credit check-in, where Aristotle asks you before it uses more credits.",
    ],
    [
      "the owner's monthly budget",
      { summary: "Aristotle paused.", scope: "member" },
      /: your monthly credits are used up\. Go on/,
      "You reached your monthly budget of Aristotle credits. An admin of your organization can raise it, or you get a new budget next month. Aristotle keeps what it did.\n\nSo far: 1 proved, 0 refuted and 2 still open.\n\nTo let it finish, continue it on Aristotle's page once you have budget again. This card",
    ],
    [
      "no reason it gives",
      { summary: "" },
      /'s proof\. Go on/,
      "Aristotle doesn't say why it paused.",
    ],
  ] as const)("says it paused for %s", async (_, pause, title, why) => {
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...pause, looks: FOR_GOOD, properties: HALF })],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world, PAUSED).title).toMatch(title);
    expect(card(ended.world, PAUSED).data.body).toContain(why);
  });

  it.each([
    ["reads a pause without its properties again before it asks", {}],
    ["does so after a look that is rate limited too", { 2: 6 }],
  ])("%s", async (_, exits) => {
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(FOR_GOOD), unreadFor: 2, exits })],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    // None of it is time of the wait, nor takes another watch.
    expect(ended.steps.filter((step) => /\/watch\/\d+$/.test(step.name))).toHaveLength(1);
    expect(card(ended.world, PAUSED).data.body).toContain("So far: 1 proved");
    expect(card(ended.world, `merge/${H1}`).title).toContain("2 unresolved, 1 proved.");
  });

  it.each([
    ["a proof", false],
    ["a check before the build", true],
  ])("asks about %s whose properties can't be read too, and says so", async (_, asks) => {
    const ended = await runTicket(
      scenario({
        asks,
        script: [pausing({ ...noCredits(FOR_GOOD), unreadFor: FOR_GOOD })],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(1);
    const asked = card(ended.world, PAUSED);
    expect(asked.data.body).toContain("How far it got couldn't be read.");
    expect(asked.choiceDetails[1]!.description).toContain("without what it found.");
    const told = asks
      ? ended.world.turns.find((turn) => turn.step === "build")!.prompt
      : card(ended.world, `merge/${H1}`).title;
    expect(told).toContain("paused");
    expect(told).toContain("what it found couldn't be read");
    expect(comments(ended.world)).toEqual([]);
  });

  it("starts a new project after a check left paused and unread, and says why", async () => {
    const ended = await runTicket(
      scenario({
        asks: "too",
        script: [pausing({ ...noCredits(FOR_GOOD), unreadFor: FOR_GOOD }), pausing()],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(card(ended.world, "proof/1/ask").data.body).toContain(
      "It starts a new Aristotle project: the last run there is paused.",
    );
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
  });

  it("takes the card back once the run works again, and watches on", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(3))],
        // Left open.
        answer: (name) => (PAUSED.test(name) ? null : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended).map((step) => step.detail)).toEqual([
      expect.stringContaining("Aristotle went on with the run"),
    ]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    onlyLooked(ended.world);
  });

  it("takes the card back once its owner cancels the run, and says that it was canceled", async () => {
    const ended = await runTicket(
      scenario({
        script: [
          {
            pauses: [noCredits(3)],
            result: { status: "CANCELED", summary: "Canceled.", properties: HALF },
          },
        ],
        answer: (name) => (PAUSED.test(name) ? null : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(1);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: run ended canceled;");
  });

  it("asks again only for another pause", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(5), { looks: 5, summary: CHECK_IN, properties: WHOLE })],
        answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(
      ended.world.answered
        .filter(({ name }) => PAUSED.test(name))
        .map(({ request }) => (request as { title: string }).title),
    ).toEqual([
      expect.stringContaining("the credits were used up"),
      expect.stringContaining("at a credit check-in"),
    ]);
  });

  it.each([
    // The balance at the yes, at the pause, and then while it waits.
    ["for credits", NO_CREDITS, [1000, 0, 0, "unread", 50]],
    ["without saying why", "", [1000, 0, 0, 50]],
    ["whose credits came right after the card", NO_CREDITS, [1000, 0, 50]],
    ["whose balance wasn't read right after it", NO_CREDITS, [1000, 0, "unread", 50]],
    ["whose balance wasn't read for the card", NO_CREDITS, [1000, "unread", 50]],
  ] as const)(
    "asks again about a pause %s, once there are credits to continue it with",
    async (_, summary, credits) => {
      const ended = await runTicket(
        scenario({
          script: [pausing({ looks: FOR_GOOD, summary, properties: HALF })],
          aristotle: { credits },
          answer: (name, world) =>
            !PAUSED.test(name)
              ? undefined
              : world.answered.some((each) => PAUSED.test(each.name))
                ? WITHOUT
                : WAIT,
        }),
      );
      expect(ended.run.status).toBe("completed");
      const bodies = ended.world.answered
        .filter(({ name }) => PAUSED.test(name))
        .map(({ request }) => (request as { data: { body: string } }).data.body);
      expect(bodies).toEqual([
        expect.stringContaining("add credits if needed, then continue it"),
        expect.stringContaining("continue it on Aristotle's page: there are credits now"),
      ]);
    },
  );

  it("waits on through looks Aristotle doesn't answer, without asking again", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(9), exits: { 2: 6, 3: 3, 4: 3, 5: 6, 6: 6, 8: 6 } })],
        // None of them counts against it, or the run would ask whether to wait on.
        prove: { wait: "2 seconds" },
        answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(1);
    expect(ended.steps.filter((step) => step.name.includes("/late/"))).toEqual([]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    onlyLooked(ended.world);
  });

  it.each([
    ["the login is gone while it waits", 5, WAIT],
    // Its time would run out, and then the run would go on with half a proof.
    ["the login is gone while the card is open", 5, null],
    ["the project is gone while it waits", 4, WAIT],
    ["the project is gone while the card is open", 4, null],
  ])("says so when %s, instead of waiting on", async (_, code, choice) => {
    const exits = Object.fromEntries(Array.from({ length: 50 }, (_, at) => [at + 4, code]));
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(FOR_GOOD), exits })],
        answer: (name) => (PAUSED.test(name) ? choice : undefined),
      }),
    );
    expect(ended.run.status).toBe("paused");
    expect(ended.run.detail).toContain(`Aristotle's CLI show exited ${code}`);
    expect(pauseCards(ended)).toHaveLength(1);
  });

  it.each([
    ["while it waits", WAIT, [4, 6]],
    ["while the card is open", null, [4, 4, 4, 6]],
    ["while its properties are read again", null, [4]],
    ["after its properties couldn't be read again", null, [6, 6, 4, 4, 4, 6]],
  ])("says that the project is gone %s, also after a rate limit", async (when, choice, first) => {
    const exits = Object.fromEntries(
      Array.from({ length: 50 }, (_, at) => [at + 2, first[at] ?? 4]),
    );
    const unreadFor = when.includes("properties") ? FOR_GOOD : 0;
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(FOR_GOOD), unreadFor, exits })],
        answer: (name) =>
          PAUSED.test(name) ? choice : name.includes("/late/") ? "Go on without it" : undefined,
      }),
    );
    expect(ended.run.status).toBe("paused");
    expect(ended.run.detail).toContain("Aristotle's CLI show exited 4");
    expect(ended.steps.filter((step) => step.name.includes("/late/"))).toEqual([]);
  });

  it("says that the project is gone once the run worked again before the card", async () => {
    const gone = Object.fromEntries(Array.from({ length: 50 }, (_, at) => [at + 1, 4]));
    const ended = await runTicket(
      scenario({
        script: [
          {
            ...pausing({ ...noCredits(1), unreadFor: 1 }, { ...noCredits(FOR_GOOD), exits: gone }),
            hold: true,
          },
        ],
        answer: (name) => (name.includes("/late/") ? "Go on without it" : undefined),
      }),
    );
    expect(ended.run.status).toBe("paused");
    expect(ended.run.detail).toContain("Aristotle's CLI show exited 4");
    expect(pauseCards(ended)).toEqual([]);
  });

  it("says that the project is gone once an answer found the run paused", async () => {
    const gone = Object.fromEntries(Array.from({ length: 50 }, (_, at) => [at + 2, 4]));
    const ended = await runTicket(
      scenario({
        script: [
          {
            ...pausing({ ...noCredits(FOR_GOOD), exits: gone }),
            questions: [{ id: "q-1", content: "Overwrite or refuse?" }],
            asksLate: true,
            pausesAfter: 1,
            hold: true,
          },
        ],
        prove: { wait: "6 seconds", watch: "2 seconds" },
        answer: (name) => (name.includes("/late/") ? "Go on without it" : undefined),
      }),
    );
    expect(ended.run.status).toBe("paused");
    expect(ended.run.detail).toContain("Aristotle's CLI show exited 4");
    expect(ended.steps.find((step) => /\/reply\/1$/.test(step.name))?.result).toBe("paused");
  });

  it("asks about the pause an answer found, also after rate limits at the end of the wait", async () => {
    const ended = await runTicket(
      scenario({
        script: [
          {
            ...pausing({ ...noCredits(FOR_GOOD), exits: { 2: 6, 3: 6, 4: 6 } }),
            questions: [{ id: "q-1", content: "Overwrite or refuse?" }],
            asksLate: true,
            pausesAfter: 1,
            hold: true,
          },
        ],
        prove: { wait: "2 seconds", watch: "2 seconds" },
        answer: (name) =>
          PAUSED.test(name) ? WITHOUT : name.includes("/late/") ? "Go on without it" : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.steps.find((step) => /\/reply\/1$/.test(step.name))?.result).toBe("paused");
    expect(ended.steps.filter((step) => step.name.includes("/late/"))).toEqual([]);
    expect(card(ended.world, `merge/${H1}`).title).toContain("run stopped before its end, paused");
  });

  it("counts no rate limit against the wait once credits came", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(FOR_GOOD), exits: { 3: 6, 4: 6, 5: 6 } })],
        aristotle: { credits: [1000, 0, 50] },
        prove: { wait: "2 seconds", watch: "1 second" },
        answer: (name) =>
          !PAUSED.test(name)
            ? name.includes("/late/")
              ? "Go on without it"
              : undefined
            : name.endsWith("/1")
              ? WAIT
              : WITHOUT,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(2);
    expect(ended.steps.filter((step) => step.name.includes("/late/"))).toEqual([]);
  });

  it.each([
    ["asks nothing new of a pause its owner waits on", [1000, 0], 1],
    ["asks again only once there are credits", [1000, 0, 0, 50], 2],
  ])("%s after a look that failed for good, also over a restart", async (_, credits, cards) => {
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(7), exits: { 2: 5 } })],
        aristotle: { credits },
        answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
        restart: { when: (_, world) => (task(world)?.pausedLooks ?? 0) >= 4 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(cards);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    onlyLooked(ended.world);
  });

  it("keeps the card through a single look that fails", async () => {
    let looks = 0;
    const ended = await runTicket(
      scenario({
        script: [pausing({ ...noCredits(FOR_GOOD), exits: { 3: 5, 5: 5 } })],
        answer: (name, world) => {
          if (!PAUSED.test(name)) return undefined;
          looks = task(world)?.pausedLooks ?? 0;
          return looks >= 6 ? WITHOUT : null;
        },
        // A card left open is put again after a restart.
        restart: { when: (_, world) => (task(world)?.pausedLooks ?? 0) >= 7 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(looks).toBeGreaterThanOrEqual(6);
    expect(pauseCards(ended)).toHaveLength(1);
  });

  it("sends no answer to a run that paused, keeps the time it took, and answers anew later", async () => {
    const ended = await runTicket(
      scenario({
        script: [
          {
            ...pausing(noCredits(4)),
            questions: [{ id: "q-1", content: "Overwrite or refuse?" }],
            asksLate: true,
            pausesAfter: 1,
            hold: true,
          },
        ],
        prove: { wait: "6 seconds", watch: "2 seconds" },
        answer: (name) =>
          PAUSED.test(name) ? WAIT : name.includes("/late/") ? "Go on without it" : undefined,
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(1);
    const results = (name: RegExp) =>
      ended.steps.filter((step) => name.test(step.name)).map(({ result }) => result);
    expect(results(/\/reply\/\d+$/)).toEqual(["paused", "answered"]);
    expect(task(ended.world)!.answers).toEqual({ "q-1": "Refuse it." });
    // All it worked before it asked whether to wait on, which the 2 seconds before the pause are in.
    const worked = results(/\/watch\/\d+$/)
      .map((result) => result as { state: string; waited: number })
      .filter(({ state }) => state !== "paused")
      .reduce((sum, { waited }) => sum + waited, 0);
    expect(worked).toBeLessThan(7500);
    expect(card(ended.world, `merge/${H1}`).title).toContain("still running");
  });

  it.each([
    // Each look at the pause is a second apart, so it lasts well past the wait.
    ["", noCredits(7), 4, { wait: "4 seconds" }],
    // Read twice more, 2 seconds apart, before the card: with the watch after it, past the wait.
    [
      ", nor the looks for its properties",
      { ...noCredits(3), unreadFor: 2 },
      5,
      { wait: "5 seconds", watch: "2 seconds" },
    ],
  ] as const)(
    "doesn't count the pause%s against the wait for a proof",
    async (_, pause, endOnWatch, prove) => {
      const ended = await runTicket(
        scenario({
          script: [{ ...pausing(pause), hold: true, endOnWatch }],
          prove,
          answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(ended.steps.filter((step) => step.name.includes("/late/"))).toEqual([]);
      expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    },
  );

  it("asks about a check before the build too, and builds with what it found", async () => {
    const ended = await runTicket(
      scenario({
        asks: true,
        script: [pausing(noCredits(FOR_GOOD))],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended).map((step) => step.name)).toEqual(["spec/paused/1"]);
    const asked = card(ended.world, PAUSED);
    expect(asked.title).toContain("'s check before the build: the credits were used up");
    expect(asked.choiceDetails[1]!.description).toMatch(/^Go on to the build with/);
    const build = ended.world.turns.find((turn) => turn.step === "build")!.prompt;
    expect(build).toContain("ring_push_in_bounds");
    expect(build).toContain("Its run ended as paused");
  });

  it.each([
    // It goes on in the check's project, where one of the three reads as it did before.
    ["goes on", WAIT, 4, "Aristotle: 2 proved, 1 not checked again."],
    ["is gone on without", WITHOUT, FOR_GOOD, "run stopped before its end, paused"],
  ] as const)("keeps a document left out when it %s", async (_, choice, looks, merge) => {
    const ended = await runTicket(
      scenario({
        asks: "too",
        files: ["src/ring.c", "docs/spec.md"],
        script: [pausing(noCredits(looks)), pausing(noCredits(looks))],
        aristotle: { credits: [1000, 0] },
        answer: (name) => (PAUSED.test(name) ? choice : undefined),
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended).map((step) => step.name)).toEqual([
      "spec/paused/1",
      "proof/1/paused/1",
    ]);
    for (const at of ["spec", "proof/1"]) {
      expect(ended.steps.find((step) => step.name === `${at}/check`)!.outcome).toBe(
        "Left out docs/spec.md, which isn't code Aristotle takes",
      );
      expect(card(ended.world, `${at}/ask`).data.body).toContain("Left out, as Aristotle takes");
    }
    const { projects } = ended.world.aristotle()!;
    const prompts = projects.flatMap(({ tasks }) => tasks.map(({ prompt }) => prompt));
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt).toContain("aren't code you take: docs/spec.md.");
    for (const { files } of projects) expect(Object.keys(files)).toEqual(["src/ring.c"]);
    const build = ended.world.turns.find((turn) => turn.step === "build")!.prompt;
    expect(build).toMatch(/check properties of ` ?src\/ring\.c ?` as they are/);
    expect(build).toContain("ring_push_in_bounds");
    expect(card(ended.world, `merge/${H1}`).title).toContain(merge);
  });
});

describe("a restart while a proof is paused", () => {
  /** What a restart must leave as it is: one run on Aristotle, one result. */
  const once = (ended: Ended) => {
    expect(ended.run.status).toBe("completed");
    expect(ended.world.aristotle()!.projects.map(({ tasks }) => tasks.length)).toEqual([1]);
    expect(comments(ended.world)).toHaveLength(1);
    expect(ended.world.github.merges).toEqual([{ number: 7, sha: H1, method: "squash" }]);
    onlyLooked(ended.world);
  };

  const checkIn = (looks: number) => ({ looks, summary: CHECK_IN, properties: HALF });
  const budget = (looks: number) =>
    ({ looks, summary: "Aristotle paused.", scope: "member", properties: HALF }) as const;

  it.each([
    ["for credits", noCredits, "the credits were used up"],
    ["at a check-in", checkIn, "at a credit check-in"],
  ])(
    "keeps the card of a pause %s up, which its owner can still answer",
    async (_, pause, title) => {
      let restarted = false;
      const ended = await runTicket(
        scenario({
          script: [pausing(pause(FOR_GOOD))],
          // Left open until the restart.
          answer: (name) => (PAUSED.test(name) ? (restarted ? WITHOUT : null) : undefined),
          restart: {
            when: (_, world) => {
              restarted ||= (task(world)?.pausedLooks ?? 0) >= 3;
              return restarted;
            },
          },
        }),
      );
      once(ended);
      expect(pauseCards(ended)).toHaveLength(1);
      expect(card(ended.world, PAUSED).title).toContain(title);
      expect(card(ended.world, `merge/${H1}`).title).toContain("stopped before its end");
    },
  );

  it("still takes the card back once the run works again", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(5))],
        answer: (name) => (PAUSED.test(name) ? null : undefined),
        restart: { when: (_, world) => (task(world)?.pausedLooks ?? 0) >= 2 },
      }),
    );
    once(ended);
    expect(pauseCards(ended)).toHaveLength(1);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
  });

  it("goes on right after the run worked again, whether or not the card was taken back yet", async () => {
    const ended = await runTicket(
      scenario({
        script: [{ ...pausing(noCredits(3)), hold: true, endOnWatch: 3 }],
        answer: (name) => (PAUSED.test(name) ? null : undefined),
        restart: { when: (_, world) => (task(world)?.pausesOver ?? 0) === 1 },
      }),
    );
    once(ended);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
  });

  it.each([
    ["for credits", noCredits, 0],
    // There are credits all along, which is no news of either.
    ["at a check-in", checkIn, 1000],
    ["at a monthly budget", budget, 1000],
  ])(
    "asks nothing again of a pause %s while it waits on the owner's word",
    async (_, pause, left) => {
      const ended = await runTicket(
        scenario({
          script: [pausing(pause(8))],
          aristotle: { credits: [1000, left] },
          answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
          restart: { when: (_, world) => (task(world)?.pausedLooks ?? 0) >= 6 },
        }),
      );
      once(ended);
      expect(pauseCards(ended)).toHaveLength(1);
      expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
    },
  );

  it("goes on without the rest once, where it came right after that answer", async () => {
    const answered = (world: World) => world.answered.some(({ name }) => PAUSED.test(name));
    const ended = await runTicket(
      scenario({
        asks: "too",
        // The second goes on in the first's project, where the run reads what it changed after the answer.
        script: [pausing(), pausing(noCredits(FOR_GOOD))],
        answer: (name) => (PAUSED.test(name) ? WITHOUT : undefined),
        restart: { when: (_, world) => answered(world) },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended).map(({ name }) => name)).toEqual(["proof/1/paused/1"]);
    expect(comments(ended.world)).toHaveLength(1);
    expect(card(ended.world, `merge/${H1}`).title).toContain("stopped before its end, paused");
  });

  it.each([
    ["its card is open", 3, null],
    ["it waits", 6, WAIT],
    ["it goes on without the rest", 0, WITHOUT],
  ] as const)("keeps a check before the build as it was while %s", async (_, looks, before) => {
    let restarted = false;
    const ended = await runTicket(
      scenario({
        asks: true,
        script: [pausing(noCredits(before === WAIT ? 8 : FOR_GOOD))],
        answer: (name) =>
          PAUSED.test(name) ? (restarted && before === null ? WITHOUT : before) : undefined,
        restart: {
          when: (_, world) => {
            restarted ||=
              before === WITHOUT
                ? world.answered.some(({ name }) => PAUSED.test(name))
                : (task(world)?.pausedLooks ?? 0) >= looks;
            return restarted;
          },
        },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(ended.world.aristotle()!.projects.map(({ tasks }) => tasks.length)).toEqual([1]);
    onlyLooked(ended.world);
    expect(pauseCards(ended).map(({ name }) => name)).toEqual(["spec/paused/1"]);
    const builds = ended.world.turns.filter((turn) => turn.step === "build");
    expect(builds).toHaveLength(1);
    expect(builds[0]!.prompt).toContain("ring_push_in_bounds");
    expect(builds[0]!.prompt.includes("Its run ended as paused")).toBe(before !== WAIT);
  });

  it("looks again soon after it, however long the time between looks is", async () => {
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(2))],
        // Without the restart, the look after the second would come in an hour.
        prove: { wait: "2 hours", watch: "1 hour" },
        answer: (name) => (PAUSED.test(name) ? WAIT : undefined),
        restart: { when: (_, world) => (task(world)?.pausedLooks ?? 0) >= 2 },
      }),
    );
    once(ended);
    expect(pauseCards(ended)).toHaveLength(1);
    expect(card(ended.world, `merge/${H1}`).title).toContain("Aristotle: 3 proved.");
  });
});

describe("a restart while a proof waits for credits", () => {
  it("still asks again once there are some, where the card couldn't tell that there were none", async () => {
    const balances = (world: World) =>
      world.aristotle()!.calls.filter(([command]) => command === "balance").length;
    const ended = await runTicket(
      scenario({
        script: [pausing(noCredits(FOR_GOOD))],
        // At the yes, at the pause, before the restart, and after it.
        aristotle: { credits: [1000, "unread", 0, 0, 50] },
        answer: (name, world) =>
          !PAUSED.test(name)
            ? undefined
            : world.answered.some((each) => PAUSED.test(each.name))
              ? WITHOUT
              : WAIT,
        restart: { when: (_, world) => balances(world) >= 3 },
      }),
    );
    expect(ended.run.status).toBe("completed");
    expect(pauseCards(ended)).toHaveLength(2);
    expect(balances(ended.world)).toBeGreaterThanOrEqual(5);
  });
});

describe("the card that asks to use Aristotle's credits", () => {
  const NONE = "Your organization has no Aristotle credits left";
  it.each([
    ["says so at a balance of 0", 0, true],
    ["says so when Aristotle only says they are used up", "out_of_credits", true],
    ["says nothing of a balance above 0", 1, false],
    ["says nothing of one it can't read", "unread", false],
  ] as const)("%s", async (_, credits, says) => {
    const ended = await runTicket(
      scenario({
        script: [pausing()],
        aristotle: { credits: [credits] },
      }),
    );
    expect(ended.run.status).toBe("completed");
    const { body } = card(ended.world, "proof/1/ask").data;
    expect(body.includes(NONE)).toBe(says);
    expect(/credit/i.test(body)).toBe(says);
  });
});

describe("a run in flight when the pause card lands", () => {
  /** The ticket workflow with each of `edits` made to a file of its `lib`, as it was before. */
  const earlier = (edits: ReadonlyArray<readonly [string, string, string]>) => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-before-"));
    const here = NodePath.join(import.meta.dirname, "..");
    NodeFS.cpSync(NodePath.join(here, "lib"), NodePath.join(folder, "lib"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(here, "ticket.ts"), NodePath.join(folder, "ticket.ts"));
    for (const [file, now, then] of edits) {
      const path = NodePath.join(folder, "lib", file);
      const source = NodeFS.readFileSync(path, "utf8");
      if (!source.includes(now)) throw new Error(`${file} no longer has ${now}`);
      NodeFS.writeFileSync(path, source.replace(now, then));
    }
    return folder;
  };

  it("shows its dispatcher a proof it already waited on before runs kept any", async () => {
    const before = earlier([
      ["proving.ts", "  const at = yield* nowIso;\n", "  if (ctx !== undefined) return;\n$&"],
    ]);
    try {
      let restarted = false;
      const ended = await runTicket(
        scenario({
          // Unread, so nothing after the wait keeps it either.
          script: [pausing({ ...noCredits(FOR_GOOD), unreadFor: FOR_GOOD })],
          answer: (name) => (PAUSED.test(name) ? (restarted ? WITHOUT : null) : undefined),
          restart: {
            from: NodePath.join(before, "ticket.ts"),
            when: (_, world) => {
              restarted ||= (task(world)?.pausedLooks ?? 0) >= 5;
              return restarted;
            },
          },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(pauseCards(ended)).toHaveLength(1);
      expect(recorded(ended)).toMatchObject({ state: "started", on: { project: "p-1" } });
      onlyLooked(ended.world);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });

  it("goes on past a pause it already took for the end, without a card", async () => {
    // When a pause counted as the proof's end.
    const before = earlier([
      ["aristotle.ts", 'result.status === "PAUSED"', "false"],
      ["proving.ts", "yield* aristotle.creditsLeft(ctx.config)", "null"],
    ]);
    try {
      const ended = await runTicket(
        scenario({
          script: [pausing(noCredits(FOR_GOOD))],
          upgrade: { from: NodePath.join(before, "ticket.ts"), at: `merge/${H1}` },
        }),
      );
      expect(ended.run.status).toBe("completed");
      expect(pauseCards(ended)).toEqual([]);
      expect(comments(ended.world)).toHaveLength(1);
      onlyLooked(ended.world);
    } finally {
      NodeFS.rmSync(before, { recursive: true, force: true });
    }
  });
});
