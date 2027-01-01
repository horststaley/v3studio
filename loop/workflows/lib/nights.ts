// Aristotle's nightly reviews, which GitHub runs on the base branch: a look every quarter of an hour
// for a night that ended or never came, and one run for each, which reads how its job ended and what
// Aristotle found, and tells the project's dispatcher of faults it wasn't told of. Nothing here starts
// a night, or anything on Aristotle.
import * as aristotle from "./aristotle.ts";
import * as github from "./github.ts";
import * as keys from "./keys.ts";
import {
  Came,
  cameOf,
  clears,
  compared,
  compares,
  type Fault,
  faultPoint,
  inFolder,
  isOlder,
  isWhole,
  Known,
  lookedAt,
  nightText,
  partText,
  shortWhy,
  tryOf,
  Watch,
  whereText,
} from "./night.ts";
import {
  Ended,
  endsOf,
  FILE,
  folderIn,
  isWholeNight,
  type Part,
  projectName,
  STARTS,
} from "./nightFile.ts";
import { nameless } from "./proof.ts";
import { loadMachine, type Loop, nightly, Project, readProject } from "./projects.ts";
import { CommitId, DispatcherThreads } from "./schemas.ts";
import { dispatcherOn, queue, wake } from "./tellDispatcher.ts";
import { kept } from "./words.ts";

const { workflow, step, sleep, title, stop, skip, start, store, every } = T3;

/** The workflow whose runs each read one night. */
export const NIGHT = "loop-night";

/** How long a read waits before it tries again, how often it does, and how often nights are looked for. */
export const TIMES = { again: 2 * 60_000, tries: 5, look: 15 * 60_000 };

/** The most faults one event for the dispatcher holds, so that its message stays one the server takes. */
const TOLD_AT_ONCE = 10;
/** The most faults the night's page lists, which shows 12 lines of a step; its link has the rest. */
const LISTED = 11;
/** `faults` as the night's page lists them. */
const listed = (faults: ReadonlyArray<Fault>) => [
  ...faults.slice(0, LISTED).map(faultPoint),
  ...(faults.length > LISTED ? [`And ${faults.length - LISTED} more, on Aristotle`] : []),
];

const Night = Schema.Struct({
  project: Schema.String,
  night: Schema.Union([
    /** A run of the nightly workflow on GitHub, and which try of it. */
    Schema.Struct({ run: Schema.Number, attempt: Schema.Number }),
    /**
     * None since then, in epoch milliseconds, and what is known of why, as a sentence; or none was due,
     * as someone switched the workflow off, or GitHub hasn't shown any since then.
     */
    Schema.Struct({
      missing: Schema.Number,
      why: Schema.String,
      as: Schema.Literals(["none", "off", "unread"]),
    }),
  ]),
});

/** A night as GitHub shows it: its run, and how each check ended. */
const OnGitHub = Schema.Struct({
  /** Whether it is one of the base branch's own, started as a night is. */
  ours: Schema.Boolean,
  /** Whether it checked all that changed since the last night that passed. */
  whole: Schema.Boolean,
  head: CommitId,
  createdAt: Schema.String,
  startedAt: Schema.String,
  repository: Schema.String,
  ends: Schema.Struct({ changed: Ended }),
});

/** What a look at a finished check's run found, or why it has to look again. */
const Looked = Schema.Union([
  ...Came.members,
  Schema.Struct({ state: Schema.Literal("again"), why: Schema.String }),
]);

const dated = (at: string | number) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }).format(
    new Date(at),
  );

/** What is so of a night that didn't come, by what GitHub said of the workflow, if it answered. */
const missingWhy = (state: github.WorkflowState | undefined) =>
  state === undefined
    ? "GitHub hasn't let V3 Studio read its nightly runs, so no one can say whether one ran. That takes “Actions: read-only” on the loop's GitHub App"
    : state === "off"
      ? "The nightly workflow is switched off on GitHub, so no night runs"
      : `No night ran: ${
          state === "absent"
            ? `the repository has no ${FILE} on GitHub yet`
            : state === "lapsed"
              ? "GitHub has turned its nightly workflow off"
              : "GitHub started none"
        }`;

/** The chat of the project's dispatcher, so a night shows under its project and it may read it. */
const aboutDispatcher = Effect.fn("nights.aboutDispatcher")(function* (
  loop: Loop,
  name: string,
  projectId: string,
) {
  if (!(yield* dispatcherOn(loop, name, projectId))) return {};
  const threads = yield* store.entry(keys.dispatcherThread(name, projectId), DispatcherThreads).get;
  return Option.match(threads, {
    onNone: () => ({}),
    onSome: ({ last }) => ({ subject: { threadId: last, projectId } }),
  });
});

