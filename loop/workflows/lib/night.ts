// What one of Aristotle's nights came to, decided from how GitHub's job ended and what Aristotle holds
// of its run: which faults are new, and the words for it. Pure, so the runs in `nights.ts` only journal
// what these return.
import type { Elsewhere, Unchecked } from "./aristotle.ts";
import type { ListedRun } from "./github.ts";
import { functionAt } from "./functionAt.ts";
import { type Ended, OUT_OF_TIME, type Part, PARTS } from "./nightFile.ts";
import { listing } from "./proof.ts";

/** A property Aristotle refuted, and where the code it is about stands in the repository. */
const Fault = Schema.Struct({
  name: Schema.String,
  file: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Number),
  /** The function that line is in, as far as the file's text tells. */
  within: Schema.NullOr(Schema.String),
  states: Schema.String,
  why: Schema.String,
});
export type Fault = typeof Fault.Type;

/** What a check hadn't refuted when its run stopped short: how many properties, and in which files. */
const Left = Schema.Struct({ count: Schema.Number, files: Schema.Array(Schema.String) });

/** What came of one check. */
export const Came = Schema.Union([
  /** "no run": Aristotle has none for it and no property came of it, as an older file's with no code to review. */
  Schema.Struct({ state: Schema.Literals(["nothing", "no run", "stands"]) }),
  /** It didn't run or finish, or couldn't be read, so it says nothing about faults. */
  Schema.Struct({
    state: Schema.Literal("unfinished"),
    why: Schema.String,
    left: Schema.optional(Left),
    /** Whether later nights pass over its code all the same. */
    passes: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    state: Schema.Literal("checked"),
    total: Schema.Number,
    proved: Schema.Number,
    faults: Schema.Array(Fault),
    /** Whether Aristotle stopped with a question, and left the rest undone. */
    asks: Schema.Boolean,
    /** Why it broke off after what it refuted, if it did: then nothing else of it counts. */
    cut: Schema.NullOr(Schema.String),
    /** Whether that was before Aristotle checked what it refuted, so that any of it may be wrong. */
    unsure: Schema.Boolean,
    /** Aristotle's own words on the run. */
    summary: Schema.String,
    left: Schema.optional(Left),
    passes: Schema.optional(Schema.Boolean),
  }),
]);
export type Came = typeof Came.Type;
export type Night = Readonly<Record<Part, Came>>;

const SHORT = {
  credits: "Aristotle had no credits left for it",
  busy: "another of your projects was running on Aristotle, and free credits allow one at a time",
  billing: "Aristotle couldn't check your organization's credits",
  budget: "its run on Aristotle used up what it may use",
  failed: "its run failed on Aristotle",
  cancelled: "its run was cancelled on Aristotle",
  paused: "it stopped to ask whether to go on",
} as const;
const RESUMED =
  "If you resume it, V3 Studio neither stops it nor reports it, and no night starts a review until it ends";
const RAN_OUT = "it ran out of time";
/**
 * How many hours a night's run on Aristotle may go on before V3 Studio stops it, as a limit on what it
 * costs: the first paid night used about 8 credits a minute, so about 1,440 in this time.
 */
export const HOURS_MOST = 3;
const STOPPED = `V3 Studio stopped it after ${HOURS_MOST} hours`;

type Short = Ended & { readonly state: "short" };
/**
 * Why a check didn't finish whose job ended as `ended`, as far as Aristotle says of its run; `stopped`
 * if V3 Studio stopped that.
 */
export const shortWhy = (found: Elsewhere | undefined, ended?: Short, stopped = false) => {
  const broke =
    found?.state === "short" ? found.why : found?.state === "ended" ? found.cut : undefined;
  if (stopped && (found === undefined || broke === "cancelled")) return STOPPED;
  // Aristotle only knows that its run was cancelled, which the job did.
  if (ended?.code === OUT_OF_TIME && ended.left !== true) return RAN_OUT;
  if (broke === "cancelled" && ended?.why !== undefined) return ended.why;
  if (broke != null) {
    const paused = found !== undefined && "paused" in found;
    return paused
      ? `its run is paused on Aristotle until you resume or cancel it, as ${SHORT[broke]}. ${RESUMED}`
      : SHORT[broke];
  }
  if (ended?.why !== undefined) return ended.why;
  if (ended?.left === true) return "GitHub's job ended before its run on Aristotle did";
  return ended?.code === null
    ? "its job failed, and its log can't be read"
    : `it didn't finish${ended === undefined ? "" : ` (exit code ${ended.code})`}`;
};

