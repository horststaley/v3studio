// Aristotle's nightly reviews, which GitHub runs: a look every quarter of an hour for a night that ended
// or never came, and one run for each, which reads what it found and tells the project's dispatcher. A
// fault is told again until that settles it. Nothing here starts a night, or anything on Aristotle; a
// night's own run that still goes on there after HOURS_MOST is stopped.
import * as aristotle from "./aristotle.ts";
import * as github from "./github.ts";
import * as keys from "./keys.ts";
import {
  Came,
  cameOf,
  compared,
  type Fault,
  faultPoint,
  HOURS_MOST,
  inFolder,
  isUnsure,
  isWhole,
  Known,
  lookedAt,
  nightText,
  openAt,
  partText,
  shortWhy,
  toldOf,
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

/**
 * How long a read waits before it tries again, and how often nights are looked for. No later night
 * finds what one left unread, so a read goes on for about a day: each wait is twice the one before, up
 * to `going`.
 */
export const TIMES = {
  again: 2 * 60_000,
  /**
   * How often GitHub is asked again for a night with its log, each wait twice the one before: no longer than
   * one `going` in all, as no one stops a run of a night that isn't read yet. Then without its log, each
   * `going` apart, for a day.
   */
  tries: 3,
  bare: 96,
  /** How often in a row Aristotle is asked again when it doesn't answer. */
  unread: 100,
  /** The wait while the night's run is at work or waits for its turn. */
  going: 15 * 60_000,
  /** How often V3 Studio tries to stop that run: for a day. */
  stops: 24 * 4,
  /** How long that run may go on. */
  most: HOURS_MOST * 3_600_000,
  look: 15 * 60_000,
};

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
  /** Whether the next night goes on from it. */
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
  Schema.Struct({
    state: Schema.Literal("again"),
    why: Schema.String,
    /** Whether its run is still at work, rather than unread. */
    going: Schema.Boolean,
    /** With `going`: how long it may still go on, in milliseconds; none once it has to be stopped. */
    rest: Schema.optional(Schema.Number),
  }),
]);

