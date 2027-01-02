// `loop-server-update`: puts a new version of V3 Studio on the server it runs on, for the one project that
// is V3 Studio itself. Its dispatcher asks for one and the owner says yes on a card, or a switch in the
// project's settings has it done without. Code picks the version, and root's own `v3studio-update` does
// the work and every check that counts. The server stops in the middle, and the run goes on after it.
import * as NodeOS from "node:os";

import { inline, spelled } from "./briefs.ts";
import { inPlace, Replaces, unanswered } from "./dispatcherCards.ts";
import * as github from "./github.ts";
import * as keys from "./keys.ts";
import { loadMachine, type Loop, serverUpdater } from "./projects.ts";
import { DispatcherThreads } from "./schemas.ts";
import * as updater from "./updater.ts";
import { GOING } from "./wakes.ts";

const { workflow, step, ask, stop, skip, start, store, every } = T3;

/** The workflow, whose ends the watcher tells the dispatcher of, and its question. */
export const UPDATES = "loop-server-update";
const QUESTION = "update";
const YES = "Update";
const WAITS = "7 days";
const UNANSWERED = {
  ranOut: `The owner didn't answer within ${WAITS}, so nothing changed`,
  takenBack: "It was taken back before the owner answered, so nothing changed",
};
const kept = { bookkeeping: true } as const;

export const TIMES = {
  /** The longest an update waits for a moment without an agent at work, in minutes. */
  wait: 100,
  /** Between two looks at an update that is going, or at the owner's answers meanwhile. */
  look: 3_000,
  /** How long an answer of the owner's may hold an update back, and the least it does. */
  answer: 15 * 60_000,
  settle: 10_000,
  /** How long it rests while another update or a project's setup is at work, and how often. */
  busy: 5 * 60_000,
  tries: 24,
  /** When the switch tries a version again that only came at a bad moment. */
  again: 60 * 60_000,
};

/** How many changes a card names. */
const SHOWN = 30;

const Change = Schema.Struct({ title: Schema.String, at: Schema.Number });
const Next = Schema.Struct({
  commit: Schema.String,
  /** When it was merged, and the one that runs; null where GitHub doesn't know that one. */
  at: Schema.Number,
  since: Schema.NullOr(Schema.Number),
  runs: Schema.String,
  zone: Schema.String,
  /** What it brings, newest first. */
  changes: Schema.Array(Change),
  /** The unit and sudo files for which it needs the server's password, and what they are in it. */
  files: Schema.Array(Schema.String),
  units: Schema.String,
  /** What this server was set up with of those, its repository, and the user it runs as. */
  has: Schema.String,
  repo: Schema.String,
  user: Schema.String,
});
type Next = typeof Next.Type;
const Refused = Schema.Struct({ refused: Schema.String });