/** A path of Aristotle's, which starts from the folder it got, as the repository has it. */
export const inFolder = (folder: string, file: string) =>
  folder === "." ? file : `${folder}/${file}`;

/** The line of `text` that reads `anchor`, where one alone does, as Aristotle's CLI finds it. */
const lineOf = (text: string, anchor: string) => {
  const wanted = anchor.trim();
  const lines = text.split("\n").map((line) => line.trim());
  const at = wanted === "" ? -1 : lines.indexOf(wanted);
  return at === -1 || at !== lines.lastIndexOf(wanted) ? null : at + 1;
};

/**
 * What a check came to that finished, or stopped short with something refuted, by what Aristotle holds
 * of its run. `textOf` gives a file as it was checked, and `folder` is the one the job sent.
 */
export const cameOf = (
  ended: Ended & { readonly state: "finished" | "short" },
  found: Exclude<Elsewhere, { readonly state: "unread" }>,
  textOf: (file: string) => string | undefined,
  folder: string,
  /** Whether V3 Studio stopped its run. */
  stopped = false,
): Came => {
  const short = ended.state === "short" ? ended : undefined;
  const unchecked: Unchecked | undefined = "unchecked" in found ? found.unchecked : undefined;
  const more = {
    ...(unchecked === undefined
      ? {}
      : {
          left: {
            count: unchecked.count,
            files: unchecked.files.map((file) => inFolder(folder, file)),
          },
        }),
    ...(ended.passes === true ? { passes: true } : {}),
  };
  const unfinished = (why: string) => ({ state: "unfinished", why, ...more }) as const;
  const { passed, counted } = ended.state === "finished" ? ended : { passed: false, counted: null };
  // By an older file, a change with no code to review reads so, and its job passes.
  const old = ended.state === "finished" && ended.old === true;
  if (found.state === "none" && old && counted?.all === 0) {
    return { state: "no run" };
  }
  if (found.state === "continued") {
    return unfinished(
      "someone has written or started another run in its project on Aristotle since. V3 Studio can't tell that from the night's own run, so it neither reads nor stops it",
    );
  }
  // Without a result of its own and with no run to read, it says why its job ended.
  if (short !== undefined && found.state !== "ended") {
    return unfinished(shortWhy(found, short, stopped));
  }
  if (found.state === "none") {
    return unfinished("Aristotle shows V3 Studio no run by the name the night gave it");
  }
  if (found.state === "several") {
    return unfinished("Aristotle has more than one run by the name the night gave it");
  }
  if (found.state === "short") {
    return unfinished(shortWhy(found));
  }
  const faults = found.properties
    .filter(({ outcome }) => outcome === "refuted")
    .map(({ name, file, line: stored, anchor, states, why }) => {
      const path = file === null ? null : inFolder(folder, file);
      const text = path === null ? undefined : textOf(path);
      const line = (text === undefined ? null : lineOf(text, anchor)) ?? stored;
      return {
        name,
        file: path,
        line,
        within:
          path === null || text === undefined || line === null
            ? null
            : functionAt(path, text, line),
        states,
        why,
      };
    })
    // Those of one place together, as they often have one cause.
    .toSorted((a, b) => {
      const [one, other] = [placeOf(a), placeOf(b)];
      return one < other ? -1 : one > other ? 1 : (a.line ?? 0) - (b.line ?? 0);
    });
  if (faults.length < (counted?.refuted ?? 0)) {
    return unfinished("Aristotle no longer holds all that the night refuted");
  }
  // Stopped on GitHub or refused on the way, what it refuted by then is for the night that covers it again.
  if (short?.why !== undefined && short.passes !== true && found.cut !== null) {
    const { left, ...rest } = unfinished(shortWhy(found, short, stopped));
    // Not that it had stated nothing, if that is what it refuted.
    return left === undefined || (left.count === 0 && faults.length > 0) ? rest : { ...rest, left };
  }
  return {
    state: "checked",
    total: found.properties.length,
    proved: found.properties.filter(({ outcome }) => outcome === "proved").length,
    faults,
    asks:
      found.cut === null &&
      (found.asks ||
        (counted?.errors ?? 0) > 0 ||
        // Its job said that it found something. One that gave up before the run ended says nothing.
        (short === undefined && !passed && faults.length === 0)),
    cut: found.cut === null ? null : shortWhy(found, short, stopped),
    // As the CLI has it, what a run refuted counts if it failed or someone cancelled it, and the job then
    // exits with 1. Not if the job's own time ran out, and with any other exit code that can be so.
    unsure: found.cut !== null && short !== undefined,
    summary: found.summary,
    ...more,
  };
};