/** What came of stopping a night's run. */
const Stopping = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["stopped", "over"]) }),
  Schema.Struct({ state: Schema.Literal("refused"), why: Schema.String }),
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

  /** What Aristotle holds of a check that finished. */
  const look = Effect.fn("nights.look")(function* (
    p: Project,
    config: aristotle.AristotleConfig,
    night: typeof OnGitHub.Type,
    ended: Ended & { readonly state: "finished" | "short" },
    at: { readonly run: number; readonly attempt: number },
    /** Whether V3 Studio stopped its run. */
    stopped: boolean,
  ) {
    const name = projectName(night.repository, at.run, at.attempt);
    const found = yield* aristotle.endedNamed(config, name);
    if (found.state === "unread") {
      const { why, going } = found;
      // From when its job began, where Aristotle doesn't say when it did.
      const since = found.since ?? Date.parse(night.startedAt);
      const rest = Math.max(0, since + times.most - (yield* Effect.sync(Date.now)));
      return { state: "again", why, going, ...(going ? { rest } : {}) } as const;
    }
    if ("url" in found && found.url !== null) yield* T3.link(found.url, "The run on Aristotle");
    const places =
      "properties" in found
        ? found.properties.flatMap(({ outcome, file }) =>
            outcome === "refuted" && file !== null ? [file] : [],
          )
        : [];
    const left = "unchecked" in found ? (found.unchecked?.files.length ?? 0) : 0;
    const textsOf = (paths: ReadonlyArray<string>) =>
      Effect.map(
        github.filesAt(p.github, p.repo, night.head, paths),
        ({ read }) => new Map(read.map(({ path, content }) => [path, content])),
      );
    if (places.length + left === 0) return cameOf(ended, found, () => undefined, ".", stopped);
    const file = `.github/workflows/${FILE}`;
    const folder = folderIn((yield* textsOf([file])).get(file) ?? "");
    const texts = yield* textsOf([...new Set(places.map((one) => inFolder(folder, one)))]);
    return cameOf(ended, found, (path) => texts.get(path), folder, stopped);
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
          ends: endsOf(got.jobs, isWholeNight(got.title)),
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
                retry: { times: times.bare, schedule: Schedule.spaced(times.going) },
                label: label("GitHub didn't show the night"),
              },
              reading(true),
            );
      if (read.outcome === "failed") {
        return yield* stop(`The night couldn't be read from GitHub: ${read.reason}`);
      }
      const night = read.value;
      if (!night.ours) return yield* skip(`That run isn't a night of ${p.base}`);
      const nightTitle = `${name}: Aristotle's night of ${dated(night.createdAt)}`;
      yield* title(nightTitle);

      const check = Effect.fn("nights.check")(function* (part: Part) {
        const ended = night.ends[part];
        if (ended.state !== "finished" && ended.state !== "short") return ended;
        const short = ended.state === "short" ? ended : undefined;
        let [unread, stops] = [0, 0];
        let stopped = false;
        /** Why its run couldn't be stopped, as last said. */
        let refused: string | undefined;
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
            look(p, config, night, ended, at, stopped),
          );
          const why =
            looked.outcome === "failed"
              ? looked.reason
              : looked.value.state === "again"
                ? looked.value.why
                : undefined;
          if (looked.outcome === "done" && looked.value.state !== "again") {
            if (refused !== undefined) yield* title(nightTitle);
            return looked.value;
          }
          const again =
            looked.outcome === "done" && looked.value.state === "again" ? looked.value : undefined;
          const works = again?.going === true;
          const late = again?.rest === 0;
          if (works) unread = 0;
          if (works ? late && ++stops > times.stops : ++unread > times.unread) {
            return {
              state: "unfinished",
              why: [
                ...((stopped && !works) || short !== undefined
                  ? [shortWhy(undefined, short, stopped && !works)]
                  : []),
                works
                  ? `V3 Studio couldn't stop its run on Aristotle, which may still use credits: ${refused ?? why}`
                  : `V3 Studio couldn't read ${short === undefined ? "it" : "its run on Aristotle"}: ${why}`,
              ].join(". "),
              ...(ended.passes === true ? { passes: true } : {}),
            } as const;
          }
          if (late) {
            const stopping = yield* step.try(
              `${part}/${nth}/stop`,
              {
                returns: Stopping,
                retry: { times: 0 },
                label: {
                  title: `Stopping its run on Aristotle, which has gone on for ${HOURS_MOST} hours`,
                  outcome: (got) =>
                    got.outcome === "failed"
                      ? `Its run on Aristotle couldn't be stopped: ${got.reason}`
                      : got.value.state === "refused"
                        ? `Its run on Aristotle couldn't be stopped: ${got.value.why}`
                        : got.value.state === "stopped"
                          ? `Stopped its run on Aristotle, which had gone on for ${HOURS_MOST} hours`
                          : "Its run on Aristotle had just ended",
                },
              },
              aristotle.stopNamed(config, projectName(night.repository, at.run, at.attempt)),
            );
            const before = refused;
            refused =
              stopping.outcome === "failed"
                ? stopping.reason
                : stopping.value.state === "refused"
                  ? stopping.value.why
                  : undefined;
            stopped ||= stopping.outcome === "done" && stopping.value.state === "stopped";
            if (refused !== undefined && before === undefined) {
              yield* title(`${name}: a night's run on Aristotle can't be stopped`);
            } else if (refused === undefined && before !== undefined) {
              yield* title(nightTitle);
            }
          }
          const backoff = Math.min(times.again * 2 ** Math.min(unread - 1, 10), times.going);
          // One that was just stopped mostly ends within moments, and one that goes on is stopped on time.
          const wait = !works
            ? backoff
            : !late
              ? Math.min(again.rest ?? times.going, times.going)
              : refused === undefined && stops === 1
                ? times.again
                : times.going;
          yield* sleep(`${part}/${nth}/wait`, wait, {
            label: {
              title: works
                ? "Waiting for its run on Aristotle to end"
                : "Waiting before it reads again",
              ...kept,
            },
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
            /** How many no dispatcher was told of yet: it is told once there is one. */
            left: Schema.Number,
            /** Whether the project had a dispatcher to tell. */
            on: Schema.Boolean,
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
          if (faults.length === 0) {
            return { count: 0, fresh: 0, points: [], told: 0, left: 0, on };
          }
          const now = yield* Effect.sync(Date.now);
          const unsure = isUnsure(came);
          const done = yield* store.transaction(
            Effect.gen(function* () {
              const before = Option.getOrElse(yield* known.get, (): Known => ({ faults: {} }));
              const { next, keys: found, fresh, untold } = compared(before, faults, run.id, unsure);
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
                    first: at + 1,
                    all: untold.length,
                    unsure,
                    // Said once, with the first of them.
                    ...(isWhole(came) || at > 0 ? {} : { rest: partText("changed", came.changed) }),
                    faults: untold.slice(at, at + TOLD_AT_ONCE).map((fault) => ({
                      id: fault.id,
                      ...(fault.was === undefined ? {} : { was: fault.was }),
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
                ? toldOf(
                    next,
                    untold.map(({ key }) => key),
                    { told: run.id, toldAt: now },
                  )
                : next;
              yield* known.set(marked);
              return {
                count: faults.length,
                fresh,
                points: listed(faults),
                told: found.filter((key) => marked.faults[key]?.told === run.id).length,
                left: reached ? 0 : untold.length,
                on,
              };
            }),
          );
          // Also for a step run again after its first try queued it: the same id wakes it once.
          if (done.told > 0) yield* wake(name, p.project, `${run.id}/night`);
          return done;
        }),
      );
      const text = nightText(came, told.count, told.fresh);
      // Ended so, lists and the digest show it as one that isn't done, never as a clean night.
      return isWhole(came) ? text : yield* stop(text);
    }),
  );

  /** Tells the dispatcher again of the faults it hasn't settled, as a message can be lost. */
  const remind = Effect.fn("nights.remind")(function* (name: string, project: string) {
    if (!(yield* dispatcherOn(loop, name, project))) return;
    const known = store.entry(keys.nightFaults(name), Known);
    const now = yield* Effect.sync(Date.now);
    const id = `night-faults/${now}`;
    const reached = yield* store.transaction(
      Effect.gen(function* () {
        const { known: all, due } = openAt(
          Option.getOrElse(yield* known.get, (): Known => ({ faults: {} })),
          now,
        );
        let reached = false;
        for (let at = 0; at < due.length; at += TOLD_AT_ONCE) {
          const { waits } = yield* queue(name, project, {
            id: `${id}/${at}`,
            kind: "night",
            runId: null,
            title: name,
            detail: null,
            status: null,
            pauses: 0,
            night: {
              first: at + 1,
              all: due.length,
              unsure: due.some(([, { unsure }]) => unsure === true),
              again: true,
              faults: due.slice(at, at + TOLD_AT_ONCE).map(([, fault]) => ({
                id: fault.id,
                ...(fault.was === undefined ? {} : { was: fault.was }),
                name: nameless(fault.name),
                at: fault.at ?? fault.place.replace(/#.*$/, ""),
                states: nameless(fault.states ?? ""),
                why: nameless(fault.why ?? ""),
                before: [],
                near: "function" as const,
              })),
            },
          });
          reached = waits;
        }
        if (reached) {
          const told = due.map(([key]) => key);
          yield* known.set(toldOf(all, told, { told: id, toldAt: now }));
        }
        return reached;
      }),
    );
    if (reached) yield* wake(name, project, id);
  });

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
            // Also while a night is read, as its run can wait for its turn on Aristotle for days.
            yield* remind(name, project);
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
