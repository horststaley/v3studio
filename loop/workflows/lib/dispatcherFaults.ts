// A project's dispatcher settles faults that Aristotle's nightly reviews found: as a ticket, as turned
// down by the owner, or as no fault. Until then each is kept and told to it again, as no later night
// finds it again. The server's `t3_dispatch` starts one of these runs and waits for what it says.
import * as keys from "./keys.ts";
import { AS, Known, settle } from "./night.ts";
import { listing } from "./proof.ts";

const { workflow, step, stop, issues, store } = T3;
type IssueDetail = typeof T3.IssueDetail.Type;
type Acting = { readonly name: string; readonly project: string };
/** What a workflow's body may use. */
type InRun = ReturnType<typeof T3.sleep> extends Effect.Effect<void, never, infer R> ? R : never;

export const dispatcherFaults = (the: {
  /** The entry whose dispatcher is on and going for a V3 Studio project, as the run's first step. */
  readonly acting: (asked: {
    readonly projectId: string;
  }) => Effect.Effect<Acting | null, never, InRun>;
  readonly ownTicket: (
    who: Acting,
    ticket: { readonly project: string; readonly url: string },
    detail: IssueDetail,
  ) => ReturnType<typeof issues.bound>;
  /** Said when there is none. */
  readonly off: string;
}) =>
  workflow(
    "loop-dispatcher-settle",
    {
      version: 1,
      title: "Faults to settle",
      description: "Keeps what a project's dispatcher made of faults Aristotle's nights found.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        faults: Schema.Array(Schema.Number),
        as: Schema.Literals(AS),
        /** The ticket's web address, or why. */
        text: Schema.String,
      }),
      listed: "background",
    },
    Effect.fn(function* ({ projectId, faults, as, text }) {
      const who = yield* the.acting({ projectId });
      if (who === null) return yield* stop(the.off);
      const done = yield* step(
        "settle",
        {
          returns: Schema.Union([
            Schema.Struct({ refused: Schema.String }),
            Schema.Struct({
              done: Schema.Array(Schema.Number),
              unknown: Schema.Array(Schema.Number),
            }),
          ]),
          retry: { times: 2, schedule: Schedule.exponential("1 second") },
          label: { title: "Settling the faults" },
        },
        Effect.gen(function* () {
          if (as === "ticket") {
            const ticket = { project: who.project, url: text };
            const detail = yield* issues.read(ticket);
            if (!(yield* the.ownTicket(who, ticket, detail))) {
              return { refused: `${detail.displayKey} isn't one of your project's tickets` };
            }
          }
          const at = yield* Effect.sync(Date.now);
          const known = store.entry(keys.nightFaults(who.name), Known);
          return yield* store.transaction(
            Effect.gen(function* () {
              const held = Option.getOrElse(yield* known.get, (): Known => ({ faults: {} }));
              const { next, done, unknown } = settle(held, faults, { as, text, at });
              if (done.length > 0) yield* known.set(next);
              return { done, unknown };
            }),
          );
        }),
      );
      if ("refused" in done) return yield* stop(`Nothing is settled: ${done.refused}`);
      const none =
        done.unknown.length === 0
          ? ""
          : `No open fault has ${done.unknown.length === 1 ? "the number" : "any of the numbers"} ${listing(done.unknown.map(String))}`;
      if (done.done.length === 0) return yield* stop(none);
      const settled = `Settled ${done.done.length === 1 ? "fault" : "faults"} ${listing(done.done.map(String))} as ${as === "ticket" ? "a ticket" : as}`;
      return { text: none === "" ? settled : `${settled}. ${none}` };
    }),
  );
