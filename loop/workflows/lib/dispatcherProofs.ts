// What a project's dispatcher reads of its proofs on Aristotle, as its box has no login there: what
// the project's runs kept of them, and how they stand now, by the loop's own login. It only reads. Of
// another project's proofs it uses only when they went into which Aristotle project, and says nothing.
import * as aristotle from "./aristotle.ts";
import * as proof from "./proof.ts";
import { allRecords, allSends } from "./proofRecords.ts";
import { loadMachine } from "./projects.ts";
import type { ProofRecord } from "./schemas.ts";

const { workflow, step, stop } = T3;
/** What a run's own code may use. */
type InRun =
  ReturnType<Parameters<typeof T3.workflow>[2]> extends Effect.Effect<unknown, unknown, infer R>
    ? R
    : never;

/** How many of the proofs that changed last a look in brief gives, and how many it asks of at once. */
const SHOWN = 10;
const AT_ONCE = 4;

const Shown = Schema.Struct({
  runId: Schema.String,
  ticket: Schema.String,
  /** What it is of: a pull request's head, or the base branch before the build. */
  of: Schema.Literals(["pull request", "base branch"]),
  head: Schema.String,
  files: Schema.Array(Schema.String),
  state: Schema.Literals(["never started", "going", "paused", "ended", "not known"]),
  /** Why it is paused, never started, isn't known or doesn't count. */
  why: Schema.optional(Schema.String),
  /** When it was sent, if its run kept that, and when Aristotle last changed it, if it says. */
  sent: Schema.optional(Schema.String),
  updated: Schema.optional(Schema.String),
  /** Aristotle's own word for how it ended, such as COMPLETE. */
  ended: Schema.optional(Schema.String),
  page: Schema.optional(Schema.String),
  /** How many of its properties came out how. */
  found: Schema.optional(Schema.String),
  /** What it had cost when its run last read that. */
  cost: Schema.optional(Schema.String),
  /**
   * Aristotle's summary, each property and the open questions: only of the run asked for. The
   * properties and the questions are left out when they can't be told.
   */
  summary: Schema.optional(Schema.String),
  properties: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        result: Schema.String,
        states: Schema.optional(Schema.String),
        why: Schema.optional(Schema.String),
      }),
    ),
  ),
  questions: Schema.optional(Schema.Array(Schema.String)),
});
type Shown = typeof Shown.Type;

const Read = Schema.Struct({
  text: Schema.String,
  /** Whether the loop's login has credits left on Aristotle. */
  credits: Schema.Literals(["yes", "no", "unknown"]),
  proofs: Schema.Array(Shown),
  /** What to know of a proof that is going, when one is. */
  note: Schema.optional(Schema.String),
});

/** Said with the look, as a dispatcher reads its brief once and may have had it long ago. */
const GOING =
  "The counts of a proof that is going can stand still for hours, and results often come many at once near the end. So counts that don't change don't by themselves mean that it is stuck: say so to the owner, with how long it has run. `sent` is when it was sent, and `updated` when Aristotle last changed it.";

const PAUSED = {
  credits: "Aristotle ran out of credits",
  budget: proof.shortOf("member"),
  "check-in": "Aristotle waits at a credit check-in for the owner",
} as const;
const UNSAID = "Aristotle didn't say how it stands just now";
const REOPENED = `an answer may have set it going again since, and ${UNSAID}`;
const UNWORDED = "Aristotle didn't say just now what its properties state";
const UNREAD = "Aristotle didn't give its properties just now";
const UNLISTED = "its open questions can't be told";
const OVERTAKEN = "a later proof went into its Aristotle project since";
const PASSED = `it was paused, and ${OVERTAKEN}`;
const MIXED = `${OVERTAKEN}, so its own properties can't be told`;
const RESTATED = "what its properties state is as they read now";
const WITHHELD = "what its properties state can't be told";
const REWORDED = "a property given without its words reads otherwise on Aristotle by now";

type Kept = ProofRecord & { readonly runId: string };

