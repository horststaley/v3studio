import * as Schema from "effect/Schema";

/**
 * What a settings field holds, which decides how a client draws it: a switch, a stepper, a span
 * picked from a list or given as a number and a unit, a choice or several, a model with its
 * options, model slots (each `{ name, model, images }`: a name of its own that no one sees, and
 * whether it is shown pictures), or text where nothing can list the values.
 */
export const WorkflowSettingsFieldKind = Schema.Literals([
  "switch",
  "number",
  "span",
  "choice",
  "choices",
  "model",
  "model-slots",
  "text",
  "long-text",
]);
export type WorkflowSettingsFieldKind = typeof WorkflowSettingsFieldKind.Type;

/** How an app lets a person pick a text that has a form of its own; it is stored as text all the same. */
export type WorkflowSettingsPick = "zone" | "time" | "times" | "sites";

/** Where a choice's values come from when the declaration does not list them. */
export const WorkflowSettingsSource = Schema.Literals([
  "projects",
  /** The GitHub repositories a project's git remotes name, as `owner/name` in lower case. */
  "repos",
  "branches",
  "tracker-labels",
  "tracker-states",
]);
export type WorkflowSettingsSource = typeof WorkflowSettingsSource.Type;

export const WorkflowSettingsOption = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
});
export type WorkflowSettingsOption = typeof WorkflowSettingsOption.Type;

/** A part of a long text the workflow fills in each time it uses it, written there as `{{name}}`. */
export const WorkflowSettingsBlank = Schema.Struct({
  name: Schema.String,
  /** What it becomes, in plain words: "The ticket's title". */
  becomes: Schema.String,
});
export type WorkflowSettingsBlank = typeof WorkflowSettingsBlank.Type;

/** A folder of a project's repository, "." being all of it, and what is picked for it. */
export const WorkflowSettingsFolder = Schema.Struct({
  folder: Schema.String,
  id: Schema.String,
  /** What `id` was called when it was picked. */
  name: Schema.String,
});
export type WorkflowSettingsFolder = typeof WorkflowSettingsFolder.Type;

export const WorkflowSettingsField = Schema.Struct({
  key: Schema.String,
  kind: WorkflowSettingsFieldKind,
  title: Schema.String,
  help: Schema.optional(Schema.String),
  /** Said in place of `help` by an app that lets a person pick the value, as `pick` or `picks` say. */
  pickHelp: Schema.optionalKey(Schema.String),
  /** Fields with the same group show together, in the order they are declared. */
  group: Schema.optional(Schema.String),
  /** Shown folded under "More", apart from the settings people change first. */
  more: Schema.optionalKey(Schema.Boolean),
  /**
   * The keys of switches beside it, or of choices that have an `off`: with all of them off, or not
   * shown themselves, the field does nothing, so a client leaves it out. Its value stays.
   */
  when: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Only some entries have it, those whose `some` in `outside` names it: a client leaves it out of others. */
  some: Schema.optionalKey(Schema.Boolean),
  /** For a time of day: the key of the field naming the time zone it is in. */
  zone: Schema.optionalKey(Schema.String),
  /** For a text: the server finds what it can be (`choices` in `outside`), so it's picked, not typed. */
  found: Schema.optionalKey(Schema.Boolean),
  /**
   * For a text: a `WorkflowSettingsPick`. Any string decodes, so that one a later server names
   * costs an app only the picker: it shows the text field. "zone" has the server's own zone as its
   * default and the names to pick from in `zones`; "sites" has in `pattern` what a site looks like.
   */
  pick: Schema.optionalKey(Schema.String),
  zones: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Names that zones had before, each with today's, so that a search for the old one finds it. */
  zonesBefore: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  pattern: Schema.optionalKey(Schema.String),
  /** For a number: common values, offered before "Custom". */
  picks: Schema.optionalKey(Schema.Array(Schema.Number)),
  /** For a number of times: the key of the span each one takes, so an app says how long all take. */
  takes: Schema.optionalKey(Schema.String),
  /**
   * For choices that are each a `WorkflowSettingsFolder`: what the other half of one is called, as
   * in "Aristotle project". The server lists both halves, as `from: "folders"` and `"linked"`.
   */
  folders: Schema.optionalKey(Schema.String),
  /** For a field with `folders`: the fields the folders are listed by, as they are saved. */
  foldersBy: Schema.optionalKey(Schema.Array(Schema.String)),
  default: Schema.optional(Schema.Json),
  /** The field may be left empty. */
  optional: Schema.Boolean,
  /** What leaving an optional field empty means, said in place of "Use the server's default". */
  empty: Schema.optionalKey(Schema.String),
  /**
   * A change loosens a check, so it waits for the owner's confirmation at the warden. Until the
   * app can ask for that, such a field is shown and never changed here.
   */
  confirm: Schema.Boolean,
  /**
   * Set by a server from before the app could add and remove model slots: it refuses both, so a
   * client offers neither.
   */
  fixedNames: Schema.optionalKey(Schema.Boolean),
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  options: Schema.optional(Schema.Array(WorkflowSettingsOption)),
  from: Schema.optional(WorkflowSettingsSource),
  /** The key of the field naming the V3 Studio project that branches, tracker values, found choices and a model's default are of. */
  project: Schema.optional(Schema.String),
  /**
   * For a model or model slots: the models the field takes, each a name or a start and `*`. Absent
   * when it takes any.
   */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Spans offered before "Custom", as in "30 minutes". */
  spans: Schema.optional(Schema.Array(Schema.String)),
  /** For a long text: every blank the workflow fills in. Absent when it names none. */
  blanks: Schema.optionalKey(Schema.Array(WorkflowSettingsBlank)),
});
export type WorkflowSettingsField = typeof WorkflowSettingsField.Type;

