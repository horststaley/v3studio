// A project's paid experiment, on the owner's Yes to its dispatcher's card: the project's own
// program (`paidProgram.ts`) is asked for the bill, the exact price and then to go on, again and
// again, until it is done, and always to stop, until it says it has. `ticket.ts` registers it, as
// it owns the settings. Nothing here names a provider, holds a key or decides what is spent.
import * as NodeUtil from "node:util";

import { spelled, written } from "./briefs.ts";
import * as keys from "./keys.ts";
import * as program from "./paidProgram.ts";
import { loadMachine } from "./projects.ts";
import { GOING } from "./wakes.ts";
import { count, dollars, kept, lasting } from "./words.ts";

const { workflow, step, stop, skip, sleep, title, store, ask, within, runs, start, cancel } = T3;

/** One at a time makes or reads the built checkouts. */
const BUILD_POOL = "paid-experiment-build";
const DAY = 24 * 60 * 60_000;

/** How long things take, in milliseconds; tests give their own. */
export const TIMES = {
  /** Between two asks of the program. */
  every: 20_000,
  /** How long one step of the run goes on asking, so its page says anew how far it is. */
  step: 5 * 60_000,
  /** With no usable answer for this long, the run ends. */
  silent: 30 * 60_000,
  /** With the same reason why the program can't run for this long, before it was told to start. */
  same: 5 * 60_000,
  /** After this long without having stopped, the owner is told, and it is asked less often. */
  alarm: 15 * 60_000,
  /** Then between two asks to stop, and after an hour. */
  later: 60_000,
  muchLater: 5 * 60_000,
  /** The program answers within 30 seconds; one that hasn't by now is given up on. */
  answer: 40_000,
};
export type Times = typeof TIMES;
/** How long the bill goes unread before the owner is told, short of the next day's look. */
const UNREAD = 3 * DAY - 60 * 60_000;

/** The paid experiment that is going. It stays until its program says all is stopped. */
const Mark = Schema.Struct({
  run: Schema.String,
  title: Schema.String,
  project: Schema.String,
  folder: Schema.String,
  /** The program the whole run uses; null while it was asked nothing yet. */
  program: Schema.NullOr(Schema.String),
  /** Whether it may have been told to start, so something may cost money. */
  went: Schema.Boolean,
  /** When it was first asked to stop. Nothing else is asked of it after. */
  stopping: Schema.NullOr(Schema.Number),
  /** Whether the owner was told that it doesn't stop. */
  told: Schema.Boolean,
});
type Mark = typeof Mark.Type;
const markOf = (runId: string) => store.entry(keys.paidAtWork(runId), Mark);

/** How long there was no usable answer, and the same reason why, in milliseconds. */
const Quiet = Schema.Struct({
  ms: Schema.Number,
  why: Schema.NullOr(Schema.String),
  whyMs: Schema.Number,
});
type Quiet = typeof Quiet.Type;
/** What asking the program for some minutes came to. */
const asked = <A, I>(answer: Codec<A, I>) =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("answer"), answer }),
    Schema.Struct({ kind: Schema.Literal("refused"), why: Schema.String }),
    /** No usable answer for too long; `why` as the program last gave it. */
    Schema.Struct({
      kind: Schema.Literal("silent"),
      why: Schema.NullOr(Schema.String),
      ms: Schema.Number,
    }),
    Schema.Struct({
      kind: Schema.Literal("more"),
      quiet: Schema.NullOr(Quiet),
      last: Schema.NullOr(answer),
    }),
    /** The run was ended meanwhile, so the program was asked no more. */
    Schema.Struct({ kind: Schema.Literal("over") }),
  ]);
type Asked<A> =
  | { readonly kind: "answer"; readonly answer: A }
  | { readonly kind: "refused"; readonly why: string }
  | { readonly kind: "silent"; readonly why: string | null; readonly ms: number }
  | { readonly kind: "more"; readonly quiet: Quiet | null; readonly last: A | null }
  | { readonly kind: "over" };

const Stopped = Schema.Struct({
  charged: Schema.NullOr(Schema.Number),
  /** Whether the program said so. It may not have only when it was never told to start. */
  sure: Schema.Boolean,
});
type Stopped = typeof Stopped.Type;

const UNSURE = "The program never confirmed that it stopped, but it was never told to start";