/** What a fault was settled as. */
export const AS = ["ticket", "turned down", "no fault"] as const;
const Settled = Schema.Struct({
  as: Schema.Literals(AS),
  /** The ticket's address, or why, in the dispatcher's words. */
  text: Schema.String,
  at: Schema.Number,
});

const KnownFault = Schema.Struct({
  name: Schema.String,
  place: Schema.String,
  /** The night's run that found it first. */
  first: Schema.String,
  /** The one that told the dispatcher of it; null while none did. */
  told: Schema.NullOr(Schema.String),
  // The rest is missing from a fault kept before nights went on past one.
  /** The number the dispatcher settles it by. */
  id: Schema.optional(Schema.Number),
  /** The last night's run that found it. */
  last: Schema.optional(Schema.String),
  toldAt: Schema.optional(Schema.Number),
  at: Schema.optional(Schema.NullOr(Schema.String)),
  states: Schema.optional(Schema.String),
  why: Schema.optional(Schema.String),
  unsure: Schema.optional(Schema.Boolean),
  settled: Schema.optional(Settled),
  /** What it was settled as before a later night found it again. */
  was: Schema.optional(Schema.String),
});
export type KnownFault = typeof KnownFault.Type;
/** The faults found, by where each is and its name. */
type Faults = Readonly<Record<string, KnownFault>>;
/** What a project's nights found: each fault until it is settled, and the last ones that were. */
export const Known = Schema.Struct({
  faults: Schema.Record(Schema.String, KnownFault),
  /** The highest number a fault had so far. */
  ids: Schema.optional(Schema.Number),
});
export type Known = typeof Known.Type;
/** The most settled faults kept, by which a later night's are known again. */
const SETTLED_MOST = 200;
/** How long after it was told a fault that no one settled is told again. */
const TELL_AGAIN = 3 * 24 * 3_600_000;

/** `known` with a number for each fault. */
const numbered = (known: Known): Known & { readonly ids: number } => {
  let ids = known.ids ?? 0;
  const faults = Object.fromEntries(
    Object.entries(known.faults).map(([key, one]) => [
      key,
      one.id === undefined ? { ...one, id: ++ids } : one,
    ]),
  );
  return { faults, ids };
};

/** The faults to tell the dispatcher of again at `now`: never told, or told long ago and not settled. */
export const openAt = (known: Known, now: number) => {
  const all = numbered(known);
  const due = Object.entries(all.faults).filter(
    ([, one]) =>
      one.settled === undefined && (one.told === null || now - (one.toldAt ?? 0) > TELL_AGAIN),
  );
  return { known: all, due };
};

/** `known` once the dispatcher was told of the faults at `keys`. */
export const toldOf = (
  known: Known,
  keys: ReadonlyArray<string>,
  by: { readonly told: string; readonly toldAt: number },
): Known => ({
  ...known,
  faults: Object.fromEntries(
    Object.entries(known.faults).map(([key, one]) => [
      key,
      keys.includes(key) ? { ...one, ...by } : one,
    ]),
  ),
});

/** `known` with the open faults numbered `ids` settled, those numbers, and the ones no open fault has. */
export const settle = (
  known: Known,
  ids: ReadonlyArray<number>,
  settled: typeof Settled.Type,
): {
  readonly next: Known;
  readonly done: ReadonlyArray<number>;
  readonly unknown: ReadonlyArray<number>;
} => {
  const all = numbered(known);
  const done: Array<number> = [];
  const faults = Object.entries(all.faults).map(([key, one]): [string, KnownFault] => {
    if (one.id === undefined || !ids.includes(one.id)) return [key, one];
    const { settled: was = settled } = one;
    // Settled the same before, as by a step that a restart runs again, it is done too.
    if (was.as !== settled.as || was.text !== settled.text) return [key, one];
    done.push(one.id);
    return [key, { ...one, settled: was }];
  });
  const old = faults
    .flatMap(([key, { settled }]) => (settled === undefined ? [] : [{ key, at: settled.at }]))
    .toSorted((a, b) => b.at - a.at)
    .slice(SETTLED_MOST)
    .map(({ key }) => key);
  return {
    next: { ...all, faults: Object.fromEntries(faults.filter(([key]) => !old.includes(key))) },
    done: done.toSorted((a, b) => a - b),
    unknown: ids.filter((id) => !done.includes(id)),
  };
};

