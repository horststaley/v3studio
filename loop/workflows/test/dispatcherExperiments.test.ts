import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import { wakes, world } from "./dispatcher-harness.ts";

type Service = Workflows.Workflows["Service"];
const PROJECT = "project-1";
const EXPERIMENT = "stand-in-experiment";
const LISTED = { experiments: [EXPERIMENT, "stand-in-unbounded", "gone"] };
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused"];
/** Three tries at $0.02 each within $0.05: the third would pass the limit. */
const INPUT = { project: "example", tries: 3, each: 20_000, limit: 50_000 };
let runs = 0;

/** Proposes as the server's `t3_dispatch` does; ends once it asks the owner, or has ended. */
const propose = (workflows: Service, asked: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(
      "loop-dispatcher-experiment",
      {
        projectId: PROJECT,
        workflow: EXPERIMENT,
        title: "Try the cheap arm first",
        body: "It may win sooner.",
        input: INPUT,
        ...asked,
      },
      {
        idempotencyKey: `${keys.dispatcherExperimentProposals(PROJECT)}${++runs}/`,
        subject: {
          kind: "thread",
          key: "thread-1",
          address: { threadId: "thread-1", projectId: PROJECT },
          title: "",
        },
      },
    );
    return yield* workflows
      .waitFor(
        runId,
        (run) =>
          ENDED.includes(run.status) || (run.status === "waiting" && run.detail === "experiment"),
      )
      .pipe(Effect.timeout("30 seconds"));
  });

const say = (workflows: Service, runId: string, choice: string, signedIn = true) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      "experiment",
      { choice, asking: questions[0]?.asking ?? "" },
      signedIn ? { label: "test", sessionId: "owner-session" } : undefined,
    );
  });
const settled = (workflows: Service, runId: string) =>
  workflows.waitFor(runId, (run) => ENDED.includes(run.status)).pipe(Effect.timeout("30 seconds"));
const answer = (workflows: Service, runId: string, choice: string, signedIn = true) =>
  Effect.andThen(say(workflows, runId, choice, signedIn), settled(workflows, runId));

const experiments = (workflows: Service) =>
  Effect.map(workflows.list({ limit: 100 }), (all) =>
    all.filter((run) => run.workflow === EXPERIMENT),
  );
/** What the dispatcher was told after the first look, which says only that no ticket is ready. */
const news = (w: ReturnType<typeof world>) =>
  wakes(w.turns)
    .slice(1)
    .map((turn) => turn.prompt);
const spent = (workflows: Service) =>
  Effect.map(workflows.stored("test/spent/"), (entries) => entries.map((entry) => entry.value));

/** Runs `body` on a server whose dispatcher of `example` is on and waits for news. */
const on = async <E>(
  body: (
    workflows: Service,
    w: ReturnType<typeof world>,
  ) => Effect.Effect<void, E, Workflows.Workflows>,
  options: Parameters<typeof world>[1] = LISTED,
) => {
  const w = world({ runs: 2, wakes: 60 }, options);
  await w.run(
    Effect.gen(function* () {
      yield* w.migrate;
      yield* w.serve(
        Effect.gen(function* () {
          yield* w.watch;
          yield* w.restsAt("events/2");
          yield* body(yield* Workflows.Workflows, w);
        }),
      );
    }),
  );
  return w;
};

/** What the stand-in makes of a limit from its next load on: that many times as much. */
const priced = (times: string | undefined) => {
  if (times === undefined) delete process.env["LOOP_TEST_PRICE"];
  else process.env["LOOP_TEST_PRICE"] = times;
};

