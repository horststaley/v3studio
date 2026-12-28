// The cards a project's dispatcher puts before the owner: how a newer one takes an older one's
// place, and how one that got no answer ended.
import type { Listed } from "./wakes.ts";

const { step, stop, runs, withdraw, questionEnd } = T3;
type Issue = typeof T3.Issue.Type;
interface Card {
  readonly run: string;
  readonly name: string;
}
const PROPOSALS = ["proposal", "close", "site", "experiment"] as const;

/** Who the server says took a card back when the dispatcher did (`cards.ts` of `t3_dispatch`). */
const DISPATCHER = "the project's dispatcher";
/** Why a run takes a card back, which the card's own run goes by. */
const REPLACED = "The dispatcher put up a newer card in its place";
const ANSWERED_FIRST = "The owner had already answered the card it was to replace";
const REFUSED_FIRST = "The owner had already said no to the card it was to replace";

/** How a run ends whose card the dispatcher took back itself, which wakes it for none of them. */
const TOOK_BACK = "The dispatcher took it back before the owner answered";
const GAVE_WAY = `${REPLACED} before the owner answered`;
export const tookBack = (run: Pick<Listed, "status" | "detail">) =>
  run.status === "stopped" && (run.detail === TOOK_BACK || run.detail === GAVE_WAY);

/** The open proposal a new one takes the place of, as the server found it: its run and question. */
export const Replaces = Schema.optional(
  Schema.Struct({
    run: Schema.String,
    question: Schema.Literals(PROPOSALS),
  }),
);

/** How often, and how many times, a run looks whether its own card is up yet. */
const LOOK_EVERY = "100 millis";
const LOOKS = 600;

/**
 * Takes back `card`, which run `id` replaces; when it `follows`, also the card that took its place
 * meanwhile. Says why run `id`'s own card must go instead, if the owner answered one of them first,
 * and not before `since`.
 */
const takeOver = Effect.fn("takeOver")(function* (
  id: string,
  card: Card,
  { follows, since }: { readonly follows: boolean; readonly since: string | undefined },
) {
  for (let old = card; ;) {
    if ((yield* withdraw({ ...old, reason: REPLACED })) === "withdrawn") return undefined;
    const end = yield* questionEnd(old);
    if (end.state === "answered") {
      if (since !== undefined && end.at !== null && end.at < since) return undefined;
      return end.choice === "No" ? REFUSED_FIRST : ANSWERED_FIRST;
    }
    if (end.state !== "withdrawn") return undefined;
    // It was itself to replace one the owner answered first.
    if (end.reason === ANSWERED_FIRST || end.reason === REFUSED_FIRST) return end.reason;
    const by = end.by.replace(/^run /, "");
    if (!follows || end.reason !== REPLACED || by === id || by === old.run) return undefined;
    // Another card took its place at the same moment, so that one is the one to take back.
    const names = yield* Effect.filter(PROPOSALS, (name) =>
      Effect.map(questionEnd({ run: by, name }), ({ state }) => state !== "none"),
    );
    if (names[0] === undefined) return undefined;
    old = { run: by, name: names[0] };
  }
});

/**
 * Asks with `card`, the question `name` of `run`, and once it is up takes back the one it replaces,
 * and every older open card to change the same ticket. An answer to one of those that came first
 * stands, and this card goes; answered as well, it counts only after a No.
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
  const [answer, counts] = yield* Effect.all(
    [
      card,
      step(
        "in-place",
        {
          // Whether an answer to this card counts.
          returns: Schema.Boolean,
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
            return true;
          }
          const older = [
            ...(replaces === undefined ? [] : [{ run: replaces.run, name: replaces.question }]),
            ...(at === -1 ? [] : same.slice(at + 1)).map((one) => ({ run: one.id, name })),
          ];
          for (const one of older) {
            const reason = yield* takeOver(run.id, one, {
              // Of cards to change one ticket the newest stays, so none goes after what replaced it.
              follows: changes === undefined,
              // One it doesn't name, answered before this run began, is no longer in its way.
              since: one.run === replaces?.run ? undefined : same[at]?.startedAt,
            });
            if (reason === undefined) continue;
            if ((yield* withdraw({ ...own, reason })) === "withdrawn") return true;
            const said = yield* questionEnd(own);
            return said.state !== "answered" || said.choice === "No" || reason === REFUSED_FIRST;
          }
          return true;
        }),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return counts ? answer : Option.none<A>();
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
      // Its answer counted for nothing.
      if (end.state === "answered") return "too late";
      if (end.state !== "withdrawn") return "ran out";
      if (end.by === DISPATCHER) return "took back";
      if (end.reason === REPLACED) return "gave way";
      return end.reason === ANSWERED_FIRST || end.reason === REFUSED_FIRST
        ? "too late"
        : "taken back";
    }),
  );
  if (how === "took back") return yield* stop(TOOK_BACK);
  if (how === "gave way") return yield* stop(GAVE_WAY);
  return {
    text:
      how === "ran out"
        ? says.ranOut
        : how === "too late"
          ? `Nothing was done: ${ANSWERED_FIRST.replace("The", "the")}`
          : says.takenBack,
  };
});