/** How a proof stands, by its record and, where that leaves it open, by Aristotle now. */
const standing = (
  record: ProofRecord,
  live: aristotle.Live | null,
  later: boolean,
): Pick<Shown, "state" | "why"> => {
  switch (record.state) {
    case "never":
      return { state: "never started", ...(record.why === undefined ? {} : { why: record.why }) };
    case "sending":
      return {
        state: "not known",
        why: `it was sent, but Aristotle hasn't shown whether it started${record.why === undefined ? "" : `; ${record.why}`}`,
      };
    case "other":
      return {
        state: "not known",
        why:
          record.why === aristotle.UNREAD
            ? "whether it is a proof of this version can't be told, as Aristotle's CLI couldn't read its files back"
            : `it isn't a proof of this version: ${record.why ?? "Aristotle doesn't show its files"}`,
      };
    case "lost":
      return { state: "not known", ...(record.why === undefined ? {} : { why: record.why }) };
    case "ended":
      if (live === null || live.stands === "ended" || live.stands === "unknown") {
        return record.result?.status === "PAUSED" && live?.stands !== "ended"
          ? later
            ? { state: "not known", why: PASSED }
            : { state: "paused", why: UNSAID }
          : { state: "ended" };
      }
    // falls through
    case "started":
      return live === null || live.stands === "unknown"
        ? { state: "not known", why: later ? OVERTAKEN : UNSAID }
        : live.stands === "paused"
          ? {
              state: "paused",
              why: live.paused === null ? "Aristotle didn't say why" : PAUSED[live.paused],
            }
          : { state: live.stands };
  }
};

/** One proof as the dispatcher reads it, with all Aristotle says of it when it is `whole`. */
const shown = Effect.fn("shown")(function* (
  config: aristotle.AristotleConfig | undefined,
  record: Kept,
  whole: boolean,
  sends: ReadonlyArray<{ readonly into: string; readonly at: string; readonly own: boolean }>,
) {
  const { on } = record;
  const after = sends.filter(
    ({ into, at }) => into === on?.project && (record.sent === undefined || at > record.sent.at),
  );
  const followed = after.length > 0;
  // Another V3 Studio project's proof may have put the words there now.
  const theirs = after.some(({ own }) => !own);
  // A conversation project has one task for every proof, which then shows the later one. Elsewhere
  // this one's task still says how it stands, but the properties are the project's.
  const later = followed && (on?.task === null || on?.task === on?.project);
  // What a run took as its result stands, but for one that may have gone on since: one that only
  // paused, or a conversation project's that may have left a question: an answer sets it going. One
  // whose task the run never learned may be in such a project.
  const open =
    !later &&
    (record.state === "started" ||
      (record.state === "ended" &&
        (record.result?.status === "PAUSED" ||
          ((on?.task === on?.project || on?.task === null) && record.result?.left?.length !== 0))));
  const live =
    config === undefined || on === undefined || !open
      ? null
      : yield* aristotle.liveNow(config, on.project, on.task, on.before);
  const stands = standing(record, live, later);
  const seen = live === null || live.stands === "unknown" ? null : live;
  const unread = seen !== null && (followed || seen.unread);
  const result =
    seen === null ? record.result : unread ? { ...seen.result, properties: [] } : seen.result;
  // Also of a look that doesn't show how it stands, but never an earlier proof's time in its task.
  const now = live?.result.updated ?? null;
  const before = on?.before?.updated;
  const updated =
    now !== null && (before === undefined || aristotle.newer(now, before))
      ? now
      : (record.result?.updated ?? null);
  const stated =
    config === undefined || on === undefined || result === undefined || !whole || theirs
      ? null
      : yield* aristotle.statedNow(config, on.project);
  const states = new Map(stated?.map((each) => [`${each.id} ${each.mark}`, each.states]));
  // Only while a property reads as it did are the words there now surely its own.
  const worded = result?.properties.map(({ id, mark }) => states.has(`${id} ${mark}`)) ?? [];
  const words = theirs
    ? whole && worded.length > 0
      ? WITHHELD
      : undefined
    : worded.includes(true)
      ? RESTATED
      : undefined;
  // What the run took it for holds however it goes on.
  const uncounted = record.result?.uncounted;
  const why = [
    stands.why,
    uncounted === undefined ? undefined : `it doesn't count for this version: ${uncounted}`,
    open && seen === null && record.state === "ended" && record.result?.status !== "PAUSED"
      ? REOPENED
      : undefined,
    unread ? (followed ? MIXED : UNREAD) : undefined,
    followed && seen === null && words !== undefined
      ? stands.why === PASSED
        ? words
        : `${OVERTAKEN}, so ${words}`
      : undefined,
    whole && !theirs && worded.includes(false)
      ? stated === null
        ? UNWORDED
        : REWORDED
      : undefined,
    result !== undefined && result.left === undefined ? UNLISTED : undefined,
  ]
    .filter((each) => each !== undefined)
    .join("; ");
  const of = (outcome: string) =>
    result?.properties.filter((property) => property.outcome === outcome).length ?? 0;
  const [refuted, unresolved, proved] = [of("refuted"), of("unresolved"), of("proved")];
  const found = proof.counted({
    refuted,
    unresolved,
    proved,
    open: (result?.properties.length ?? 0) - refuted - unresolved - proved,
    left: result?.left?.length ?? 0,
  });
  const page = result?.url ?? on?.url ?? null;
  return {
    runId: record.runId,
    ticket: record.ticket,
    of: record.purpose === "spec" ? "base branch" : "pull request",
    head: record.head,
    files: record.files,
    state: stands.state,
    ...(why === "" ? {} : { why }),
    ...(record.state === "never" || record.sent === undefined ? {} : { sent: record.sent.at }),
    ...(updated === null ? {} : { updated }),
    ...(stands.state === "ended" && result !== undefined ? { ended: result.status } : {}),
    ...(page === null ? {} : { page }),
    ...(found === "" ? {} : { found }),
    ...(record.cost === undefined
      ? {}
      : { cost: `As of ${record.cost.at}: ${proof.costLine(record.cost)}` }),
    ...(result === undefined || !whole
      ? {}
      : {
          ...(result.summary === "" ? {} : { summary: result.summary }),
          ...(unread
            ? {}
            : {
                properties: result.properties.map((property) => {
                  const words = states.get(`${property.id} ${property.mark}`) ?? "";
                  return {
                    name: property.name,
                    result: property.outcome.replace("_", " "),
                    ...(words === "" ? {} : { states: words }),
                    ...(property.why === "" ? {} : { why: property.why }),
                  };
                }),
              }),
          ...(result.left === undefined ? {} : { questions: result.left }),
        }),
  } satisfies Shown;
});

