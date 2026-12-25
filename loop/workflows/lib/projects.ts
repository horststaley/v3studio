// The loop's settings, `projects.json` beside the workflow file (or the file `LOOP_PROJECTS`
// names): where the warden and GitHub are, and each project's entry. It stays on the machine;
// `projects.example.json` shows every field.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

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
  /** Two or more, on different models. Each name is one the warden's gate config lists. */
  reviewers: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
      model: Model,
      /** Whether its model reads images. Unset is no: it can't look at the pictures. */
      sees_images: Schema.optional(Schema.Boolean),
    }),
  ).check(Schema.isMinLength(2)),
  /**
   * The paths that are screens, as globs (`apps/web/**`): a change to one needs pictures that a
   * reviewer who can read images looked at, or the owner is asked. `phone` are a phone app's,
   * which no box can run, so a change to one always asks. Unset, no change needs pictures.
   */
  pictures: Schema.optional(
    Schema.Struct({
      paths: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      phone: Schema.optional(Schema.Array(Schema.String)),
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
 * Aristotle's CLI and the folder its login keeps the loop's key in, which the CLI alone reads:
 * the run passes the folder, never the key.
 */
// Absolute: the CLI runs in the login folder, where a relative path would mean another one.
const Absolute = Schema.String.check(Schema.isPattern(/^\//));
const Aristotle = Schema.Struct({ cli: Absolute, config: Absolute });

const Settings = Schema.Struct({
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
  sweep: Schema.optional(Span),
  aristotle: Schema.optional(Aristotle),
  projects: Schema.Record(Schema.String, Entry),
});
export type Settings = typeof Settings.Type;

/** One project's entry with what the run needs beside it, as the run journals it once. */
export const Project = Schema.Struct({
  ...Entry.fields,
  name: Schema.String,
  warden: Settings.fields.warden,
  github: Settings.fields.github,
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

const problems = (settings: Settings): ReadonlyArray<string> => [
  // One entry for each repo, as the warden's gate config has one for each repo.
  ...Object.entries(
    Object.groupBy(Object.entries(settings.projects), ([, entry]) => entry.repo),
  ).flatMap(([repo, shared]) =>
    (shared?.length ?? 0) > 1
      ? [
          `${(shared ?? []).map(([name]) => name).join(" and ")} share ${repo}: give each repo one entry`,
        ]
      : [],
  ),
  ...Object.entries(settings.projects).flatMap(([name, entry]) => {
    const models = entry.reviewers.map(
      (reviewer) => `${reviewer.model.instanceId} ${reviewer.model.model}`,
    );
    const names = entry.reviewers.map((reviewer) => reviewer.name);
    return [
      ...(new Set(models).size === models.length
        ? []
        : [`${name}: each reviewer needs a model of its own`]),
      ...(new Set(names).size === names.length ? [] : [`${name}: two reviewers share a name`]),
      ...(entry.prove !== undefined && settings.aristotle === undefined
        ? [`${name}: prove needs aristotle's cli and config at the top of the settings`]
        : []),
      ...(entry.started === entry.done
        ? [`${name}: started and done name one state, ${entry.done}`]
        : []),
      // The warden's gate config and the PR names it reads are lowercase.
      ...(entry.repo === entry.repo.toLowerCase()
        ? []
        : [`${name}: write repo in lowercase, ${entry.repo.toLowerCase()}`]),
    ];
  }),
];

const decodeSettings = Schema.decodeUnknownSync(Settings);

const decode = (text: string, from: string): Settings => {
  const settings = decodeSettings(JSON.parse(text));
  const found = problems(settings);
  if (found.length > 0) throw new Error(`${from}: ${found.join("; ")}`);
  if ((settings.warden.path === undefined) === (settings.warden.port === undefined)) {
    throw new Error(`${from}: warden names its socket's path`);
  }
  return settings;
};

/**
 * The settings as the file is now, read as the workflow file loads, for its triggers. No file is
 * no projects: the workflows are defined, and nothing starts them.
 */
export const loadSettings = (): Settings | undefined => {
  const from = settingsPath();
  if (!NodeFS.existsSync(from)) return undefined;
  return decode(NodeFS.readFileSync(from, "utf8"), from);
};

/** The project entry `name` and its brief templates, read for a run's `project` step. */
export const readProject = (name: string) =>
  Effect.try({
    try: (): Project => {
      const from = settingsPath();
      const settings = decode(NodeFS.readFileSync(from, "utf8"), from);
      const entry = settings.projects[name];
      if (entry === undefined) throw new Error(`${from} has no project ${name}`);
      const template = (role: string) =>
        NodeFS.readFileSync(NodePath.join(entry.briefs, `${role}.md`), "utf8");
      return {
        ...entry,
        name,
        warden: settings.warden,
        github: settings.github,
        ...(settings.boxes === undefined ? {} : { boxes: settings.boxes }),
        // Only a project that proves carries where Aristotle is.
        ...(entry.prove === undefined || settings.aristotle === undefined
          ? {}
          : { aristotle: settings.aristotle }),
        templates: {
          dispatch: template("dispatch"),
          builder: template("builder"),
          reviewer: template("reviewer"),
        },
      };
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