/** A fault to tell the dispatcher of, with those known before in its function, or maybe in it. */
export interface Untold extends Fault {
  readonly key: string;
  readonly id: number;
  /** What it was settled as before this night found it again. */
  readonly was: string | undefined;
  readonly before: ReadonlyArray<string>;
  /** What they share with it: only the file, where the function of one or the other isn't known. */
  readonly near: "function" | "file";
}

/** Where a fault is, for comparing: an edit above it moves its line, and a night renames it. */
const placeOf = ({ file, within }: Fault) => `${file ?? ""}#${within ?? ""}`;

const wasSettled = ({ as, text }: typeof Settled.Type) =>
  `${as === "ticket" ? "a ticket" : as}: ${text}`;

/**
 * What the faults of night run `run` add to those `known`, each `unsure` where Aristotle didn't check
 * it. A step run again compares with what its first try stored, so one counts as new by the run that
 * found it first.
 */
export const compared = (
  known: Known,
  faults: ReadonlyArray<Fault>,
  run: string,
  unsure = false,
) => {
  const before = numbered(known);
  let ids = before.ids;
  const next: Record<string, KnownFault> = { ...before.faults };
  /** Whether it can be in the fault's function, as far as one of the two isn't known. */
  const maybe = ({ file, within }: Fault, { place }: Faults[string]) =>
    file !== null && (within === null ? place.startsWith(`${file}#`) : place === `${file}#`);
  const keyed = faults.map((fault) => {
    const place = placeOf(fault);
    const own = `${place} ${fault.name}`;
    const same = Object.entries(next).find(
      ([, one]) => one.name === fault.name && maybe(fault, one),
    )?.[0];
    const key = own in next ? own : (same ?? own);
    const held = next[key];
    const { settled, ...open } = held ?? {
      name: fault.name,
      place,
      first: run,
      told: null,
      id: ++ids,
    };
    // Settled before, it is there again: the dispatcher hears of it anew. Not for this same night, as
    // when its step runs again.
    const back = settled !== undefined && open.last !== run;
    if (settled === undefined || back) {
      next[key] = {
        ...open,
        last: run,
        at: whereText(fault),
        states: fault.states,
        why: fault.why,
        unsure,
        ...(back ? { told: null, was: wasSettled(settled) } : {}),
      };
    }
    return { ...fault, key, place, id: open.id ?? 0, was: next[key]?.was };
  });
  const earlier = Object.values(next).filter(({ first }) => first !== run);
  const at = ({ within, place }: (typeof keyed)[number]) =>
    within === null ? [] : earlier.filter((one) => one.place === place);
  return {
    next: { faults: next, ids },
    keys: keyed.map(({ key }) => key),
    // One that is only maybe in the function of another counts as new.
    fresh: keyed.filter((fault) => next[fault.key]?.first === run && at(fault).length === 0).length,
    untold: keyed
      .filter(({ key }) => next[key]?.told === null && next[key].settled === undefined)
      .map((fault): Untold => {
        const { place: _, ...rest } = fault;
        // Only those it was told of: it can't have a ticket for another.
        const told = ({ told }: Faults[string]) => told !== null;
        const here = at(fault).filter(told);
        const others = earlier.filter((one) => told(one) && maybe(fault, one));
        return {
          ...rest,
          before: [...here, ...others].map(({ name }) => name),
          near: others.length === 0 ? "function" : "file",
        };
      }),
  };
};

/** Whether a check looked at code at all: Aristotle can end well with no property stated. */
const looked = (came: Came) => came.state === "checked" && came.total > 0;
const NAMED: Readonly<Record<Part, string>> = { changed: "Changed code" };

