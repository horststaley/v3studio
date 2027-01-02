// What one of Aristotle's nights came to, decided from how GitHub's job ended and what Aristotle holds
// of its run: which faults are new, and the words for it. Pure, so the runs in `nights.ts` only journal
// what these return.
import type { Elsewhere } from "./aristotle.ts";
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

/** What came of one check. */
export const Came = Schema.Union([
  /** "no run": Aristotle has none for it and no property came of it, as when no code had changed. */
  Schema.Struct({ state: Schema.Literals(["nothing", "no run", "stands"]) }),
  /** It didn't run or finish, or couldn't be read, so it says nothing about faults. */
  Schema.Struct({ state: Schema.Literal("unfinished"), why: Schema.String }),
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
  paused: "its run is paused on Aristotle until you resume or cancel it",
} as const;
const RAN_OUT = "it ran out of time";
/** Why a check whose program exited `code` didn't finish, as far as Aristotle says of its run. */
export const shortWhy = (found: Elsewhere | undefined, code?: number | null) =>
  // Aristotle only knows that its run was cancelled, which the job did.
  code === OUT_OF_TIME
    ? RAN_OUT
    : found?.state === "short" && found.why !== null
      ? SHORT[found.why]
      : code === null
        ? "its job failed, and its log can't be read"
        : `it didn't finish${code === undefined ? "" : ` (exit code ${code})`}`;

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
): Came => {
  const unfinished = (why: string) => ({ state: "unfinished", why }) as const;
  const { passed, counted } = ended.state === "finished" ? ended : { passed: false, counted: null };
  // A change with no code in it starts no run, and its job passes. So does one whose run stated no
  // property and didn't get its name, which GitHub's job doesn't tell apart.
  if (found.state === "none" && passed && counted?.all === 0) {
    return { state: "no run" };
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
  const ranOut = ended.state === "short" && ended.code === OUT_OF_TIME;
  return {
    state: "checked",
    total: found.properties.length,
    proved: found.properties.filter(({ outcome }) => outcome === "proved").length,
    faults,
    asks:
      found.cut === null &&
      (found.asks || (counted?.errors ?? 0) > 0 || (!passed && faults.length === 0)),
    cut: found.cut === null ? null : ranOut ? RAN_OUT : SHORT[found.cut],
    // As the CLI has it, what a run refuted counts if it failed or someone cancelled it, and the job then
    // exits with 1. Not if the job's own time ran out, and with any other exit code that can be so.
    unsure: found.cut !== null && ended.state === "short",
    summary: found.summary,
  };
};

const KnownFault = Schema.Struct({
  name: Schema.String,
  place: Schema.String,
  /** The night's run that found it first. */
  first: Schema.String,
  /** The one that told the dispatcher of it; null while none did. */
  told: Schema.NullOr(Schema.String),
});
/** The faults found since the last night that passed, by where each is and its name. */
type Faults = Readonly<Record<string, typeof KnownFault.Type>>;
/** What a project's nights found so far. */
export const Known = Schema.Struct({
  /** The night with the newest code compared: when GitHub made it, and started its latest try. */
  newest: Schema.Struct({ made: Schema.Number, started: Schema.Number }),
  faults: Schema.Record(Schema.String, KnownFault),
});

/** A fault to tell the dispatcher of, with those known before in its function, or maybe in it. */
export interface Untold extends Fault {
  readonly key: string;
  readonly before: ReadonlyArray<string>;
  /** What they share with it: only the file, where the function of one or the other isn't known. */
  readonly near: "function" | "file";
}

/** Where a fault is, for comparing: an edit above it moves its line, and a night renames it. */
const placeOf = ({ file, within }: Fault) => `${file ?? ""}#${within ?? ""}`;

/**
 * What the faults of night run `run` add to those `known`. A step run again compares with what its
 * first try stored, so one counts as new by the run that found it first.
 */
export const compared = (known: Faults, faults: ReadonlyArray<Fault>, run: string) => {
  const next: Record<string, Faults[string]> = { ...known };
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
    next[key] ??= { name: fault.name, place, first: run, told: null };
    return { ...fault, key, place };
  });
  const earlier = Object.values(next).filter(({ first }) => first !== run);
  const at = ({ within, place }: (typeof keyed)[number]) =>
    within === null ? [] : earlier.filter((one) => one.place === place);
  return {
    next,
    keys: keyed.map(({ key }) => key),
    // One that is only maybe in the function of another counts as new.
    fresh: keyed.filter((fault) => next[fault.key]?.first === run && at(fault).length === 0).length,
    untold: keyed
      .filter(({ key }) => next[key]?.told === null)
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

interface Made {
  readonly made: number;
  readonly started: number;
}
/**
 * Whether `night` is older than `newest`, by its code and then its try, as one read late is, or one that
 * GitHub ran again: the newer one reviewed that code too, so it tells nothing and clears nothing.
 */
export const isOlder = (night: Made, newest: Made) =>
  night.made < newest.made || (night.made === newest.made && night.started < newest.started);

/** Whether a check looked at code at all: Aristotle can end well with no property stated. */
const looked = (came: Came) => came.state === "checked" && came.total > 0;
const idle = (came: Came) => came.state === "nothing" || came.state === "no run";
/**
 * Whether a night compares with others: it reviewed some code. One with none to review says nothing of
 * the faults before it: GitHub's job goes by the last that passed, which may have stated no property.
 */
export const compares = (night: Night) =>
  PARTS.some((part) => looked(night[part])) &&
  PARTS.every((part) => idle(night[part]) || looked(night[part]));

/** Whether a night leaves no fault of before standing: it checked all there was, and passed. */
export const clears = (night: Night) =>
  compares(night) &&
  PARTS.every((part) => {
    const came = night[part];
    return came.state !== "checked" || (came.faults.length === 0 && !came.asks);
  });

const NAMED: Readonly<Record<Part, string>> = { changed: "Changed code" };

/** What one check came to, on one line. */
export const partText = (part: Part, came: Came) => {
  const name = NAMED[part];
  switch (came.state) {
    case "nothing":
      return "No code had changed";
    case "no run":
      return "No property was checked. Aristotle shows no run for the night, as when no code had changed";
    case "stands":
      return "Nothing ran, as nothing has changed since the last night, which failed";
    case "unfinished":
      return `${name}: not checked, as ${came.why}`;
    case "checked": {
      if (came.cut !== null) {
        return `${name}: ${came.faults.length} refuted${came.unsure ? ", which Aristotle didn't confirm" : ""}, and the rest not checked, as ${came.cut}`;
      }
      const open = came.total - came.proved - came.faults.length;
      const counts = listing([
        `${came.proved} of ${came.total} properties proved`,
        ...(came.faults.length === 0 ? [] : [`${came.faults.length} refuted`]),
        ...(open === 0 ? [] : [`${open} without a result`]),
      ]);
      return `${name}: ${came.total === 0 ? "Aristotle stated nothing about it" : counts}${came.asks ? ". Aristotle stopped with questions only you can answer" : ""}`;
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

const headOf = (night: Night, faults: number, fresh: number, late: boolean) => {
  const named = `${isUnsure(night) ? "possible " : ""}fault${faults === 1 ? "" : "s"}`;
  if (faults > 0 && late) return `${faults} ${named} in code that a newer night reviewed`;
  if (faults > 0) {
    const all = `${faults} ${fresh === faults ? "new " : ""}${named}`;
    if (fresh === faults) return all;
    const where = faults === 1 ? "at a place known before" : "all at places known before";
    return fresh === 0 ? `${all}, ${where}` : `${all}, ${fresh} of them new`;
  }
  if (PARTS.every((part) => night[part].state === "checked" && !looked(night[part]))) {
    return "Nothing was checked";
  }
  if (!isWhole(night)) return "The night didn't finish";
  return PARTS.some((part) => night[part].state === "checked") ? "Nothing refuted" : undefined;
};

/** What a night came to. It never says that there are no faults, only what Aristotle refuted. */
export const nightText = (night: Night, faults: number, fresh: number, late = false) => {
  const head = headOf(night, faults, fresh, late);
  return [
    ...(head === undefined ? [] : [head]),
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
/** A night that ended longer ago than this is no news, as after the setting was off a while. */
const NEWS = 3 * DAY;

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
        .filter(
          (run) =>
            run.done &&
            run.updatedAt > Math.max(was.from, now - NEWS) &&
            !was.read.includes(tryOf(run)),
        )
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