const clock = () => Date.now();

/** Money as far as anyone follows it: up to the next whole cent. */
const cents = (micros: number) => dollars(Math.ceil(micros / 10_000) * 10_000);
const time = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  if (minutes === 0) return count(Math.round(seconds), "second", "seconds");
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  return [
    ...(hours === 0 ? [] : [count(hours, "hour", "hours")]),
    ...(rest === 0 ? [] : [count(rest, "minute", "minutes")]),
  ].join(" ");
};
/** A name or title in a sentence: on one line, nothing in it unseen. */
const line = (text: string) => spelled(text).replace(/\s+/g, " ").trim();

const DOING = {
  train: "Training",
  load: "Loading the model",
  score: "Scoring",
  unload: "Unloading the model",
  report: "Writing the report",
} satisfies Record<program.Phase, string>;
const DID = {
  train: "Trained",
  load: "Loaded",
  score: "Scored",
  unload: "Unloaded",
  report: "Wrote the report",
} satisfies Record<program.Phase, string>;
const RESULTS = {
  improvement: "Better",
  insufficient: "Not enough to say",
  worse: "Worse",
} satisfies Record<program.Report["verdict"], string>;

/** The apps keep this much of what a run came to. */
const ENDING_MOST = 200;
const MORE = " Its last step has more of the report.";
/** What a run came to, with its report as far as whole lines of it fit. */
const ending = (ended: {
  readonly result: string;
  readonly cost: string;
  readonly time: string;
  readonly report: ReadonlyArray<string>;
}) => {
  const start = `${ended.result}. It cost ${ended.cost} and took ${ended.time}.`;
  const lines = ended.report.map((said) => ` ${said.replace(/[.\s]+$/, "")}.`);
  const all = start + lines.join("");
  if (all.length <= ENDING_MOST) return all;
  let text = start;
  for (const said of lines) {
    if (text.length + said.length + MORE.length > ENDING_MOST) break;
    text += said;
  }
  return text + MORE;
};

type Working = Extract<program.Go, { state: "working" }>;
const progress = (at: Working | null) =>
  at === null
    ? "Starting the training"
    : `${DOING[at.phase]}${at.of === 0 ? "" : `: ${at.done.toLocaleString("en-US")} of ${at.of.toLocaleString("en-US")}`}, ${cents(at.charged_micro_usd)} so far`;

const unwell = (error: unknown) =>
  Effect.as(Effect.logWarning("A paid experiment couldn't go on for now", error), undefined);
/** `effect`, with any failure of it logged and undefined in its place: money may flow meanwhile. */
const safely = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catch(unwell), Effect.catchDefect(unwell));

/** Whether the program may still be asked for run `id`, which nothing ended or began to stop. */
const mayAsk = Effect.fn("paidExperiment.mayAsk")(function* (id: string) {
  const mark = yield* markOf(id).get;
  if (Option.isNone(mark) || mark.value.stopping !== null) return false;
  return (yield* runs({ workflow: program.PAID, status: GOING })).some((one) => one.id === id);
});

const NOTICES = {
  running: "A paid experiment hasn't stopped and may still be costing money",
  stopping: "A paid experiment that never started hasn't finished stopping",
  stopped: "The paid experiment that didn't stop has stopped now",
  above: "The training provider's bill is above the project's own record",
  unread: "The training provider's bill couldn't be read for three days",
} as const;
const Notice = Schema.Struct({
  kind: Schema.Literals(["running", "stopping", "stopped", "above", "unread"]),
  project: Schema.String,
  /** The experiment it is about, by its title. */
  experiment: Schema.optional(Schema.String),
  charged: Schema.optional(Schema.Number),
  billed: Schema.optional(Schema.Number),
  recorded: Schema.optional(Schema.Number),
});
type Notice = typeof Notice.Type;
const NOTICE = "notice";

const sum = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const sums = (bill: Pick<Notice, "billed" | "recorded">) =>
  bill.billed === undefined || bill.recorded === undefined
    ? undefined
    : `the bill is ${dollars(bill.billed)} and the record ${dollars(bill.recorded)}`;

