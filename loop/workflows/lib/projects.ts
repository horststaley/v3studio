// The loop's settings: each project's rounds, models, reviewers, time limits, labels, states, merge
// method and briefs are V3 Studio settings (`LOOP`), changed in the app. `projects.json` keeps the
// machine's part (warden, GitHub, keys, boxes, folders, screens) and the reviewer's brief.
// `projects.example.json` shows it all.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type {
  WorkflowSettingsChoices,
  WorkflowSettingsFound,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";

import { listProjects } from "./aristotle.ts";
import { BLANKS } from "./briefs.ts";
import { CHECK_NAME } from "./decide.ts";
import { BRIEF_MOST, isZone, type Plan, timesIn, WEEKDAYS, WEEKLY_BRIEF } from "./reports.ts";
import { branchHead, labelsAndChecks, treeAt } from "./github.ts";
import { dispatcherThread, ticketRuns } from "./keys.ts";
import { mergedHere, type ProjectRecord, type WardenRead, wardenView } from "./outside.ts";
import { isCode } from "./proof.ts";
import { DispatcherThreads } from "./schemas.ts";
import { notSites, notSshSites, SITE_PATTERN, SSH_SITE_PATTERN } from "./sites.ts";
import { settings as wardenSettings } from "./warden.ts";

const Model = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});

// A span such as "2 hours", as a step's timeout and a sleep take it.
const Span = Schema.String.check(
  Schema.isPattern(/^\d+ (millis|seconds?|minutes?|hours?|days?|weeks?)$/),
);
/** A span the settings hold, which `Span` checked when they were read. */
export const span = (text: string) => text as Duration.Input;
const Positive = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));
const REVIEWER_NAME = /^[A-Za-z0-9_-]+$/;
const Reviewers = Schema.Array(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(REVIEWER_NAME)),
    model: Model,
  }),
).check(Schema.isMinLength(2));

/** A code folder ("." is the whole repository) and its Aristotle project, by its id and its name. */
const FolderProject = Schema.Struct({
  folder: Schema.String,
  id: Schema.String,
  name: Schema.String,
});

const Entry = Schema.Struct({
  /** The V3 Studio project's id (`v3studio project list`), whose tracker holds the tickets. */
  project: Schema.String,
  /** A linked environment the project's agents run in, when not this machine. */
  environment: Schema.optional(Schema.String),
  /** `owner/name` on GitHub, as the warden's policies and the gate's config name it. */
  repo: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/)),
  base: Schema.String,
  /** A ticket the loop takes carries every one of these labels. */
  labels: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  /** The tracker state a merged ticket moves to. */
  done: Schema.String,
  /** The tracker state a ticket moves to once the loop picks it up; without it, none. */
  started: Schema.optional(Schema.String),
  /** The folder holding `dispatch.md`, `builder.md` and `reviewer.md`. */
  briefs: Schema.String,
  dispatch: Schema.optional(Model),
  builder: Model,
  /**
   * Two or more, on different models. The app takes them over once (`adopt`), and from then on
   * says which there are; a run names its own by their places (`runName`).
   */
  reviewers: Reviewers,
  /** `turns`: one after another, up to the first finding. Absent in a run from before: at once. */
  review_order: Schema.optional(Schema.Literals(["turns", "together"])),
  /**
   * Screens as globs (`apps/web/**`): a change to one needs pictures that a reviewer in `seeing` (as
   * the app says) looked at, or the owner is asked, as a change to `phone` always does. `check`, one
   * of `loop/checks` that answers every PR, brings its own; `guide` is its file for the builder.
   */
  pictures: Schema.optional(
    Schema.Struct({
      paths: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      phone: Schema.optional(Schema.Array(Schema.String)),
      seeing: Schema.optional(Schema.Array(Schema.String)),
      check: Schema.optional(
        Schema.Struct({
          name: Schema.String.check(Schema.isPattern(CHECK_NAME)),
          guide: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
  /** Review rounds before the run asks whether to go on. */
  rounds: Positive,
  /** The round from which only what matters to the ticket holds the merge (`lateRound`). */
  late_round: Schema.optional(Positive),
  merge_method: Schema.Literals(["merge", "squash", "rebase"]),
  timeouts: Schema.Struct({ dispatch: Span, build: Span, review: Span, question: Span }),
  ci: Schema.Struct({ poll: Span, polls: Positive }),
  /**
   * The costly checks that run once, on a version about to merge: the label that starts them on
   * GitHub, and the one check that reports them. Unset, there are none.
   */
  last_checks: Schema.optional(Schema.Struct({ label: Schema.String, check: Schema.String })),
  /** The project's checkout and the folder its worktrees are made in, for cleanup. */
  checkout: Schema.optional(Schema.String),
  worktrees: Schema.optional(Schema.String),
  /**
   * Has Aristotle prove part of an approved PR: how long the run waits for it before it asks the
   * owner, how long one watch lasts, and the Aristotle project for a code folder's files. With `each`
   * night, GitHub checks the base, and a PR gets only the proof its ticket asks for. Unset, nothing.
   */
  prove: Schema.optional(
    Schema.Struct({
      each: Schema.optional(Schema.Literal("night")),
      wait: Span,
      watch: Schema.optional(Span),
      folders: Schema.optional(Schema.Array(FolderProject)),
    }),
  ),
});

// Absolute: a program runs in a folder of its own, where a relative path would mean another one.
const Absolute = Schema.String.check(Schema.isPattern(/^\//));
const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

const ENVIRONMENT_MOST = 20;
/** Names the loop sets itself, or that change how programs load. */
const TAKEN = /^(?:PATH|LANG|HOME|BASH_ENV|ENV|IFS|(?:LD_|NODE_|PYTHON|GIT_).*)$/;
/** What is wrong with a program's variable, never with its value in the words. */
const wrongVariable = (name: string, value: string) =>
  !/^[A-Z_][A-Z0-9_]*$/.test(name)
    ? "A variable's name is capital letters, digits and _, and doesn't start with a digit"
    : TAKEN.test(name)
      ? "This variable can't be set here"
      : !/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{1,1000}$/u.test(value)
        ? "A variable's value is one line of 1 to 1000 characters, with no control characters"
        : undefined;
const Environment = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter((variables) => {
    const all = Object.entries(variables);
    if (all.length > ENVIRONMENT_MOST) return `At most ${ENVIRONMENT_MOST} variables fit here`;
    return all.flatMap(([name, value]) => {
      const issue = wrongVariable(name, value);
      return issue === undefined ? [] : [{ path: [name], issue }];
    });
  }),
);

/**
 * A project's own program for paid experiments: the owner's clone of it, which no box mounts, the
 * commit it is built at, the folder for its builds and the runs' folders, all that a proposal may
 * set, and the variables the program alone gets, which nothing else may show.
 */
const Paid = Schema.Struct({
  checkout: Absolute,
  commit: Commit,
  data: Absolute,
  settings: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/)),
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literals(["whole", "number"]),
        min: Schema.Number.check(Schema.isFinite()),
        max: Schema.Number.check(Schema.isFinite()),
      }),
      Schema.Struct({
        kind: Schema.Literal("choice"),
        of: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      }),
      // A line of the proposal's own words, of at most so many characters.
      Schema.Struct({
        kind: Schema.Literal("text"),
        most: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1000 })),
      }),
    ]),
  ),
  environment: Schema.optional(Environment),
});
export type Paid = typeof Paid.Type;

