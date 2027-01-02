// The cards a project's dispatcher puts before the owner: how a newer one takes an older one's
// place, and how one that got no answer ended.
import type { Listed } from "./wakes.ts";

const { step, stop, runs, withdraw, questionEnd } = T3;
type Issue = typeof T3.Issue.Type;
interface Card {
  readonly run: string;
  readonly name: string;
}
const PROPOSALS = ["proposal", "close", "site", "experiment", "update"] as const;

/** Who the server says took a card back when the dispatcher did (`cards.ts` of `t3_dispatch`). */
const DISPATCHER = "the project's dispatcher";
/** Why a run takes a card back, which the card's own run goes by. */
const REPLACED = "The dispatcher put up a newer card in its place";
const ANSWERED_FIRST = "The owner had already answered the card it was to replace";
const REFUSED_FIRST = "The owner had already said no to the card it was to replace";

/** How a run ends whose card the dispatcher took back itself, which wakes it for none of them. */
const TOOK_BACK = "The dispatcher took it back before the owner answered";
const GAVE_WAY = `${REPLACED} before the owner answered`;
/** How one ends that the owner said yes to only after a newer card to change the ticket was up. */
const NEWER_UP =
  "Nothing was done: a newer card to change this ticket was up when the owner answered";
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

/** Whether an answer is a no, in the words of any of these cards. */
const isNo = (choice: string | null) => choice === "No" || choice === "Not now";
const answeredFirst = (choice: string | null) => (isNo(choice) ? REFUSED_FIRST : ANSWERED_FIRST);

/**
 * Takes back the card a new one names; when it `follows`, also the card that took its place
 * meanwhile. Says why the new card, run `id`'s, must go instead, if the owner answered one first.
 */
const takeOver = Effect.fn("takeOver")(function* (id: string, card: Card, follows: boolean) {
  for (let old = card; ;) {
    if ((yield* withdraw({ ...old, reason: REPLACED })) === "withdrawn") return undefined;
    const end = yield* questionEnd(old);
    if (end.state === "answered") return answeredFirst(end.choice);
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
 * The same of an older card to change the ticket. Only an answer from `since` until the new card
 * went `up` counts: one before is over, and a later one does nothing.
 */
const takeOlder = Effect.fn("takeOlder")(function* (card: Card, since: string, up: string) {
  if ((yield* withdraw({ ...card, reason: REPLACED })) === "withdrawn") return undefined;
  const end = yield* questionEnd(card);
  return end.state === "answered" && end.at !== null && end.at >= since && end.at < up
    ? answeredFirst(end.choice)
    : undefined;
});

/** The ticket a card would change, and the workflow and keys of the project's cards that do. */
interface Changes {
  readonly ticket: Issue;
  readonly workflow: string;
  readonly keyPrefix: string;
}
/**
 * The runs with a card to change the ticket of run `id`'s: those begun after it, and those before
 * that weren't over when it `began`.
 */
const besides = Effect.fn("besides")(function* (id: string, changes: Changes | undefined) {
  const none: ReadonlyArray<string> = [];
  if (changes === undefined) return { newer: none, began: "", older: none };
  const { workflow, keyPrefix, ticket } = changes;
  // Newest first, over or not.
  const all = yield* runs({ workflow, keyPrefix, subject: ticket });
  const at = all.findIndex((one) => one.id === id);
  const began = all[at]?.startedAt;
  if (began === undefined) return { newer: none, began: "", older: none };
  return {
    newer: all.slice(0, at).map((one) => one.id),
    began,
    older: all
      .slice(at + 1)
      .filter(({ endedAt }) => endedAt === null || endedAt >= began)
      .map((one) => one.id),
  };
});
/** Whether the card of one of these runs was up, by `then` if given, and wasn't taken back. */
const upBy = Effect.fn("upBy")(function* (ids: ReadonlyArray<string>, name: string, then?: string) {
  for (const run of ids) {
    const end = yield* questionEnd({ run, name });
    if (end.state !== "open" && end.state !== "answered") continue;
    if (then === undefined || end.asked <= then) return true;
  }
  return false;
});

/**
 * Asks with `card`, the question `name` of `run`, and once it is up takes back the one it replaces,
 * and every older open card to change the same ticket. An answer to one of those that came first
 * stands, and this card goes; answered as well, it counts only after a No.
 */
export const inPlace = Effect.fn("inPlace")(function* <
  A extends { readonly choice: string; readonly answeredAt?: string },
  E,
  R,
>(
  run: { readonly id: string },
  name: string,
  card: Effect.Effect<Option.Option<A>, E, R>,
  asked: {
    readonly replaces?: typeof Replaces.Type;
    readonly changes?: Changes;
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
          // Taken back at once by anyone but a newer card, it leaves the older ones as they are.
          if (mine.state === "withdrawn" && mine.reason !== REPLACED) return true;
          const { newer, began, older } = yield* besides(run.id, changes);
          if (yield* upBy(newer, name)) {
            yield* withdraw({ ...own, reason: REPLACED });
            return true;
          }
          // Of cards to change one ticket the newest stays, so none goes after what replaced one, and
          // when each was up and answered decides, also of one it names.
          const looks = [
            ...(replaces === undefined || older.includes(replaces.run)
              ? []
              : [
                  takeOver(
                    run.id,
                    { run: replaces.run, name: replaces.question },
                    changes === undefined,
                  ),
                ]),
            ...older.map((one) =>
              takeOlder({ run: one, name }, one === replaces?.run ? "" : began, mine.asked),
            ),
          ];
          for (const look of looks) {
            const reason = yield* look;
            if (reason === undefined) continue;
            if ((yield* withdraw({ ...own, reason })) === "withdrawn") return true;
            const said = yield* questionEnd(own);
            return said.state !== "answered" || isNo(said.choice) || reason === REFUSED_FIRST;
          }
          return true;
        }),
      ),
    ],
    { concurrency: "unbounded" },
  );
  if (!counts) return Option.none<A>();
  // A newer card takes this one back, but the owner may have been quicker.
  const said = Option.getOrUndefined(answer);
  if (changes === undefined || said === undefined || isNo(said.choice)) return answer;
  const late = yield* step(
    "newer",
    { returns: Schema.Boolean, label: { title: "Looking for a newer card", bookkeeping: true } },
    Effect.flatMap(besides(run.id, changes), ({ newer }) => upBy(newer, name, said.answeredAt)),
  );
  return late ? yield* stop(NEWER_UP) : answer;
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
      label: { title: "Checking how the card ended", bookkeeping: true },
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