const noticeBody = (notice: Notice, times: Times) => {
  const said = sums(notice);
  const text = {
    running: `Its program was asked to stop, and for ${lasting(times.alarm / 1000)} it hasn't said that everything is stopped and unloaded. V3 Studio goes on asking, and tells you once it has stopped. To be sure sooner, look at the training provider's own page and end there what still runs.`,
    stopping: `Its program was never told to start, so nothing was charged. But for ${lasting(times.alarm / 1000)} it has said that it is still stopping, and until it is done no other paid experiment starts and V3 Studio can't be updated. V3 Studio goes on asking, and tells you once it has stopped.`,
    stopped: `Its program says that everything is stopped and unloaded, so it costs nothing more.${notice.charged === undefined ? "" : ` ${cents(notice.charged)} was charged in all.`}`,
    above: `${said === undefined ? "It bills more than the project has on record" : `${said[0]!.toUpperCase()}${said.slice(1)}`}, so something was charged that the project doesn't know of. No paid experiment of this project starts until the two agree again.`,
    unread:
      "V3 Studio looks once a day whether the bill is above the project's own record, and got no bill to compare for three days. It goes on looking.",
  }[notice.kind];
  return [
    `The project: ${line(notice.project)}`,
    text,
    ...(notice.experiment === undefined ? [] : ["The experiment:", written(notice.experiment)]),
  ].join("\n\n");
};

const Look = Schema.Struct({
  /** When the bill was last read, or first looked for. */
  read: Schema.Number,
  /** What the owner was told of it since it was last fine. */
  told: Schema.NullOr(Schema.Literals(["above", "unread"])),
});

