// `loop-root-command`: shows the owner one command, with the scripts it needs, on one card, and on
// their Yes has root run exactly that, once. The warden reads the Yes itself, from the question, so
// nothing here decides what runs: a run whose Yes doesn't count ends with nothing done.
import * as NodeOS from "node:os";

import { rootBody, type RootCommand, rootProblem } from "./rootCard.ts";
import * as program from "./rootProgram.ts";

const { ask, step, stop } = T3;

/** The workflow, its question's name and kind, and the choice the warden looks for. */
const WORKFLOW = "loop-root-command";
const QUESTION = "root";
const KIND = "root";
const YES = "Run it";
const WAITS = "1 day";

/**
 * How long it waits before it asks root again, how often it asks while another command is at work, and
 * how often when root can't tell, as when two start at one moment or root's command is killed. The 91st
 * time is 15 minutes after the first, when the Yes no longer counts.
 */
export const TIMES = { look: 10_000, looks: 91, untold: 3 };

const Input = Schema.Struct({
  /** What it does and why, a sentence or two each, for the owner to read. */
  does: Schema.String,
  reason: Schema.String,
  /** The program and its arguments. */
  command: Schema.Array(Schema.String),
  /** Files for the folder it starts in: `["./fix.sh"]` or `["bash", "fix.sh"]` runs one. */
  scripts: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, text: Schema.String })),
  ),
  minutes: Schema.Number,
});

const Result = Schema.Union([
  /** Nothing ran. */
  Schema.Struct({ state: Schema.Literal("declined"), text: Schema.String }),
  Schema.Struct({
    state: Schema.Literal("ran"),
    /** Whether it ended by itself with no error. */
    ok: Schema.Boolean,
    text: Schema.String,
    /** The last of what it printed. All of it is in `log`, which only root can read. */
    output: Schema.String,
    log: Schema.String,
  }),
  /** It can't be told whether it started. `said` is what root's command said instead. */
  Schema.Struct({ state: Schema.Literal("unknown"), text: Schema.String, said: Schema.String }),
]);

/** Systemd's words for an end without an error. A command that SIGTERM ends is a "success TERM". */
const CLEAN = "success 0";
const ONCE = "It is never started again: a second try needs a new card.";
/** How it ended, from systemd's word for it and its exit status or signal. */
const ending = (result: string, minutes: number) => {
  if (result === CLEAN) return "It ran and ended without an error.";
  const [how = "", status = ""] = result.split(" ");
  switch (how) {
    case "exit-code":
      return `It ran and ended with exit status ${status}.`;
    case "timeout":
      return `It was stopped after ${minutes === 1 ? "1 minute" : `${minutes} minutes`}, its limit.`;
    case "unknown":
      return `Its start was noted and its end wasn't, so it isn't known how far it got. ${ONCE}`;
    case "oom-kill":
      return "It was ended because memory ran out.";
    default:
      return /^[A-Z]/.test(status)
        ? `The signal ${status} ended it before it was done.`
        : `It failed. Systemd calls it ${result.trim()}.`;
  }
};

/** Has root run it, however long that takes; asked again after a restart, it starts nothing twice. */
const runOnce = Effect.fn("runOnce")(function* (runId: string, times: typeof TIMES) {
  for (let busy = 0, untold = 0; ;) {
    const ran = yield* Effect.promise(() => program.run(runId));
    if (typeof ran !== "string") {
      if (ran.end !== "untold" || ++untold >= times.untold) return ran;
    } else if (ran === "busy" && ++busy >= times.looks) {
      const why = "another command was at work until your Yes ran out";
      return { end: "refused" as const, why };
    }
    yield* Effect.sleep(times.look);
  }
});

export const rootCommandWorkflow = (times = TIMES) =>
  T3.workflow(
    WORKFLOW,
    {
      version: 1,
      title: "Run a command as root",
      description:
        "Shows you one command for the server on a card, and runs exactly it on your Yes.",
      outcome: ({ text }) => text,
      payload: Input,
      returns: Result,
      asks: { [KIND]: "Run a command as root" },
    },
    Effect.fn(function* ({ does, reason, command: words, scripts = [], minutes }, run) {
      const machine = yield* step(
        "machine",
        {
          returns: Schema.String,
          label: { title: "Reading the server's name", bookkeeping: true },
        },
        Effect.sync(() => NodeOS.hostname()),
      );
      const command: RootCommand = { does, reason, machine, words, scripts, minutes };
      const problem = rootProblem(command);
      if (problem !== undefined) return yield* stop(`No card was put up. ${problem.text}`);
      yield* T3.title(`As root: ${does}`);

      const answer = yield* ask(QUESTION, {
        kind: KIND,
        title: `Run a command as root on ${machine}?`,
        choices: [
          { value: YES, description: "Run it once, exactly as written, with all rights." },
          { value: "No", description: "Nothing runs." },
        ],
        // The warden takes the Yes only for exactly this, and nothing beside it.
        data: {
          command: { ...command, words: [...words], scripts: scripts.map((one) => ({ ...one })) },
          body: rootBody(command),
        },
        timeout: WAITS,
        label: { title: "Asking you to approve the command" },
      });
      const declined = (text: string) =>
        ({ state: "declined", text: `Nothing ran: ${text}` }) as const;
      if (Option.isNone(answer)) return declined("the question went without an answer.");
      if (answer.value.choice !== YES) return declined("you said no.");

      const ran = yield* step(
        "run",
        {
          returns: program.Ran,
          label: {
            title: "Running it as root",
            outcome: (value) =>
              value.end === "ran"
                ? {
                    text: ending(value.result, minutes),
                    points:
                      value.output.trim() === ""
                        ? []
                        : value.output.trimEnd().split("\n").slice(-12),
                  }
                : value.end === "untold"
                  ? "It isn't known whether it ran"
                  : "Nothing ran",
          },
        },
        runOnce(run.id, times),
      );
      if (ran.end === "no yes") {
        return declined(
          "your Yes has to come from a device that the server's owner has confirmed.",
        );
      }
      if (ran.end === "refused") {
        return declined(`${ran.why.replace(/[;,] nothing ran$|\.$/, "")}.`);
      }
      if (ran.end === "untold") {
        const text = `Root's command didn't say whether it started. If it did, its log is ${program.logOf(run.id)}. ${ONCE}`;
        return { state: "unknown", text, said: ran.said } as const;
      }
      const { result, output, log } = ran;
      const ok = result === CLEAN;
      return { state: "ran", ok, text: ending(result, minutes), output, log } as const;
    }),
  );
