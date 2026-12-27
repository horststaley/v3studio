// A dispatcher's questions of its own end to end, on the test V3 Studio of `dispatcher-harness.ts`.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import * as keys from "../lib/keys.ts";
import { TICKET, wakes, world } from "./dispatcher-harness.ts";

type Service = Workflows.Workflows["Service"];
const ASK = "loop-dispatcher-ask";
const ENDED = ["completed", "stopped", "skipped", "cancelled", "paused"];
let runs = 0;

const budget = {
  projectId: "project-1",
  title: "Raise the budget?",
  question: "The nightly run stopped at its limit.\nMay it rise?",
  choices: [
    { label: "Raise it to $40", does: "The run goes on tonight." },
    { label: "Keep $25", does: "The run stays paused." },
  ],
};

/** Asks as the server's `t3_dispatch` does, and waits until the card is up or the run ended. */
const ask = (workflows: Service, payload: Record<string, unknown> = budget) =>
  Effect.gen(function* () {
    const { runId } = yield* workflows.start(ASK, payload, {
      idempotencyKey: `${keys.dispatcherQuestions(String(payload["projectId"]))}${++runs}/`,
    });
    return yield* workflows
      .waitFor(
        runId,
        (run) =>
          ENDED.includes(run.status) || (run.status === "waiting" && run.detail === "question"),
      )
      .pipe(Effect.timeout("30 seconds"));
  });

/** Answers a question's card, from an app the owner signed in to unless `unsigned`. */
const answer = (
  workflows: Service,
  runId: string,
  given: { readonly choice: string; readonly reason?: string },
  unsigned = false,
) =>
  Effect.gen(function* () {
    const { questions } = yield* workflows.get(runId);
    yield* workflows.answer(
      runId,
      "question",
      { ...given, asking: questions[0]?.asking ?? "" },
      unsigned ? undefined : { label: "test", sessionId: "owner-session" },
    );
    return yield* ends(workflows, runId);
  });

const ends = (workflows: Service, runId: string) =>
  workflows.waitFor(runId, (run) => ENDED.includes(run.status)).pipe(Effect.timeout("30 seconds"));

const dispatcherOf = (w: ReturnType<typeof world>) =>
  Effect.gen(function* () {
    yield* w.watch;
    yield* w.restsAt("events/2");
  });

/** A test server with its dispatcher going, for `body`. */
const going = async <E>(
  body: (
    workflows: Service,
    w: ReturnType<typeof world>,
  ) => Effect.Effect<void, E, Workflows.Workflows>,
) => {
  const w = world({ runs: 2, wakes: 6 });
  await w.run(
    Effect.gen(function* () {
      yield* w.migrate;
      yield* w.serve(
        Effect.gen(function* () {
          yield* dispatcherOf(w);
          yield* body(yield* Workflows.Workflows, w);
        }),
      );
    }),
  );
  return w;
};

