// The dispatcher's workflows beside a stand-in for the ticket workflow, for the dispatcher's tests:
// each stand-in run ends, fails or asks as its payload says, keyed as a ticket's run is.
import { dispatcherWorkflow } from "../lib/dispatcher.ts";
import { dispatcherActions } from "../lib/dispatcherActions.ts";
import * as messages from "../lib/messages.ts";
import { nightWorkflows, TIMES as NIGHT_TIMES } from "../lib/nights.ts";
import { paidExperiments, TIMES } from "../lib/paidExperiment.ts";
import { LOOP } from "../lib/projects.ts";
import { serverUpdates, TIMES as UPDATE_TIMES } from "../lib/serverUpdate.ts";
import { reviewsIn } from "../lib/tellDispatcher.ts";

const loop = T3.settings("loop", LOOP);

T3.workflow(
  "stand-in-ticket",
  {
    version: 1,
    payload: Schema.Struct({
      how: Schema.Literals(["end", "fail", "ask", "twice", "keep", "unsettled", "reviewed"]),
      title: Schema.String,
    }),
    asks: { merge: "Merge?", stuck: "Go on?" },
  },
  Effect.fn(function* ({ how, title }, { id }) {
    yield* T3.title(title);
    if (how === "end") return "merged";
    if (how === "fail") {
      return yield* T3.step(
        "build",
        { returns: Schema.String },
        Effect.fail(new Error("npm test exited with code 1")),
      );
    }
    // As a ticket's run lets its dispatcher's messages be kept.
    if (how === "keep") yield* T3.step("kept", { returns: Schema.Void }, messages.open(id));
    // As a ticket's run whose round of reviews came back, before it asks whether to go on.
    if (how === "reviewed") {
      const head = "3f2a9c1".padEnd(40, "0");
      yield* T3.step(
        "told/1",
        { returns: Schema.Void },
        reviewsIn({
          loop,
          name: "example",
          projectId: "project-1",
          run: { id, title },
          round: 1,
          head,
          verdicts: [
            { who: "Reviewer 1 (GLM)", verdict: { verdict: "approve", head, findings: [] } },
            {
              who: "Reviewer 2 (Kimi)",
              verdict: { verdict: "changes", head, findings: [{ summary: "Rounds twice" }] },
            },
          ],
          unasked: [],
        }),
      );
    }
    // As a ticket's run that asks to merge again, at a newer head.
    if (how === "twice") {
      for (const head of ["3f2a9c1", "8b1d0e4"]) {
        yield* T3.ask(`merge/${head}`, {
          title: `Merge example/shop#92 into main at ${head}?`,
          choices: ["Go on", "Stop"],
          kind: "merge",
        });
      }
      return "answered";
    }
    yield* T3.ask(how === "ask" ? "merge/3f2a9c1" : "unsettled/5", {
      title: how === "ask" ? "Merge example/shop#91 into main at 3f2a9c1?" : "Go on past round 5?",
      choices: ["Go on", "Stop"],
      kind: how === "ask" ? "merge" : "stuck",
    });
    return "answered";
  }),
);

// The dispatcher's tests read fewer of the newest runs, to show one going outside them is told,
// may tell fewer events a message, to show a batch split, and may read the tracker every look.
dispatcherWorkflow(
  loop,
  process.env["LOOP_TEST_WATCHES"] ?? "stand-in-ticket",
  Number(process.env["LOOP_TEST_NEWEST"] ?? "500"),
  Number(process.env["LOOP_TEST_BATCH"] ?? "50"),
  Number(process.env["LOOP_TEST_TRACKER"] ?? String(5 * 60_000)),
);

// A stand-in for the ticket workflow as a dispatcher's start runs it: it waits, going, until the
// test says how it goes on.
const picked = T3.workflow(
  "stand-in-picked",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      issue: T3.Issue,
      attempt: Schema.optional(Schema.Number),
    }),
    asks: { merge: "Merge?" },
  },
  Effect.fn(function* ({ issue }) {
    yield* T3.title(`${issue.displayKey} ${issue.title}`);
    const how = Option.getOrUndefined(
      yield* T3.wait("hold", { channel: "hold", returns: Schema.String, timeout: "1 day" }),
    );
    if (how === "fail") {
      yield* T3.step("build", { returns: Schema.Void }, Effect.fail(new Error("no such file")));
    }
    if (how === "ask") {
      yield* T3.ask("merge/1", { title: "Merge it?", choices: ["Merge", "Hold"], kind: "merge" });
    }
    if (how?.startsWith("stop: ")) return yield* T3.stop(how.slice(6));
    return "picked";
  }),
);
dispatcherActions(loop, picked);

// A stand-in for a project's experiment: each try costs `each`, kept in the store as spent, and it
// stops before one that would pass its limit. `hold` has it wait, fail or ask before the tries.
T3.workflow(
  "stand-in-experiment",
  {
    version: 1,
    title: "Stand-in experiment",
    payload: Schema.Struct({
      project: Schema.String,
      tries: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
      each: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
      limit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
      hold: Schema.optional(Schema.Literals(["wait", "fail", "ask"])),
    }),
    asks: { go: "Go on?" },
    outcome: (done: { readonly stopped: string }) => `Stopped: ${done.stopped}`,
    // A later version of the file may read the same input as more.
    experiment: ({ project, tries, limit }) => ({
      project,
      micros: limit * Number(process.env["LOOP_TEST_PRICE"] ?? "1"),
      stops: [`after ${tries} tries`, "once that is spent"],
      note: "A made-up price.",
    }),
  },
  Effect.fn(function* ({ tries, each, limit, hold }, run) {
    if (hold === "wait") {
      yield* T3.wait("hold", { channel: "hold", returns: Schema.String, timeout: "1 day" });
    }
    if (hold === "ask")
      yield* T3.ask("go", { title: "Go on?", choices: ["Yes", "No"], kind: "go" });
    const spent = T3.store.entry(`test/spent/${run.id}/`, Schema.Number);
    for (let n = 1; n <= tries; n++) {
      const left = yield* T3.step(
        `try/${n}`,
        { returns: Schema.Boolean },
        Effect.gen(function* () {
          const before = Option.getOrElse(yield* spent.get, () => 0);
          if (before + each > limit) return false;
          if (hold === "fail") return yield* Effect.fail(new Error("the disk is full"));
          yield* spent.set(before + each);
          return true;
        }),
      );
      if (!left) return { stopped: "the spending limit" };
    }
    return { stopped: "every try is done" };
  }),
);
// One that takes no limit, which no dispatcher may propose though it is listed.
T3.workflow(
  "stand-in-unbounded",
  { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    return yield* Effect.succeed("ran");
  }),
);
// Aristotle's nights, which wait as long as the test says before they read again, and do so once.
nightWorkflows(loop, {
  ...NIGHT_TIMES,
  tries: 1,
  again: Number(process.env["LOOP_TEST_NIGHT_AGAIN"] ?? "10"),
  going: 10,
});
// The paid experiments themselves, their waits as short as the test says.
paidExperiments({
  ...TIMES,
  ...(JSON.parse(process.env["LOOP_TEST_PAID"] ?? "{}") as Partial<typeof TIMES>),
});
// The updates of the server, with waits as short as the test says.
serverUpdates(loop, {
  ...UPDATE_TIMES,
  look: 20,
  busy: 20,
  tries: 3,
  settle: 50,
  ...(JSON.parse(process.env["LOOP_TEST_UPDATE"] ?? "{}") as Partial<typeof UPDATE_TIMES>),
});