/**
 * A project's entry in the file. What moved to the app is read once, as its first settings, and
 * may then be left out. Read as it is here: the settings' declaration checks it where it counts
 * (as the first settings, or for a project the file brings in), so a value left stale in the
 * file once the app holds the field can't stop the loop loading.
 */
const Moved = Schema.optional(Schema.Unknown);
const FileEntry = Schema.Struct({
  ...Entry.fields,
  /** Whether it comes into the app turned on: yes, unless it says false. The app holds it from then. */
  on: Schema.optional(Schema.Boolean),
  project: Moved,
  repo: Moved,
  base: Moved,
  labels: Moved,
  started: Moved,
  done: Moved,
  dispatch: Moved,
  builder: Moved,
  reviewers: Moved,
  review_order: Moved,
  rounds: Moved,
  late_round: Moved,
  merge_method: Moved,
  timeouts: Moved,
  ci: Moved,
  last_checks: Moved,
  prove: Moved,
  /**
   * The workflows whose runs the project's dispatcher may propose to the owner as experiments, by
   * name. Stays here, out of the app; without it, none.
   */
  experiments: Schema.optional(Schema.Array(Schema.String)),
  /** The project's program for paid experiments; without it, it has none. */
  paid: Schema.optional(Paid),
  /** Read once into the app's settings: `{ runs, wakes }` turns the project's dispatcher on. */
  dispatcher: Moved,
});
type FileEntry = typeof FileEntry.Type;

/**
 * Aristotle's CLI and the folder its login keeps the loop's key in, which the CLI alone reads:
 * the run passes the folder, never the key.
 */
const Aristotle = Schema.Struct({ cli: Absolute, config: Absolute });

/**
 * Archimedes for the experiment workflow: the owner's clone, which no box mounts, the commit a run
 * requires it at, and the folder the runs' trainer jobs and evaluator reports go in.
 */
const Archimedes = Schema.Struct({
  checkout: Absolute,
  commit: Commit,
  data: Absolute,
});
export type Archimedes = typeof Archimedes.Type;

/**
 * The models each role's boxes can run on this server, where the warden's proxy and the boxes'
 * network leave some out: names, or a start and `*`. The app lists no others for the role, and a
 * save with another is refused. A role left out takes any.
 */
const ModelNames = Schema.optional(Schema.Array(Schema.String).check(Schema.isMinLength(1)));
const Models = Schema.Struct({
  planner: ModelNames,
  builder: ModelNames,
  reviewers: ModelNames,
  dispatcher: ModelNames,
});

const Machine = Schema.Struct({
  warden: Schema.Struct({ path: Schema.optional(Schema.String), port: Schema.optional(Positive) }),
  github: Schema.Struct({
    api: Schema.String,
    app: Schema.Struct({
      client_id: Schema.String,
      private_key: Schema.String,
      installation: Positive,
    }),
    gate_app: Schema.String,
  }),
  /** `loop-box`, whose `clean RUN` removes a run's boxes at its end. */
  boxes: Schema.optional(Schema.String),
  /** Read once into the app's settings, as their first sweep, which checks it. */
  sweep: Moved,
  /** Stays here, out of the app, as the warden and GitHub do. */
  aristotle: Schema.optional(Aristotle),
  archimedes: Schema.optional(Archimedes),
  models: Schema.optional(Models),
  projects: Schema.Record(Schema.String, FileEntry),
});
export type Machine = typeof Machine.Type;

/** One project's entry with what the run needs beside it, as the run journals it once. */
export const Project = Schema.Struct({
  ...Entry.fields,
  name: Schema.String,
  warden: Machine.fields.warden,
  github: Machine.fields.github,
  boxes: Schema.optional(Schema.String),
  aristotle: Schema.optional(Aristotle),
  /** The project's time zone, for the card about a late proof; absent where it is the server's own. */
  zone: Schema.optional(Schema.String),
  templates: Schema.Struct({
    dispatch: Schema.String,
    builder: Schema.String,
    reviewer: Schema.String,
  }),
});
export type Project = typeof Project.Type;

export const settingsPath = () =>
  process.env["LOOP_PROJECTS"] ??
  NodeURL.fileURLToPath(new URL("../projects.json", import.meta.url));

/** The machine's file as it is read here; throws at what doesn't fit. */
export const decodeMachine = Schema.decodeUnknownSync(Machine);

/**
 * The machine's part of the settings as the file is now, or undefined with no file: then the
 * workflows are defined, and nothing starts them.
 */
export const loadMachine = (): Machine | undefined => {
  const from = settingsPath();
  if (!NodeFS.existsSync(from)) return undefined;
  const machine = decodeMachine(JSON.parse(NodeFS.readFileSync(from, "utf8")));
  if ((machine.warden.path === undefined) === (machine.warden.port === undefined)) {
    throw new Error(`${from}: warden names its socket's path`);
  }
  return machine;
};

const MERGE_METHODS = [
  { value: "squash", label: "Squash and merge" },
  { value: "merge", label: "Merge commit" },
  { value: "rebase", label: "Rebase and merge" },
];
/** When Aristotle checks a project's code. */
const PROVES = [
  { value: "off", label: "Off" },
  { value: "night", label: "Each night" },
  { value: "pull", label: "On each pull request" },
];
const REVIEW_ORDERS = [
  { value: "turns", label: "One after another" },
  { value: "together", label: "All at once" },
];
// What people change first.
const AGENTS = { group: "Agents" };
const DISPATCHER = { group: "Project dispatcher" };
// The rest, folded under "More" in the app.
const PROJECT = { group: "Project", more: true };
const TICKETS = { group: "Tickets", more: true };
const REVIEWS = { group: "Reviews", more: true };
/** The late round where the settings name none. */
const LATE_ROUND = 4;
const LIMITS = { group: "Time limits", more: true };
const CHECKS = { group: "Checks", more: true };
const MERGING = { group: "Merging", more: true };
const PROOFS = { group: "Proofs", more: true };
const DISPATCHER_MORE = { group: "Dispatcher", more: true, when: ["dispatcher"] };
const BRIEFS = { group: "Briefs", more: true };
const ALL_PROJECTS = { group: "For all projects", more: true };
/** A dispatcher's "Tickets at a time" and "Messages an hour" when the settings name none. */
const DISPATCHER_RUNS = 2;
const DISPATCHER_WAKES = 6;
/** A dispatcher's digest and weekly report when the settings name no other times. */
const DIGEST_TIMES = "08:30";
const WEEKLY_DAY = "1";
const WEEKLY_TIME = "09:00";
/** How long one look at a proof lasts when the settings name no other time. */
export const PROOF_WATCH = "5 minutes";
const SERVER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * A reviewer as the app holds it. Its name only tells it from the others as they change, and is
 * never shown: a run calls them Reviewer 1, 2 and so on, in this order.
 */
interface Slot {
  readonly name: string;
  readonly model: typeof Model.Type;
  /** Whether it looks at the pictures of a change to a screen. */
  readonly images: boolean;
}
type FileSlot = Omit<Slot, "images"> & { readonly images?: unknown };
const slotsIn = (value: unknown): ReadonlyArray<FileSlot> | undefined =>
  Array.isArray(value) &&
  value.every(
    (slot: unknown) =>
      slot !== null && typeof slot === "object" && "name" in slot && "model" in slot,
  )
    ? (value as ReadonlyArray<FileSlot>)
    : undefined;

/** Proving as it was saved while it was a switch: on, it proved on each pull request. */
const adoptProving = (entry: WorkflowSettingsValues["entries"][string]) => {
  const { prove } = entry.values;
  return typeof prove === "boolean"
    ? { ...entry, values: { ...entry.values, prove: prove ? "pull" : "off" } }
    : entry;
};

