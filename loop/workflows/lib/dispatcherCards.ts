// The cards a project's dispatcher puts before the owner: how a newer one takes an older one's
// place, and how one that got no answer ended.
import type { Listed } from "./wakes.ts";

const { step, stop, runs, withdraw, questionEnd } = T3;
type Issue = typeof T3.Issue.Type;

/** Who the server says took a card back when the dispatcher did (`cards.ts` of `t3_dispatch`). */
const DISPATCHER = "the project's dispatcher";
/** Why a run takes a card back, which the card's own run goes by. */
const REPLACED = "The dispatcher put up a newer card in its place";
const ANSWERED_FIRST = "The owner had already answered the card it was to replace";

/** How a run ends whose card the dispatcher took back itself, which wakes it for none of them. */
const TOOK_BACK = "The dispatcher took it back before the owner answered";
const GAVE_WAY = `${REPLACED} before the owner answered`;
export const tookBack = (run: Pick<Listed, "status" | "detail">) =>
  run.status === "stopped" && (run.detail === TOOK_BACK || run.detail === GAVE_WAY);

/** The open proposal a new one takes the place of, as the server found it: its run and question. */
export const Replaces = Schema.optional(
  Schema.Struct({
    run: Schema.String,
    question: Schema.Literals(["proposal", "close", "site", "experiment"]),
  }),
);

/** How often, and how many times, a run looks whether its own card is up yet. */
const LOOK_EVERY = "100 millis";
const LOOKS = 600;

/**
 * Asks with `card`, the question `name` of `run`, and once it is up takes back the one it replaces,
 * and every older open card to change the same ticket. If the owner answered one of those first,
 * that answer stands and this card is taken back instead; so is it when a newer one to change the
 * ticket is up already.
 */
export const inPlace = Effect.fn("inPlace")(function* <A, E, R>(
  run: { readonly id: string },
  name: string,
  card: Effect.Effect<Option.Option<A>, E, R>,
  asked: {
    readonly replaces?: typeof Replaces.Type;
    /** The ticket it would change, and the workflow and keys of the project's cards that do. */
    readonly changes?: {
      readonly ticket: Issue | string;
      readonly workflow: string;
      readonly keyPrefix: string;
    };
  },
) {
  const { replaces, changes } = asked;
  if (replaces === undefined && changes === undefined) return yield* card;
  const own = { run: run.id, name };
  const [answer] = yield* Effect.all(
    [
      card,
      step(
        "in-place",
        {
          returns: Schema.Void,
          label: { title: "Taking back the card it replaces", bookkeeping: true },
        },
        Effect.gen(function* () {
          const mine = yield* questionEnd(own).pipe(
            Effect.repeat({
              until: ({ state }) => state !== "none",
              schedule: Schedule.spaced(LOOK_EVERY),
              times: LOOKS,
            }),
          );
          if (mine.state === "none") return yield* Effect.fail(new Error("Its card isn't up"));
          // Newest first.
          const same =
            changes === undefined
              ? []
              : yield* runs({
                  workflow: changes.workflow,
                  keyPrefix: changes.keyPrefix,
                  subject: changes.ticket,
                  status: ["running", "waiting", "paused"],
                });
          const at = same.findIndex((one) => one.id === run.id);
          if (same.slice(0, Math.max(at, 0)).some((one) => one.question?.name === name)) {
            yield* withdraw({ ...own, reason: REPLACED });
            return;
          }
          const older = [
            ...(replaces === undefined ? [] : [{ run: replaces.run, name: replaces.question }]),
            ...(at === -1 ? [] : same.slice(at + 1)).map((one) => ({ run: one.id, name })),
          ];
          for (const one of older) {
            if ((yield* withdraw({ ...one, reason: REPLACED })) === "withdrawn") continue;
            if ((yield* questionEnd(one)).state !== "answered") continue;
            yield* withdraw({ ...own, reason: ANSWERED_FIRST });
            return;
          }
        }),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return answer;
});

/**
 * What a run says whose card got no answer: `ranOut` when its time was up, `takenBack` when someone
 * else took it back. One the dispatcher took back itself stops here.
 */
export const unanswered = Effect.fn("unanswered")(function* (
  run: { readonly id: string },
  name: string,
  says: { readonly ranOut: string; readonly takenBack: string },
) {
  const how = yield* step(
    "unanswered",
    {
      returns: Schema.Literals(["ran out", "took back", "gave way", "too late", "taken back"]),
      label: { bookkeeping: true },
    },
    Effect.map(questionEnd({ run: run.id, name }), (end) => {
      if (end.state !== "withdrawn") return "ran out";
      if (end.by === DISPATCHER) return "took back";
      if (end.reason === REPLACED) return "gave way";
      return end.reason === ANSWERED_FIRST ? "too late" : "taken back";
    }),
  );
  if (how === "took back") return yield* stop(TOOK_BACK);
  if (how === "gave way") return yield* stop(GAVE_WAY);
  return {
    text:
      how === "ran out"
        ? says.ranOut
        : how === "too late"
          ? "Taken back: the owner had already answered the card it was to replace"
          : says.takenBack,
  };
});
