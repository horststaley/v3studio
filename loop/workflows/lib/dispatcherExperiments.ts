// An experiment a project's dispatcher proposes: the owner's card shows the most it may cost, when
// it stops and its whole input, as the experiment's own workflow reads them, and one Yes starts
// one run of exactly that input. The workflow holds the run to its limits; nothing here does.
import { inline, spelled, written } from "./briefs.ts";
import { inPlace, Replaces, unanswered } from "./dispatcherCards.ts";
import * as keys from "./keys.ts";
import * as program from "./paidProgram.ts";
import { dispatchersOf, type Loop } from "./projects.ts";
import { GOING, ofAnotherProject } from "./wakes.ts";
import { dollars } from "./words.ts";

const { workflow, step, ask, stop, start, store } = T3;
/** What a workflow's body runs with. */
type InRun = ReturnType<typeof T3.sleep> extends Effect.Effect<void, never, infer R> ? R : never;
/** What a step's own code runs with, and may fail with, as reading the runs does. */
type Reading<A> =
  ReturnType<typeof T3.runs> extends Effect.Effect<infer _A, infer E, infer R>
    ? Effect.Effect<A, E, R>
    : never;

const kept = { bookkeeping: true } as const;
/** The workflow of a dispatcher's proposals of experiments, whose ends the watcher tells it of. */
export const EXPERIMENTS = "loop-dispatcher-experiment";
/** How long a proposal's card waits for the owner. */
const WAITS = "7 days";

const Refused = Schema.Struct({ refused: Schema.String });
/** The experiment as the card shows it, which a Yes covers and nothing else. */
const Card = Schema.Struct({
  version: Schema.Number,
  title: Schema.String,
  /** The input as its run is given it. */
  input: Schema.Json,
  micros: Schema.Number,
  stops: Schema.Array(Schema.String),
  note: Schema.optional(Schema.String),
});
type Card = typeof Card.Type;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const same = (a: Card, b: Card) => {
  const all = (card: Card) =>
    JSON.stringify([
      card.version,
      card.title,
      card.input,
      card.micros,
      card.stops,
      card.note ?? null,
    ]);
  return all(a) === all(b);
};

/** A line of the experiment's own workflow, kept to one line. */
const line = (text: string) => spelled(text).replace(/\s+/g, " ").trim();

const decodePaid = Schema.decodeUnknownOption(program.PaidRun);
/**
 * What a paid experiment is given, but for what its card says already: its project, its limit and,
 * where the card has the same, its title.
 */
const settingsOf = (title: string, input: typeof program.PaidRun.Type) => [
  ...(input.title === title ? [] : [`The run's title: ${inline(spelled(input.title))}`]),
  `Its settings:\n${Object.entries(input.settings)
    .map(
      ([name, value]) =>
        `- ${name.replaceAll("_", " ")}: ${typeof value === "number" ? value : inline(spelled(value))}`,
    )
    .join("\n")}`,
];

/** The card's text: what bounds it, then the dispatcher's words and all of the input. */
export const experimentBody = (
  asked: { readonly workflow: string; readonly title: string; readonly body: string },
  card: Card,
) => {
  // It uses no agents, and all of its input reads as plain words.
  const paid =
    asked.workflow === program.PAID ? Option.getOrUndefined(decodePaid(card.input)) : undefined;
  return [
    `It spends at most ${dollars(card.micros)}.${card.note === undefined ? "" : ` ${line(card.note)}`}`,
    ...(paid === undefined
      ? ["The agents' own model use isn't in that amount: it counts to the project's daily limit."]
      : []),
    `It stops by itself:\n${card.stops.map((when) => `- ${line(when)}`).join("\n")}`,
    "What it tries, and why:",
    written(asked.body),
    ...(paid === undefined
      ? [
          `What ${line(card.title)} (\`${asked.workflow}\`) is given:`,
          written(JSON.stringify(card.input, null, 2)),
        ]
      : settingsOf(asked.title, paid)),
  ].join("\n\n");
};