/** What a check left unchecked, and that no later night comes back to it, if so. */
const leftText = ({ state, left, passes }: Came & { readonly state: "checked" | "unfinished" }) => {
  const named = left === undefined ? [] : left.files.slice(0, 5);
  const more = (left?.files.length ?? 0) - named.length;
  const places = listing([
    ...named,
    ...(more > 0 ? [`${more} more ${more === 1 ? "file" : "files"}`] : []),
  ]);
  return [
    ...(left === undefined
      ? []
      : [
          left.count === 0
            ? `It had stated nothing ${state === "checked" ? "else " : ""}yet`
            : `Left unchecked: ${left.count} ${left.count === 1 ? "property" : "properties"}${named.length === 0 ? "" : ` in ${places}`}, and any it hadn't stated yet`,
        ]),
    ...(passes === true
      ? [
          "Code that a night doesn't finish is not reviewed again unless it changes or someone starts a run by hand",
        ]
      : []),
  ]
    .map((text) => `. ${text}`)
    .join("");
};

/** What one check came to, on one line. */
export const partText = (part: Part, came: Came) => {
  const name = NAMED[part];
  switch (came.state) {
    case "nothing":
      return "There was no new code to review";
    case "no run":
      return "Nothing was checked. Aristotle shows no run for the night, as when there was no code to review";
    case "stands":
      return "Nothing ran, as nothing has changed since the last night, which failed";
    case "unfinished":
      return `${name}: not checked, as ${came.why}${leftText(came)}`;
    case "checked": {
      if (came.cut !== null) {
        return `${name}: ${came.faults.length} refuted${came.unsure ? ", which Aristotle didn't confirm" : ""}, and the rest not checked, as ${came.cut}${leftText(came)}`;
      }
      const open = came.total - came.proved - came.faults.length;
      const counts = listing([
        `${came.proved} of ${came.total} properties proved`,
        ...(came.faults.length === 0 ? [] : [`${came.faults.length} refuted`]),
        ...(open === 0 ? [] : [`${open} without a result`]),
      ]);
      return `${name}: ${came.total === 0 ? "Aristotle stated nothing about it" : counts}${came.asks ? ". Aristotle stopped with questions only you can answer" : ""}${came.asks || came.total === 0 ? leftText(came) : ""}`;
    }
  }
};

/** Whether every check ran to its end, on some code if there was any, and could be read. */
export const isWhole = (night: Night) =>
  PARTS.every((part) => {
    const came = night[part];
    return (
      came.state !== "unfinished" &&
      (came.state !== "checked" || (looked(came) && !came.asks && came.cut === null))
    );
  });

/** Whether what a night refuted may be wrong, as Aristotle didn't check it. */
export const isUnsure = (night: Night) =>
  PARTS.some((part) => {
    const came = night[part];
    return came.state === "checked" && came.unsure;
  });

const INCOMPLETE = "The night is incomplete";
const headOf = (night: Night, faults: number, fresh: number) => {
  const named = `${isUnsure(night) ? "possible " : ""}fault${faults === 1 ? "" : "s"}`;
  if (faults > 0) {
    const all = `${faults} ${fresh === faults ? "new " : ""}${named}`;
    if (fresh === faults) return all;
    const where = faults === 1 ? "at a place known before" : "all at places known before";
    return fresh === 0 ? `${all}, ${where}` : `${all}, ${fresh} of them new`;
  }
  if (PARTS.every((part) => night[part].state === "checked" && !looked(night[part]))) {
    return "Nothing was checked";
  }
  if (!isWhole(night)) return INCOMPLETE;
  return PARTS.some((part) => night[part].state === "checked") ? "Nothing refuted" : undefined;
};

/** What a night came to. It never says that there are no faults, only what Aristotle refuted. */
export const nightText = (night: Night, faults: number, fresh: number) => {
  const head = headOf(night, faults, fresh);
  return [
    ...(head === undefined ? [] : [head]),
    ...(faults > 0 && !isWhole(night) ? [INCOMPLETE] : []),
    ...PARTS.map((part) => partText(part, night[part])),
  ].join(". ");
};

/** Whether an ended night is news by itself: it found a fault, or didn't finish or get read. */
export const isNews = (run: { readonly status: string; readonly detail: string | null }) =>
  ["stopped", "cancelled"].includes(run.status) ||
  /^\d+ (?:new )?(?:possible )?fault/.test(run.detail ?? "");

/** Where a fault is, as `push in src/ring.rs:12`. */
export const whereText = ({ file, line, within }: Omit<Fault, "name" | "states" | "why">) =>
  file === null
    ? null
    : `${within === null ? "" : `${within} in `}${file}${line === null ? "" : `:${line}`}`;