/**
 * Reviewers saved while `projects.json` said which there are, as the app holds them now: the
 * file's, each on the model the app had given it, and looking at pictures where the file said so.
 * Ones the app already holds whole stay as they are, whatever the file says since.
 */
const adopt = (
  values: WorkflowSettingsValues,
  files: { readonly entries?: Readonly<Record<string, { readonly values: object }>> },
): WorkflowSettingsValues => ({
  ...values,
  entries: Object.fromEntries(
    Object.entries(values.entries).map(([name, saved]) => {
      const entry = adoptProving(saved);
      const own = slotsIn(entry.values["reviewers"]);
      if (own?.every((slot) => typeof slot.images === "boolean")) return [name, entry];
      const file =
        files.entries !== undefined && Object.hasOwn(files.entries, name)
          ? (files.entries[name]?.values as Record<string, unknown>)
          : undefined;
      const from = slotsIn(file?.["reviewers"]) ?? own;
      if (from === undefined) return [name, entry];
      const reviewers = from.map((slot) => ({
        name: slot.name,
        model: own?.find((saved) => saved.name === slot.name)?.model ?? slot.model,
        images: slot.images === true,
      }));
      return [name, { ...entry, values: { ...entry.values, reviewers } }];
    }),
  ),
});

/** What the app's settings hold for a project, as values of the fields `LOOP` declares. */
interface Fields {
  readonly project: string;
  readonly repo: string;
  readonly base: string;
  readonly labels: ReadonlyArray<string>;
  readonly started?: string;
  readonly done: string;
  readonly rounds: number;
  readonly late_round?: number;
  readonly reviewers?: ReadonlyArray<Slot>;
  readonly review_order?: "turns" | "together";
  readonly dispatch?: typeof Model.Type;
  readonly builder: typeof Model.Type;
  readonly timeout_dispatch: string;
  readonly timeout_build: string;
  readonly timeout_review: string;
  readonly timeout_question: string;
  readonly ci_poll: string;
  readonly ci_polls: number;
  readonly last_label?: string;
  readonly last_check?: string;
  readonly merge_method: "merge" | "squash" | "rebase";
  readonly brief_dispatch: string;
  readonly brief_builder: string;
  readonly brief_reviewer: string;
  readonly prove: "off" | "night" | "pull";
  readonly prove_wait: string;
  readonly prove_watch?: string;
  readonly prove_folders?: ReadonlyArray<typeof FolderProject.Type>;
  readonly dispatcher?: boolean;
  readonly dispatcher_model?: typeof Model.Type;
  readonly dispatcher_runs?: number;
  readonly dispatcher_wakes?: number;
  readonly dispatcher_sites?: string;
  readonly dispatcher_sites_refused?: string;
  readonly dispatcher_all_sites?: boolean;
  readonly dispatcher_ssh_sites?: string;
  readonly dispatcher_ssh_sites_refused?: string;
  readonly dispatcher_thread?: string;
  readonly dispatcher_digest?: boolean;
  readonly dispatcher_digest_times?: string;
  readonly dispatcher_weekly?: boolean;
  readonly dispatcher_weekly_day?: string;
  readonly dispatcher_weekly_time?: string;
  readonly dispatcher_zone?: string;
  readonly brief_dispatcher?: string;
  readonly brief_weekly?: string;
}

/** The project's time zone, the server's unless its settings name one. */
const zoneOf = (fields: Fields) => (fields.dispatcher_zone ?? SERVER_ZONE).trim();

/** When a project's digest and weekly report go out, each only while it is on. */
const plansOf = (fields: Fields): { readonly digest?: Plan; readonly weekly?: Plan } => {
  const zone = zoneOf(fields);
  const digest = timesIn(fields.dispatcher_digest_times ?? DIGEST_TIMES);
  const weekly = timesIn(fields.dispatcher_weekly_time ?? WEEKLY_TIME);
  if (!isZone(zone)) return {};
  return {
    ...(fields.dispatcher_digest === true && digest !== undefined
      ? { digest: { times: digest, zone, day: null } }
      : {}),
    ...(fields.dispatcher_weekly === true && weekly !== undefined
      ? {
          weekly: { times: weekly, zone, day: Number(fields.dispatcher_weekly_day ?? WEEKLY_DAY) },
        }
      : {}),
  };
};

/** The project's last checks, each part empty where its settings name none. */
const lastOf = (fields: Fields) => ({
  label: (fields.last_label ?? "").trim(),
  check: (fields.last_check ?? "").trim(),
});

const brief = (folder: string | undefined, role: string) => {
  if (folder === undefined) return undefined;
  const file = NodePath.join(folder, `${role}.md`);
  return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
};

/**
 * `key` of a group such as `timeouts`. A group that isn't one gives each of its fields itself,
 * wrapped, which no field takes, so the import refuses each by name.
 */
const inside = (group: unknown, key: string) => {
  if (group === undefined) return undefined;
  return group !== null && typeof group === "object" && !Array.isArray(group)
    ? (group as Record<string, unknown>)[key]
    : { [key]: group };
};