const WHAT: Readonly<Record<Part, string>> = { changed: "the changed code" };

export const nightWorkflows = (loop: Loop, times: typeof TIMES = TIMES) => {
  const retry = { times: times.tries, schedule: Schedule.exponential(times.again) };

  /** The night's run on Aristotle, by the name its job gave it, or an older file would have. */
  const runOf = Effect.fn("nights.runOf")(function* (
    config: aristotle.AristotleConfig,
    night: typeof OnGitHub.Type,
    at: { readonly run: number; readonly attempt: number },
  ) {
    const { name, plain } = projectName(night.repository, at.run, at.attempt);
    const found = yield* aristotle.endedNamed(config, name);
    if (found.state !== "none" || name === plain) return found;
    // That name is the first try's too, whose run was made before this try began.
    const older = yield* aristotle.endedNamed(config, plain);
    return "made" in older &&
      (older.made === null || Date.parse(older.made) < Date.parse(night.startedAt))
      ? found
      : older;
  });

  /** What Aristotle holds of a check that finished. */
  const look = Effect.fn("nights.look")(function* (
    p: Project,
    config: aristotle.AristotleConfig,
    night: typeof OnGitHub.Type,
    ended: Ended & { readonly state: "finished" | "short" },
    at: { readonly run: number; readonly attempt: number },
  ) {
    const found = yield* runOf(config, night, at);
    if (found.state === "unread") return { state: "again", why: found.why } as const;
    if ("url" in found && found.url !== null) yield* T3.link(found.url, "The run on Aristotle");
    // Its run may have ended all the same, as when only its results didn't come through to the job:
    // then what it refuted or asks counts.
    const tells =
      found.state === "ended" &&
      (found.asks || found.properties.some(({ outcome }) => outcome === "refuted"));
    if (ended.state === "short" && !tells) {
      return { state: "unfinished", why: shortWhy(found, ended.code) } as const;
    }
    const finished =
      ended.state === "finished"
        ? ended
        : ({ state: "finished", passed: false, counted: null } as const);
    const places =
      "properties" in found
        ? found.properties.flatMap(({ outcome, file }) =>
            outcome === "refuted" && file !== null ? [file] : [],
          )
        : [];
    const textsOf = (paths: ReadonlyArray<string>) =>
      Effect.map(
        github.filesAt(p.github, p.repo, night.head, paths),
        ({ read }) => new Map(read.map(({ path, content }) => [path, content])),
      );
    if (places.length === 0) return cameOf(finished, found, () => undefined, ".");
    const file = `.github/workflows/${FILE}`;
    const folder = folderIn((yield* textsOf([file])).get(file) ?? "");
    const texts = yield* textsOf([...new Set(places.map((one) => inFolder(folder, one)))]);
    return cameOf(finished, found, (path) => texts.get(path), folder);
  });

  const oneNight = workflow(
    NIGHT,
    {
      version: 1,
      title: "Aristotle's night",
      description:
        "Reads how one of Aristotle's nightly checks ended, and tells the project's dispatcher of new faults.",
      outcome: (told: string) => told,
      payload: Night,
      returns: Schema.String,
    },
    Effect.fn(function* ({ project: name, night: at }, run) {
      if ("missing" in at) {
        if (at.as === "off") {
          yield* title(`${name}: Aristotle's nights are switched off`);
          // Not skipped, as the list leaves those out; nor stopped, as nothing went wrong.
          return at.why;
        }
        const since = dated(at.missing);
        yield* title(
          at.as === "unread"
            ? `${name}: GitHub hasn't shown Aristotle's nights since ${since}`
            : `${name}: no night of Aristotle's since ${since}`,
        );
        return yield* stop(at.why);
      }
      yield* title(`${name}: Aristotle's night`);
      const p = yield* step(
        "project",
        { returns: Project, label: { title: "Reading the project's settings", ...kept } },
        readProject(loop, name),
      );
      const config = p.aristotle;
      if (config === undefined || p.prove?.each !== "night") {
        return yield* skip("Aristotle no longer checks this project each night");
      }
      const reading = Effect.fn("nights.reading")(function* (bare: boolean) {
        const got = yield* github.runWithJobs(p.github, p.repo, at.run, at.attempt, bare);
        yield* T3.link(got.url, "The night on GitHub");
        return {
          ours: got.branch === p.base && STARTS.includes(got.event),
          whole: isWholeNight(got.title),
          head: got.head,
          createdAt: got.createdAt,
          startedAt: got.startedAt,
          repository: got.repository,
          ends: endsOf(got.jobs),
        };
      });
      const label = (unread: string) => ({
        title: "Reading how the night ended on GitHub",
        outcome: (
          got:
            | { readonly outcome: "done"; readonly value: unknown }
            | { readonly outcome: "failed"; readonly reason: string },
        ) =>
          got.outcome === "failed"
            ? `${unread}: ${got.reason}`
            : "Read how the night ended on GitHub",
      });
      const first = yield* step.try(
        "jobs",
        { returns: OnGitHub, retry, label: label("GitHub didn't show all of the night") },
        reading(false),
      );
      // Its log stays out of reach: GitHub still says which step failed, and Aristotle what it found.
      const read =
        first.outcome === "done"
          ? first
          : yield* step.try(
              "jobs/bare",
              {
                returns: OnGitHub,
                retry: { times: 0 },
                label: label("GitHub didn't show the night"),
              },
              reading(true),
            );
      if (read.outcome === "failed") {
        return yield* stop(`The night couldn't be read from GitHub: ${read.reason}`);
      }
      const night = read.value;
      if (!night.ours) return yield* skip(`That run isn't a night of ${p.base}`);
      yield* title(`${name}: Aristotle's night of ${dated(night.createdAt)}`);

      const check = Effect.fn("nights.check")(function* (part: Part) {
        const ended = night.ends[part];
        if (ended.state !== "finished" && ended.state !== "short") return ended;
        for (let nth = 1; ; nth++) {
          const looked = yield* step.try(
            nth === 1 ? part : `${part}/${nth}`,
            {
              returns: Looked,
              retry: { times: 0 },
              label: {
                title: `Reading what Aristotle found in ${WHAT[part]}`,
                outcome: (got) =>
                  got.outcome === "failed" || got.value.state === "again"
                    ? undefined
                    : {
                        text: partText(part, got.value),
                        points:
                          got.value.state === "checked" && got.value.summary !== ""
                            ? [`Aristotle's summary: ${got.value.summary}`]
                            : [],
                      },
                bookkeeping: (got) => got.outcome === "failed" || got.value.state === "again",
              },
            },
            look(p, config, night, ended, at),
          );
          const why =
            looked.outcome === "failed"
              ? looked.reason
              : looked.value.state === "again"
                ? looked.value.why
                : undefined;
          if (looked.outcome === "done" && looked.value.state !== "again") return looked.value;
          if (nth > times.tries) {
            return {
              state: "unfinished",
              why:
                ended.state === "short"
                  ? `${shortWhy(undefined, ended.code)}. V3 Studio couldn't read its run on Aristotle: ${why}`
                  : `V3 Studio couldn't read it: ${why}`,
            } as const;
          }
          yield* sleep(`${part}/${nth}/wait`, times.again, {
            label: { title: "Waiting before it reads again", ...kept },
          });
        }
      });
      const came = { changed: yield* check("changed") };

      const told = yield* step(
        "faults",
        {
          returns: Schema.Struct({
            count: Schema.Number,
            fresh: Schema.Number,
            points: Schema.Array(Schema.String),
            /** How many of them the dispatcher was told of. */
            told: Schema.Number,
            /** How many no dispatcher was told of yet: a later night that finds them tells it. */
            left: Schema.Number,
            /** Whether the project had a dispatcher to tell. */
            on: Schema.Boolean,
            /** Whether a newer night was compared before this one. */
            late: Schema.Boolean,
          }),
          label: {
            title: "Comparing with the faults of earlier nights",
            outcome: ({ count, points, told, left, on }) =>
              count === 0
                ? undefined
                : {
                    text:
                      told === 0
                        ? left === 0
                          ? "Nothing new for the dispatcher"
                          : `Told no one of its faults, as the project's dispatcher ${on ? "isn't ready yet" : "is off"}`
                        : `Told the dispatcher of ${told === 1 ? "a fault" : `${told} faults`} to look at`,
                    points,
                  },
            bookkeeping: ({ count }) => count === 0,
          },
        },
        Effect.gen(function* () {
          const on = yield* dispatcherOn(loop, name, p.project);
          const known = store.entry(keys.nightFaults(name), Known);
          const faults = came.changed.state === "checked" ? came.changed.faults : [];
          const own = { made: Date.parse(night.createdAt), started: Date.parse(night.startedAt) };
          const none = { count: 0, fresh: 0, points: [], told: 0, left: 0, on, late: false };
          const done = yield* store.transaction(
            Effect.gen(function* () {
              const before = Option.getOrElse(yield* known.get, () => ({
                newest: { made: 0, started: 0 },
                faults: {},
              }));
              if (isOlder(own, before.newest)) {
                const points = listed(faults);
                return { ...none, count: faults.length, points, late: true };
              }
              // One from a chosen commit says nothing of the code before that commit.
              const newest = night.whole && compares(came) ? own : before.newest;
              // A night that passed reviewed all since the last that did: what it found before is fixed.
              const kept = night.whole && clears(came) ? {} : before.faults;
              if (faults.length === 0) {
                yield* known.set({ newest, faults: kept });
                return none;
              }
              const { next, keys: found, fresh, untold } = compared(kept, faults, run.id);
              let reached = false;
              for (let at = 0; on && at < untold.length; at += TOLD_AT_ONCE) {
                const { queued, waits } = yield* queue(name, p.project, {
                  id: `${run.id}/night/${at}`,
                  kind: "night",
                  runId: run.id,
                  title: `${name}: Aristotle's night of ${dated(night.createdAt)}`,
                  detail: null,
                  status: null,
                  pauses: 0,
                  night: {
                    faults: untold.slice(at, at + TOLD_AT_ONCE).map((fault) => ({
                      name: nameless(fault.name),
                      at: whereText(fault),
                      states: nameless(fault.states),
                      why: nameless(fault.why),
                      before: fault.before.slice(0, 5).map(nameless),
                      near: fault.near,
                    })),
                  },
                });
                reached = queued || waits;
              }
              const marked = reached
                ? Object.fromEntries(
                    Object.entries(next).map(([key, one]) => [
                      key,
                      untold.some((fault) => fault.key === key) ? { ...one, told: run.id } : one,
                    ]),
                  )
                : next;
              yield* known.set({ newest, faults: marked });
              return {
                count: faults.length,
                fresh,
                points: listed(faults),
                told: found.filter((key) => marked[key]?.told === run.id).length,
                left: reached ? 0 : untold.length,
                on,
                late: false,
              };
            }),
          );
          // Also for a step run again after its first try queued it: the same id wakes it once.
          if (done.told > 0) yield* wake(name, p.project, `${run.id}/night`);
          return done;
        }),
      );
      const text = nightText(came, told.count, told.fresh, told.late);
      // Ended so, lists and the digest show it as one that isn't done, never as a clean night.
      return isWhole(came) ? text : yield* stop(text);
    }),
  );

  const any = (() => {
    try {
      return Object.keys(nightly(loop)).length > 0;
    } catch {
      return false;
    }
  })();
  workflow(
    "loop-night-watch",
    {
      version: 1,
      title: "Look for Aristotle's nights",
      description: "Starts the reading of each nightly check that ended, or that never came.",
      outcome: (began: number) => `Found ${began} night${began === 1 ? "" : "s"} to read`,
      payload: T3.Tick,
      returns: Schema.Number,
      listed: "background",
      // With no project checked each night there is nothing to look for.
      triggers: any ? [every(times.look)] : [],
      // A slow look's older list, kept after a newer one's, would read a night again.
      concurrency: 1,
    },
    Effect.fn(function* () {
      const began = yield* step(
        "look",
        {
          returns: Schema.Number,
          label: { title: "Looking for nights that ended", ...kept },
        },
        Effect.gen(function* () {
          const machine = loadMachine();
          if (machine === undefined) return 0;
          let count = 0;
          for (const [name, { project, repo, base }] of Object.entries(nightly(loop))) {
            const got = yield* Effect.result(
              github.runsOf(machine.github, repo, base, FILE, STARTS),
            );
            const watched = store.entry(keys.nightWatch(name), Watch);
            const now = yield* Effect.sync(Date.now);
            const state = got._tag === "Success" ? got.success.state : undefined;
            const why = missingWhy(state);
            const reading = yield* T3.runs({
              workflow: oneNight,
              keyPrefix: keys.nights(name),
              // One that waits before it tries again is still at it. A paused one may never end.
              status: ["running", "waiting"],
              limit: 1,
            });
            const { next, ended, missing } = lookedAt(
              Option.getOrUndefined(yield* watched.get),
              got._tag === "Success" ? got.success.runs : undefined,
              now,
              why,
              { on: state === undefined || state === "on", reading: reading.length > 0 },
            );
            const about = yield* aboutDispatcher(loop, name, project);
            const begin = (night: (typeof Night.Type)["night"], key: string) =>
              // One the engine won't start again, as its ended run was deleted, holds up no other.
              Effect.ignore(
                start(
                  oneNight,
                  { project: name, night },
                  { key: `${keys.nights(name)}${key}/`, ...about },
                ),
              );
            if (ended !== undefined) {
              yield* begin({ run: ended.id, attempt: ended.attempt }, tryOf(ended));
              count++;
            }
            if (missing !== null) {
              const { last, waits } = missing;
              const as = state === undefined ? "unread" : state === "off" ? "off" : "none";
              yield* begin({ missing: last, why, as }, `missing/${waits}`);
              count++;
            }
            // Kept last: a look cut off before it starts the same nights, which are the same runs.
            yield* watched.set(next);
          }
          return count;
        }),
      );
      return began === 0 ? yield* skip("No night to read") : began;
    }),
  );
};