/** A workflow file's settings: shared ones, and one set per entry when `entryNoun` names entries. */
export const WorkflowSettingsDeclaration = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  /** What one entry is, as in "project". Absent when the settings have no entries. */
  entryNoun: Schema.optional(Schema.String),
  shared: Schema.Array(WorkflowSettingsField),
  fields: Schema.Array(WorkflowSettingsField),
});
export type WorkflowSettingsDeclaration = typeof WorkflowSettingsDeclaration.Type;

export const WorkflowSettingsEntry = Schema.Struct({
  /** Off starts no new runs for the entry and keeps its settings. */
  on: Schema.Boolean,
  values: Schema.Record(Schema.String, Schema.Json),
});
export type WorkflowSettingsEntry = typeof WorkflowSettingsEntry.Type;

export const WorkflowSettingsValues = Schema.Struct({
  shared: Schema.Record(Schema.String, Schema.Json),
  entries: Schema.Record(Schema.String, WorkflowSettingsEntry),
});
export type WorkflowSettingsValues = typeof WorkflowSettingsValues.Type;

/** One field a version changed. A null `field` is the entry's on/off switch. */
export const WorkflowSettingsChange = Schema.Struct({
  entry: Schema.NullOr(Schema.String),
  field: Schema.NullOr(Schema.String),
  /** Left out for long text, which the history only says was edited. */
  before: Schema.optional(Schema.Json),
  after: Schema.optional(Schema.Json),
});
export type WorkflowSettingsChange = typeof WorkflowSettingsChange.Type;

export const WorkflowSettingsVersion = Schema.Struct({
  version: Schema.Number,
  savedAt: Schema.String,
  /** The device that saved it, as its sign-in names it, or where an import came from. */
  savedBy: Schema.String,
  note: Schema.NullOr(Schema.String),
  changes: Schema.Array(WorkflowSettingsChange),
});
export type WorkflowSettingsVersion = typeof WorkflowSettingsVersion.Type;

/** A value set outside the app, shown read-only beside the form: "Daily spending limit", "$20". */
export const WorkflowSettingsOutsideItem = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
});
export type WorkflowSettingsOutsideItem = typeof WorkflowSettingsOutsideItem.Type;

/** A value the server found for a text field, so that a client can offer it to pick. */
export const WorkflowSettingsFound = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** For a thread, or what is picked for a folder: when it was last used. */
  usedAt: Schema.optionalKey(Schema.String),
});
export type WorkflowSettingsFound = typeof WorkflowSettingsFound.Type;

/** Something an entry needs on the server before it can run; `done` is null when no one can tell from here. */
export const WorkflowSettingsCheckItem = Schema.Struct({
  label: Schema.String,
  done: Schema.NullOr(Schema.Boolean),
  /** What to do about it, or why it can't be told from here. */
  how: Schema.optionalKey(Schema.String),
});
export type WorkflowSettingsCheckItem = typeof WorkflowSettingsCheckItem.Type;

/** What the workflow says is set outside the app, on the server, and changed there. */
export const WorkflowSettingsOutside = Schema.Struct({
  /** As in "Set on the server". */
  title: Schema.String,
  /** How to change these values, for a client that doesn't know `guide`. */
  change: Schema.String,
  /** The page that says how to change these values and give an entry what it needs. */
  guide: Schema.optionalKey(Schema.Struct({ title: Schema.String, url: Schema.String })),
  /** Why they can't be shown now; the form works as before. */
  problem: Schema.NullOr(Schema.String),
  shared: Schema.Array(WorkflowSettingsOutsideItem),
  entries: Schema.Record(
    Schema.String,
    Schema.Struct({
      items: Schema.Array(WorkflowSettingsOutsideItem),
      checklist: Schema.Array(WorkflowSettingsCheckItem),
      /** The keys of the fields with `some` that this entry has. */
      some: Schema.optionalKey(Schema.Array(Schema.String)),
      /** By a text field's key: what the server found it can be. */
      choices: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Array(WorkflowSettingsFound)),
      ),
    }),
  ),
});
export type WorkflowSettingsOutside = typeof WorkflowSettingsOutside.Type;

