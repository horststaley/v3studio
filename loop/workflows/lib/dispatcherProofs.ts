// What a project's dispatcher reads of its proofs on Aristotle. Its box has no login there, so the
// server's `t3_workflow` starts one of these runs for its thread: it goes by what the project's
// runs kept of their proofs, asks Aristotle with the loop's own login how they stand, and only
// reads. No other project's proof is reachable: the key it reads under has the project's id.
import * as aristotle from "./aristotle.ts";
import * as proof from "./proof.ts";
import { allRecords } from "./proofRecords.ts";
import { loadMachine } from "./projects.ts";
import type { ProofRecord } from "./schemas.ts";

const { workflow, step, stop } = T3;
/** What a run's own code may use. */
type InRun =
  ReturnType<Parameters<typeof T3.workflow>[2]> extends Effect.Effect<unknown, unknown, infer R>
    ? R
    : never;

/** How many of the proofs that changed last one look gives, and how many it asks of at once. */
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
  /** Aristotle's own word for how it ended, such as COMPLETE. */
  ended: Schema.optional(Schema.String),
  page: Schema.optional(Schema.String),
  /** How many of its properties came out how. */
  found: Schema.optional(Schema.String),
  /** Aristotle's summary, each property and the open questions: only of the run asked for. */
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
});

const PAUSED = {
  organization: "Aristotle ran out of credits",
  member: proof.shortOf("member"),
  "check-in": "Aristotle waits at a credit check-in for the owner",
} as const;
const UNSAID = "Aristotle didn't say how it stands just now";

/** How a proof stands, by its record and, where that leaves it open, by Aristotle now. */
const standing = (
  record: ProofRecord,
  live: aristotle.Live | null,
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
        why: `it isn't a proof of this version: ${record.why ?? "Aristotle doesn't show its files"}`,
      };
    case "lost":
      return { state: "not known", ...(record.why === undefined ? {} : { why: record.why }) };
    case "ended": {
      const uncounted = record.result?.uncounted;
      if (live === null || live.stands === "ended" || live.stands === "unknown") {
        return record.result?.status === "PAUSED" && live?.stands !== "ended"
          ? { state: "paused", why: UNSAID }
          : {
              state: "ended",
              ...(uncounted === undefined
                ? {}
                : { why: `it doesn't count for this version: ${uncounted}` }),
            };
      }
    }
    // falls through
    case "started":
      return live === null || live.stands === "unknown"
        ? { state: "not known", why: UNSAID }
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
  record: ProofRecord & { readonly runId: string },
  whole: boolean,
) {
  const { on } = record;
  // What a run took as its result stands, but for one that only paused: that may have gone on.
  const open =
    record.state === "started" || (record.state === "ended" && record.result?.status === "PAUSED");
  const live =
    config === undefined || on === undefined || !open
      ? null
      : yield* aristotle.liveNow(config, on.project, on.task, on.before);
  const now = standing(record, live);
  const result = live !== null && live.stands !== "unknown" ? live.result : record.result;
  const stated =
    config === undefined || on === undefined || result === undefined || !whole
      ? null
      : yield* aristotle.statedNow(config, on.project);
  const states = new Map(stated?.map((each) => [`${each.id} ${each.mark}`, each.states]));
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
    ...now,
    ...(now.state === "ended" && result !== undefined ? { ended: result.status } : {}),
    ...(page === null ? {} : { page }),
    ...(found === "" ? {} : { found }),
    ...(result === undefined || !whole
      ? {}
      : {
          ...(result.summary === "" ? {} : { summary: result.summary }),
          properties: result.properties.map((property) => {
            const words = states.get(`${property.id} ${property.mark}`) ?? "";
            return {
              name: property.name,
              result: property.outcome.replace("_", " "),
              ...(words === "" ? {} : { states: words }),
              ...(property.why === "" ? {} : { why: property.why }),
            };
          }),
          questions: result.left ?? [],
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
          const records = (yield* allRecords(who.project)).filter(
            ({ runId }) => asked.runId === undefined || runId === asked.runId,
          );
          const proofs = yield* Effect.forEach(
            records.slice(0, SHOWN),
            (record) => shown(config, record, asked.runId !== undefined),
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
          };
        }),
      );
    }),
  );