/** A file entry's values as the app's fields hold them, leaving out what it leaves out. */
const fieldsOf = (entry: FileEntry): Record<string, unknown> => {
  const fields: Record<string, unknown> = {
    project: entry.project,
    repo: entry.repo,
    base: entry.base,
    labels: entry.labels,
    started: entry.started,
    done: entry.done,
    rounds: entry.rounds,
    late_round: entry.late_round,
    reviewers:
      slotsIn(entry.reviewers)?.map((slot) => ({
        ...slot,
        images: entry.pictures?.seeing?.includes(slot.name) ?? false,
      })) ?? entry.reviewers,
    review_order: entry.review_order,
    dispatch: entry.dispatch,
    builder: entry.builder,
    timeout_dispatch: inside(entry.timeouts, "dispatch"),
    timeout_build: inside(entry.timeouts, "build"),
    timeout_review: inside(entry.timeouts, "review"),
    timeout_question: inside(entry.timeouts, "question"),
    ci_poll: inside(entry.ci, "poll"),
    ci_polls: inside(entry.ci, "polls"),
    last_label: inside(entry.last_checks, "label"),
    last_check: inside(entry.last_checks, "check"),
    merge_method: entry.merge_method,
    brief_dispatch: brief(entry.briefs, "dispatch"),
    brief_builder: brief(entry.briefs, "builder"),
    brief_reviewer: brief(entry.briefs, "reviewer"),
    prove:
      entry.prove === undefined
        ? undefined
        : inside(entry.prove, "each") === "night"
          ? "night"
          : "pull",
    prove_wait: inside(entry.prove, "wait"),
    prove_watch: inside(entry.prove, "watch"),
    prove_folders: inside(entry.prove, "folders"),
    dispatcher: entry.dispatcher === undefined ? undefined : true,
    dispatcher_runs: inside(entry.dispatcher, "runs"),
    dispatcher_wakes: inside(entry.dispatcher, "wakes"),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
};

/** Today's rules, across a project's fields and across projects. */
const problems = (
  values: WorkflowSettingsValues,
  nameOf = (model: typeof Model.Type) => model.model,
) => {
  const entries = Object.entries(values.entries).map(
    ([name, entry]) => [name, entry.values as unknown as Fields, entry.on] as const,
  );
  const machine = loadMachine();
  return [
    // One entry for each repo, as the warden's gate config has one for each repo.
    ...Object.entries(Object.groupBy(entries, ([, entry]) => entry.repo)).flatMap(
      ([repo, shared]) =>
        (shared?.length ?? 0) > 1
          ? (shared ?? []).map(([entry]) => ({
              entry,
              field: "repo",
              message: `Another project here uses ${repo} too. Only one project can use a repository.`,
            }))
          : [],
    ),
    // A V3 Studio project with a dispatcher on has one entry: its dispatcher alone starts the
    // project's runs, with its labels and number, and is told of its proposals alone.
    ...Object.entries(
      Object.groupBy(
        entries.filter(([, , on]) => on),
        ([, fields]) => fields.project,
      ),
    ).flatMap(([, shared]) =>
      (shared?.length ?? 0) > 1 && (shared ?? []).some(([, fields]) => fields.dispatcher === true)
        ? (shared ?? []).map(([entry]) => ({
            entry,
            field: "dispatcher",
            message: `This project is here more than once, and a dispatcher can look after it only once. Turn the dispatcher off, or pick another project for the others.`,
          }))
        : [],
    ),
    ...entries.flatMap(([entry, fields, on]) => {
      // One that is off may have none yet.
      const reviewers = fields.reviewers ?? [];
      const found: Array<{ readonly field?: string; readonly message: string }> = [];
      const numbered = reviewers.map(({ model }, at) => ({ number: at + 1, model }));
      for (const [first, ...others] of Object.values(
        Object.groupBy(numbered, ({ model }) => `${model.instanceId} ${model.model}`),
      ).map((group) => group ?? [])) {
        if (first === undefined || others.length === 0) continue;
        const numbers = [first, ...others].map(({ number }) => number);
        found.push({
          field: "reviewers",
          message: `Reviewers ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)} are ${others.length === 1 ? "both" : "all"} on ${nameOf(first.model)}. Each reviewer needs a model of its own.`,
        });
      }
      if (fields.prove !== "off" && machine !== undefined && machine.aristotle === undefined) {
        found.push({
          field: "prove",
          message:
            "Aristotle isn't set up on the server yet. Set it up there first: see “Proving with Aristotle” in the loop's guide.",
        });
      }
      // A run's `Project` and its step names take only these.
      const badNames = reviewers.filter((reviewer) => !REVIEWER_NAME.test(reviewer.name));
      if (badNames.length > 0) {
        found.push({
          field: "reviewers",
          message: `Name each reviewer with letters, digits, dashes and underscores, not ${badNames.map((reviewer) => JSON.stringify(reviewer.name)).join(", ")}`,
        });
      }
      if (reviewers.some((reviewer) => typeof reviewer.images !== "boolean")) {
        found.push({
          field: "reviewers",
          message: "Say of each reviewer whether it looks at pictures.",
        });
      }
      if (fields.dispatcher && machine?.projects[entry]?.environment !== undefined) {
        found.push({
          field: "dispatcher",
          message:
            "A project dispatcher works on this server, and this project's agents work on another one.",
        });
      }
      for (const field of ["dispatcher_sites", "dispatcher_sites_refused"] as const) {
        const wrong = notSites(fields[field]);
        if (wrong.length > 0) {
          found.push({
            field,
            message: `Write each site as its name alone, such as docs.example.com or *.example.com, not ${wrong.join(", ")}`,
          });
        }
      }
      for (const field of ["dispatcher_ssh_sites", "dispatcher_ssh_sites_refused"] as const) {
        const wrong = notSshSites(fields[field]);
        if (wrong.length > 0) {
          found.push({
            field,
            message: `Write each site as its whole name, such as git.example.com, not ${wrong.join(", ")}. GitHub is never open over SSH.`,
          });
        }
      }
      if (timesIn(fields.dispatcher_digest_times ?? DIGEST_TIMES) === undefined) {
        found.push({
          field: "dispatcher_digest_times",
          message:
            "Write each time as hours and minutes on a 24-hour clock, such as 08:30, with a space between two",
        });
      }
      if (timesIn(fields.dispatcher_weekly_time ?? WEEKLY_TIME)?.length !== 1) {
        found.push({
          field: "dispatcher_weekly_time",
          message: "Write one time as hours and minutes on a 24-hour clock, such as 09:00",
        });
      }
      if ((fields.brief_weekly ?? "").length > BRIEF_MOST) {
        found.push({
          field: "brief_weekly",
          message: `Write at most ${BRIEF_MOST.toLocaleString("en-US")} characters`,
        });
      }
      if (!isZone(zoneOf(fields))) {
        found.push({
          field: "dispatcher_zone",
          message: "Write the time zone as its region and city, such as Europe/Paris, or UTC",
        });
      }
      const { label, check } = lastOf(fields);
      if (label !== "" && check === "") {
        found.push({
          field: "last_check",
          message: "Pick the check that reports the last checks too, or set their label to None.",
        });
      }
      if (check !== "" && label === "") {
        found.push({
          field: "last_label",
          message: "Pick the label that starts the last checks too, or set their check to None.",
        });
      }
      if (fields.started === fields.done) {
        found.push({
          field: "started",
          message: `Pick another state: a merged ticket moves to ${fields.done} already.`,
        });
      }
      if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(fields.repo)) {
        found.push({ field: "repo", message: "Write the repository as owner/name." });
      } else if (fields.repo !== fields.repo.toLowerCase()) {
        // The warden's gate config and the PR names it reads are lowercase.
        found.push({
          field: "repo",
          message: `Write the repository in small letters: ${fields.repo.toLowerCase()}`,
        });
      }
      if (on && machine !== undefined && !Object.hasOwn(machine.projects, entry)) {
        found.push({
          message: `The server doesn't have ${entry} on its list yet: see “What a project needs on the server” in the loop's guide.`,
        });
      }
      return found.map((problem) => ({ entry, ...problem }));
    }),
  ];
};

/** What a declaration's `outside` can read of the server's records. */
type Reads = Parameters<NonNullable<Parameters<typeof T3.settings>[1]["outside"]>>[1];

const decodeThreads = Schema.decodeUnknownOption(DispatcherThreads);

/** How many earlier chats the page offers, so that a long list never holds up the rest of it. */
const CHATS_OFFERED = 50;

/** How long the page waits for GitHub's lists: what comes later is there the next time it opens. */
const GITHUB_LISTS = "4 seconds";

/** What the last checks can be picked from; nothing for a list that can't be read now. */
const lastChoices = async (fields: WorkflowSettingsValues["shared"]) => {
  const { repo, last_check: saved } = fields;
  const machine = loadMachine();
  if (machine === undefined || typeof repo !== "string" || repo === "") return {};
  const listed = listedOnce(`labels and checks ${repo}`, () =>
    Effect.runPromise(labelsAndChecks(machine.github, repo)),
  ).catch(() => undefined);
  const read = await Effect.runPromise(
    Effect.promise(() => listed).pipe(
      Effect.timeoutOption(GITHUB_LISTS),
      Effect.map(Option.getOrUndefined),
    ),
  );
  if (read === undefined) return {};
  const found = (names: ReadonlyArray<string>) =>
    names.map((name) => ({ value: name, label: name }));
  // The newest pull requests may not have run it: that doesn't make the saved one wrong.
  const kept = typeof saved === "string" && !read.checks.includes(saved) ? [saved] : [];
  return { last_label: found(read.labels), last_check: found([...kept, ...read.checks]) };
};