export const WorkflowSettingsGroup = Schema.Struct({
  declaration: WorkflowSettingsDeclaration,
  /** 0 while nothing was ever saved. A save names the version it edited. */
  version: Schema.Number,
  values: WorkflowSettingsValues,
  /** Newest first. */
  history: Schema.Array(WorkflowSettingsVersion),
  /** Runs of the workflows these settings are for that have not ended: they keep what they started with. */
  runsUnderWay: Schema.Number,
  outside: Schema.optionalKey(WorkflowSettingsOutside),
  /**
   * Where the workflow's files (`from`) say which entries there are: the entries added in the app
   * that they don't list yet. Each stays off until they list it and give its read-only fields.
   */
  waiting: Schema.optionalKey(
    Schema.Struct({ from: Schema.String, entries: Schema.Array(Schema.String) }),
  ),
});
export type WorkflowSettingsGroup = typeof WorkflowSettingsGroup.Type;

export const WorkflowSettingsList = Schema.Struct({
  groups: Schema.Array(WorkflowSettingsGroup),
});
export type WorkflowSettingsList = typeof WorkflowSettingsList.Type;

export const WorkflowSettingsGetInput = Schema.Struct({});

export const WorkflowSettingsSaveInput = Schema.Struct({
  name: Schema.String,
  baseVersion: Schema.Number,
  values: WorkflowSettingsValues,
});
export type WorkflowSettingsSaveInput = typeof WorkflowSettingsSaveInput.Type;

/** Set back the fields `version` changed, onto the settings as they are at `baseVersion`. */
export const WorkflowSettingsUndoInput = Schema.Struct({
  name: Schema.String,
  baseVersion: Schema.Number,
  version: Schema.Number,
});
export type WorkflowSettingsUndoInput = typeof WorkflowSettingsUndoInput.Type;

export const WorkflowSettingsSaveResult = Schema.Struct({ version: Schema.Number });
export type WorkflowSettingsSaveResult = typeof WorkflowSettingsSaveResult.Type;

/** The values a project's remotes or tracker offer, which only the server can read. */
export const WorkflowSettingsProjectChoicesInput = Schema.Struct({
  from: Schema.Literals(["repos", "tracker-labels", "tracker-states"]),
  project: Schema.String,
});
export type WorkflowSettingsProjectChoicesInput = typeof WorkflowSettingsProjectChoicesInput.Type;

/** What the workflow itself lists for a field with `folders`, for the entry as it is saved. */
export const WorkflowSettingsFolderChoicesInput = Schema.Struct({
  from: Schema.Literals(["folders", "linked"]),
  /** The declaration's name. */
  settings: Schema.String,
  entry: Schema.String,
  field: Schema.String,
  /** Only those with this in their name; empty for the first of them all. */
  search: Schema.String,
});
export type WorkflowSettingsFolderChoicesInput = typeof WorkflowSettingsFolderChoicesInput.Type;

export const WorkflowSettingsChoicesInput = Schema.Union([
  WorkflowSettingsProjectChoicesInput,
  WorkflowSettingsFolderChoicesInput,
]);
export type WorkflowSettingsChoicesInput = typeof WorkflowSettingsChoicesInput.Type;

export const WorkflowSettingsChoices = Schema.Struct({
  choices: Schema.Array(WorkflowSettingsFound),
  /** There are more than these, which a search finds. */
  more: Schema.optionalKey(Schema.Boolean),
  /** Why the list could not be read; the field keeps its saved value. */
  problem: Schema.NullOr(Schema.String),
  /** The list was read and has nothing in it, so the value is typed instead. */
  typed: Schema.optionalKey(Schema.Boolean),
});
export type WorkflowSettingsChoices = typeof WorkflowSettingsChoices.Type;

/** Something wrong with a value, at the entry and field it names when it names one. */
export const WorkflowSettingsProblem = Schema.Struct({
  entry: Schema.NullOr(Schema.String),
  field: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type WorkflowSettingsProblem = typeof WorkflowSettingsProblem.Type;

export class WorkflowSettingsError extends Schema.TaggedError<WorkflowSettingsError>()(
  "WorkflowSettingsError",
  {
    message: Schema.String,
    problems: Schema.Array(WorkflowSettingsProblem),
  },
) {}