/** A fault on one line of the night's page. */
export const faultPoint = (fault: Fault) => {
  const where = whereText(fault);
  return [
    `${fault.name}${where === null ? "" : ` (${where})`}`,
    ...(fault.states === "" ? [] : [`It should hold that: ${fault.states}`]),
    ...(fault.why === "" ? [] : [`It doesn't: ${fault.why}`]),
  ].join(". ");
};

const HOUR = 3_600_000;
/** GitHub starts a night late at times, by hours: past this since the last one, it is missing. */
const LATE = 30 * HOUR;
const DAY = 24 * HOUR;

/** What the watcher keeps of a project's nights. */
export const Watch = Schema.Struct({
  /** When it began to look: a night that ended before isn't read. */
  from: Schema.Number,
  /** When GitHub last answered, and when the last night started, in epoch milliseconds. */
  looked: Schema.Number,
  last: Schema.Number,
  /** From when the next one is waited for: that, or later where none was due or one was missed since. */
  waits: Schema.Number,
  /** Whether GitHub started nights at all, as it last said. */
  on: Schema.Boolean,
  /** The nights read, of those GitHub still lists, as `<run>.<attempt>`. */
  read: Schema.Array(Schema.String),
  /** Why none came, once that was told: the same reason isn't told again until a night comes. */
  missed: Schema.optional(Schema.String),
});
export type Watch = typeof Watch.Type;

/** One try of a night on GitHub. */
export const tryOf = (run: { readonly id: number; readonly attempt: number }) =>
  `${run.id}.${run.attempt}`;

/**
 * What a look at `now` has to read: the first of the nights that ended since, and whether one is missing,
 * by when the last one started. The others wait for later looks, as each is compared with what those
 * before it found, and none is begun while one is being read. `runs` is undefined where GitHub couldn't be
 * read: then it is missing only once GitHub hasn't answered for as long, as no one can say that none came.
 */
export const lookedAt = (
  before: Watch | undefined,
  runs: ReadonlyArray<ListedRun> | undefined,
  now: number,
  /** Why none would have come, as GitHub says now. */
  why: string,
  /** Whether GitHub starts nights at all, as far as it says, and whether one is being read. */
  { on = true, reading = false } = {},
): {
  readonly next: Watch;
  readonly ended: ListedRun | undefined;
  /** When the last one started, and from when this one was waited for, which tells one miss from another. */
  readonly missing: { readonly last: number; readonly waits: number } | null;
} => {
  const was: Watch = before ?? { from: now, looked: now, last: now, waits: now, on, read: [] };
  if (runs === undefined) {
    const told = now - was.looked <= LATE || was.missed === why;
    return {
      ended: undefined,
      missing: told ? null : { last: was.looked, waits: was.looked },
      next: told ? was : { ...was, missed: why },
    };
  }
  // GitHub lists a run by its latest try alone. One before it has ended, no one knows when.
  const tries = runs.flatMap((run) => [
    ...Array.from({ length: run.attempt - 1 }, (_, before) => ({
      ...run,
      attempt: before + 1,
      done: true,
      updatedAt: run.createdAt,
    })),
    run,
  ]);
  const ended = reading
    ? undefined
    : tries
        // However old, as after the setting was off a while: no later night finds its faults again.
        .filter((run) => run.done && run.updatedAt > was.from && !was.read.includes(tryOf(run)))
        .toSorted((a, b) => a.createdAt - b.createdAt || a.attempt - b.attempt)[0];
  const last = Math.max(was.last, ...runs.map(({ createdAt }) => createdAt));
  // No one looked for a day, so no one can say that a night of then is missing. And where GitHub started
  // none until now, none was due.
  const anew = now - was.looked > DAY || (on && !was.on);
  const waits = Math.max(was.waits, last, anew ? now : 0);
  // One that waits for a runner, or that someone ran again, may end yet.
  const missing = now - waits > LATE && runs.every(({ done }) => done);
  const came = runs.some(({ createdAt }) => createdAt > was.last);
  const missed = missing ? why : came ? undefined : was.missed;
  return {
    ended,
    missing: missing && (came || why !== was.missed) ? { last, waits } : null,
    next: {
      from: was.from,
      looked: now,
      last,
      waits: missing ? waits + DAY : waits,
      on,
      ...(missed === undefined ? {} : { missed }),
      read: [
        ...was.read.filter((one) => tries.some((run) => tryOf(run) === one)),
        ...(ended === undefined ? [] : [tryOf(ended)]),
      ],
    },
  };
};
