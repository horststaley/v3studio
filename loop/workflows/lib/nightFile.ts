// All that V3 Studio takes from a repository's nightly workflow file: its name, its job and steps, how
// each way it can end reads there, and what it calls its Aristotle project. Another nightly file, or a
// second check beside this one, needs its own only here. `docs/operations/10_aristotle-nightly.md` has it.

export const FILE = "aristotle-nightly.yml";
/** What may start a night: GitHub's clock, or a person. Never a pull request. */
export const STARTS: ReadonlyArray<string> = ["schedule", "workflow_dispatch"];
/** The run's title where its pass counts for all code before it: not one from a chosen commit. */
const TITLE = "Aristotle nightly";

/** A night's checks, in the order they run. */
export const PARTS = ["changed"] as const;
export type Part = (typeof PARTS)[number];
/** Each one's job on GitHub, its step that finds what to check, and the one that checks it. */
const JOBS: Readonly<
  Record<Part, { readonly name: string; readonly finds: string; readonly checks: string }>
> = {
  changed: {
    name: "review",
    finds: "Find what changed since the last night that passed",
    checks: "Review the changed code",
  },
};

/**
 * What a job names its Aristotle project, the only way V3 Studio finds it. Older files name a night
 * that GitHub ran again as its first try (`plain`).
 */
export const projectName = (repository: string, run: number, attempt: number) => {
  const plain = `${repository.split("/").at(-1)} nightly ${run}`;
  return { plain, name: attempt === 1 ? plain : `${plain} try ${attempt}` };
};

/** How one check ended, by what GitHub shows of its job. */
export const Ended = Schema.Union([
  /** It had nothing to check, as nothing changed since a night that passed. */
  Schema.Struct({ state: Schema.Literal("nothing") }),
  /** Nothing ran, as nothing changed since a night that failed. */
  Schema.Struct({ state: Schema.Literal("stands") }),
  Schema.Struct({ state: Schema.Literal("unfinished"), why: Schema.String }),
  /**
   * It failed, with an exit code that leaves open why, or null where its log can't be read: Aristotle
   * may say.
   */
  Schema.Struct({ state: Schema.Literal("short"), code: Schema.NullOr(Schema.Number) }),
  Schema.Struct({
    state: Schema.Literal("finished"),
    /** Whether it refuted nothing and had no question. */
    passed: Schema.Boolean,
    /** What its log counts: its properties, those refuted, and a stop with questions as an error. */
    counted: Schema.NullOr(
      Schema.Struct({ all: Schema.Number, refuted: Schema.Number, errors: Schema.Number }),
    ),
  }),
]);
export type Ended = typeof Ended.Type;

export const NO_CREDITS = "Aristotle had no credits left for it";
/** Why a check didn't finish, by the code its program exited with, where that alone says it. */
const EXITS: Readonly<Record<number, string>> = {
  2: "Aristotle's program found a mistake in its setup",
  4: "something between GitHub and Aristotle refused it",
  5: "its Aristotle key is missing or was refused",
  7: "GitHub's job lost track of its run on Aristotle",
  8: "it ran out of time",
};
/** Why a job that ended otherwise didn't finish, by what GitHub calls it. */
const ENDS: Readonly<Record<string, string>> = {
  cancelled: "its job was stopped on GitHub",
  timed_out: "its job ran into GitHub's time limit",
  skipped: "GitHub skipped its job",
};

export interface Job {
  readonly name: string;
  readonly conclusion: string | null;
  readonly steps: ReadonlyArray<{ readonly name: string; readonly conclusion: string | null }>;
  /** The end of its log; absent where it can't be read. */
  readonly log?: string | undefined;
}

const countedIn = (log: string) => {
  const found = /^Properties: (\d+)\. Refuted: (\d+)\. Errors: (\d+)\./m.exec(log);
  return found === null
    ? null
    : { all: Number(found[1]), refuted: Number(found[2]), errors: Number(found[3]) };
};

const endOf = (part: Part, jobs: ReadonlyArray<Job>): Ended => {
  const { name, finds, checks } = JOBS[part];
  const job = jobs.find((one) => one.name === name);
  const unfinished = (why: string) => ({ state: "unfinished", why }) as const;
  if (job === undefined) return unfinished("GitHub shows no job for it");
  const log = job.log ?? "";
  const counted = countedIn(log);
  const ended = (step: string) => job.steps.find((one) => one.name === step)?.conclusion;
  if (job.conclusion === "success") {
    // GitHub names a step that was left out. Without it, this isn't the file the names here are from.
    return ended(checks) === "success"
      ? { state: "finished", passed: true, counted }
      : ended(checks) === "skipped"
        ? { state: "nothing" }
        : unfinished("its job passed without the step that reviews the code");
  }
  const other = ENDS[job.conclusion ?? ""];
  if (other !== undefined) return unfinished(other);
  if (ended(finds) === "failure") {
    // With the run's address: GitHub prints the step's script too, which has the words.
    if (/No new commits since https?:\S+ failed/.test(log)) return { state: "stands" };
    // Its own words for why, which GitHub marks so as it shows them, and its script doesn't.
    const said = [...log.matchAll(/^##\[error\](?!Process completed)(.{1,200})/gm)].at(-1)?.[1];
    return unfinished(
      `its job couldn't tell what had changed${said === undefined ? "" : `: “${said.replace(/\.$/, "")}”`}`,
    );
  }
  // Only the check's own exit code says anything of it: a download that failed exits with 1 too.
  if (ended(checks) !== "failure") return unfinished("its job failed before the check began");
  // GitHub's own line, the last of a step that failed.
  const code = Number([...log.matchAll(/Process completed with exit code (\d+)/g)].at(-1)?.[1]);
  if (code === 1) return { state: "finished", passed: false, counted };
  // Words an older file adds.
  if (/ for want of credits\)/.test(log)) return unfinished(NO_CREDITS);
  if (Number.isNaN(code)) return { state: "short", code: null };
  const why = EXITS[code];
  return why === undefined ? { state: "short", code } : unfinished(why);
};

/** How each of a night's checks ended. */
export const endsOf = (jobs: ReadonlyArray<Job>): Readonly<Record<Part, Ended>> => ({
  changed: endOf("changed", jobs),
});

/** The folder a nightly file sends, which Aristotle's paths start from; "." is the whole repository. */
export const folderIn = (file: string) => {
  const given = /^ {2}FOLDER: *["']?([^"'\s#]+)/m.exec(file)?.[1] ?? ".";
  // As the repository names its files: "./loop/" is "loop".
  return given.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "") || ".";
};

/** Whether a run so titled says something of all code since the last night that passed. */
export const isWholeNight = (title: string) => title === TITLE;