/** What the server's records say of the entry `name`, for what the page asks and offers. */
const recordOf = async (
  name: string,
  fields: WorkflowSettingsValues["shared"],
  reads: Reads,
): Promise<ProjectRecord> => {
  const project = fields["project"];
  const kept =
    typeof project === "string"
      ? decodeThreads(await reads.stored(dispatcherThread(name, project)))
      : Option.none();
  const { last, made } = Option.getOrElse(kept, (): typeof DispatcherThreads.Type => ({
    last: "",
    made: [],
  }));
  const picked = fields["dispatcher_thread"];
  // Its current one is what none picked means. `made` has the newest last.
  const newest = made.filter((id) => id !== last && id !== picked).slice(-CHATS_OFFERED);
  const chats = await Promise.all(
    [...newest, ...made.filter((id) => id === picked)].map(async (id) => ({
      id,
      thread: await reads.thread(id),
    })),
  );
  return {
    github: await lastChoices(fields),
    merged: await reads.completed("loop-ticket", ticketRuns(name), (run) =>
      mergedHere(run, fields),
    ),
    chats: chats
      .flatMap(({ id, thread }) =>
        thread === undefined ? [] : [{ value: id, label: thread.title, usedAt: thread.usedAt }],
      )
      .toSorted((a, b) => b.usedAt.localeCompare(a.usedAt)),
  };
};

/** How many choices a picker gets at once: a search finds the others. */
const CHOICES_SHOWN = 50;
/** A list stays good this long, so that typing in a picker's search reads it once. */
const LISTED_MS = 60_000;
const lists = new Map<string, { readonly until: number; readonly list: Promise<unknown> }>();
const listedOnce = <A>(key: string, read: () => Promise<A>): Promise<A> => {
  const now = Date.now();
  const kept = lists.get(key);
  if (kept !== undefined && kept.until > now) return kept.list as Promise<A>;
  const list = read();
  lists.set(key, { until: now + LISTED_MS, list });
  // A failed read is tried again the next time.
  list.catch(() => lists.delete(key));
  return list;
};

/** Every folder of `paths` with code Aristotle takes in it or below it, the repository's root first. */
export const codeFolders = (paths: ReadonlyArray<string>) => {
  const folders = new Set<string>();
  for (const path of paths) {
    if (!isCode(path)) continue;
    folders.add(".");
    const parts = path.split("/").slice(0, -1);
    parts.forEach((_, at) => folders.add(parts.slice(0, at + 1).join("/")));
  }
  return [...folders].toSorted((a, b) => (a === "." ? -1 : b === "." ? 1 : a < b ? -1 : 1));
};

type Asking = Parameters<NonNullable<Parameters<typeof T3.settings>[1]["choices"]>>[0];

/** What the picker of a code folder and its Aristotle project offers. */
const folderChoices = async (
  { from, entry, search }: Asking,
  values: WorkflowSettingsValues,
): Promise<WorkflowSettingsChoices> => {
  const none = (problem: string) => ({ choices: [], problem });
  const fields = values.entries[entry]?.values as unknown as Fields | undefined;
  const machine = loadMachine();
  if (fields === undefined) return none("Save this project first, then pick its folders.");
  if (machine === undefined) return none("The server has no settings file for the loop yet.");
  const wanted = search.trim().toLowerCase();
  const shown = (all: ReadonlyArray<WorkflowSettingsFound>, problem: string | null) => {
    const found = all.filter(({ label }) => label.toLowerCase().includes(wanted));
    return {
      choices: found.slice(0, CHOICES_SHOWN),
      problem,
      ...(found.length > CHOICES_SHOWN ? { more: true } : {}),
    };
  };
  if (from === "folders") {
    const { repo, base } = fields;
    const tree = await listedOnce(`folders ${repo} ${base}`, () =>
      Effect.runPromise(
        Effect.flatMap(branchHead(machine.github, repo, base), (head) =>
          treeAt(machine.github, repo, head),
        ),
      ),
    ).catch(() => null);
    if (tree === null) return none(`GitHub didn't list the files of ${repo} just now.`);
    const folders = codeFolders(Object.keys(tree.files));
    if (folders.length === 0 && tree.cut) {
      return none("The repository is too large to list whole, and what was listed has no code.");
    }
    if (folders.length === 0) {
      return none(`${repo} has no C, C++, Rust or Verilog code on ${base}.`);
    }
    return shown(
      folders.map((folder) => ({
        value: folder,
        label: folder === "." ? "The whole repository" : folder,
      })),
      tree.cut
        ? "The repository is too large to list whole, so a folder may be missing here."
        : null,
    );
  }
  const { aristotle } = machine;
  if (aristotle === undefined) return none("Aristotle isn't set up on the server yet.");
  const listed = await listedOnce(`projects ${aristotle.config}`, async () => {
    const read = await Effect.runPromise(listProjects(aristotle));
    if (read === null) throw new Error("not listed");
    return read;
  }).catch(() => null);
  if (listed === null) return none("Aristotle didn't list its projects just now.");
  if (listed.projects.length === 0) return none("Aristotle has no projects yet.");
  return shown(
    listed.projects.map(({ id, name, updated }) => ({
      value: id,
      label: name,
      ...(updated === null ? {} : { usedAt: updated }),
    })),
    listed.cut ? "Aristotle has more projects than were read, so one may be missing here." : null,
  );
};

/**
 * The loop's settings, as `T3.settings("loop", LOOP)` declares them for the app: what people change
 * first, then what the app folds under "More". The texts are for a person who never read the
 * loop's code, so they name no part of it; `test/settingsWords.test.ts` holds them to that.
 */
