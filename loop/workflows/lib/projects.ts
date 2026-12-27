// The loop's settings: each project's rounds, models, reviewers, time limits, labels, states, merge
// method and briefs are V3 Studio settings (`LOOP`), changed in the app. `projects.json` keeps the
// machine's part (warden, GitHub, keys, boxes, folders, screens) and the reviewer's brief.
// `projects.example.json` shows it all.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { WorkflowSettingsValues } from "@t3tools/contracts/workflowSettings";

import { BLANKS } from "./briefs.ts";
import { BRIEF_MOST, isZone, type Plan, timesIn, WEEKDAYS, WEEKLY_BRIEF } from "./reports.ts";
import { type WardenRead, wardenView } from "./outside.ts";
import { notSites } from "./sites.ts";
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
  /**
   * Screens as globs (`apps/web/**`): a change to one needs pictures a reviewer named in `seeing`
   * (the ones the app says look at pictures) looked at, or the owner is asked. A change to a
   * `phone` path, which no box can run, always asks. Unset, no change needs pictures.
   */
  pictures: Schema.optional(
    Schema.Struct({
      paths: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      phone: Schema.optional(Schema.Array(Schema.String)),
      seeing: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  /** Review rounds before the run asks whether to go on. */
  rounds: Positive,
  merge_method: Schema.Literals(["merge", "squash", "rebase"]),
  timeouts: Schema.Struct({ dispatch: Span, build: Span, review: Span, question: Span }),
  ci: Schema.Struct({ poll: Span, polls: Positive }),
  /** The project's checkout and the folder its worktrees are made in, for cleanup. */
  checkout: Schema.optional(Schema.String),
  worktrees: Schema.optional(Schema.String),
  /**
   * Offers to have Aristotle prove part of an approved PR: how long the run waits for a result
   * before it asks the owner, and how long one watch lasts. Without it, nothing is proved.
   */
  prove: Schema.optional(Schema.Struct({ wait: Span, watch: Schema.optional(Span) })),
});

/**
 * A project's entry in the file. What moved to the app is read once, as its first settings, and
 * may then be left out. Read as it is here: the settings' declaration checks it where it counts
 * (as the first settings, or for a project the file brings in), so a value left stale in the
 * file once the app holds the field can't stop the loop loading.
 */
const Moved = Schema.optional(Schema.Unknown);
const FileEntry = Schema.Struct({
  ...Entry.fields,
  project: Moved,
  repo: Moved,
  base: Moved,
  labels: Moved,
  started: Moved,
  done: Moved,
  dispatch: Moved,
  builder: Moved,
  reviewers: Moved,
  rounds: Moved,
  merge_method: Moved,
  timeouts: Moved,
  ci: Moved,
  prove: Moved,
  /**
   * The workflows whose runs the project's dispatcher may propose to the owner as experiments, by
   * name. Stays here, out of the app; without it, none.
   */
  experiments: Schema.optional(Schema.Array(Schema.String)),
  /** Read once into the app's settings: `{ runs, wakes }` turns the project's dispatcher on. */
  dispatcher: Moved,
});
type FileEntry = typeof FileEntry.Type;

/**
 * Aristotle's CLI and the folder its login keeps the loop's key in, which the CLI alone reads:
 * the run passes the folder, never the key.
 */
// Absolute: the CLI runs in the login folder, where a relative path would mean another one.
const Absolute = Schema.String.check(Schema.isPattern(/^\//));
const Aristotle = Schema.Struct({ cli: Absolute, config: Absolute });

/**
 * Archimedes for the experiment workflow: the owner's clone, which no box mounts, the commit a run
 * requires it at, and the folder the runs' trainer jobs and evaluator reports go in.
 */
const Archimedes = Schema.Struct({
  checkout: Absolute,
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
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

const decodeMachine = Schema.decodeUnknownSync(Machine);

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
const PROJECT = "Project";
const TICKETS = "Tickets";
const REVIEW = "Review";
const AGENTS = "Agents";
const LIMITS = "Time limits and CI";
const MERGING = "Merging";
const BRIEFS = "Briefs";
const PROVING = "Proving";
const DISPATCHER = "Project dispatcher";
/** A dispatcher's "Runs at a time" and "Messages an hour" when the settings name none. */
const DISPATCHER_RUNS = 2;
const DISPATCHER_WAKES = 6;
/** A dispatcher's digest and weekly report when the settings name no other times. */
const DIGEST_TIMES = "08:30";
const WEEKLY_DAY = "1";
const WEEKLY_TIME = "09:00";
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
    Object.entries(values.entries).map(([name, entry]) => {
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
  readonly reviewers?: ReadonlyArray<Slot>;
  readonly dispatch?: typeof Model.Type;
  readonly builder: typeof Model.Type;
  readonly timeout_dispatch: string;
  readonly timeout_build: string;
  readonly timeout_review: string;
  readonly timeout_question: string;
  readonly ci_poll: string;
  readonly ci_polls: number;
  readonly merge_method: "merge" | "squash" | "rebase";
  readonly brief_dispatch: string;
  readonly brief_builder: string;
  readonly brief_reviewer: string;
  readonly prove: boolean;
  readonly prove_wait: string;
  readonly prove_watch?: string;
  readonly dispatcher?: boolean;
  readonly dispatcher_model?: typeof Model.Type;
  readonly dispatcher_runs?: number;
  readonly dispatcher_wakes?: number;
  readonly dispatcher_sites?: string;
  readonly dispatcher_sites_refused?: string;
  readonly dispatcher_all_sites?: boolean;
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

/** When a project's digest and weekly report go out, each only while it is on. */
const plansOf = (fields: Fields): { readonly digest?: Plan; readonly weekly?: Plan } => {
  const zone = (fields.dispatcher_zone ?? SERVER_ZONE).trim();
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
    reviewers:
      slotsIn(entry.reviewers)?.map((slot) => ({
        ...slot,
        images: entry.pictures?.seeing?.includes(slot.name) ?? false,
      })) ?? entry.reviewers,
    dispatch: entry.dispatch,
    builder: entry.builder,
    timeout_dispatch: inside(entry.timeouts, "dispatch"),
    timeout_build: inside(entry.timeouts, "build"),
    timeout_review: inside(entry.timeouts, "review"),
    timeout_question: inside(entry.timeouts, "question"),
    ci_poll: inside(entry.ci, "poll"),
    ci_polls: inside(entry.ci, "polls"),
    merge_method: entry.merge_method,
    brief_dispatch: brief(entry.briefs, "dispatch"),
    brief_builder: brief(entry.briefs, "builder"),
    brief_reviewer: brief(entry.briefs, "reviewer"),
    prove: entry.prove === undefined ? undefined : true,
    prove_wait: inside(entry.prove, "wait"),
    prove_watch: inside(entry.prove, "watch"),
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
          ? [
              `${(shared ?? []).map(([name]) => name).join(" and ")} share ${repo}: give each repo one entry`,
            ]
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
            message: `${(shared ?? []).map(([name]) => name).join(" and ")} are in one V3 Studio project, and a project with a dispatcher on has one entry: turn the dispatcher off, or move the others to their own project`,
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
      if (fields.prove && machine !== undefined && machine.aristotle === undefined) {
        found.push({
          field: "prove",
          message: `proving needs Aristotle's CLI and login folder (aristotle) at the top of ${settingsPath()} on the server: add them there first`,
        });
      }
      // A run's `Project` and its step names take only these.
      const badNames = reviewers.filter((reviewer) => !REVIEWER_NAME.test(reviewer.name));
      if (badNames.length > 0) {
        found.push({
          field: "reviewers",
          message: `name each reviewer with letters, digits, dashes and underscores, not ${badNames.map((reviewer) => JSON.stringify(reviewer.name)).join(", ")}`,
        });
      }
      if (reviewers.some((reviewer) => typeof reviewer.images !== "boolean")) {
        found.push({
          field: "reviewers",
          message: "say of each reviewer whether it looks at pictures",
        });
      }
      if (fields.dispatcher && machine?.projects[entry]?.environment !== undefined) {
        found.push({
          field: "dispatcher",
          message: "a project dispatcher runs on this server, so its project's agents must too",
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
      if (!isZone((fields.dispatcher_zone ?? SERVER_ZONE).trim())) {
        found.push({
          field: "dispatcher_zone",
          message: "Write the time zone as its region and city, such as Europe/Paris, or UTC",
        });
      }
      if (fields.started === fields.done) {
        found.push({
          field: "started",
          message: `started and done name one state, ${fields.done}`,
        });
      }
      if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(fields.repo)) {
        found.push({ field: "repo", message: "write the repo as owner/name" });
      } else if (fields.repo !== fields.repo.toLowerCase()) {
        // The warden's gate config and the PR names it reads are lowercase.
        found.push({
          field: "repo",
          message: `write repo in lowercase, ${fields.repo.toLowerCase()}`,
        });
      }
      if (on && machine !== undefined && !Object.hasOwn(machine.projects, entry)) {
        found.push({
          message: `${settingsPath()} on the server has no entry for ${entry}, with its briefs folder: add one there`,
        });
      }
      return found.map((problem) => ({ entry, ...problem }));
    }),
  ];
};

/** The loop's settings, as `T3.settings("loop", LOOP)` declares them for the app. */
export const LOOP = {
  title: "Loop",
  description: "How the loop takes each project's tickets to a merged pull request.",
  entries: "project",
  shared: {
    sweep: {
      kind: "span",
      title: "Sweep",
      help: "How often the loop looks for open tickets that have no run",
      default: "15 minutes",
    },
  },
  fields: {
    project: {
      kind: "choice",
      from: "projects",
      title: "V3 Studio project",
      help: "Its tracker holds the tickets",
      group: PROJECT,
    },
    repo: {
      kind: "choice",
      from: "repos",
      project: "project",
      title: "Repository",
      help: "The GitHub repository the project's checkout pushes to, as the warden's policies name it",
      group: PROJECT,
    },
    base: {
      kind: "choice",
      from: "branches",
      project: "project",
      title: "Base branch",
      help: "The branch pull requests merge into",
      group: PROJECT,
    },
    labels: {
      kind: "choices",
      from: "tracker-labels",
      project: "project",
      title: "Ticket labels",
      help: "A ticket the loop takes carries every one",
      min: 1,
      default: ["loop"],
      group: TICKETS,
    },
    started: {
      kind: "choice",
      from: "tracker-states",
      project: "project",
      title: "Started state",
      help: "Where a ticket moves once the loop picks it up; none moves it nowhere",
      optional: true,
      group: TICKETS,
    },
    done: {
      kind: "choice",
      from: "tracker-states",
      project: "project",
      title: "Done state",
      help: "Where a ticket moves once its pull request merges",
      default: "Done",
      group: TICKETS,
    },
    rounds: {
      kind: "number",
      title: "Review rounds",
      help: "Rounds before the run asks you whether to go on",
      min: 1,
      max: 20,
      default: 3,
      group: REVIEW,
    },
    reviewers: {
      kind: "model-slots",
      get models() {
        return loadMachine()?.models?.reviewers;
      },
      title: "Reviewers",
      help: "Every one must approve a change before it merges. At least two, each on a model of its own",
      min: 2,
      group: REVIEW,
    },
    builder: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.builder;
      },
      title: "Builder",
      help: "Builds the change and fixes what CI and the reviewers find",
      group: AGENTS,
    },
    dispatch: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.planner;
      },
      project: "project",
      title: "Planner",
      help: "Decides whether to build a ticket and plans the work; none uses the server's default",
      optional: true,
      group: AGENTS,
    },
    timeout_dispatch: {
      kind: "span",
      title: "Planning",
      help: "Longest the planner may take",
      default: "30 minutes",
      group: LIMITS,
    },
    timeout_build: {
      kind: "span",
      title: "Building",
      help: "Longest a build or a fix may take",
      default: "4 hours",
      group: LIMITS,
    },
    timeout_review: {
      kind: "span",
      title: "Reviewing",
      help: "Longest one review may take",
      default: "1 hour",
      group: LIMITS,
    },
    timeout_question: {
      kind: "span",
      title: "Your answer",
      help: "How long a question waits for you before the run takes it as no",
      default: "7 days",
      group: LIMITS,
    },
    ci_poll: {
      kind: "span",
      title: "CI check every",
      help: "How often the run looks at CI while it waits",
      default: "2 minutes",
      spans: ["30 seconds", "1 minute", "2 minutes", "5 minutes", "10 minutes"],
      group: LIMITS,
    },
    ci_polls: {
      kind: "number",
      title: "CI checks before giving up",
      help: "How many times the run looks before it stops for CI that didn't finish",
      min: 1,
      max: 1000,
      default: 60,
      group: LIMITS,
    },
    merge_method: {
      kind: "choice",
      title: "Merge method",
      options: MERGE_METHODS,
      default: "squash",
      group: MERGING,
    },
    brief_dispatch: {
      kind: "long-text",
      title: "Planner's brief",
      help: "Tells the agent that plans each ticket, or turns it down, what to do",
      blanks: BLANKS.dispatch,
      group: BRIEFS,
    },
    brief_builder: {
      kind: "long-text",
      title: "Builder's brief",
      help: "Tells the agent that builds each change what to do",
      blanks: BLANKS.builder,
      group: BRIEFS,
    },
    brief_reviewer: {
      kind: "long-text",
      title: "Reviewer's brief",
      help: "Tells each agent that reviews a pull request what to do",
      blanks: BLANKS.reviewer,
      confirm: true,
      group: BRIEFS,
    },
    prove: {
      kind: "switch",
      title: "Prove with Aristotle",
      help: "Offers to have Aristotle prove part of an approved PR that changes C, C++, Rust or Verilog, once you say so. Needs Aristotle's CLI and login named in projects.json on the server",
      default: false,
      group: PROVING,
    },
    prove_wait: {
      kind: "span",
      title: "Proof wait",
      help: "How long the run waits for a proof's result before it asks you",
      default: "6 hours",
      group: PROVING,
    },
    prove_watch: {
      kind: "span",
      title: "One watch",
      help: "How long one watch of a proof lasts; none is 5 minutes. The run reads how far the proof is after each watch",
      optional: true,
      group: PROVING,
    },
    dispatcher: {
      kind: "switch",
      title: "Project dispatcher",
      help: "One thread that looks after this project's tickets. It gets a message when a run ends, fails or needs you, and when it's time to pick more tickets.",
      default: false,
      group: DISPATCHER,
    },
    dispatcher_model: {
      kind: "model",
      get models() {
        return loadMachine()?.models?.dispatcher;
      },
      title: "Its model",
      help: "Opus 5.6 with the builder's provider, unless you pick another.",
      optional: true,
      empty: "Opus 5.6 with the builder's provider",
      group: DISPATCHER,
    },
    dispatcher_runs: {
      kind: "number",
      title: "Runs at a time",
      help: "How many tickets it keeps going. It gets a message when fewer are running, saying how many ready tickets wait.",
      min: 1,
      max: 20,
      default: DISPATCHER_RUNS,
      group: DISPATCHER,
    },
    dispatcher_wakes: {
      kind: "number",
      title: "Messages an hour",
      help: "The most messages it gets in an hour. The rest wait.",
      min: 1,
      max: 60,
      default: DISPATCHER_WAKES,
      group: DISPATCHER,
    },
    dispatcher_sites: {
      kind: "text",
      title: "Sites it may reach",
      help: "Besides GitHub and the usual package registries, which are open from the start. Put a space between names, such as docs.example.com. For a site and every site under it, write *.example.com. It asks you on a card before it uses a new one.",
      optional: true,
      group: DISPATCHER,
    },
    dispatcher_sites_refused: {
      kind: "text",
      title: "Sites it may not reach",
      help: "Always closed, even with all other sites on. It can't ask for them again. Written the same way. Git, npm and its other tools still reach what the server's own list opens for this project.",
      optional: true,
      group: DISPATCHER,
    },
    dispatcher_all_sites: {
      kind: "switch",
      title: "All other sites",
      help: "Lets it reach every public site without asking, except the ones listed above as closed. This server and private networks always stay closed.",
      default: false,
      group: DISPATCHER,
    },
    dispatcher_thread: {
      kind: "text",
      title: "Its thread",
      help: "Leave empty to keep its current thread. To go back to an earlier one, paste that thread's id.",
      optional: true,
      group: DISPATCHER,
    },
    dispatcher_digest: {
      kind: "switch",
      title: "Daily digest",
      help: "A short summary in its thread: what waits for you, what merged, what is being built, what is next, and what was spent. You get one notification for it. A day with nothing to tell sends none.",
      default: false,
      group: DISPATCHER,
    },
    dispatcher_digest_times: {
      kind: "text",
      title: "Digest time",
      help: "On a 24-hour clock, such as 08:30. For more than one a day, put a space between them: 08:30 18:00.",
      default: DIGEST_TIMES,
      group: DISPATCHER,
    },
    dispatcher_weekly: {
      kind: "switch",
      title: "Weekly report",
      help: "A look back on the week in its thread, written the way its brief below says. You get one notification for it.",
      default: false,
      group: DISPATCHER,
    },
    dispatcher_weekly_day: {
      kind: "choice",
      title: "Report day",
      options: WEEKDAYS.map((label, day) => ({ value: String(day), label })),
      default: WEEKLY_DAY,
      group: DISPATCHER,
    },
    dispatcher_weekly_time: {
      kind: "text",
      title: "Report time",
      help: "On a 24-hour clock, such as 09:00.",
      default: WEEKLY_TIME,
      group: DISPATCHER,
    },
    dispatcher_zone: {
      kind: "text",
      title: "Time zone",
      help: "For the digest and the weekly report, such as America/Los_Angeles or Europe/Paris.",
      default: SERVER_ZONE,
      group: DISPATCHER,
    },
    brief_dispatcher: {
      kind: "long-text",
      title: "Project dispatcher's brief",
      help: "What you want from it, in your own words. Leave empty for the standard brief.",
      optional: true,
      group: BRIEFS,
    },
    brief_weekly: {
      kind: "long-text",
      title: "Weekly report's brief",
      help: "Tells the project dispatcher what to write in the weekly report around the facts V3 Studio gives it",
      default: WEEKLY_BRIEF,
      group: BRIEFS,
    },
  },
  check: problems,
  adopt,
  outside: (values) => {
    const machine = loadMachine();
    const read: Promise<WardenRead> =
      machine === undefined
        ? Promise.resolve({ settings: null })
        : Effect.runPromise(
            wardenSettings(machine.warden).pipe(
              Effect.map((settings): WardenRead => ({ settings })),
              Effect.catch((error) => Effect.succeed<WardenRead>({ problem: error.message })),
            ),
          );
    return read.then((warden) =>
      wardenView({
        values,
        machine,
        from: NodePath.basename(settingsPath()),
        warden,
        exists: NodeFS.existsSync,
      }),
    );
  },
  seed: () => {
    const machine = loadMachine();
    if (machine === undefined) return undefined;
    return {
      from: NodePath.basename(settingsPath()),
      values: {
        shared: machine.sweep === undefined ? {} : { sweep: machine.sweep },
        entries: Object.fromEntries(
          Object.entries(machine.projects).map(([name, entry]) => [
            name,
            { values: fieldsOf(entry) },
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
      if (fields.prove && aristotle === undefined) {
        throw new Error(
          `${name} proves, but ${from} names no aristotle (its CLI and login folder)`,
        );
      }
      const prove = fields.prove
        ? {
            wait: fields.prove_wait,
            ...(fields.prove_watch === undefined ? {} : { watch: fields.prove_watch }),
          }
        : undefined;
      const reviewers = fields.reviewers ?? [];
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
        rounds: fields.rounds,
        merge_method: fields.merge_method,
        timeouts: {
          dispatch: fields.timeout_dispatch,
          build: fields.timeout_build,
          review: fields.timeout_review,
          question: fields.timeout_question,
        },
        ci: { poll: fields.ci_poll, polls: fields.ci_polls },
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
        ...(prove === undefined || aristotle === undefined ? {} : { prove, aristotle }),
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