export const dispatcherExperiments = (
  loop: Loop,
  /** The entry whose dispatcher is on and going for a V3 Studio project, as a step. */
  acting: (asked: {
    readonly projectId: string;
  }) => Effect.Effect<{ readonly name: string } | null, never, InRun>,
  /** The same, inside a step. */
  actingNow: (projectId: string) => Reading<{ readonly name: string } | null>,
  /** Said when the dispatcher was turned off, or its entry moved, since the run began. */
  off: string,
) => {
  /**
   * The experiment as its workflow reads it now, for the project's dispatcher as it is now, or why
   * it can't go: read for the card, and again after the Yes.
   */
  const read = Effect.fn("experiment.read")(function* (asked: {
    readonly projectId: string;
    readonly workflow: string;
    readonly input: typeof Schema.Json.Type;
  }) {
    const who = yield* actingNow(asked.projectId);
    if (who === null) return { refused: off };
    const listed = dispatchersOf(loop)[who.name]?.experiments ?? [];
    if (!listed.includes(asked.workflow)) {
      return {
        refused: `${asked.workflow} isn't in the list of experiments your project's dispatcher may propose, which the owner keeps in projects.json on the server`,
      };
    }
    const found = yield* T3.experiment(asked.workflow, asked.input);
    if ("problem" in found) return { refused: found.problem };
    const { project, ...card } = found;
    if (project !== who.name) {
      return { refused: `This input is for the project ${project}, and yours is ${who.name}` };
    }
    // One of the project's at a time, one started by hand too: that names no project, so it counts
    // for each that lists its workflow.
    const own = yield* T3.runs({
      keyPrefix: keys.dispatcherExperiments(asked.projectId),
      status: GOING,
      limit: 1,
    });
    const others = yield* Effect.forEach(listed, (name) =>
      T3.runs({ workflow: name, status: GOING }),
    );
    if (own.length > 0 || others.flat().some((one) => !ofAnotherProject(one, asked.projectId))) {
      return {
        refused:
          "Another experiment is going, and your project runs one at a time: wait for it to end",
      };
    }
    return card satisfies Card;
  });

  workflow(
    EXPERIMENTS,
    {
      version: 1,
      title: "A dispatcher's experiment",
      description:
        "Asks the owner to approve an experiment a project's dispatcher wrote, then starts it once.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        /** The experiment's workflow, by its name. */
        workflow: Schema.String,
        title: Schema.String,
        /** What it tries and why, in the dispatcher's words. */
        body: Schema.String,
        input: Schema.Json,
        replaces: Replaces,
      }),
      asks: { experiment: "Approve an experiment" },
      listed: "background",
    },
    Effect.fn(function* (asked, run) {
      yield* T3.title(`Experiment: ${cut(spelled(asked.title), 120)}`);
      if ((yield* acting(asked)) === null) {
        return yield* stop("Only a project's dispatcher, while it is on, proposes its experiments");
      }
      const ready = yield* step(
        "ready",
        {
          returns: Schema.Union([
            Refused,
            Schema.Struct({ ...Card.fields, threadId: Schema.String }),
          ]),
          label: { title: "Reading what the experiment may cost", ...kept },
        },
        Effect.gen(function* () {
          const all = yield* T3.runs({
            workflow: EXPERIMENTS,
            keyPrefix: keys.dispatcherExperimentProposals(asked.projectId),
            status: GOING,
          });
          const open = all.filter((one) => one.id !== asked.replaces?.run);
          // Newest first: of two proposed at once, the later sees the earlier.
          const mine = open.findIndex((one) => one.id === run.id);
          const thread = (open[mine]?.subject?.address as { readonly threadId?: unknown } | null)
            ?.threadId;
          if (typeof thread !== "string") {
            return { refused: "Only a project's dispatcher proposes its experiments" };
          }
          if (mine !== open.length - 1) {
            return {
              refused:
                "Another experiment you proposed is still open: wait for the owner's answer, take it back, or name it in `replaces`",
            };
          }
          // Read after the open ones: one of those that ended meanwhile has started its run by now.
          const card = yield* read(asked);
          return "refused" in card ? card : { ...card, threadId: thread };
        }),
      );
      if ("refused" in ready) return yield* stop(ready.refused);
      const { threadId, ...card } = ready;
      const question = ask("experiment", {
        kind: "experiment",
        label: { title: "Asking the owner to approve it" },
        title: cut(
          `Spend at most ${dollars(card.micros)} on this experiment? ${spelled(asked.title)}`,
          200,
        ),
        choices: [
          { value: "Yes", description: "Start it once, exactly as written." },
          { value: "No", description: "Leave it; nothing starts." },
        ],
        data: { body: experimentBody(asked, card) },
        timeout: WAITS,
      });
      const answer = yield* inPlace(run, "experiment", question, { replaces: asked.replaces });
      if (Option.isNone(answer)) {
        return yield* unanswered(run, "experiment", {
          ranOut: `The owner didn't answer within ${WAITS}, so nothing was started`,
          takenBack: "It was taken back before the owner answered, so nothing was started",
        });
      }
      if (answer.value.choice !== "Yes") return { text: "The owner said no" };
      // Only an app the owner signed in to records a session: a Yes from the CLI, an MCP client
      // or a thread is no one's.
      const session = answer.value.answeredBySession;
      if (typeof session !== "string" || session === "") {
        return { text: "Not started: the Yes came from no app the owner signed in to" };
      }
      const done = yield* step(
        "start",
        {
          returns: Schema.Union([Schema.Struct({ started: Schema.String }), Refused]),
          label: { title: "Starting the experiment" },
        },
        Effect.gen(function* () {
          // Keyed by this proposal, whose card is answered once: one Yes is one run.
          const key = `${keys.dispatcherExperiments(asked.projectId)}${run.id}/`;
          const before = (yield* T3.runs({ keyPrefix: key })).find((one) => one.key === key);
          const approved = store.entry(keys.experimentApproved(key), Schema.Json);
          if (before !== undefined) {
            // Started by this step before a restart, or else by hand, which no Yes covers.
            return Option.isSome(yield* approved.get)
              ? { started: before.id }
              : { refused: "a run of it was already started by hand under this card's name" };
          }
          const now = yield* read(asked);
          if ("refused" in now) return now;
          if (!same(now, card)) {
            return {
              refused: `${asked.workflow} has changed since the card and reads this input otherwise now: propose it again`,
            };
          }
          // Its run can check by this that a Yes started it, and to what.
          yield* approved.set(card.input);
          const started = yield* start(
            { name: asked.workflow, version: card.version },
            asked.input,
            { key, subject: { threadId, projectId: asked.projectId } },
          );
          return { started: started.runId };
        }),
      );
      return {
        text:
          "refused" in done
            ? `Not started: ${done.refused}`
            : `Started, to spend at most ${dollars(card.micros)}. You get a message when it ends, pauses or asks: run ${done.started}`,
      };
    }),
  );
};