export const paidExperiments = (times: Times = TIMES) => {
  const notices = workflow(
    "paid-experiment-notice",
    {
      version: 1,
      title: "A word on paid experiments",
      description: "Tells the owner what a paid experiment or its bill needs them to know.",
      outcome: () => "Told",
      payload: Notice,
      asks: { [NOTICE]: "About a paid experiment" },
      listed: "background",
    },
    Effect.fn(function* (notice) {
      yield* title(NOTICES[notice.kind]);
      yield* ask(NOTICE, {
        kind: NOTICE,
        title: NOTICES[notice.kind],
        label: { title: "Telling the owner" },
        choices: ["I've seen it"],
        data: { body: noticeBody(notice, times) },
      });
    }),
  );
  /** Tells the owner, once by what it is `about`. */
  const tell = (about: string, notice: Notice) =>
    start(notices, notice, { key: keys.paidNotice(about) });

  /** Notes what a look at `project`'s bill found, undefined for none, and tells the owner of it. */
  const looked = Effect.fn("paidExperiment.looked")(function* (
    project: string,
    bill: program.Bill | undefined,
  ) {
    const entry = store.entry(keys.paidBill(project), Look);
    const before = Option.getOrUndefined(yield* entry.get);
    const now = clock();
    // The same notice for a step tried again: `read` moves only as this ends.
    const once = (kind: "above" | "unread") => `bill/${project}/${kind}/${before?.read ?? 0}`;
    if (bill?.state === "fine") {
      yield* entry.set({ read: now, told: null });
      return null;
    }
    if (bill?.state === "above") {
      if (before?.told === "above") {
        yield* entry.set({ read: now, told: "above" });
        return null;
      }
      const [billed, recorded] = [sum(bill.billed_micro_usd), sum(bill.recorded_micro_usd)];
      yield* tell(once("above"), {
        kind: "above",
        project,
        ...(billed === undefined ? {} : { billed }),
        ...(recorded === undefined ? {} : { recorded }),
      });
      yield* entry.set({ read: now, told: "above" });
      return "above" as const;
    }
    if (before === undefined) {
      yield* entry.set({ read: now, told: null });
      return null;
    }
    if (before.told === "unread" || now - before.read < UNREAD) return null;
    yield* tell(once("unread"), { kind: "unread", project });
    yield* entry.set({ read: before.read, told: "unread" });
    return "unread" as const;
  });

  /**
   * Asks the program to stop until it says it has, whatever happens meanwhile: it never fails, and
   * ends without that only where the program was never told to start. Without a mark there is
   * nothing to stop.
   */
  const stopAll = Effect.fn("paidExperiment.stopAll")(function* (id: string) {
    const mark = markOf(id);
    const charge = store.entry(keys.paidCharged(id), Stopped);
    const before = Effect.map(charge.get, (one) =>
      Option.getOrElse(one, (): Stopped => ({ charged: null, sure: true })),
    );
    const settle = Effect.fn("paidExperiment.settle")(function* (stopped: Stopped) {
      yield* store.transaction(Effect.andThen(charge.set(stopped), mark.delete));
      return stopped;
    });
    const began = performance.now();
    let why: string | null = null;
    let whySince = began;
    let heard = began;
    const once = Effect.gen(function* () {
      const found = yield* mark.get;
      if (Option.isNone(found)) return yield* before;
      let own = found.value;
      if (own.program === null) return yield* settle({ charged: null, sure: true });
      if (own.stopping === null) {
        own = { ...own, stopping: clock() };
        yield* mark.set(own);
      }
      const got = yield* program.answerOf(
        { project: own.project, program: own.program!, cwd: own.folder, ms: times.answer },
        ["stop", own.folder],
        program.Stop,
      );
      const about = { project: own.project, experiment: own.title };
      if (got !== undefined && "answer" in got && got.answer.state === "stopped") {
        const charged = got.answer.charged_micro_usd;
        // By the notice itself: a kill can come after it and before the mark says so.
        const cards = yield* runs({ keyPrefix: keys.paidNotice(`${id}/running`) });
        if (cards.length > 0) {
          // Cancelled, not withdrawn: after a restart it may not have asked yet, and never may now.
          for (const card of cards) yield* cancel(card.id, "It has stopped");
          yield* tell(`${id}/stopped`, { kind: "stopped", ...about, charged });
        }
        return yield* settle({ charged, sure: true });
      }
      const working = got !== undefined && "answer" in got;
      if ((own.went || working) && !own.told && clock() - own.stopping! >= times.alarm) {
        yield* tell(`${id}/running`, { kind: own.went ? "running" : "stopping", ...about });
        yield* mark.set({ ...own, told: true });
      }
      const now = performance.now();
      if (working) heard = now;
      const said = got !== undefined && "broken" in got ? got.broken : null;
      if (said !== why) whySince = now;
      why = said;
      // Never told to start, it can't have charged anything, so one that can't run holds nothing up
      // for long; but the owner was promised word of its stop once told of it.
      const over = (why !== null && now - whySince >= times.same) || now - heard >= times.silent;
      return over && !own.went && !own.told
        ? yield* settle({ charged: null, sure: false })
        : undefined;
    });
    for (;;) {
      const stopped = yield* safely(once);
      if (stopped !== undefined) return stopped;
      const gone = performance.now() - began;
      yield* Effect.sleep(
        gone < times.alarm ? times.every : gone < 4 * times.alarm ? times.later : times.muchLater,
      );
    }
  });

  /** Asks the program until `until` holds of its answer, for one step of the run. */
  const poll = Effect.fn("paidExperiment.poll")(function* <A>(
    id: string,
    at: { readonly first: boolean; readonly quiet: Quiet | null; readonly same: number },
    once: Effect.Effect<program.Answered<A>>,
    until: (answer: A) => boolean,
  ) {
    const began = performance.now();
    let last: A | null = null;
    // Time while the server was down counts for nothing: nobody asked.
    let quiet =
      at.quiet === null
        ? null
        : { since: began - at.quiet.ms, why: at.quiet.why, whySince: began - at.quiet.whyMs };
    for (let first = at.first; ; first = false) {
      if (!first) yield* Effect.sleep(times.every);
      const asking = performance.now();
      const got = yield* safely(
        Effect.flatMap(
          mayAsk(id),
          (may): Effect.Effect<program.Answered<A> | { readonly over: true }> =>
            may ? once : Effect.succeed({ over: true }),
        ),
      );
      const now = performance.now();
      if (got !== undefined && "over" in got) return { kind: "over" } satisfies Asked<A>;
      if (got !== undefined && "refused" in got) {
        return { kind: "refused", why: got.refused } satisfies Asked<A>;
      }
      if (got !== undefined && "answer" in got) {
        if (until(got.answer)) return { kind: "answer", answer: got.answer } satisfies Asked<A>;
        last = got.answer;
        quiet = null;
      } else {
        const why = got?.broken ?? null;
        quiet = {
          since: quiet?.since ?? asking,
          why,
          whySince: quiet !== null && quiet.why === why ? quiet.whySince : asking,
        };
        const ms = now - quiet.since;
        if (ms >= times.silent || (why !== null && now - quiet.whySince >= at.same)) {
          return { kind: "silent", why, ms } satisfies Asked<A>;
        }
      }
      if (now - began >= times.step) {
        return {
          kind: "more",
          last,
          quiet:
            quiet === null
              ? null
              : { ms: now - quiet.since, why: quiet.why, whyMs: now - quiet.whySince },
        } satisfies Asked<A>;
      }
    }
  });

  const silence = (got: { readonly why: string | null; readonly ms: number }) =>
    got.why === null
      ? `the project's program gave no usable answer for ${time(got.ms / 1000)}`
      : `the project's program can't run on the server, and says why: “${got.why}”`;

  workflow(
    program.PAID,
    {
      version: 1,
      title: "Paid experiment",
      description:
        "Trains and scores a project's experiment with real money, up to what you said yes to, and always stops it.",
      outcome: ending,
      payload: program.PaidRun,
      returns: Schema.Struct({
        result: Schema.String,
        cost: Schema.String,
        time: Schema.String,
        report: Schema.Array(Schema.String),
      }),
      // No `concurrency`: a run that pauses gives its place to the next one, which would then wait
      // for it to stop while it waits for that place. The turn below holds what one at a time takes.
      // A step fails only where this server can't keep what it did. Something may cost money
      // then, so it is tried again soon, for a day.
      resumeAfter: Array.from({ length: 288 }, () => "5 minutes" as const),
      experiment: (asks) => {
        program.checked(program.paidOf(asks.project), asks.settings);
        const most = dollars(asks.most_micro_usd);
        return {
          project: asks.project,
          micros: asks.most_micro_usd,
          stops: [
            "once training and scoring are done",
            `if its exact price turns out above ${most}, before anything is charged`,
            `before it would cost more than ${most}`,
            "when the project's own program refuses it or fails",
            `after ${lasting(times.silent / 1000)} without a usable answer from that program`,
          ],
          note: "This is real money, paid to the training provider the project uses.",
        };
      },
      steps: ({ name, status }) =>
        name === "onEnd"
          ? { title: "Stopping and unloading", bookkeeping: status === "completed" }
          : undefined,
      onEnd: (_, end) =>
        Effect.flatMap(stopAll(end.id), ({ sure }) =>
          // A cancelled run's cleanup can say something on its page only by failing.
          sure || end.outcome !== "cancelled"
            ? Effect.void
            : Effect.fail(new Error(`${UNSURE}, so nothing was charged`)),
        ),
    },
    Effect.fn(function* (payload, run) {
      const most = payload.most_micro_usd;
      yield* title(`Paid experiment: ${line(payload.title)}`);
      const approved = yield* step(
        "approved",
        { returns: Schema.Boolean, label: { title: "Checking your Yes", ...kept } },
        Effect.gen(function* () {
          const own = (yield* runs({ workflow: program.PAID, status: GOING })).find(
            (one) => one.id === run.id,
          );
          if (own === undefined) return false;
          const yes = yield* store.entry(keys.experimentApproved(own.key), program.PaidRun).get;
          return Option.isSome(yes) && NodeUtil.isDeepStrictEqual(yes.value, payload);
        }),
      );
      if (!approved) {
        return yield* stop(
          "Not started: only your Yes to a card of the project's dispatcher starts a paid experiment. Nothing was charged.",
        );
      }

      for (let n = 1; ; n++) {
        const mine = yield* step(
          `turn/${n}`,
          {
            returns: Schema.Boolean,
            label: {
              title:
                n === 1
                  ? "Checking that no other paid experiment is going"
                  : "Waiting until the other paid experiment has stopped",
              bookkeeping: { onceDone: true },
            },
          },
          // The one before may have ended with its cleanup still under way.
          store.transaction(
            Effect.gen(function* () {
              const going = yield* store.entries(keys.PAID_AT_WORK, Mark);
              if (going.some((one) => one.value.run !== run.id)) return false;
              if (going.length === 0) {
                yield* markOf(run.id).set({
                  run: run.id,
                  title: payload.title,
                  project: payload.project,
                  folder: "",
                  program: null,
                  went: false,
                  stopping: null,
                  told: false,
                });
              }
              return true;
            }),
          ),
        );
        if (mine) break;
        yield* sleep(`turn/${n}/rest`, times.step, {
          label: {
            title: "Waiting until the other paid experiment has stopped",
            bookkeeping: { onceDone: true },
          },
        });
      }

      const prepared = yield* within(
        BUILD_POOL,
        { limit: 1 },
        step(
          "prepare",
          {
            returns: Schema.Union([
              Schema.Struct({ program: Schema.String, folder: Schema.String }),
              Schema.Struct({ failed: Schema.String }),
            ]),
            label: {
              title: "Getting the project's program ready",
              outcome: (made) => ("failed" in made ? `It isn't ready: ${made.failed}` : undefined),
              bookkeeping: { onceDone: (made) => !("failed" in made) },
            },
          },
          Effect.gen(function* () {
            const paid = yield* Effect.try({
              try: () => {
                const now = program.paidOf(payload.project);
                program.checked(now, payload.settings);
                return now;
              },
              catch: () =>
                new Error("the server's settings for it have changed since you were asked"),
            });
            const at = yield* program.built(paid);
            const folder = program.folderOf(paid, run.id);
            yield* Effect.try({
              try: () => program.writePlan(folder, payload.settings),
              catch: () => new Error("its folder on the server couldn't be written"),
            });
            return { program: at, folder };
          }).pipe(
            Effect.catch((error) => Effect.succeed({ failed: error.message })),
            // Last: from here on the program may be asked something, so it is to be stopped.
            Effect.tap((made) =>
              "failed" in made
                ? Effect.void
                : markOf(run.id).update((mark) =>
                    Option.isNone(mark) ? undefined : { ...mark.value, ...made },
                  ),
            ),
          ),
        ),
      );
      if ("failed" in prepared) {
        return yield* stop(
          `Not started: the project's program isn't ready, as ${prepared.failed}. Nothing was charged.`,
        );
      }
      const at = {
        project: payload.project,
        program: prepared.program,
        cwd: prepared.folder,
        ms: times.answer,
      };

      const stopping = step(
        "stop",
        {
          returns: Stopped,
          label: {
            title: "Stopping and unloading",
            outcome: (done) =>
              done.sure
                ? `Stopped and unloaded${done.charged === null ? "" : `, ${cents(done.charged)} in all`}`
                : UNSURE,
          },
        },
        stopAll(run.id),
      );
      /** The most it was ever said to have charged: no later word may make that less. */
      let seen = 0;
      const over = (charged: number) =>
        charged > most ? `, more than the ${dollars(most)} you said yes to` : "";
      /** Ends the run without a result, once all is stopped, with what it cost. */
      const end = Effect.fn("paidExperiment.end")(function* (why: string) {
        const { charged: last, sure } = yield* stopping;
        const charged = Math.max(seen, last ?? 0);
        const paid =
          charged === 0 ? "Nothing was charged." : `${cents(charged)} was charged${over(charged)}.`;
        const unsure = sure ? "" : ` ${UNSURE}.`;
        return yield* stop(`${why.replace(/[.\s]+$/, "")}. ${paid}${unsure}`);
      });

      /** One command, asked step after step until it is answered. */
      const until = Effect.fn("paidExperiment.until")(function* <A, I>(
        name: string,
        returns: Codec<A, I>,
        args: ReadonlyArray<string>,
        done: (answer: A) => boolean,
        words: {
          readonly title: string;
          readonly outcome: (
            answer: A,
          ) => string | { readonly text: string; readonly points: ReadonlyArray<string> };
        },
      ) {
        let quiet = null as Quiet | null;
        for (let n = 1; ; n++) {
          const got: Asked<A> = yield* step(
            `${name}/${n}`,
            {
              returns: asked(returns) as unknown as Codec<Asked<A>, unknown>,
              label: {
                title: words.title,
                outcome: (value) =>
                  value.kind === "answer"
                    ? words.outcome(value.answer)
                    : value.kind === "refused"
                      ? `The project's program refused: “${value.why}”`
                      : value.kind === "silent"
                        ? `Gave up, as ${silence(value)}`
                        : undefined,
                bookkeeping: { onceDone: (value) => value.kind === "more" },
              },
            },
            poll(
              run.id,
              { first: n === 1, quiet, same: times.same },
              program.answerOf(at, args, returns, true),
              done,
            ),
          );
          if (got.kind !== "more") return got;
          quiet = got.quiet;
        }
      });

      const bill = yield* until("bill", program.Bill, ["bill"], () => true, {
        title: "Comparing the training provider's bill with the project's record",
        outcome: (answer) =>
          answer.state === "fine"
            ? "The bill fits the project's record"
            : answer.state === "above"
              ? "The bill is above the project's record"
              : "The bill can't be read now; it is looked at again every day",
      });
      if (bill.kind === "over") return yield* end("It was ended");
      if (bill.kind === "refused") {
        return yield* end(`Not started: the project's program refused: “${bill.why}”`);
      }
      if (bill.kind !== "answer") return yield* end(`Not started: ${silence(bill)}`);
      yield* step(
        "bill/kept",
        { returns: Schema.Void, label: { title: "Noting what the bill said", ...kept } },
        Effect.asVoid(looked(payload.project, bill.answer)),
      );
      if (bill.answer.state === "above") {
        const [billed, recorded] = [
          sum(bill.answer.billed_micro_usd),
          sum(bill.answer.recorded_micro_usd),
        ];
        const said =
          billed === undefined || recorded === undefined ? undefined : sums({ billed, recorded });
        return yield* end(
          `Not started: the training provider's bill is above the project's own record${said === undefined ? "" : ` (${said})`}`,
        );
      }

      const plan = yield* until(
        "plan",
        program.Plan,
        ["plan", prepared.folder, "--most", `${most}`],
        (answer) => answer.state === "ready",
        {
          title: "Working out the exact price",
          outcome: (answer) =>
            answer.state === "ready"
              ? {
                  text: `It costs at most ${dollars(answer.most_micro_usd)}`,
                  points: [`How it is judged: ${program.shown(answer.rule)}`],
                }
              : "",
        },
      );
      if (plan.kind === "over") return yield* end("It was ended");
      if (plan.kind === "refused") {
        return yield* end(`Not started: the project's program refused it: “${plan.why}”`);
      }
      if (plan.kind !== "answer") return yield* end(`Not started: ${silence(plan)}`);
      if (plan.answer.state !== "ready") return yield* end("Not started");
      const { digest, most_micro_usd: price } = plan.answer;
      if (price > most) {
        return yield* end(
          `Not started: it could cost ${dollars(price)}, more than the ${dollars(most)} you said yes to`,
        );
      }

      const go = program.answerOf(
        at,
        ["go", prepared.folder, "--plan", digest, "--most", `${most}`],
        program.Go,
        true,
      );
      let now = null as Working | null;
      let quiet = null as Quiet | null;
      for (let n = 1; ; n++) {
        const before = now;
        const got: Asked<program.Go> = yield* step(
          `go/${n}`,
          {
            returns: asked(program.Go) as unknown as Codec<Asked<program.Go>, unknown>,
            label: {
              title: progress(before),
              outcome: (value) => {
                if (value.kind === "refused") {
                  return `The project's program refused to go on: “${value.why}”`;
                }
                if (value.kind === "silent") return `Gave up, as ${silence(value)}`;
                if (value.kind !== "answer") return undefined;
                if (value.answer.state === "failed") {
                  return `It failed: “${program.shown(value.answer.why)}”`;
                }
                const { answer } = value;
                const charged =
                  answer.state === "done"
                    ? answer.report.charged_micro_usd
                    : answer.charged_micro_usd;
                return before === null
                  ? answer.state === "done"
                    ? "Trained and scored"
                    : undefined
                  : `${DID[before.phase]}, ${cents(charged)} so far`;
              },
              bookkeeping: {
                onceDone: (value) =>
                  value.kind === "more" ||
                  (value.kind === "answer" &&
                    value.answer.state === "working" &&
                    (before === null || value.answer.phase === before.phase)),
              },
            },
          },
          Effect.andThen(
            // Kept before the program is first told to start: from then on only its own word that
            // it stopped ends the run.
            n > 1
              ? Effect.void
              : markOf(run.id).update((mark) =>
                  Option.isNone(mark) ? undefined : { ...mark.value, went: true },
                ),
            poll(
              run.id,
              { first: n === 1, quiet, same: times.silent },
              go,
              (answer) =>
                answer.state !== "working" ||
                answer.phase !== before?.phase ||
                answer.charged_micro_usd > most,
            ),
          ),
        );
        if (got.kind === "more") {
          quiet = got.quiet;
          if (got.last?.state === "working") {
            now = got.last;
            seen = Math.max(seen, now.charged_micro_usd);
          }
          continue;
        }
        quiet = null;
        if (got.kind === "over") return yield* end("It was ended");
        if (got.kind === "refused") {
          return yield* end(`Stopped: the project's program refused to go on: “${got.why}”`);
        }
        if (got.kind === "silent") return yield* end(`Stopped: ${silence(got)}`);
        const answer = got.answer;
        seen = Math.max(
          seen,
          answer.state === "done" ? answer.report.charged_micro_usd : answer.charged_micro_usd,
        );
        if (answer.state === "failed") {
          return yield* end(`It failed: “${program.shown(answer.why)}”`);
        }
        if (answer.state === "done") {
          const { charged } = yield* stopping;
          return yield* step(
            "report",
            {
              returns: Schema.Struct({
                result: Schema.String,
                cost: Schema.String,
                time: Schema.String,
                report: Schema.Array(Schema.String),
              }),
              label: {
                title: "Keeping the report",
                outcome: (told) => ({
                  text: `${told.result}, for ${told.cost}`,
                  points: told.report,
                }),
              },
            },
            Effect.gen(function* () {
              const { verdict, lines, seconds } = answer.report;
              const report = program.shownLines(lines);
              const cost = Math.max(seen, charged ?? 0);
              yield* store
                .entry(keys.experimentReport(run.id), Schema.Array(Schema.String))
                .set(report);
              return {
                result: RESULTS[verdict],
                cost: `${cents(cost)}${over(cost)}`,
                time: time(seconds),
                report,
              };
            }),
          );
        }
        if (answer.charged_micro_usd > most) {
          return yield* end(
            `Stopped: it was charged more than the ${dollars(most)} you said yes to`,
          );
        }
        now = answer;
      }
    }),
  );

  const paying = () =>
    Object.entries(loadMachine()?.projects ?? {})
      .filter(([, entry]) => entry.paid !== undefined)
      .map(([name]) => name);
  workflow(
    "paid-experiment-bill",
    {
      version: 1,
      title: "Look at the training bill",
      description:
        "Once a day, compares the training provider's bill with the project's own record, and tells you if it is above.",
      outcome: (told: string) => told,
      payload: T3.Tick,
      returns: Schema.String,
      listed: "background",
      // With no project that pays for training there is nothing to look at.
      triggers: paying().length === 0 ? [] : [T3.daily("09:00")],
    },
    Effect.fn(function* () {
      const names = yield* step(
        "projects",
        {
          returns: Schema.Array(Schema.String),
          label: { title: "Reading which projects pay for training", ...kept },
        },
        Effect.sync(paying),
      );
      const told: Array<string> = [];
      for (const name of names) {
        const said = yield* step(
          `bill/${name}`,
          {
            returns: Schema.NullOr(Schema.Literals(["above", "unread"])),
            label: {
              title: `Comparing the bill with ${name}'s record`,
              outcome: (value) => (value === null ? undefined : `Told you: ${NOTICES[value]}`),
            },
          },
          Effect.gen(function* () {
            const found = yield* safely(
              Effect.gen(function* () {
                const paid = yield* Effect.try({
                  try: () => program.paidOf(name),
                  catch: program.failure,
                });
                const at = {
                  project: name,
                  program: yield* program.built(paid),
                  cwd: paid.data,
                  ms: times.answer,
                };
                for (let ask = 1; ; ask++) {
                  const got = yield* program.answerOf(at, ["bill"], program.Bill);
                  if (got !== undefined && "answer" in got) return got.answer;
                  if (ask === 3) return undefined;
                  yield* Effect.sleep(times.every);
                }
              }),
            );
            return yield* looked(name, found);
          }),
        ).pipe((look) => within(BUILD_POOL, { limit: 1 }, look));
        if (said !== null) told.push(`${NOTICES[said]} (${name})`);
      }
      if (told.length === 0) return yield* skip("Nothing about the bill to tell");
      return told.join("; ");
    }),
  );
};
