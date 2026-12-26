// The dispatcher's workflows beside a stand-in for the ticket workflow, for the dispatcher's tests:
// each stand-in run ends, fails or asks as its payload says, keyed as a ticket's run is.
import { dispatcherWorkflow } from "../lib/dispatcher.ts";
import { dispatcherActions } from "../lib/dispatcherActions.ts";
import { LOOP } from "../lib/projects.ts";

const loop = T3.settings("loop", LOOP);

T3.workflow(
  "stand-in-ticket",
  {
    version: 1,
    payload: Schema.Struct({
      how: Schema.Literals(["end", "fail", "ask", "unsettled"]),
      title: Schema.String,
    }),
    asks: { merge: "Merge?", stuck: "Go on?" },
  },
  Effect.fn(function* ({ how, title }) {
    yield* T3.title(title);
    if (how === "end") return "merged";
    if (how === "fail") {
      return yield* T3.step(
        "build",
        { returns: Schema.String },
        Effect.fail(new Error("npm test exited with code 1")),
      );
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
  "stand-in-ticket",
  Number(process.env["LOOP_TEST_NEWEST"] ?? "500"),
  Number(process.env["LOOP_TEST_BATCH"] ?? "50"),
  Number(process.env["LOOP_TEST_TRACKER"] ?? String(5 * 60_000)),
);

// A stand-in for the ticket workflow as a dispatcher's start runs it: it waits, going, until the
// test ends it.
const picked = T3.workflow(
  "stand-in-picked",
  { version: 1, payload: Schema.Struct({ project: Schema.String, issue: T3.Issue }) },
  Effect.fn(function* ({ issue }) {
    yield* T3.title(`${issue.displayKey} ${issue.title}`);
    yield* T3.wait("hold", { channel: "hold", returns: Schema.Unknown, timeout: "1 day" });
    return "picked";
  }),
);
dispatcherActions(loop, picked);