const Begun = Schema.Struct({ at: Schema.Number });
/** When a run began, and the updates' logs there were by then: none of them is its own. */
const Began = Schema.Struct({ at: Schema.Number, logs: Schema.Array(Schema.String) });
/** The cards an update saw open, and when the owner answered one of each run in `answered`. */
const Cards = Schema.Struct({
  open: Schema.Array(Schema.Struct({ run: Schema.String, name: Schema.String })),
  answered: Schema.Array(Schema.Struct({ run: Schema.String, at: Schema.Number })),
});
const Tried = Schema.Struct({
  /** The last version tried, when that ended, and whether only the moment was wrong. */
  commit: Schema.NullOr(Schema.String),
  at: Schema.Number,
  again: Schema.Boolean,
  /** The unit and sudo files the owner was last shown what to run for. */
  units: Schema.NullOr(Schema.String),
  /** What the server was set up with when that version was refused for want of the password. */
  refusedWith: Schema.NullOr(Schema.String),
});
const UNTRIED: typeof Tried.Type = {
  commit: null,
  at: 0,
  again: false,
  units: null,
  refusedWith: null,
};

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/** A pull request's title as a plain line: without the kind of change it is and its numbers. */
export const plainTitle = (title: string) => {
  const bare = title
    .trim()
    .replace(/^[a-z]+(?:\([^)]*\))?!?:\s+/, "")
    .replace(/(?:\s*\((?:#\d+|[A-Z][A-Z0-9]*-\d+)\))+$/, "");
  const line = bare === "" ? title.trim() : bare;
  return cut(`${line.charAt(0).toUpperCase()}${line.slice(1)}`, 160);
};
/** What a version is called: the time it was merged, with its day when that isn't today. */
export const versionAt = (at: number, zone: string, now: number) => {
  const day = (time: number) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "long" }).format(
      time,
    );
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  return `the version of ${day(at) === day(now) ? "" : `${day(at)}, `}${clock}`;
};
/** Files and their digests as one digest. */
const digestOfAll = (files: ReadonlyMap<string, string>) =>
  updater.digestOf(
    [...files]
      .map((one) => one.join(" "))
      .toSorted()
      .join("\n"),
  );
const counted = (count: number) => (count === 1 ? "1 change" : `${count} changes`);
const small = (commit: string) => `(${commit.slice(0, 7)})`;
const quotedList = (changes: ReadonlyArray<typeof Change.Type>) => [
  ...changes.slice(0, SHOWN).map(({ title }) => `- ${inline(spelled(plainTitle(title)))}`),
  ...(changes.length > SHOWN ? [`- and ${changes.length - SHOWN} more`] : []),
];

const newsOf = (next: Next, now: number) =>
  next.since === null
    ? "GitHub doesn't know the version that runs now, so what is new since then can't be listed."
    : `New since ${versionAt(next.since, next.zone, now)}, which runs now:\n${quotedList(next.changes).join("\n")}`;

/** The card's text for an update the owner can say yes to. */
export const updateBody = (next: Next, now: number, wait = TIMES.wait) =>
  [
    newsOf(next, now),
    `The server is away for a moment while it updates. The update waits until no agent works, for ${wait} minutes at most; without such a moment, nothing changes. If the new version doesn't start, the old one comes back.`,
    `Version ${next.commit.slice(0, 7)}`,
  ].join("\n\n");

/**
 * The lines that set the server up for this version: a fresh checkout of exactly it, whose own script
 * builds and runs the two setups. Each line stands alone, so pasting them again does no harm.
 */
const setupLines = ({ repo, commit }: Next) => {
  const folder = `~/v3studio-${commit.slice(0, 7)}`;
  return [
    `git clone --filter=blob:none https://github.com/${repo}.git ${folder}`,
    `git -C ${folder} checkout --detach ${commit}`,
    `${folder}/loop/update/setup-version.sh ${commit}`,
  ].join("\n");
};

/** The card's text for one that needs the server's password, with what to run in place of a Yes. */
export const passwordBody = (next: Next, now: number, itself: boolean) =>
  [
    `This version changes what only the server's password can: ${next.files.map((file) => inline(spelled(file))).join(", ")}. So V3 Studio can't put it in by itself.`,
    `On the server, signed in as ${inline(spelled(next.user))}, paste these lines. They fetch this version, build what it needs, and ask for the password:`,
    `\`\`\`\n${setupLines(next)}\n\`\`\``,
    itself
      ? "Once they have run, the server updates by itself."
      : "Once they have run, the dispatcher can propose the update again.",
    newsOf(next, now),
    `Version ${next.commit.slice(0, 7)}`,
  ].join("\n\n");

/** What an update came to, in plain words, and whether the version may be tried again as it is. */
export const endText = (
  next: Next,
  ended: updater.Ended,
  now: number,
  wait = TIMES.wait,
): { readonly done: boolean; readonly again: boolean; readonly text: string } => {
  const version = versionAt(next.at, next.zone, now);
  const old = next.since === null ? "the version it had" : versionAt(next.since, next.zone, now);
  const nothing = (why: string, again = false) => ({
    done: false,
    again,
    text: `Nothing changed: ${why} ${small(next.commit)}`,
  });
  switch (ended.end) {
    case "done":
      return {
        done: true,
        again: false,
        text: `The server updated to ${version}${next.since === null ? "" : `, with ${counted(next.changes.length)}`} ${small(next.commit)}`,
      };
    case "there":
      return nothing(`the server runs ${version} already`);
    case "older":
      return nothing("the server runs a newer version by now");
    case "odd":
      return {
        done: false,
        again: false,
        text: `The server updated to ${version}, but its workflows don't load: ${ended.why} ${small(next.commit)}`,
      };
    case "waited":
      return nothing(
        `after ${wait} minutes this was still at work: ${ended.names.map((name) => cut(name, 120)).join(", ")}`,
        true,
      );
    case "busy":
      return nothing("another update or a project's setup was at work on the server", true);
    case "unanswered":
      return nothing(ended.why, true);
    case "password":
      return nothing(
        `this version needs the server's password, for ${ended.files.join(", ")}. On the server, signed in as ${next.user}, paste these lines:\n${setupLines(next)}\n`,
      );
    case "refused":
      return nothing(ended.why);
    case "back":
      return {
        done: false,
        again: false,
        text: `The update failed, and the server is back on ${old}, as it was: ${ended.why} ${small(next.commit)}`,
      };
    case "stuck":
      return {
        done: false,
        again: false,
        text: `The update failed, and the old version isn't back as it was: ${ended.why}. On the server, sudo v3studio-update --recover tries again ${small(next.commit)}`,
      };
    case "cut":
      return {
        done: false,
        again: false,
        text: `The update was cut off, and it isn't known how far it got. The server runs ${ended.runs === next.commit ? version : ended.runs === next.runs ? old : "another version"}. On the server, sudo v3studio-update --recover puts right what is left of it ${small(next.commit)}`,
      };
  }
};

export const serverUpdates = (loop: Loop, times: typeof TIMES = TIMES) => {
  /** The newest version of `main` with every check green, if the server doesn't run it. */
  const look = Effect.fn("serverUpdate.look")(function* (
    who: NonNullable<ReturnType<typeof serverUpdater>>,
  ) {
    const config = loadMachine()?.github;
    const runs = updater.installed();
    if (config === undefined || runs === undefined) {
      return { refused: "This server isn't set up for updates: loop/update/README.md says how" };
    }
    const { since, changes } = yield* github.mergedSince(config, who.repo, "main", runs);
    // Of a version GitHub doesn't know, as one built by hand, what is newer can't be told.
    const newer = changes.filter(({ sha }) => sha !== runs);
    if (newer.length === 0) return { refused: "The server runs the newest version already" };
    const commit = yield* github.firstGreen(
      config,
      who.repo,
      newer.map(({ sha }) => sha),
    );
    const from = newer.findIndex(({ sha }) => sha === commit);
    const picked = newer[from];
    if (picked === undefined) {
      return { refused: "Nothing newer has passed all its checks on GitHub yet" };
    }
    const tree = yield* github.treeAt(config, who.repo, picked.sha);
    const { read } = yield* github.filesAt(
      config,
      who.repo,
      picked.sha,
      Object.keys(tree.files).filter(updater.isUnit),
    );
    const wants = new Map(read.map(({ path, content }) => [path, updater.digestOf(content)]));
    const has = updater.unitsHere();
    return {
      commit: picked.sha,
      at: picked.at,
      since,
      runs,
      zone: who.zone,
      changes: newer.slice(from).map(({ title, at }) => ({ title, at })),
      // A list GitHub cut short says nothing: the updater looks at them all itself.
      files: tree.cut
        ? []
        : [...new Set([...wants.keys(), ...has.keys()])]
            .filter((path) => wants.get(path) !== has.get(path))
            .toSorted(),
      units: digestOfAll(wants),
      has: digestOfAll(has),
      repo: who.repo,
      user: NodeOS.userInfo().username,
    } satisfies Next;
  });

  const triedOf = (projectId: string) => store.entry(keys.serverUpdateTried(projectId), Tried);
  const note = (projectId: string, tried: Partial<typeof Tried.Type>) =>
    Effect.asVoid(
      triedOf(projectId).update((before) => ({
        ...Option.getOrElse(before, () => UNTRIED),
        ...tried,
      })),
    );

  /**
   * While an update waits, holds it back for each answer the owner gives another run until that run has
   * used it: the updater waits for what has an entry under `at-work/`, as it does for an agent.
   */
  const heedAnswers = Effect.fn("serverUpdate.heedAnswers")(function* (own: string) {
    const held = store.entry(keys.answerAtWork(own), Schema.Struct({ run: Schema.String }));
    // Kept, so that an answer from just before a restart still counts after it.
    const cards = store.entry(keys.serverUpdateCards(own), Cards);
    const before = Option.getOrUndefined(yield* cards.get);
    let open = new Map((before?.open ?? []).map((card) => [`${card.run}/${card.name}`, card]));
    const answered = new Map((before?.answered ?? []).map(({ run, at }) => [run, at]));
    let holds: string | undefined;
    let noted: string | undefined;
    const once = Effect.gen(function* () {
      const asking = new Map<string, { readonly run: string; readonly name: string }>(
        (yield* T3.runs({ status: "waiting" })).flatMap(({ id, question }) =>
          question === null || id === own
            ? []
            : [[`${id}/${question.name}`, { run: id, name: question.name }] as const],
        ),
      );
      for (const [key, card] of open) {
        if (asking.has(key)) continue;
        const end = yield* T3.questionEnd(card);
        if (end.state === "answered" && end.at !== null) {
          answered.set(card.run, Date.parse(end.at));
        }
      }
      open = asking;
      const running = new Set((yield* T3.runs({ status: "running" })).map(({ id }) => id));
      const now = yield* Effect.sync(Date.now);
      for (const [run, at] of answered) {
        const age = now - at;
        if (age >= times.answer || (!running.has(run) && age >= times.settle)) answered.delete(run);
      }
      const seen = [...open.keys(), ...[...answered].flat()].join(" ");
      if (seen !== noted) {
        yield* cards.set({
          open: [...open.values()],
          answered: [...answered].map(([run, at]) => ({ run, at })),
        });
      }
      noted = seen;
      const next = [...answered.keys()][0];
      if (next === holds) return;
      yield* next === undefined ? held.delete : held.set({ run: next });
      holds = next;
    });
    // What an earlier life of this server left would hold the update up for good.
    yield* Effect.ignore(held.delete);
    for (;;) {
      yield* Effect.ignore(once);
      yield* Effect.sleep(times.look);
    }
  });

  /**
   * Starts root's update to `commit`, unless try `nth` of run `id` did before, and says how it ended.
   * This server stops in the middle, and the step runs again after: it then only waits and reads.
   */
  const updateOnce = Effect.fn("serverUpdate.updateOnce")(function* (
    id: string,
    nth: number,
    commit: string,
    { at, logs }: typeof Began.Type,
  ) {
    const begun = store.entry(keys.serverUpdateBegun(id, nth), Begun);
    const before = yield* begun.get;
    if (Option.isNone(before) && nth > 1) yield* Effect.sleep(times.busy);
    let said: string | undefined;
    if (Option.isNone(before) && updater.logOf(commit, logs) === undefined) {
      yield* begun.set({ at });
      said = yield* Effect.promise(() => updater.update(commit, times.wait));
    }
    // It goes on without who started it, so its own word that it ended is the one that counts.
    const going = Effect.tryPromise({
      try: updater.going,
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    }).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced(times.look) }));
    while (yield* going) yield* Effect.sleep(times.look);
    const log = updater.logOf(commit, logs) ?? said;
    if (log !== undefined) return updater.endOf(log, commit);
    // Begun before a restart, yet without a log that names the version: this one was cut off before it
    // did, or another update was at work and nothing of this one began.
    return updater.endedUnnamed(logs) ? updater.endOf("", commit) : { end: "busy" as const };
  });
  /** Tries again after a rest while another update or a project's setup is at work. */
  const updateOnceFree = Effect.fn("serverUpdate.updateOnceFree")(function* (
    id: string,
    commit: string,
    began: typeof Began.Type,
  ) {
    for (let nth = 1; nth < times.tries; nth++) {
      const ended = yield* updateOnce(id, nth, commit, began);
      if (ended.end !== "busy") return ended;
    }
    return yield* updateOnce(id, times.tries, commit, began);
  });

  const update = workflow(
    UPDATES,
    {
      version: 1,
      title: "Update the server",
      description: "Puts the newest version of V3 Studio that passed every check on this server.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project that is V3 Studio itself. */
        projectId: Schema.String,
        /** Its dispatcher asked, which takes the owner's Yes, or the switch in its settings did. */
        by: Schema.Literals(["dispatcher", "switch"]),
        replaces: Replaces,
      }),
      asks: { [QUESTION]: "Update the server" },
      onEnd: (_, end) => store.entry(keys.answerAtWork(end.id), Schema.Unknown).delete,
    },
    Effect.fn(function* ({ projectId, by, replaces }, run) {
      const next = yield* step(
        "version",
        {
          returns: Schema.Union([Refused, Next]),
          retry: { times: 3, schedule: Schedule.exponential("5 seconds") },
          label: {
            title: "Looking for a newer version that passed every check",
            outcome: (found) =>
              "refused" in found
                ? found.refused
                : {
                    text: counted(found.changes.length),
                    points: found.changes.map(({ title }) => plainTitle(title)),
                  },
          },
        },
        Effect.gen(function* () {
          const who = serverUpdater(loop);
          if (who === undefined || who.project !== projectId) {
            return {
              refused:
                "Only the dispatcher of the project that is V3 Studio itself, while it is on, updates this server",
            };
          }
          if (who.itself !== (by === "switch")) {
            return {
              refused: who.itself
                ? "The owner has the server update itself once a new version passed its checks, so there is nothing to propose"
                : "The owner hasn't turned on that the server updates itself",
            };
          }
          const others = (yield* T3.runs({
            keyPrefix: keys.serverUpdates(projectId),
            status: GOING,
          })).filter((one) => one.id !== replaces?.run);
          // Newest first: of two begun at once, the older goes on.
          if (others.length > 1 && others.at(-1)?.id !== run.id) {
            return { refused: "Another update is on a card or under way already" };
          }
          return yield* look(who);
        }),
      );
      if ("refused" in next) return yield* stop(next.refused);
      const now = yield* step(
        "now",
        { returns: Schema.Number, label: kept },
        Effect.sync(Date.now),
      );
      yield* T3.title(`Server update to ${versionAt(next.at, next.zone, now)}`);

      if (next.files.length > 0) {
        yield* step(
          "password",
          {
            returns: Schema.Void,
            label: { title: "Noting that it needs the password", ...kept },
          },
          note(projectId, { units: next.units }),
        );
        const card = ask(QUESTION, {
          kind: QUESTION,
          title: "Update the server? It needs the server's password",
          label: { title: "Telling the owner what to run" },
          choices: [{ value: "OK", description: "Nothing is updated from here." }],
          data: { body: passwordBody(next, now, by === "switch") },
          timeout: WAITS,
        });
        if (Option.isNone(yield* inPlace(run, QUESTION, card, { replaces }))) {
          return yield* unanswered(run, QUESTION, UNANSWERED);
        }
        return yield* stop(
          `Nothing changed: this version needs the server's password, and the card said what to run for it ${small(next.commit)}`,
        );
      }

      if (by === "dispatcher") {
        const card = ask(QUESTION, {
          kind: QUESTION,
          title: "Update the server?",
          label: { title: "Asking the owner to approve it" },
          choices: [
            { value: YES, description: "Put exactly this version on the server." },
            { value: "Not now", description: "Nothing changes." },
          ],
          data: { body: updateBody(next, now, times.wait) },
          timeout: WAITS,
        });
        const answer = yield* inPlace(run, QUESTION, card, { replaces });
        if (Option.isNone(answer)) {
          return yield* unanswered(run, QUESTION, UNANSWERED);
        }
        if (answer.value.choice !== YES) return { text: "The owner said not now" };
        // Only an app the owner signed in to records a session: any other Yes is no one's.
        const session = answer.value.answeredBySession;
        if (typeof session !== "string" || session === "") {
          return { text: "Nothing changed: the Yes came from no app the owner signed in to" };
        }
      }

      const began = yield* step(
        "begin",
        {
          returns: Schema.Union([Refused, Began]),
          label: { title: "Checking that it may still go", ...kept },
        },
        Effect.gen(function* () {
          const who = serverUpdater(loop);
          if (who === undefined || who.project !== projectId) {
            return {
              refused: "the dispatcher is off now, or its project is no longer V3 Studio itself",
            };
          }
          if (by === "switch" && !who.itself) {
            return { refused: "the owner turned off that the server updates itself" };
          }
          const at = yield* Effect.sync(Date.now);
          // First, so the switch never tries this version by itself again, however this ends.
          yield* note(projectId, { commit: next.commit, at, again: false, refusedWith: null });
          return { at, logs: updater.logs() };
        }),
      );
      if ("refused" in began) return yield* stop(`Nothing changed: ${began.refused}`);

      // The rests between tries are part of it, as an answer the owner gives in one counts too.
      const ended = yield* step(
        "put-in",
        {
          returns: updater.Ended,
          label: {
            title: "Updating the server once no agent works",
            outcome: (value) =>
              value.end === "waited"
                ? { text: "These were still at work", points: value.names }
                : endText(next, value, now, times.wait).text,
          },
        },
        Effect.raceFirst(updateOnceFree(run.id, next.commit, began), heedAnswers(run.id)).pipe(
          Effect.ensuring(
            Effect.ignore(store.entry(keys.answerAtWork(run.id), Schema.Unknown).delete),
          ),
        ),
      );
      const told = yield* step(
        "told",
        {
          returns: Schema.Struct({ done: Schema.Boolean, text: Schema.String }),
          label: { title: "Noting how it went", ...kept },
        },
        Effect.gen(function* () {
          const at = yield* Effect.sync(Date.now);
          const { done, again, text } = endText(next, ended, at, times.wait);
          const refusedWith = ended.end === "password" ? next.has : null;
          yield* note(projectId, { commit: next.commit, at, again, refusedWith });
          yield* store.entry(keys.serverUpdateCards(run.id), Cards).delete;
          return { done, text };
        }),
      );
      // Ended so, lists and messages show it as one that isn't done.
      return told.done ? { text: told.text } : yield* stop(told.text);
    }),
  );

  const itself = (() => {
    try {
      return serverUpdater(loop)?.itself === true;
    } catch {
      return false;
    }
  })();
  workflow(
    "loop-server-update-watch",
    {
      version: 1,
      title: "Look for a new version for the server",
      description: "Starts an update of the server once a newer version passed every check.",
      outcome: () => "Started an update of the server",
      payload: T3.Tick,
      listed: "background",
      triggers: itself ? [every("5 minutes")] : [],
      concurrency: 1,
    },
    Effect.fn(function* () {
      const began = yield* step(
        "look",
        { returns: Schema.Boolean, label: { title: "Looking for a newer version", ...kept } },
        Effect.gen(function* () {
          const who = serverUpdater(loop);
          if (who === undefined || !who.itself) return false;
          const going = yield* T3.runs({
            keyPrefix: keys.serverUpdates(who.project),
            status: GOING,
          });
          // One under way has its version, and the next look finds what came since.
          if (going.some(({ question }) => question === null)) return false;
          const next = yield* look(who);
          if ("refused" in next) return false;
          const tried = Option.getOrElse(yield* triedOf(who.project).get, () => UNTRIED);
          const now = yield* Effect.sync(Date.now);
          if (next.files.length > 0) {
            if (tried.units === next.units) return false;
          } else if (
            tried.commit === next.commit &&
            (tried.refusedWith === null
              ? !tried.again || now - tried.at < times.again
              : tried.refusedWith === next.has)
          ) {
            // Refused for want of the password, it goes again once the owner has set the server up for it.
            return false;
          }
          if (going.length > 0) {
            // The switch says what its card asks, or the lines on it have run.
            for (const { id } of going) {
              yield* T3.withdraw({
                run: id,
                name: QUESTION,
                reason: "The server updates by itself now",
              });
            }
            return false;
          }
          const thread = yield* store.entry(
            keys.dispatcherThread(who.name, who.project),
            DispatcherThreads,
          ).get;
          yield* start(
            update,
            { projectId: who.project, by: "switch" },
            {
              key: `${keys.serverUpdates(who.project)}${next.commit}/${now}/`,
              ...(Option.isNone(thread)
                ? {}
                : { subject: { threadId: thread.value.last, projectId: who.project } }),
            },
          );
          return true;
        }),
      );
      return began ? undefined : yield* skip("No newer version to put in");
    }),
  );
};
