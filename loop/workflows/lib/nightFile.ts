// All that V3 Studio takes from a repository's nightly workflow file: its name, its job and steps, how
// each way it can end reads there, and what it calls its Aristotle project. Another nightly file, or a
// second check beside this one, needs its own only here. `docs/operations/10_aristotle-nightly.md` has it.

export const FILE = "aristotle-nightly.yml";
/** What may start a night: GitHub's clock, or a person. Never a pull request. */
export const STARTS: ReadonlyArray<string> = ["schedule", "workflow_dispatch"];
/** The run's title where the next night goes on from it: not one from a chosen commit. */
const TITLE = "Aristotle nightly";

/** A night's checks, in the order they run. */
export const PARTS = ["changed"] as const;
export type Part = (typeof PARTS)[number];
interface Steps {
  /** The job's own name. */
  readonly name: string;
  /** The step that finds what to check, by each name it has had: a repository's file can be an older one. */
  readonly finds: ReadonlyArray<string>;
  /** The one that ends the night while an earlier one is still going. */
  readonly waits: string;
  readonly checks: string;
  /** The one from which later nights know that this one reviewed. */
  readonly counts: string;
}
/** Each one's job on GitHub, and its steps. */
const JOBS: Readonly<Record<Part, Steps>> = {
  changed: {
    name: "review",
    finds: [
      "Find what changed since the last night that reviewed",
      "Find what changed since the last night that passed",
    ],
    waits: "Check that no earlier night is still going on Aristotle",
    checks: "Review the changed code",
    counts: "Count this night as reviewed",
  },
};

/** What a job names its Aristotle project, the only way V3 Studio finds it. */
export const projectName = (repository: string, run: number, attempt: number) =>
  `${repository.split("/").at(-1)} nightly ${run}${attempt === 1 ? "" : ` try ${attempt}`}`;

/** How one check ended, by what GitHub shows of its job. */
export const Ended = Schema.Union([
  /** It had nothing to check: no commit since the last night, which passed, or none with code to review. */
  Schema.Struct({ state: Schema.Literal("nothing") }),
  /** Nothing ran, as nothing changed since a night that failed. */
  Schema.Struct({ state: Schema.Literal("stands") }),
  Schema.Struct({ state: Schema.Literal("unfinished"), why: Schema.String }),
  /**
   * It ended without a result, in a way after which Aristotle may hold more, as why it did or what came
   * of its run since: with an exit code, null where its log can't be read, or broken off on GitHub.
   */
  Schema.Struct({
    state: Schema.Literal("short"),
    code: Schema.NullOr(Schema.Number),
    /** What that alone says of why. */
    why: Schema.optional(Schema.String),
    /** Whether it left its run going on Aristotle. */
    left: Schema.optional(Schema.Boolean),
    passes: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    state: Schema.Literal("finished"),
    /** Whether it refuted nothing and had no question. */
    passed: Schema.Boolean,
    /** What its log counts: its properties, those refuted, and a stop with questions as an error. */
    counted: Schema.NullOr(
      Schema.Struct({ all: Schema.Number, refuted: Schema.Number, errors: Schema.Number }),
    ),
    /** Whether later nights pass over its code, whatever it left undone. */
    passes: Schema.optional(Schema.Boolean),
    /** Whether an older file's job passed, which doesn't say when there was no code to review. */
    old: Schema.optional(Schema.Boolean),
  }),
]);
export type Ended = typeof Ended.Type;

/** Why a check didn't finish, by the code its program exited with, where that alone says it. */
const EXITS: Readonly<Record<number, string>> = {
  2: "Aristotle's program found a mistake in its setup",
  4: "something between GitHub and Aristotle refused it",
  5: "its Aristotle key is missing or was refused",
  7: "GitHub's job lost track of its run on Aristotle",
};
/**
 * What it exits with once its time is up. An older file's job has cancelled its run on Aristotle then;
 * any other leaves it going, and says so.
 */
export const OUT_OF_TIME = 8;
const LEFT = /^##\[error\]The review is still going on Aristotle/m;
/** What a green one says that started no run, as no code to review had changed. An older file's doesn't. */
const EMPTY = /^##\[notice\]There was no code to review/m;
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