export const LOOP = {
  title: "Loop",
  description: "How each project's tickets become merged changes.",
  entries: "project",
  shared: {
    sweep: {
      kind: "span",
      title: "Look for new tickets every",
      help: "How often it looks for tickets that nobody has started on.",
      default: "15 minutes",
      ...ALL_PROJECTS,
    },
  },
  fields: {
    dispatch: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.planner;
      },
      project: "project",
      title: "Planner",
      help: "Reads each ticket, decides whether to build it and plans the work.",
      optional: true,
      ...AGENTS,
    },
    builder: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.builder;
      },
      title: "Builder",
      help: "Writes the change, and fixes what the checks and the reviewers find.",
      ...AGENTS,
    },
    reviewers: {
      kind: "model-slots",
      get models() {
        return loadMachine()?.models?.reviewers;
      },
      title: "Reviewers",
      help: "Every one must approve a change before it merges. At least two, each on a different model. When they take turns, the first one reviews first.",
      min: 2,
      ...AGENTS,
    },
    dispatcher: {
      kind: "switch",
      title: "Project dispatcher",
      help: "An agent that looks after this project's tickets in one chat. It hears when work on a ticket ends, fails or needs you, and when there is room to start more.",
      default: false,
      ...DISPATCHER,
    },
    dispatcher_model: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.dispatcher;
      },
      title: "Dispatcher's model",
      help: "Claude Opus 5.6, unless you pick another.",
      optional: true,
      empty: "Claude Opus 5.6",
      ...DISPATCHER,
      when: ["dispatcher"],
    },
    dispatcher_runs: {
      kind: "number",
      title: "Tickets at a time",
      help: "How many tickets it keeps going at once.",
      min: 1,
      max: 20,
      picks: [1, 2, 3, 4, 5, 8, 10],
      default: DISPATCHER_RUNS,
      ...DISPATCHER,
      when: ["dispatcher"],
    },
    dispatcher_digest: {
      kind: "switch",
      title: "Daily digest",
      help: "A short summary in its chat: what waits for you, what merged, what is being built, what is next, and what was spent. You get one notification for it. A day with nothing to tell sends none.",
      default: false,
      ...DISPATCHER,
      when: ["dispatcher"],
    },
    dispatcher_digest_times: {
      kind: "text",
      title: "Digest time",
      help: "In the project's time zone, on a 24-hour clock, such as 08:30. For more than one a day, put a space between them: 08:30 18:00.",
      pick: "times",
      pickHelp:
        "In the project's time zone. It can come more than once a day. One time always stays: for no digest, turn Daily digest off.",
      zone: "dispatcher_zone",
      default: DIGEST_TIMES,
      ...DISPATCHER,
      when: ["dispatcher_digest"],
    },
    project: {
      kind: "choice",
      from: "projects",
      title: "Project",
      help: "The project whose tickets it works on.",
      ...PROJECT,
    },
    repo: {
      kind: "choice",
      from: "repos",
      project: "project",
      title: "Repository",
      help: "The GitHub repository its changes go to.",
      ...PROJECT,
    },
    base: {
      kind: "choice",
      from: "branches",
      project: "project",
      title: "Branch",
      help: "The branch that finished changes merge into.",
      ...PROJECT,
    },
    dispatcher_zone: {
      kind: "text",
      title: "Time zone",
      help: "For the times on cards, the digest and the weekly report, such as America/Los_Angeles or Europe/Paris.",
      pick: "zone",
      pickHelp: "For the times on cards, the digest and the weekly report.",
      default: SERVER_ZONE,
      ...PROJECT,
    },
    labels: {
      kind: "choices",
      from: "tracker-labels",
      project: "project",
      title: "Ticket labels",
      help: "It works only on tickets that have all of these labels.",
      min: 1,
      default: ["loop"],
      ...TICKETS,
    },
    started: {
      kind: "choice",
      from: "tracker-states",
      project: "project",
      title: "State when work starts",
      help: "Where a ticket moves once work on it starts. With none, it stays where it is.",
      optional: true,
      ...TICKETS,
    },
    done: {
      kind: "choice",
      from: "tracker-states",
      project: "project",
      title: "State when merged",
      help: "Where a ticket moves once its change has merged.",
      default: "Done",
      ...TICKETS,
    },
    review_order: {
      kind: "choice",
      title: "Reviewers",
      help: "One after another: the next one looks at a version only when the one before found nothing.",
      options: REVIEW_ORDERS,
      default: "turns",
      ...REVIEWS,
    },
    rounds: {
      kind: "number",
      title: "Review rounds",
      help: "How many rounds of review and fixes it does before it asks you whether to go on.",
      min: 1,
      max: 20,
      picks: [1, 2, 3, 4, 5, 8, 10],
      default: 3,
      ...REVIEWS,
    },
    late_round: {
      kind: "number",
      title: "Small points stop holding it from round",
      help: "From this round on, reviewers ask for changes only for what the last fix broke, for a serious fault and for what the ticket asks for and is missing. They still name everything else they find.",
      min: 1,
      max: 100,
      picks: [1, 2, 3, 4, 5, 8, 10],
      default: LATE_ROUND,
      ...REVIEWS,
    },
    timeout_dispatch: {
      kind: "span",
      title: "Time to plan",
      help: "The longest the planner may take.",
      default: "30 minutes",
      ...LIMITS,
    },
    timeout_build: {
      kind: "span",
      title: "Time to build",
      help: "The longest the builder may take for a change or a fix.",
      default: "4 hours",
      ...LIMITS,
    },
    timeout_review: {
      kind: "span",
      title: "Time to review",
      help: "The longest one review may take.",
      default: "1 hour",
      ...LIMITS,
    },
    timeout_question: {
      kind: "span",
      title: "Time for your answer",
      help: "How long a question waits for you. After that it counts as a no.",
      default: "7 days",
      ...LIMITS,
    },
    ci_poll: {
      kind: "span",
      title: "Look at the checks every",
      help: "How often it looks whether the checks on GitHub have finished.",
      default: "2 minutes",
      spans: ["30 seconds", "1 minute", "2 minutes", "5 minutes", "10 minutes"],
      ...CHECKS,
    },
    ci_polls: {
      kind: "number",
      title: "Looks before it gives up",
      help: "How many times it looks before it stops because the checks didn't finish.",
      min: 1,
      max: 1000,
      picks: [15, 30, 60, 120, 240],
      takes: "ci_poll",
      default: 60,
      ...CHECKS,
    },
    last_label: {
      kind: "text",
      title: "Label for the last checks",
      help: "For slow or costly checks that should run once, on the version about to merge. Once every reviewer approved and the other checks passed, this label goes on the pull request, and a workflow in the repository starts at it. With None, there are no last checks.",
      optional: true,
      found: true,
      empty: "None",
      project: "project",
      ...CHECKS,
    },
    last_check: {
      kind: "text",
      title: "Check that reports the last checks",
      help: "The one check on GitHub that says whether all of them passed. Nothing merges before it does. The list has the checks seen on the newest pull requests, so it must have run once.",
      optional: true,
      found: true,
      empty: "None",
      project: "project",
      ...CHECKS,
    },
    merge_method: {
      kind: "choice",
      title: "Merge method",
      help: "How GitHub adds a finished change to the branch.",
      options: MERGE_METHODS,
      default: "squash",
      ...MERGING,
    },
    prove: {
      kind: "choice",
      title: "Prove with Aristotle",
      help: "Aristotle is a proof service for code in C, C++, Rust and Verilog. Each night: GitHub has it review what changed on the branch, and the project dispatcher proposes a ticket for a new fault. No change waits for it. On each pull request: it offers to prove part of an approved change, and asks you each time. Aristotle has to be set up on the server first, and for each night in the repository too.",
      options: PROVES,
      default: "off",
      ...PROOFS,
    },
    prove_wait: {
      kind: "span",
      title: "Wait for a proof",
      help: "How long it waits for a proof's result before it asks you.",
      default: "6 hours",
      ...PROOFS,
      when: ["prove"],
    },
    prove_watch: {
      kind: "span",
      title: "Look at a proof every",
      help: "How often it looks how far a proof is.",
      optional: true,
      empty: PROOF_WATCH,
      spans: ["1 minute", "2 minutes", "10 minutes", "30 minutes", "1 hour"],
      ...PROOFS,
      when: ["prove"],
    },
    prove_folders: {
      kind: "choices",
      title: "Aristotle projects",
      help: "Proofs of a code folder's files go on in the Aristotle project you pick for it, whichever ticket they are for. One runs there at a time. A folder without one starts a new Aristotle project for each ticket.",
      folders: "Aristotle project",
      foldersBy: ["repo", "base"],
      optional: true,
      project: "project",
      ...PROOFS,
      when: ["prove"],
    },
    dispatcher_wakes: {
      kind: "number",
      title: "Messages an hour",
      help: "The most messages the dispatcher gets in an hour. The rest wait.",
      min: 1,
      max: 60,
      picks: [2, 4, 6, 10, 20, 30, 60],
      default: DISPATCHER_WAKES,
      ...DISPATCHER_MORE,
    },
    dispatcher_sites: {
      kind: "text",
      title: "Sites it may open",
      help: "GitHub and the usual package sites are always open. Put a space between others, such as docs.example.com. For a site and every site under it, write *.example.com. It asks you before it uses a new one.",
      pick: "sites",
      pickHelp:
        "GitHub and the usual package sites are always open. For a site and every site under it, add *.example.com. It asks you before it uses a new one.",
      pattern: SITE_PATTERN,
      optional: true,
      ...DISPATCHER_MORE,
    },
    dispatcher_sites_refused: {
      kind: "text",
      title: "Sites it may never open",
      help: "Always closed, over SSH too and even with all other sites open, and it can't ask for them again. Written the same way. Git, npm and its other tools can still reach what the server allows for this project.",
      pick: "sites",
      pickHelp:
        "Always closed, over SSH too and even with all other sites open, and it can't ask for them again. Git, npm and its other tools can still reach what the server allows for this project.",
      pattern: SITE_PATTERN,
      optional: true,
      ...DISPATCHER_MORE,
    },
    dispatcher_all_sites: {
      kind: "switch",
      title: "Open all other sites",
      help: "It may open every public site without asking, except the ones you closed above. This server and private networks always stay closed.",
      default: false,
      ...DISPATCHER_MORE,
    },
    dispatcher_ssh_sites: {
      kind: "text",
      title: "Sites it may open over SSH",
      help: "It can send and publish there with a key the site accepts. Write each site's whole name, such as git.example.com, with a space between two. Take a name out to close it. The sites above don't include SSH, and GitHub is never open over it.",
      pick: "sites",
      pickHelp:
        "It can send and publish there with a key the site accepts. Each name opens that site alone: remove it to close the site. The sites above don't include SSH. GitHub can't be added: pushes there go through the loop's own checks, over https.",
      pattern: SSH_SITE_PATTERN,
      optional: true,
      ...DISPATCHER_MORE,
    },
    dispatcher_ssh_sites_refused: {
      kind: "text",
      title: "Sites it may never open over SSH",
      help: "It can't ask for SSH to them again. Written the same way. Take a name out to let it ask.",
      pick: "sites",
      pickHelp:
        "It can't ask for SSH to them again. Remove a site to let it ask. GitHub can't be added: it is never open over SSH.",
      pattern: SSH_SITE_PATTERN,
      optional: true,
      ...DISPATCHER_MORE,
    },
    dispatcher_thread: {
      kind: "text",
      title: "Earlier chat",
      help: "It goes on in its current chat. To go back to an earlier one, pick it here.",
      optional: true,
      empty: "Its current chat",
      found: true,
      project: "project",
      ...DISPATCHER_MORE,
    },
    dispatcher_weekly: {
      kind: "switch",
      title: "Weekly report",
      help: "A look back on the week in its chat, written the way its brief below says. You get one notification for it.",
      default: false,
      ...DISPATCHER_MORE,
    },
    dispatcher_weekly_day: {
      kind: "choice",
      title: "Report day",
      options: WEEKDAYS.map((label, day) => ({ value: String(day), label })),
      default: WEEKLY_DAY,
      ...DISPATCHER_MORE,
      when: ["dispatcher_weekly"],
    },
    dispatcher_weekly_time: {
      kind: "text",
      title: "Report time",
      help: "On a 24-hour clock, such as 09:00.",
      pick: "time",
      pickHelp: "In the project's time zone.",
      zone: "dispatcher_zone",
      default: WEEKLY_TIME,
      ...DISPATCHER_MORE,
      when: ["dispatcher_weekly"],
    },
    brief_dispatch: {
      kind: "long-text",
      title: "Planner's brief",
      help: "What the planner is told to do with each ticket.",
      blanks: BLANKS.dispatch,
      ...BRIEFS,
    },
    brief_builder: {
      kind: "long-text",
      title: "Builder's brief",
      help: "What the builder is told to do.",
      blanks: BLANKS.builder,
      ...BRIEFS,
    },
    brief_reviewer: {
      kind: "long-text",
      title: "Reviewer's brief",
      help: "What each reviewer is told to do.",
      blanks: BLANKS.reviewer,
      confirm: true,
      ...BRIEFS,
    },
    brief_dispatcher: {
      kind: "long-text",
      title: "Project dispatcher's brief",
      help: "What you want from it, in your own words. Leave it empty for the standard brief.",
      optional: true,
      ...BRIEFS,
      when: ["dispatcher"],
    },
    brief_weekly: {
      kind: "long-text",
      title: "Weekly report's brief",
      help: "What the dispatcher is told to write in the weekly report, around the facts V3 Studio gives it.",
      default: WEEKLY_BRIEF,
      ...BRIEFS,
      when: ["dispatcher_weekly"],
    },
  },
  check: problems,
  adopt,
  choices: folderChoices,
  outside: async (values, reads) => {
    const machine = loadMachine();
    const read: Promise<WardenRead> =
      machine === undefined
        ? Promise.resolve({ settings: null })
        : Effect.runPromise(
            wardenSettings(machine.warden).pipe(
              Effect.map((settings): WardenRead => ({ settings })),
              // The page says it in plain words, without the path or code in here.
              Effect.tapError((error) => Effect.logWarning("Loop settings:", error.message)),
              Effect.catch((error) => Effect.succeed<WardenRead>({ problem: error.message })),
            ),
          );
    const records = Promise.all(
      Object.entries(values.entries).map(
        async ([name, entry]) => [name, await recordOf(name, entry.values, reads)] as const,
      ),
    );
    return wardenView({
      values,
      machine,
      warden: await read,
      exists: NodeFS.existsSync,
      records: Object.fromEntries(await records),
    });
  },
  seed: () => {
    const machine = loadMachine();
    const from = "the server's settings file";
    if (machine === undefined) return { from };
    return {
      from,
      values: {
        shared: machine.sweep === undefined ? {} : { sweep: machine.sweep },
        entries: Object.fromEntries(
          Object.entries(machine.projects).map(([name, entry]) => [
            name,
            { ...(entry.on === undefined ? {} : { on: entry.on }), values: fieldsOf(entry) },
          ]),
        ),
      },
    };
  },
} satisfies Parameters<typeof T3.settings>[1];