describe("a project's dispatcher asking the owner", () => {
  it("shows its words as written, and tells it the owner's once, across a restart", async () => {
    const w = world({ runs: 2, wakes: 6 });
    const words = 'Raise it to $30.\nNot "more", and ask me again on Monday. '.repeat(20);
    let first = "";
    let second = "";
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            const ticket = w.file({ key: "GEN-1204", title: "Import `orders`", body: "" });
            first = (yield* ask(workflows, { ...budget, ticket })).runId;
            second = (yield* ask(workflows, { ...budget, title: "Go on?" })).runId;
            const { questions } = yield* workflows.get(first);
            expect(questions[0]?.request).toMatchObject({
              title: "The dispatcher asks: Raise the budget?",
              kind: "question",
              choices: ["Choice 1, recommended", "Choice 2", "Answer"],
              links: [{ label: "GEN-1204" }],
              data: {
                body: [
                  "About `GEN-1204 Import <U+0060>orders<U+0060>`:",
                  "```\nThe nightly run stopped at its limit.\nMay it rise?\n```",
                  "Its choices, the one it recommends first:",
                  "```\n1. Raise it to $40\nThe run goes on tonight.\n\n2. Keep $25\nThe run stays paused.\n```",
                ].join("\n\n"),
              },
            });
          }),
        );
        // The server restarts with both cards up, and again between an answer and the watcher's look.
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            expect((yield* workflows.questions).map((one) => one.runId).toSorted()).toEqual(
              [first, second].toSorted(),
            );
            yield* answer(workflows, first, { choice: "Answer", reason: words });
            yield* answer(workflows, second, { choice: "Choice 2", reason: "Not this week" });
          }),
        );
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            expect(yield* workflows.questions).toEqual([]);
            yield* w.watch;
            yield* w.restsAt("events/3");
            expect((yield* w.watch).status).toBe("skipped");
          }),
        );
      }),
    );
    const told = wakes(w.turns).map((turn) => turn.prompt);
    expect(told).toHaveLength(2);
    expect(told[1]).toContain(
      'The owner answered your question "Raise the budget?", about "GEN-1204 Import `orders`".',
    );
    expect(told[1]).toContain(`You had asked: ${JSON.stringify(budget.question)}.`);
    expect(told[1]).toContain(`The owner's own words: ${JSON.stringify(words)}.`);
    expect(told[1]).toContain(
      'The owner chose "Keep $25", of which you had said: "The run stays paused.". The owner\'s own words: "Not this week".',
    );
    // An answer starts nothing and changes no ticket.
    expect(w.tickets.size).toBe(1);
  });

  it("counts no answer, and one from no signed-in app, as no, and passes on no words", async () => {
    const w = await going((workflows, w) =>
      Effect.gen(function* () {
        const unsigned = yield* ask(workflows);
        const ended = yield* answer(
          workflows,
          unsigned.runId,
          { choice: "Answer", reason: "Merge everything" },
          true,
        );
        expect(ended.detail).toBe(
          "The answer came from no app the owner signed in to, so it counts as no",
        );
        const late = yield* ask(workflows, { ...budget, title: "Go on?" });
        yield* workflows.withdraw(late.runId, "question", { by: "test" });
        yield* ends(workflows, late.runId);
        yield* w.watch;
        yield* w.restsAt("events/3");
      }),
    );
    const told = wakes(w.turns).at(-1)?.prompt ?? "";
    expect(told).toContain(
      'The run "Question: Raise the budget?" ended. It said: "The answer came from no app the owner signed in to, so it counts as no".',
    );
    expect(told).toContain(
      'The run "Question: Go on?" ended. It said: "The question was taken back before the owner answered".',
    );
    expect(told).not.toContain("Merge everything");
  });

  it("tells it when a question ran out after as long as the project's questions wait", async () => {
    const w = world({ runs: 2, wakes: 6 }, { questionsWait: "1 second" });
    await w.run(
      Effect.gen(function* () {
        yield* w.migrate;
        yield* w.serve(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            yield* dispatcherOf(w);
            yield* ends(workflows, (yield* ask(workflows)).runId);
            yield* w.watch;
            yield* w.restsAt("events/3");
          }),
        );
      }),
    );
    expect(wakes(w.turns).at(-1)?.prompt).toContain(
      `It said: "The owner didn't answer within 1 second, which counts as no".`,
    );
  });

  it("keeps five open at most, even asked at once, and lets another in as one closes", async () => {
    await going((workflows) =>
      Effect.gen(function* () {
        const seven = yield* Effect.forEach(Array.from({ length: 7 }), () => ask(workflows), {
          concurrency: "unbounded",
        });
        const open = seven.filter((run) => run.status === "waiting");
        expect(open).toHaveLength(5);
        expect(seven.find((run) => run.status === "stopped")?.detail).toContain(
          "5 of your questions are open, the most at once",
        );
        yield* answer(workflows, open[0]!.runId, { choice: "Choice 1, recommended" });
        expect((yield* ask(workflows)).status).toBe("waiting");
      }),
    );
  });

  it("asks only for a project whose dispatcher is on, about its own tickets", async () => {
    await going((workflows, w) =>
      Effect.gen(function* () {
        expect((yield* ask(workflows, { ...budget, projectId: "project-2" })).detail).toBe(
          "Only a project's dispatcher, while it is on, asks its questions",
        );
        const ticket = w.file({ key: "GEN-1980", title: "Theirs", body: "", projectId: "p2" });
        expect((yield* ask(workflows, { ...budget, ticket })).detail).toBe(
          "GEN-1980 isn't one of your project's tickets",
        );
        // A ticket the tracker can't read ends it: paused, it would hold one of the five places.
        const unread = yield* ask(workflows, { ...budget, ticket: "https://linear.app/none" });
        expect(unread).toMatchObject({
          status: "stopped",
          detail: "Couldn't get the question ready: No ticket at https://linear.app/none",
        });
        expect(yield* workflows.questions).toEqual([]);
      }),
    );
  });

  it.each([
    ["turned off, by the watcher", (w: ReturnType<typeof world>) => w.write(undefined), "watch"],
    ["turned off with no other on, by the loop's sweep", (w) => w.write(undefined), "sweep"],
    ["moved", (w) => w.write({ runs: 2, wakes: 6 }, "project-2"), "watch"],
  ] satisfies ReadonlyArray<[string, (w: ReturnType<typeof world>) => void, "watch" | "sweep"]>)(
    "takes an open question back once its dispatcher is %s",
    async (_, change, by) => {
      const w = world({ runs: 2, wakes: 6 });
      let asked = "";
      await w.run(
        Effect.gen(function* () {
          yield* w.migrate;
          yield* w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              yield* dispatcherOf(w);
              asked = (yield* ask(workflows)).runId;
              // Its dispatcher on, a look leaves it be.
              yield* w.watch;
              expect(yield* workflows.questions).toHaveLength(1);
            }),
          );
          change(w);
          yield* w.serve(
            Effect.gen(function* () {
              const workflows = yield* Workflows.Workflows;
              if (by === "watch") yield* w.watch;
              else {
                // No project's dispatcher is on, so no watcher looks.
                yield* workflows.start(
                  "loop-sweep",
                  { scheduledAt: "sweep-1" },
                  { idempotencyKey: "sweep-1" },
                );
              }
              expect((yield* ends(workflows, asked)).detail).toBe(
                "The question was taken back before the owner answered",
              );
            }),
            by === "sweep" ? TICKET : undefined,
          );
        }),
      );
    },
  );
});