const endOf = (part: Part, jobs: ReadonlyArray<Job>, whole: boolean): Ended => {
  const { name, finds, waits, checks, counts } = JOBS[part];
  const job = jobs.find((one) => one.name === name);
  const unfinished = (why: string) => ({ state: "unfinished", why }) as const;
  // Nothing shows that no review began, and its run may be going on.
  const lost = (why: string) => ({ state: "short", code: null, why }) as const;
  if (job === undefined) return lost("GitHub shows no job for it");
  const log = job.log ?? "";
  const counted = countedIn(log);
  const ended = (...names: ReadonlyArray<string>) =>
    job.steps.find((one) => names.includes(one.name))?.conclusion;
  // As the next night has it: an older file has no step that counts a night, and goes by the review's own.
  const counting = [counts, checks].find((name) => job.steps.some((one) => one.name === name));
  const passes =
    whole && counting !== undefined && ended(counting) === "success" ? { passes: true } : {};
  if (job.conclusion === "success") {
    // GitHub names a step that was left out. Without it, this isn't the file the names here are from.
    return ended(checks) === "skipped" || (ended(checks) === "success" && EMPTY.test(log))
      ? { state: "nothing" }
      : ended(checks) === "success"
        ? {
            state: "finished",
            passed: true,
            counted,
            ...passes,
            ...(counting === checks ? { old: true } : {}),
          }
        : unfinished("its job passed without the step that reviews the code");
  }
  const other = ENDS[job.conclusion ?? ""];
  if (other !== undefined) {
    return job.conclusion === "skipped" || ended(checks) === "skipped"
      ? unfinished(other)
      : { ...lost(other), ...passes };
  }
  // Its own words for why, which GitHub marks so as it shows them, and its script doesn't.
  const said = [...log.matchAll(/^##\[error\](?!Process completed)(.{1,200})/gm)].at(-1)?.[1];
  const because = said === undefined ? "" : `: “${said.replace(/\.$/, "")}”`;
  if (ended(waits) === "failure") return unfinished(`it started no review${because}`);
  if (ended(...finds) === "failure") {
    // With the run's address: GitHub prints the step's script too, which has the words.
    if (/No new commits since https?:\S+ failed/.test(log)) return { state: "stands" };
    return unfinished(`its job couldn't tell what had changed${because}`);
  }
  // Only the check's own exit code says anything of it: a download that failed exits with 1 too.
  if (ended(checks) === "skipped") return unfinished("its job failed before the check began");
  // As when GitHub lost the machine: it then names no end for the steps.
  if (ended(checks) !== "failure") return { ...lost("its job broke off on GitHub"), ...passes };
  // GitHub's own line, which only a step that failed has.
  const code = Number(
    [...log.matchAll(/##\[error\]Process completed with exit code (\d+)/g)].at(-1)?.[1],
  );
  if (code === 1) return { state: "finished", passed: false, counted, ...passes };
  if (Number.isNaN(code)) return { state: "short", code: null, ...passes };
  const why = EXITS[code];
  return {
    state: "short",
    code,
    ...(why === undefined ? {} : { why }),
    ...(code === OUT_OF_TIME && LEFT.test(log) ? { left: true } : {}),
    ...passes,
  };
};

/** How each of a night's checks ended; `whole` if the next night goes on from it. */
export const endsOf = (jobs: ReadonlyArray<Job>, whole = true): Readonly<Record<Part, Ended>> => ({
  changed: endOf("changed", jobs, whole),
});

/** The folder a nightly file sends, which Aristotle's paths start from; "." is the whole repository. */
export const folderIn = (file: string) => {
  const [, double, single, plain] =
    /^ {2}FOLDER: *(?:"([^"]*)"|'([^']*)'|(.*?)) *(?: #.*)?$/m.exec(file) ?? [];
  const given = double ?? single ?? plain ?? ".";
  // As the repository names its files: "./loop/" is "loop".
  return given.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "") || ".";
};

/** Whether the next night goes on from a run so titled. */
export const isWholeNight = (title: string) => title === TITLE;