export type Loop = ReturnType<typeof T3.settings>;

/**
 * The projects turned on, each with its V3 Studio project and labels, for the triggers. With no
 * machine file there are none, whatever is saved: a run could not read its project.
 */
export const projectsOn = (loop: Loop) =>
  Object.fromEntries(
    Object.entries(loadMachine() === undefined ? {} : loop.now().entries).flatMap(
      ([name, entry]) => {
        if (!entry.on) return [];
        const fields = entry.values as unknown as Fields;
        return [[name, { project: fields.project, labels: fields.labels }]];
      },
    ),
  );

/**
 * The projects turned on that Aristotle checks each night, each with its V3 Studio project and the
 * branch it is checked on. None where the server has no Aristotle to read a night with.
 */
export const nightly = (loop: Loop) =>
  Object.fromEntries(
    Object.entries(loadMachine()?.aristotle === undefined ? {} : loop.now().entries).flatMap(
      ([name, entry]) => {
        const fields = entry.values as unknown as Fields;
        return entry.on && fields.prove === "night"
          ? [[name, { project: fields.project, repo: fields.repo, base: fields.base }]]
          : [];
      },
    ),
  );

/** What a run calls its reviewer at `at`, in its review steps' names: "reviewer-1". */
const runName = (at: number) => `reviewer-${at + 1}`;