describe("a project's dispatcher proposing an experiment", () => {
  afterEach(() => priced(undefined));

  it("starts exactly what the card shows, once, on the owner's Yes, and it stops at its limit", async () => {
    const w = await on((workflows, { watch, restsAt }) =>
      Effect.gen(function* () {
        const asked = yield* propose(workflows);
        const { questions } = yield* workflows.get(asked.runId);
        expect(questions[0]?.request).toMatchObject({
          title: "Spend at most $0.05 on this experiment? Try the cheap arm first",
        });
        const { body } = (questions[0]!.request as { data: { body: string } }).data;
        expect(body).toBe(
          [
            "It spends at most $0.05. A made-up price.",
            "The agents' own model use isn't in that amount: it counts to the project's daily limit.",
            "It stops by itself:\n- after 3 tries\n- once that is spent",
            "What it tries, and why:",
            "```\nIt may win sooner.\n```",
            "What Stand-in experiment (`stand-in-experiment`) is given:",
            `\`\`\`\n${JSON.stringify(INPUT, null, 2)}\n\`\`\``,
          ].join("\n\n"),
        );
        expect(yield* experiments(workflows)).toEqual([]);

        const told = yield* answer(workflows, asked.runId, "Yes");
        const started = yield* experiments(workflows);
        expect(started).toHaveLength(1);
        expect(told.detail).toContain(`run ${started[0]!.runId}`);
        // The form by which the list leaves it out of the line a person reads.
        expect(started[0]!.runId).toMatch(/^[0-9a-f]{32}$/);
        // What the dispatcher's `t3_workflow` goes by, to read its steps.
        expect(started[0]!.subject).toMatchObject({
          kind: "thread",
          address: { threadId: "thread-1", projectId: PROJECT },
        });
        const ended = yield* settled(workflows, started[0]!.runId);
        expect(ended.detail).toBe("Stopped: the spending limit");
        expect(yield* spent(workflows)).toEqual([40_000]);
        // Ended, it can't be made to go on: more takes another card.
        yield* Effect.ignore(workflows.resume(ended.runId));
        expect(yield* spent(workflows)).toEqual([40_000]);

        yield* watch;
        yield* restsAt("events/3");
        yield* watch;
        const again = yield* propose(workflows);
        expect(again.status).toBe("waiting");
        expect(yield* experiments(workflows)).toHaveLength(1);
        // The same again is a run of its own, on a Yes of its own.
        yield* answer(workflows, again.runId, "Yes");
        const both = yield* experiments(workflows);
        expect(new Set(both.map((run) => run.runId)).size).toBe(2);
        yield* Effect.forEach(both, (run) => settled(workflows, run.runId));
        expect(yield* spent(workflows)).toEqual([40_000, 40_000]);
      }),
    );
    expect(w.turns[0]?.prompt).toContain("You may also propose experiments, runs of `stand-in-");
    const told = news(w);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('"Experiment: Try the cheap arm first" ended.');
    expect(told[0]).toContain('It said: "Stopped: the spending limit".');
  });

  it("starts nothing on a No, or on a Yes from no app the owner signed in to", async () => {
    await on((workflows) =>
      Effect.gen(function* () {
        const no = yield* propose(workflows);
        expect((yield* answer(workflows, no.runId, "No")).detail).toBe("The owner said no");
        const unsigned = yield* propose(workflows);
        expect((yield* answer(workflows, unsigned.runId, "Yes", false)).detail).toBe(
          "Not started: the Yes came from no app the owner signed in to",
        );
        expect(yield* experiments(workflows)).toEqual([]);
      }),
    );
  });

  it("says in a sentence why one can't be proposed, with no card", async () => {
    await on((workflows) =>
      Effect.gen(function* () {
        const why = (asked: Record<string, unknown>) =>
          Effect.map(propose(workflows, asked), (run) => [run.status, run.detail]);
        expect(yield* why({ workflow: "stand-in-ticket" })).toEqual([
          "stopped",
          "stand-in-ticket isn't in the list of experiments your project's dispatcher may propose, which the owner keeps in projects.json on the server",
        ]);
        expect(yield* why({ workflow: "stand-in-unbounded", input: {} })).toEqual([
          "stopped",
          "stand-in-unbounded takes no spending limit, so it can't be proposed",
        ]);
        expect(yield* why({ workflow: "gone" })).toEqual([
          "stopped",
          "This server has no workflow named gone",
        ]);
        expect(yield* why({ input: { ...INPUT, project: "other" } })).toEqual([
          "stopped",
          "This input is for the project other, and yours is example",
        ]);
        const [, misfit] = yield* why({ input: { ...INPUT, limit: -1, budget: 5 } });
        expect(misfit).toContain("The input doesn't fit stand-in-experiment, which takes {");
        expect(misfit).toMatch(
          /}: Expected no excess property at \["budget"\]; Expected [^\n]* at \["limit"\]$/,
        );
      }),
    );
    await on(
      (workflows) =>
        Effect.gen(function* () {
          expect((yield* propose(workflows)).detail).toContain("isn't in the list");
        }),
      {},
    );
  });

  it("starts nothing when the workflow reads the input otherwise since the card", async () => {
    const w = world({ runs: 2, wakes: 60 }, LISTED);
    let asked = "";
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            yield* w.watch;
            yield* w.restsAt("events/2");
            asked = (yield* propose(yield* Workflows.Workflows)).runId;
          }),
        );
        priced("2");
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            expect((yield* answer(workflows, asked, "Yes")).detail).toBe(
              "Not started: stand-in-experiment has changed since the card and reads this input otherwise now: propose it again",
            );
            expect(yield* experiments(workflows)).toEqual([]);
          }),
        );
      }),
    );
  });

  it("starts it once when the server restarts between the Yes and the start, or during it", async () => {
    const w = world({ runs: 2, wakes: 60 }, LISTED);
    let asked = "";
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        // The server goes down as soon as the Yes is in.
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* w.watch;
            yield* w.restsAt("events/2");
            asked = (yield* propose(workflows, { input: { ...INPUT, hold: "wait" } })).runId;
            yield* say(workflows, asked, "Yes");
          }),
        );
        // And again as soon as the experiment has a run.
        for (let life = 0; life < 2; life++) {
          yield* w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              expect((yield* settled(workflows, asked)).detail).toContain("Started,");
              expect(yield* experiments(workflows)).toHaveLength(1);
            }),
          );
        }
      }),
    );
  });

  it("starts nothing once its dispatcher is off or its entry moved", async () => {
    for (const [state, project] of [
      [undefined, "project-1"],
      [{ runs: 2, wakes: 60 }, "project-2"],
    ] as const) {
      const w = world({ runs: 2, wakes: 60 }, LISTED);
      let asked = "";
      await w.run(
        Effect.gen(function* () {
          yield* w.migrate;
          yield* w.serve(
            Effect.gen(function* () {
              yield* w.watch;
              yield* w.restsAt("events/2");
              asked = (yield* propose(yield* Workflows.Workflows)).runId;
            }),
          );
          w.write(state, project);
          yield* w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              expect((yield* answer(workflows, asked, "Yes")).detail).toBe(
                "Not started: your project's dispatcher is off now, or its entry is in another project",
              );
              expect((yield* propose(workflows)).detail).toBe(
                "Only a project's dispatcher, while it is on, proposes its experiments",
              );
              expect(yield* experiments(workflows)).toEqual([]);
            }),
          );
        }),
      );
    }
  });

  it("has one of the project's open or going at a time, beside its ticket runs", async () => {
    const w = await on((workflows, { watch, restsAt, ticket }) =>
      Effect.gen(function* () {
        const first = yield* propose(workflows, { input: { ...INPUT, hold: "wait" } });
        expect((yield* propose(workflows)).detail).toBe(
          "Another experiment you proposed is still open: wait for the owner's answer, take it back, or name it in `replaces`",
        );
        yield* answer(workflows, first.runId, "Yes");
        const going =
          "Another experiment is going, and your project runs one at a time: wait for it to end";
        expect((yield* propose(workflows)).detail).toBe(going);
        // It takes no place among the ticket runs.
        yield* ticket("ask", "GEN-1 A ticket");
        yield* watch;
        yield* restsAt("events/3");
        const [run] = yield* experiments(workflows);
        yield* workflows.cancel(run!.runId, "Enough");

        // One started by hand names no project, and counts too.
        const card = yield* propose(workflows);
        expect(card.status).toBe("waiting");
        const byHand = yield* workflows.start(
          EXPERIMENT,
          { ...INPUT, hold: "wait" },
          { idempotencyKey: "by-hand" },
        );
        expect((yield* answer(workflows, card.runId, "Yes")).detail).toBe(`Not started: ${going}`);
        yield* workflows.cancel(byHand.runId, "Enough");
      }),
    );
    expect(news(w)[0]).toContain("Runs going: 1 of 2.");
  });

  it("tells the dispatcher once when it asks and when it pauses", async () => {
    for (const [hold, said] of [
      ["ask", 'asks the owner a question. It reads: "Go on?"'],
      ["fail", "paused for the 1st time, because a step failed."],
    ] as const) {
      const w = await on((workflows, { watch, restsAt }) =>
        Effect.gen(function* () {
          const asked = yield* propose(workflows, { input: { ...INPUT, hold } });
          yield* answer(workflows, asked.runId, "Yes");
          const [run] = yield* experiments(workflows);
          yield* workflows
            .waitFor(
              run!.runId,
              (now) => now.status === "paused" || (now.status === "waiting" && now.detail === "go"),
            )
            .pipe(Effect.timeout("30 seconds"));
          yield* watch;
          yield* restsAt("events/3");
          yield* watch;
        }),
      );
      const told = news(w);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(said);
    }
  });
});