const SAID = {
  yes: "credits are left",
  no: "no credits are left",
  unknown: "it didn't say whether credits are left",
} as const;

export const dispatcherProofs = (
  acting: (asked: {
    readonly projectId: string;
  }) => Effect.Effect<{ readonly project: string } | null, never, InRun>,
) =>
  workflow(
    "loop-dispatcher-proofs",
    {
      version: 1,
      title: "A dispatcher's look at its proofs",
      description:
        "Reads how the proofs of a dispatcher's own project stand on Aristotle. Starts and changes nothing there.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        /** One run's proofs, whole; none gives the project's latest, in brief. */
        runId: Schema.optional(Schema.String),
      }),
      listed: "background",
    },
    Effect.fn(function* (asked) {
      const who = yield* acting(asked);
      if (who === null) {
        return yield* stop("Only a project's dispatcher, while it is on, reads its proofs");
      }
      return yield* step(
        "read",
        {
          returns: Read,
          label: { title: "Reading the project's proofs", outcome: (read) => read.text },
        },
        Effect.gen(function* () {
          const config = loadMachine()?.aristotle;
          const sends = yield* allSends(who.project);
          const records = (yield* allRecords(who.project)).filter(
            ({ runId }) => asked.runId === undefined || runId === asked.runId,
          );
          const proofs = yield* Effect.forEach(
            asked.runId === undefined ? records.slice(0, SHOWN) : records,
            (record) => shown(config, record, asked.runId !== undefined, sends),
            { concurrency: AT_ONCE },
          );
          const credits = config === undefined ? "unknown" : yield* aristotle.credits(config);
          const more = records.length - proofs.length;
          return {
            text: `${
              proofs.length === 0
                ? "No proof on record"
                : `${proofs.length} ${proofs.length === 1 ? "proof" : "proofs"}${more === 0 ? "" : `, the latest of ${records.length}`}`
            }. On Aristotle, ${SAID[credits]}.`,
            credits,
            proofs,
            ...(proofs.some(({ state }) => state === "going") ? { note: GOING } : {}),
          };
        }),
      );
    }),
  );