/** The project entry `name` with the machine's part beside it, read for a run's `project` step. */
export const readProject = (loop: Loop, name: string) =>
  Effect.try({
    try: (): Project => {
      const { entries } = loop.now();
      const found = Object.hasOwn(entries, name) ? entries[name] : undefined;
      if (found === undefined) throw new Error(`The loop's settings have no project ${name}`);
      if (!found.on) throw new Error(`${name} is turned off in the loop's settings`);
      const fields = found.values as unknown as Fields;
      const machine = loadMachine();
      const from = settingsPath();
      if (machine === undefined) throw new Error(`${from} is not there`);
      const entry = Object.hasOwn(machine.projects, name) ? machine.projects[name] : undefined;
      if (entry === undefined) throw new Error(`${from} has no project ${name}`);
      // Proving is turned on in the app; where Aristotle is stays in the file.
      const { aristotle } = machine;
      if (fields.prove !== "off" && aristotle === undefined) {
        throw new Error(
          `${name} proves, but ${from} names no aristotle (its CLI and login folder)`,
        );
      }
      const prove =
        fields.prove !== "off"
          ? {
              ...(fields.prove === "night" ? { each: "night" as const } : {}),
              wait: fields.prove_wait,
              ...(fields.prove_watch === undefined ? {} : { watch: fields.prove_watch }),
              // Left out where there are none, so a run's settings read as they did.
              ...((fields.prove_folders ?? []).length === 0
                ? {}
                : { folders: fields.prove_folders }),
            }
          : undefined;
      const zone = zoneOf(fields);
      // The settings fill in the server's own where none is picked.
      const zoned = zone === SERVER_ZONE || !isZone(zone) ? {} : { zone };
      const reviewers = fields.reviewers ?? [];
      const last = lastOf(fields);
      return {
        project: fields.project,
        ...(entry.environment === undefined ? {} : { environment: entry.environment }),
        repo: fields.repo,
        base: fields.base,
        labels: fields.labels,
        done: fields.done,
        ...(fields.started === undefined ? {} : { started: fields.started }),
        briefs: entry.briefs,
        ...(fields.dispatch === undefined ? {} : { dispatch: fields.dispatch }),
        builder: fields.builder,
        reviewers: reviewers.map(({ name: _, images: __, ...reviewer }, at) => ({
          name: runName(at),
          ...reviewer,
        })),
        review_order: fields.review_order ?? "turns",
        rounds: fields.rounds,
        late_round: fields.late_round ?? LATE_ROUND,
        merge_method: fields.merge_method,
        timeouts: {
          dispatch: fields.timeout_dispatch,
          build: fields.timeout_build,
          review: fields.timeout_review,
          question: fields.timeout_question,
        },
        ci: { poll: fields.ci_poll, polls: fields.ci_polls },
        // Left out where there are none, so a run's settings read as they did.
        ...(last.label === "" || last.check === "" ? {} : { last_checks: last }),
        ...(entry.checkout === undefined ? {} : { checkout: entry.checkout }),
        ...(entry.worktrees === undefined ? {} : { worktrees: entry.worktrees }),
        ...(entry.pictures === undefined
          ? {}
          : {
              pictures: {
                ...entry.pictures,
                seeing: reviewers.flatMap((reviewer, at) => (reviewer.images ? [runName(at)] : [])),
              },
            }),
        name,
        warden: machine.warden,
        github: machine.github,
        ...(machine.boxes === undefined ? {} : { boxes: machine.boxes }),
        // Only a project that proves carries where Aristotle is.
        ...(prove === undefined || aristotle === undefined ? {} : { prove, aristotle, ...zoned }),
        templates: {
          dispatch: fields.brief_dispatch,
          builder: fields.brief_builder,
          reviewer: fields.brief_reviewer,
        },
      };
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

/** A project's dispatcher, as its run reads it once, in its first step. */
export const Dispatching = Schema.Struct({
  name: Schema.String,
  project: Schema.String,
  repo: Schema.String,
  base: Schema.String,
  runs: Positive,
  wakes: Positive,
  model: Model,
  thread: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  /** The workflows it may propose as experiments; absent for none. */
  experiments: Schema.optional(Schema.Array(Schema.String)),
});
export type Dispatching = typeof Dispatching.Type;

/** Opus 5.6 on the builder's provider, for a dispatcher whose settings name no model. */
const DISPATCHER_MODEL = "claude-opus-5-6";

/**
 * Each project's dispatcher as the watcher sees it: on only while the project and its dispatcher
 * both are. With no machine file every one is off, as `projectsOn` has no projects then.
 */
export const dispatchersOf = (loop: Loop) => {
  const machine = loadMachine();
  /** The V3 Studio projects that already have a dispatcher on, by an entry earlier by name. */
  const taken = new Set<string>();
  return Object.fromEntries(
    Object.entries(loop.now().entries)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, entry]) => {
        const fields = entry.values as unknown as Fields;
        // Off for a project whose agents run in a linked environment: this server's dispatcher
        // can't reach them, whenever the machine file came to say so. One a project: settings
        // saved before that rule keep only the first entry's on.
        const on =
          machine !== undefined &&
          machine.projects[name]?.environment === undefined &&
          entry.on &&
          fields.dispatcher === true &&
          !taken.has(fields.project);
        if (on) taken.add(fields.project);
        return [
          name,
          {
            on,
            project: fields.project,
            labels: fields.labels,
            runs: fields.dispatcher_runs ?? DISPATCHER_RUNS,
            wakes: fields.dispatcher_wakes ?? DISPATCHER_WAKES,
            plans: plansOf(fields),
            weeklyBrief: fields.brief_weekly ?? WEEKLY_BRIEF,
            experiments: machine?.projects[name]?.experiments ?? [],
          },
        ];
      }),
  );
};

/**
 * Whether the loop's intake and sweep start project entry `name`'s ticket runs: not while a
 * dispatcher is on in its V3 Studio project, its own or another entry's (settings saved before
 * one such project had one entry), which starts them alone, within the owner's number.
 */
export const loopStarts = (loop: Loop, name: string) => {
  const dispatchers = dispatchersOf(loop);
  const project = dispatchers[name]?.project;
  return !Object.values(dispatchers).some((one) => one.on && one.project === project);
};

/** The dispatcher of project entry `name`, read for its run's `dispatcher` step. */
export const readDispatching = (loop: Loop, name: string) =>
  Effect.try({
    try: (): Dispatching => {
      const { entries } = loop.now();
      const found = Object.hasOwn(entries, name) ? entries[name] : undefined;
      if (found === undefined) throw new Error(`The loop's settings have no project ${name}`);
      const fields = found.values as unknown as Fields;
      if (!found.on || fields.dispatcher !== true) {
        throw new Error(`${name}'s dispatcher is turned off in the loop's settings`);
      }
      if (loadMachine()?.projects[name]?.environment !== undefined) {
        throw new Error(`${name}'s agents run in a linked environment, which a dispatcher can't`);
      }
      const thread = fields.dispatcher_thread?.trim();
      const experiments = loadMachine()?.projects[name]?.experiments ?? [];
      return {
        name,
        project: fields.project,
        repo: fields.repo,
        base: fields.base,
        runs: fields.dispatcher_runs ?? DISPATCHER_RUNS,
        wakes: fields.dispatcher_wakes ?? DISPATCHER_WAKES,
        model: fields.dispatcher_model ?? {
          instanceId: fields.builder.instanceId,
          model: DISPATCHER_MODEL,
        },
        ...(thread === undefined || thread === "" ? {} : { thread }),
        ...(fields.brief_dispatcher === undefined || fields.brief_dispatcher.trim() === ""
          ? {}
          : { brief: fields.brief_dispatcher }),
        ...(experiments.length === 0 ? {} : { experiments }),
      };
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
