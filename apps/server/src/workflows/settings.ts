// A workflow file's settings: what it declares (each field's kind, default and help, so a client
// draws the form), the checks a value passes before it is saved, and the handle its code reads
// them through. The values live in the server's own table (`WorkflowSettings.ts`), never in the
// store, which agents can write.
import {
  type WorkflowSettingsBlank,
  type WorkflowSettingsChange,
  type WorkflowSettingsChoices,
  type WorkflowSettingsDeclaration,
  type WorkflowSettingsEntry,
  WorkflowSettingsError,
  type WorkflowSettingsField,
  type WorkflowSettingsFieldKind,
  type WorkflowSettingsOutside,
  type WorkflowSettingsPick,
  type WorkflowSettingsProblem,
  type WorkflowSettingsSource,
  type WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";
import { isModelAmong } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import { checkOptions, durationOf } from "./options.ts";

/** A field as a workflow file writes it. */
export interface FieldInput {
  readonly kind: WorkflowSettingsFieldKind;
  readonly title: string;
  readonly help?: string;
  readonly group?: string;
  /** Folds it under "More" in the app, apart from the settings people change first. */
  readonly more?: boolean;
  /** Switches above it: with all of them off it does nothing, so the app leaves it out. */
  readonly when?: ReadonlyArray<string>;
  /** Only the entries have it for which `outside` names it in `some`, so the app shows it in no other. */
  readonly some?: boolean;
  /** For a time of day: the text field beside it that names the time zone it is in. */
  readonly zone?: string;
  /** For a text: `outside` gives each entry's `choices` for it, so the app offers those to pick. */
  readonly found?: boolean;
  /**
   * For a text that people pick rather than type: a time `zone`, a `time` of day, several `times`,
   * or `sites`. The first two are never optional. It is stored as text all the same, and the
   * declaration's `check` still checks it.
   */
  readonly pick?: WorkflowSettingsPick;
  /** What the app says in place of `help` where the value is picked: nothing of how to type it. */
  readonly pickHelp?: string;
  /** For `sites`: what one looks like, as a regular expression, so the app refuses others at once. */
  readonly pattern?: string;
  /** For a number: common values, which the app offers before "Custom". */
  readonly picks?: ReadonlyArray<number>;
  /** For `picks` that are a number of times: the span beside it that each one takes. */
  readonly takes?: string;
  /**
   * For choices: each is a folder of the entry's repository and what is picked for it, as
   * `{ folder, id, name }`, and this names the latter. The declaration's `choices` lists both.
   */
  readonly folders?: string;
  /** For `folders`: the fields of the entry that `choices` lists the folders by. */
  readonly foldersBy?: ReadonlyArray<string>;
  readonly default?: unknown;
  readonly optional?: boolean;
  /** What leaving an optional field empty means, which the app says for its empty choice. */
  readonly empty?: string;
  readonly confirm?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly options?: ReadonlyArray<string | { readonly value: string; readonly label: string }>;
  readonly from?: WorkflowSettingsSource;
  readonly project?: string;
  readonly spans?: ReadonlyArray<string>;
  /**
   * For a model or model slots: the models the field takes, each a name or a start and `*`, as in
   * `claude-*`. The app lists no others and a save with another is refused. Unset, it takes any.
   */
  readonly models?: ReadonlyArray<string> | undefined;
  /** For long text: the blanks the workflow fills in, `{{name}}` in the text, and what each becomes. */
  readonly blanks?: ReadonlyArray<WorkflowSettingsBlank>;
}

export type ProblemInput =
  | string
  | { readonly entry?: string; readonly field?: string; readonly message: string };

/** What the workflow's own files hold, for an import when nothing was saved yet. */
export interface Seed {
  /** Where the values came from, as the history names it: "the server's settings file". */
  readonly from: string;
  readonly values: {
    readonly shared?: Readonly<Record<string, unknown>>;
    readonly entries?: Readonly<
      Record<string, { readonly on?: boolean; readonly values: Readonly<Record<string, unknown>> }>
    >;
  };
}

/** What a declaration's `outside` can read of the server's records. */
export interface OutsideReads {
  /** Whether a run of `workflow` whose key starts with `keyPrefix` completed, `such` as asked. */
  readonly completed: (
    workflow: string,
    keyPrefix: string,
    such: (run: { readonly input: unknown; readonly result: unknown }) => boolean,
  ) => Promise<boolean>;
  /** The value workflows keep in the store at `key`; undefined when there is none. */
  readonly stored: (key: string) => Promise<unknown>;
  /** A thread's title and when it was last used; undefined for one that isn't there. */
  readonly thread: (
    threadId: string,
  ) => Promise<{ readonly title: string; readonly usedAt: string } | undefined>;
}
/** For a runtime with no records behind it. */
export const noReads: OutsideReads = {
  completed: () => Promise.resolve(false),
  stored: () => Promise.resolve(undefined),
  thread: () => Promise.resolve(undefined),
};

/** What a `folders` field's picker asks for: folders, or what can be `linked` to one. */
export interface FolderChoices {
  readonly from: "folders" | "linked";
  readonly entry: string;
  readonly field: string;
  readonly search: string;
}

export interface SettingsInput {
  readonly title: string;
  readonly description?: string;
  /** What one entry is, as in "project": the settings then hold one set of `fields` per entry. */
  readonly entries?: string;
  readonly shared?: Readonly<Record<string, FieldInput>>;
  readonly fields?: Readonly<Record<string, FieldInput>>;
  /**
   * Rules across fields and entries, as problems; nothing is saved while one is found. `nameOf`
   * gives what the app calls a model, for the problem's words.
   */
  readonly check?: (
    values: WorkflowSettingsValues,
    nameOf: ModelName,
  ) => ReadonlyArray<ProblemInput>;
  /**
   * What the workflow's own files say. Imported once while nothing is saved, and the source of
   * every `confirm` field each time the file loads, until the app can confirm such a change.
   * Without such files, `from` alone still names them in the history.
   */
  readonly seed?: () => Seed | { readonly from: string; readonly values?: undefined } | undefined;
  /**
   * Values saved before the file declared its fields as it does now, read as they count now, with
   * what the files hold where the files gave them until then. Kept once, as a version of its own,
   * so it gives back values already right as they are.
   */
  readonly adopt?: (
    values: WorkflowSettingsValues,
    files: Seed["values"],
  ) => WorkflowSettingsValues;
  /**
   * What is set outside the app, shown read-only beside the form (a spending limit, say), and
   * for each entry what still needs a hand on the server. Read for the values saved now, with
   * what `reads` gives of the server's own records.
   */
  readonly outside?: (
    values: WorkflowSettingsValues,
    reads: OutsideReads,
  ) => WorkflowSettingsOutside | Promise<WorkflowSettingsOutside>;
  /**
   * What the app offers for a field with `folders`, read as someone opens its picker and with the
   * values saved now. `problem` says in plain words why there is nothing to list.
   */
  readonly choices?: (
    asked: FolderChoices,
    values: WorkflowSettingsValues,
  ) => Promise<WorkflowSettingsChoices>;
}

/** The values saved last, and the version they were saved as; 0 for none. */
export interface Stored {
  readonly version: number;
  readonly values: WorkflowSettingsValues;
}

/** Where a declaration reads the values saved now. Each load is handed the runtime's. */
export interface SettingsSource {
  readonly get: (name: string) => Stored | undefined;
  /** Saves through the settings' own service. Absent where nothing is saved, as in a check. */
  readonly save?: SaveSettings;
}
export const noSettings: SettingsSource = { get: () => undefined };

/** The settings as a workflow's code reads them: the version, the shared values and each entry. */
export interface SettingsNow extends WorkflowSettingsValues {
  readonly version: number;
}

/** Who answered a card, as `ask`'s answer says it. */
export interface AnsweredBy {
  readonly answeredBy?: string | undefined;
  readonly answeredBySession?: string | undefined;
}
export type SaveSettings = (
  name: string,
  change: (now: SettingsNow) => WorkflowSettingsValues,
  by: AnsweredBy,
  note: string,
) => Effect.Effect<{ readonly version: number }, WorkflowSettingsError>;

export interface SettingsHandle {
  readonly name: string;
  /** The settings in force now. Read them in a step, so a run journals what it started with. */
  readonly now: () => SettingsNow;
  /** One entry's values, or undefined for an entry that is not there or is turned off. */
  readonly entry: (name: string) => WorkflowSettingsEntry["values"] | undefined;
  /**
   * Saves what `change` makes of the settings in force, as a change the owner made by answering a
   * card: checked as a save in the app is, kept in the history with `note`, and refused unless an
   * app the owner signed in to gave the answer. Inside `step` only.
   */
  readonly save: (
    change: (now: SettingsNow) => WorkflowSettingsValues,
    by: AnsweredBy,
    note: string,
  ) => ReturnType<SaveSettings>;
}

/** A declaration as the runtime keeps it. */
export interface Declared {
  readonly declaration: WorkflowSettingsDeclaration;
  readonly check: SettingsInput["check"];
  readonly outside: SettingsInput["outside"];
  readonly choices: SettingsInput["choices"];
  /** How `seed` names the workflow's files, whether they are there or not. */
  readonly filesName: string | undefined;
  /** What `seed` gave as the file loaded, checked; undefined when it gave nothing. */
  readonly seed: { readonly from: string; readonly values: WorkflowSettingsValues } | undefined;
  /** Saved values as `adopt` reads them, with what `files` hold: those there now, unless given. */
  readonly adopted: (
    values: WorkflowSettingsValues,
    files?: Seed["values"],
  ) => WorkflowSettingsValues;
  readonly handle: SettingsHandle;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLANK = /^[A-Za-z][\w.]*$/;
const SPAN = /^(\d+) (millis|seconds?|minutes?|hours?|days?|weeks?)$/;
// Read as the run reads a span; the declaration's spans are checked before this runs.
const spanLength = (span: string) =>
  Duration.toMillis(durationOf("A span field", span as Duration.Input));
/** A span field's choices with its default among them, by length, so a selector offers it. */
const withDefaultSpan = (spans: ReadonlyArray<string>, fallback: string) => {
  if (spans.includes(fallback)) return spans;
  const at = spans.findIndex((span) => spanLength(span) > spanLength(fallback));
  return at === -1 ? [...spans, fallback] : [...spans.slice(0, at), fallback, ...spans.slice(at)];
};
const FIELD_OPTIONS = [
  "kind",
  "title",
  "help",
  "group",
  "more",
  "when",
  "some",
  "zone",
  "found",
  "pick",
  "pickHelp",
  "pattern",
  "picks",
  "takes",
  "folders",
  "foldersBy",
  "default",
  "optional",
  "empty",
  "confirm",
  "min",
  "max",
  "options",
  "from",
  "project",
  "spans",
  "models",
  "blanks",
];
const SOURCES: Readonly<Record<string, ReadonlyArray<WorkflowSettingsSource>>> = {
  choice: ["projects", "repos", "branches", "tracker-states"],
  choices: ["tracker-labels"],
};
const KINDS: ReadonlyArray<WorkflowSettingsFieldKind> = [
  "switch",
  "number",
  "span",
  "choice",
  "choices",
  "model",
  "model-slots",
  "text",
  "long-text",
];
const PICKS: ReadonlyArray<WorkflowSettingsPick> = ["zone", "time", "times", "sites"];
/** Zones Node lists under the name they had before, each with the name it has now. */
const RENAMED_ZONES: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};
/** The time zones to pick from. Sent to the apps, as a phone's JavaScript can't list them. */
const zoneNames = () =>
  [
    ...new Set([
      ...Intl.supportedValuesOf("timeZone").map((zone) => RENAMED_ZONES[zone] ?? zone),
      "UTC",
    ]),
  ].toSorted();
const DEFAULT_SPANS = [
  "5 minutes",
  "15 minutes",
  "30 minutes",
  "1 hour",
  "2 hours",
  "4 hours",
  "8 hours",
  "1 day",
  "7 days",
];

/** `values`' entry `name`, only if it has one of its own: never one an object inherits. */
export const entryOf = (
  values: WorkflowSettingsValues,
  name: string,
): WorkflowSettingsEntry | undefined =>
  Object.hasOwn(values.entries, name) ? values.entries[name] : undefined;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One JSON text for equal values whatever their keys' order, so a diff sees only real changes. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b)))
      : inner,
  ) ?? "null";
export const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);

const isModel = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["instanceId"] === "string" &&
  value["instanceId"].trim() !== "" &&
  typeof value["model"] === "string" &&
  value["model"].trim() !== "" &&
  Object.keys(value).every((key) => ["instanceId", "model", "options"].includes(key)) &&
  (value["options"] === undefined ||
    (Array.isArray(value["options"]) &&
      value["options"].every(
        (option: unknown) =>
          isRecord(option) &&
          typeof option["id"] === "string" &&
          (typeof option["value"] === "string" || typeof option["value"] === "boolean"),
      )));

interface ChosenModel {
  readonly instanceId: string;
  readonly model: string;
}
/** What the app calls a model. */
export type ModelName = (chosen: ChosenModel) => string;
const slugOf: ModelName = (chosen) => chosen.model;
interface ModelContext {
  readonly nameOf?: ModelName | undefined;
  /** The field's models as saved now: one that can't run is refused only when it is new there. */
  readonly saved?: ReadonlyArray<string> | undefined;
}
const modelsIn = (field: WorkflowSettingsField, value: unknown): ReadonlyArray<string> => {
  if (field.kind === "model") return isModel(value) ? [(value as ChosenModel).model] : [];
  if (field.kind !== "model-slots" || !Array.isArray(value)) return [];
  return value.flatMap((slot) =>
    isRecord(slot) && isModel(slot["model"]) ? [(slot["model"] as ChosenModel).model] : [],
  );
};

/** The slots are named as in the app, by their number. */
const cantRun = (
  field: WorkflowSettingsField,
  chosen: ReadonlyArray<ChosenModel>,
  { nameOf = slugOf, saved }: ModelContext,
) => {
  const slots = field.kind === "model-slots";
  const wrong = chosen.flatMap((model, at) =>
    isModelAmong(field.models, model.model) || saved?.includes(model.model)
      ? []
      : [
          `${slots ? `Reviewer ${at + 1}` : field.title} is on ${nameOf(model)}, which can't run ${slots ? "as a reviewer" : "in this role"} on this server. Pick another model for it.`,
        ],
  );
  return wrong.length === 0 ? undefined : wrong.join(" ");
};

/** Whether `folder` names one from the repository's root as git does; "." is the root itself. */
const isFolder = (folder: unknown): folder is string =>
  typeof folder === "string" &&
  (folder === "." ||
    (!/[\\\p{Cc}]/u.test(folder) &&
      folder.split("/").every((part) => part.trim() !== "" && part !== "." && part !== "..")));

const foldersProblem = (field: WorkflowSettingsField, value: unknown) => {
  if (
    !Array.isArray(value) ||
    !value.every(
      (each: unknown) =>
        isRecord(each) &&
        Object.keys(each).length === 3 &&
        isFolder(each["folder"]) &&
        [each["id"], each["name"]].every((text) => typeof text === "string" && text.trim() !== ""),
    )
  ) {
    return `${field.title}: pick a folder and its ${field.folders} for each.`;
  }
  const folders = value.map((each: { readonly folder: string }) => each.folder);
  const twice = folders.find((folder, at) => folders.indexOf(folder) !== at);
  return twice === undefined ? undefined : `${field.title} names the folder ${twice} twice.`;
};

/** What is wrong with `value` as `field`'s, in words for the owner; undefined when nothing is. */
const valueProblem = (
  field: WorkflowSettingsField,
  value: unknown,
  models: ModelContext = {},
): string | undefined => {
  if (value === undefined || value === null) {
    return field.optional ? undefined : `${field.title} needs a value.`;
  }
  const listed = field.options?.map((option) => option.value);
  switch (field.kind) {
    case "switch":
      return typeof value === "boolean" ? undefined : `${field.title} is on or off.`;
    case "number": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return `${field.title} is a whole number.`;
      }
      if (field.min !== undefined && value < field.min) {
        return `${field.title} is at least ${field.min}.`;
      }
      if (field.max !== undefined && value > field.max) {
        return `${field.title} is at most ${field.max}.`;
      }
      return undefined;
    }
    case "span": {
      const match = typeof value === "string" ? SPAN.exec(value) : null;
      return match !== null && Number(match[1]) > 0
        ? undefined
        : `${field.title} is a length of time, such as 30 minutes.`;
    }
    case "choice":
      if (typeof value !== "string" || value.trim() === "") return `Pick a ${field.title}.`;
      return listed === undefined || listed.includes(value)
        ? undefined
        : `${field.title} is one of ${listed.join(", ")}.`;
    case "choices": {
      if (field.folders !== undefined) return foldersProblem(field, value);
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === "string" && item.trim() !== "")
      ) {
        return `${field.title} is a list of names.`;
      }
      if (new Set(value).size !== value.length) return `${field.title} names one twice.`;
      if (field.min !== undefined && value.length < field.min) {
        return `${field.title} needs at least ${field.min}.`;
      }
      const unknown = listed === undefined ? [] : value.filter((item) => !listed.includes(item));
      return unknown.length === 0 ? undefined : `${field.title} has no ${unknown.join(", ")}.`;
    }
    case "model":
      return isModel(value)
        ? cantRun(field, [value as ChosenModel], models)
        : `${field.title} is a model and its options.`;
    case "model-slots": {
      if (
        !Array.isArray(value) ||
        !value.every(
          (slot: unknown) =>
            isRecord(slot) &&
            typeof slot["name"] === "string" &&
            slot["name"].trim() !== "" &&
            isModel(slot["model"]),
        )
      ) {
        return `${field.title}: pick a model for each.`;
      }
      const names = value.map((slot: { readonly name: string }) => slot.name);
      if (new Set(names).size !== names.length) return `${field.title} names one twice.`;
      return field.min !== undefined && value.length < field.min
        ? `${field.title} needs at least ${field.min}.`
        : cantRun(
            field,
            value.map((slot: { readonly model: ChosenModel }) => slot.model),
            models,
          );
    }
    case "text":
      if (typeof value !== "string" || (value.trim() === "" && !field.optional)) {
        return `${field.title} needs a value.`;
      }
      return /[\r\n]/.test(value) ? `${field.title} is one line.` : undefined;
    case "long-text":
      return typeof value === "string" ? undefined : `${field.title} is text.`;
  }
};

const fieldOf = (where: string, key: string, input: FieldInput): WorkflowSettingsField => {
  const at = `${where} field "${key}"`;
  if (!KEY.test(key) || Object.hasOwn(Object.prototype, key)) {
    throw new Error(`${at}: name a field with letters, digits and underscores.`);
  }
  if (!isRecord(input)) throw new Error(`${at} is an object, as in { kind: "number", title: … }.`);
  checkOptions(at, input, FIELD_OPTIONS);
  if (!KINDS.includes(input.kind)) {
    throw new Error(`${at}: kind is one of ${KINDS.join(", ")}.`);
  }
  if (typeof input.title !== "string" || input.title.trim() === "") {
    throw new Error(`${at} needs a title, its name in plain words.`);
  }
  const sources = SOURCES[input.kind] ?? [];
  if (input.from !== undefined && !sources.includes(input.from)) {
    throw new Error(
      sources.length === 0
        ? `${at}: a ${input.kind} field takes no \`from\`.`
        : `${at}: a ${input.kind} field's \`from\` is one of ${sources.join(", ")}.`,
    );
  }
  if (input.options !== undefined && sources.length === 0) {
    throw new Error(`${at}: only a choice field takes \`options\`.`);
  }
  if (input.options !== undefined && input.from !== undefined) {
    throw new Error(`${at} lists its options or names where they come \`from\`, not both.`);
  }
  if (input.spans !== undefined && input.kind !== "span") {
    throw new Error(`${at}: only a span field takes \`spans\`.`);
  }
  if (input.models !== undefined) {
    if (input.kind !== "model" && input.kind !== "model-slots") {
      throw new Error(`${at}: only a model field takes \`models\`.`);
    }
    if (
      !Array.isArray(input.models) ||
      input.models.length === 0 ||
      !input.models.every((name) => typeof name === "string" && name.trim() !== "")
    ) {
      throw new Error(`${at}'s models are a list of names, as in ["claude-*"].`);
    }
  }
  if (input.folders !== undefined) {
    if (input.kind !== "choices" || input.options !== undefined || input.from !== undefined) {
      throw new Error(`${at}: only a choices field takes \`folders\`, in place of a list.`);
    }
    if (typeof input.folders !== "string" || input.folders.trim() === "") {
      throw new Error(`${at}'s folders names what is picked for one, as in "Aristotle project".`);
    }
  }
  if (input.foldersBy !== undefined && !Array.isArray(input.foldersBy)) {
    throw new Error(`${at}'s foldersBy is a list of fields.`);
  }
  if (
    sources.length > 0 &&
    input.options === undefined &&
    input.from === undefined &&
    input.folders === undefined
  ) {
    throw new Error(`${at} lists its \`options\` or names where they come \`from\`.`);
  }
  for (const text of [
    "help",
    "pickHelp",
    "group",
    "project",
    "empty",
    "zone",
    "pattern",
    "takes",
  ] as const) {
    if (input[text] !== undefined && typeof input[text] !== "string") {
      throw new Error(`${at}'s ${text} is text.`);
    }
  }
  if (
    input.when !== undefined &&
    (!Array.isArray(input.when) ||
      input.when.length === 0 ||
      !input.when.every((switched) => typeof switched === "string"))
  ) {
    throw new Error(`${at}'s \`when\` is a list of switches beside it, as in ["digest"].`);
  }
  for (const bound of ["min", "max"] as const) {
    if (input[bound] !== undefined && !Number.isFinite(input[bound])) {
      throw new Error(`${at}'s ${bound} is a number.`);
    }
  }
  // A protected field must not turn writable through a typo such as confirm: "true".
  for (const flag of ["optional", "confirm", "more", "found"] as const) {
    if (input[flag] !== undefined && typeof input[flag] !== "boolean") {
      throw new Error(`${at}'s ${flag} is true or false.`);
    }
  }
  if (input.found === true && input.kind !== "text") {
    throw new Error(`${at}: only a text field takes \`found\`.`);
  }
  if (input.pick !== undefined) {
    if (input.kind !== "text" || input.found === true) {
      throw new Error(`${at}: only a text field that isn't \`found\` takes \`pick\`.`);
    }
    if (!PICKS.includes(input.pick)) {
      throw new Error(`${at}: pick is one of ${PICKS.join(", ")}.`);
    }
    // Their pickers have no way back to nothing.
    if (input.optional === true && (input.pick === "zone" || input.pick === "time")) {
      throw new Error(`${at}: a picked \`zone\` or \`time\` is never optional.`);
    }
  }
  if (input.pattern !== undefined) {
    if (input.pick !== "sites") throw new Error(`${at}: only \`sites\` take a \`pattern\`.`);
    try {
      RegExp(input.pattern);
    } catch {
      throw new Error(`${at}'s pattern is a regular expression, as text.`);
    }
  }
  if (input.kind !== "number" && (input.picks !== undefined || input.takes !== undefined)) {
    throw new Error(`${at}: only a number field takes \`picks\` and \`takes\`.`);
  }
  if (input.picks !== undefined) {
    // An optional field's value may be missing, but none of its picks may, nor be a hole in the list.
    if (!Array.isArray(input.picks) || ![...input.picks].every(Number.isInteger)) {
      throw new Error(`${at}'s picks are a list of whole numbers.`);
    }
    // The app says both beside "Custom", and takes no number outside them.
    if (input.min === undefined || input.max === undefined) {
      throw new Error(`${at}: a field with \`picks\` has a \`min\` and a \`max\`.`);
    }
  }
  if (input.takes !== undefined && input.picks === undefined) {
    throw new Error(`${at}: only a field with \`picks\` takes \`takes\`.`);
  }
  if (input.pickHelp !== undefined && input.pick === undefined && input.picks === undefined) {
    throw new Error(`${at}: only a field with \`pick\` or \`picks\` takes \`pickHelp\`.`);
  }
  if (input.empty !== undefined && input.optional !== true) {
    throw new Error(`${at}: only an optional field says what empty means.`);
  }
  if (input.options !== undefined && !Array.isArray(input.options)) {
    throw new Error(`${at}'s options are a list.`);
  }
  if (input.spans !== undefined && !Array.isArray(input.spans)) {
    throw new Error(`${at}'s spans are a list, as in ["5 minutes", "1 hour"].`);
  }
  if (input.blanks !== undefined && input.kind !== "long-text") {
    throw new Error(`${at}: only a long-text field takes \`blanks\`.`);
  }
  if (input.blanks !== undefined && !Array.isArray(input.blanks)) {
    throw new Error(`${at}'s blanks are a list of { name, becomes }.`);
  }
  const blanks = input.blanks?.map((blank) => {
    if (
      !isRecord(blank) ||
      typeof blank.name !== "string" ||
      !BLANK.test(blank.name) ||
      typeof blank.becomes !== "string"
    ) {
      throw new Error(`${at}'s blanks are each { name, becomes }, as in { name: "ticket.title" }.`);
    }
    return { name: blank.name, becomes: blank.becomes };
  });
  const options = input.options?.map((option) => {
    const made = typeof option === "string" ? { value: option, label: option } : option;
    if (!isRecord(made) || typeof made.value !== "string" || typeof made.label !== "string") {
      throw new Error(`${at}'s options are names, or { value, label } with both as text.`);
    }
    return { value: made.value, label: made.label };
  });
  const field: WorkflowSettingsField = {
    key,
    kind: input.kind,
    title: input.title.trim(),
    ...(input.help === undefined ? {} : { help: input.help }),
    ...(input.group === undefined ? {} : { group: input.group }),
    ...(input.more === true ? { more: true } : {}),
    ...(input.when === undefined ? {} : { when: [...input.when] }),
    ...(input.some === true ? { some: true } : {}),
    ...(input.zone === undefined ? {} : { zone: input.zone }),
    ...(input.found === true ? { found: true } : {}),
    ...(input.pick === undefined ? {} : { pick: input.pick }),
    ...(input.pick === "zone" ? { zones: zoneNames(), zonesBefore: RENAMED_ZONES } : {}),
    ...(input.pickHelp === undefined ? {} : { pickHelp: input.pickHelp }),
    ...(input.pattern === undefined ? {} : { pattern: input.pattern }),
    ...(input.picks === undefined ? {} : { picks: [...input.picks] }),
    ...(input.takes === undefined ? {} : { takes: input.takes }),
    ...(input.folders === undefined ? {} : { folders: input.folders.trim() }),
    ...(input.foldersBy === undefined ? {} : { foldersBy: [...input.foldersBy] }),
    optional: input.optional === true,
    ...(input.empty === undefined ? {} : { empty: input.empty }),
    confirm: input.confirm === true,
    ...(input.min === undefined ? {} : { min: input.min }),
    ...(input.max === undefined ? {} : { max: input.max }),
    ...(options === undefined ? {} : { options }),
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.models === undefined ? {} : { models: [...input.models] }),
    ...(input.kind === "span" ? { spans: input.spans ?? DEFAULT_SPANS } : {}),
    ...(blanks === undefined ? {} : { blanks }),
  };
  for (const span of field.spans ?? []) {
    const bad = valueProblem(field, span);
    if (bad !== undefined) throw new Error(`${at}'s spans: ${bad}`);
  }
  for (const each of field.picks ?? []) {
    const bad = valueProblem(field, each);
    if (bad !== undefined) throw new Error(`${at}'s picks: ${bad}`);
  }
  if (input.default !== undefined) {
    const wrong = valueProblem(field, input.default);
    if (wrong !== undefined) throw new Error(`${at}'s default: ${wrong}`);
    return {
      ...field,
      ...(field.spans !== undefined && typeof input.default === "string"
        ? { spans: withDefaultSpan(field.spans, input.default) }
        : {}),
      default: input.default as Schema.Json,
    };
  }
  return field;
};

const fieldsOf = (where: string, fields: SettingsInput["fields"]) => {
  if (fields === undefined) return [];
  if (!isRecord(fields)) throw new Error(`${where} is each field by its name.`);
  const made = Object.entries(fields).map(([key, input]) => fieldOf(where, key, input));
  for (const [at, field] of made.entries()) {
    // Only ones above it, so no two fields can hide each other.
    const switches = made
      .slice(0, at)
      .filter(
        (other) =>
          other.kind === "switch" ||
          (other.kind === "choice" && other.options?.some(({ value }) => value === "off")),
      );
    if (field.when?.some((key) => !switches.some((other) => other.key === key)) === true) {
      throw new Error(
        `${where} field "${field.key}": \`when\` names switches, or choices with an "off", declared above it.`,
      );
    }
    if (
      field.zone !== undefined &&
      made.find((other) => other.key === field.zone)?.kind !== "text"
    ) {
      throw new Error(
        `${where} field "${field.key}": \`zone\` names a text field beside it that holds a time zone.`,
      );
    }
    if (
      field.takes !== undefined &&
      made.find((other) => other.key === field.takes)?.kind !== "span"
    ) {
      throw new Error(`${where} field "${field.key}": \`takes\` names a span field beside it.`);
    }
    if (field.from === undefined || field.from === "projects") continue;
    const project = made.find((other) => other.key === field.project);
    if (project === undefined || project.from !== "projects") {
      throw new Error(
        `${where} field "${field.key}" takes ${field.from} of a project: name a field beside it that picks from projects as its \`project\`.`,
      );
    }
  }
  return made;
};

/** Each field's default, for the fields that have one. */
const defaultsOf = (fields: ReadonlyArray<WorkflowSettingsField>) =>
  Object.fromEntries(
    fields.flatMap((field) => (field.default === undefined ? [] : [[field.key, field.default]])),
  );

/** The values with what each field leaves out given its default, and what no field names dropped. */
export const filled = (
  declaration: WorkflowSettingsDeclaration,
  values: WorkflowSettingsValues,
): WorkflowSettingsValues => {
  const fill = (fields: ReadonlyArray<WorkflowSettingsField>, given: Record<string, Schema.Json>) =>
    Object.fromEntries(
      fields.flatMap((field) => {
        const value = given[field.key] ?? field.default;
        return value === undefined || value === null ? [] : [[field.key, value]];
      }),
    );
  return {
    shared: fill(declaration.shared, values.shared),
    entries:
      declaration.entryNoun === undefined
        ? {}
        : Object.fromEntries(
            Object.entries(values.entries).map(([name, entry]) => [
              name,
              { on: entry.on, values: fill(declaration.fields, entry.values) },
            ]),
          ),
  };
};

const problemOf = (input: ProblemInput): WorkflowSettingsProblem =>
  typeof input === "string"
    ? { entry: null, field: null, message: input }
    : { entry: input.entry ?? null, field: input.field ?? null, message: input.message };

/** Everything wrong with `values`: each field's own check, then the declaration's `check`. */
export const problems = (
  declared: Pick<Declared, "declaration" | "check">,
  values: WorkflowSettingsValues,
  /** Entries the files don't list yet, whose `confirm` fields the files give once they do. */
  waiting: ReadonlySet<string> = new Set(),
  /** For a save: what the app calls models, and the values it changes. */
  save: { readonly nameOf?: ModelName | undefined; readonly from?: WorkflowSettingsValues } = {},
): ReadonlyArray<WorkflowSettingsProblem> => {
  const { declaration } = declared;
  const own = [
    ...declaration.shared.flatMap((field) => {
      const wrong = valueProblem(field, values.shared[field.key], {
        nameOf: save.nameOf,
        saved: modelsIn(field, save.from?.shared[field.key]),
      });
      return wrong === undefined ? [] : [{ entry: null, field: field.key, message: wrong }];
    }),
    ...Object.entries(values.entries).flatMap(([name, entry]) => [
      ...(NAME.test(name) && !Object.hasOwn(Object.prototype, name)
        ? []
        : [{ entry: name, field: null, message: `${name} is not a name an entry can have.` }]),
      ...declaration.fields.flatMap((field) => {
        if (field.confirm && waiting.has(name)) return [];
        const value = entry.values[field.key];
        // One that is off may be saved before its slots are filled in; turning it on needs them.
        if (field.kind === "model-slots" && !entry.on && value === undefined) return [];
        const wrong = valueProblem(field, value, {
          nameOf: save.nameOf,
          saved: modelsIn(field, save.from && entryOf(save.from, name)?.values[field.key]),
        });
        return wrong === undefined ? [] : [{ entry: name, field: field.key, message: wrong }];
      }),
    ]),
  ];
  // The workflow's own rules read whole values, so they wait until each field is right.
  if (own.length > 0 || declared.check === undefined) return own;
  try {
    return declared.check(values, save.nameOf ?? slugOf).map(problemOf);
  } catch (error) {
    return [
      {
        entry: null,
        field: null,
        message: `The workflow's check failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
};

const fieldChange = (
  field: WorkflowSettingsField,
  entry: string | null,
  before: Schema.Json | undefined,
  after: Schema.Json | undefined,
): ReadonlyArray<WorkflowSettingsChange> =>
  same(before ?? null, after ?? null)
    ? []
    : [
        field.kind === "long-text"
          ? { entry, field: field.key }
          : {
              entry,
              field: field.key,
              ...(before === undefined ? {} : { before }),
              ...(after === undefined ? {} : { after }),
            },
      ];

/** What changed from `before` to `after`, field by field, as the history shows it. */
export const changes = (
  declaration: WorkflowSettingsDeclaration,
  before: WorkflowSettingsValues,
  after: WorkflowSettingsValues,
): ReadonlyArray<WorkflowSettingsChange> => [
  ...declaration.shared.flatMap((field) =>
    fieldChange(field, null, before.shared[field.key], after.shared[field.key]),
  ),
  ...[...new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])]
    .toSorted()
    .flatMap((name) => {
      const was = entryOf(before, name);
      const now = entryOf(after, name);
      return [
        ...(was?.on === now?.on
          ? []
          : [
              {
                entry: name,
                field: null,
                ...(was === undefined ? {} : { before: was.on }),
                ...(now === undefined ? {} : { after: now.on }),
              },
            ]),
        ...declaration.fields.flatMap((field) =>
          fieldChange(field, name, was?.values[field.key], now?.values[field.key]),
        ),
      ];
    }),
];

/**
 * Model slots go back one by one, by name: what the change from `was` to `made` added goes, what it
 * removed returns to its place, and what it changed or moved is set back. The rest of `now` stays,
 * what later versions did to the other slots too. A slot that a version in `later` took out or put
 * back since is that version's to undo.
 */
const slotsBack = (
  was: ReadonlyArray<Schema.Json>,
  made: ReadonlyArray<Schema.Json>,
  now: ReadonlyArray<Schema.Json>,
  later: ReadonlyArray<ReadonlyArray<Schema.Json>>,
): ReadonlyArray<Schema.Json> => {
  const named = (slots: ReadonlyArray<Schema.Json>, name: unknown) =>
    slots.find((slot) => isRecord(slot) && slot["name"] === name) as
      | Record<string, Schema.Json>
      | undefined;
  const stayed = (name: unknown) => later.every((slots) => named(slots, name) !== undefined);
  const stayedOut = (name: unknown) => later.every((slots) => named(slots, name) === undefined);
  const slots = now.flatMap((slot): ReadonlyArray<Schema.Json> => {
    if (!isRecord(slot) || !stayed(slot["name"])) return [slot];
    const [from, to] = [named(was, slot["name"]), named(made, slot["name"])];
    if (from === undefined) return to === undefined ? [slot] : [];
    if (to === undefined) return [slot];
    const next = { ...(slot as Record<string, Schema.Json>) };
    for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
      if (same(from[key], to[key])) continue;
      const value = from[key];
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    return [next];
  });
  const nameOf = (slot: Schema.Json) => (isRecord(slot) ? slot["name"] : undefined);
  const place = (list: ReadonlyArray<Schema.Json>, name: unknown) =>
    list.findIndex((slot) => nameOf(slot) === name);
  const both = was
    .map(nameOf)
    .filter(
      (name) =>
        name !== undefined && stayed(name) && place(made, name) !== -1 && place(slots, name) !== -1,
    );
  const moved = both.filter((name, at) =>
    both.some((other, before) => before < at !== place(made, other) < place(made, name)),
  );
  // In the places they hold now, so a slot the change didn't move stays where it is.
  const places = moved.map((name) => place(slots, name));
  const ordered = places.map((at) => slots[at]!);
  for (const [index, at] of places.toSorted((a, b) => a - b).entries()) slots[at] = ordered[index]!;
  // Right after the nearest one that came before it and is there; first when none is.
  let next = 0;
  for (const slot of was) {
    const name = nameOf(slot);
    const at = slots.findIndex((other) => nameOf(other) === name);
    if (at !== -1) next = at + 1;
    else if (named(made, name) === undefined && stayedOut(name)) slots.splice(next++, 0, slot);
  }
  return slots;
};

/**
 * `current` with each field the change from `before` to `after` made set back to how it was
 * before, an entry it added taken out and one it removed put back, or the entries it changed
 * that are no longer there. `later` are the versions saved after `after`, oldest first.
 */
export const undone = (
  declaration: WorkflowSettingsDeclaration,
  before: WorkflowSettingsValues,
  after: WorkflowSettingsValues,
  current: WorkflowSettingsValues,
  later: ReadonlyArray<WorkflowSettingsValues> = [],
): { readonly values: WorkflowSettingsValues; readonly missing: ReadonlyArray<string> } => {
  const shared: Record<string, Schema.Json> = { ...current.shared };
  const entries: Record<string, WorkflowSettingsEntry> = { ...current.entries };
  const missing = new Set<string>();
  const setBack = (
    target: Record<string, Schema.Json>,
    key: string,
    value: Schema.Json | undefined,
  ) => {
    if (value === undefined) delete target[key];
    else target[key] = value;
  };
  const slotted = new Set(
    [...declaration.shared, ...declaration.fields]
      .filter((field) => field.kind === "model-slots")
      .map((field) => field.key),
  );
  const back = (
    key: string,
    was: Schema.Json | undefined,
    made: Schema.Json | undefined,
    now: Schema.Json | undefined,
    since: ReadonlyArray<Schema.Json | undefined>,
  ) => {
    if (!slotted.has(key)) return was;
    // No list counts as one with no slots.
    const list = (value: Schema.Json | undefined) => (Array.isArray(value) ? value : []);
    const slots = slotsBack(list(was), list(made), list(now), since.map(list));
    return slots.length === 0 && !Array.isArray(was) ? was : slots;
  };
  for (const change of changes(declaration, before, after)) {
    if (change.entry === null) {
      const key = change.field;
      if (key !== null) {
        const since = later.map((version) => version.shared[key]);
        setBack(shared, key, back(key, before.shared[key], after.shared[key], shared[key], since));
      }
      continue;
    }
    const was = entryOf(before, change.entry);
    const made = entryOf(after, change.entry);
    const now = entryOf({ shared, entries }, change.entry);
    // The version added the entry: undone, it goes, unless a later version took it out and the
    // one there now was added again since, which is that version's to undo.
    if (was === undefined) {
      const name = change.entry;
      if (later.every((version) => entryOf(version, name) !== undefined)) delete entries[name];
      continue;
    }
    // The version removed it: undone, it comes back as it was, unless a later version added it
    // again (and maybe took that one out), which is that version's to undo.
    if (made === undefined) {
      const name = change.entry;
      if (later.every((version) => entryOf(version, name) === undefined)) entries[name] = was;
      continue;
    }
    // One a later version took out is gone, though one added again since has its name.
    const name = change.entry;
    if (now === undefined || later.some((version) => entryOf(version, name) === undefined)) {
      missing.add(change.entry);
      continue;
    }
    const values = { ...now.values };
    const key = change.field;
    if (key !== null) {
      const since = later.map((version) => entryOf(version, name)?.values[key]);
      setBack(values, key, back(key, was.values[key], made.values[key], values[key], since));
    }
    entries[change.entry] = { on: change.field === null ? was.on : now.on, values };
  }
  return { values: { shared, entries }, missing: [...missing] };
};

/**
 * `values` with each `confirm` field as `from` has it, for the entries both have. Where each
 * entry has confirm fields, the app can neither add nor remove one, so `from` (the files) says
 * which entries there are: one only the files have comes in as they hold it, and one they no
 * longer have goes, its saved values kept in the history should it come back.
 */
const withConfirmed = (
  declaration: WorkflowSettingsDeclaration,
  values: WorkflowSettingsValues,
  from: WorkflowSettingsValues,
): WorkflowSettingsValues => {
  const take = (
    fields: ReadonlyArray<WorkflowSettingsField>,
    into: Record<string, Schema.Json>,
    source: Record<string, Schema.Json>,
  ) => {
    const next = { ...into };
    for (const field of fields) {
      if (!field.confirm) continue;
      const value = source[field.key];
      if (value === undefined) delete next[field.key];
      else next[field.key] = value;
    }
    return next;
  };
  const filesDecide = declaration.fields.some((field) => field.confirm);
  // Where the files give each entry's confirm fields, they list the entries, beside those the app
  // added that they don't list yet: those stay off, and their confirm fields wait for the files.
  // One the files took out while it was on is hidden, as a save keeps it (see `keep`).
  const names = filesDecide
    ? [
        ...Object.keys(from.entries),
        ...Object.entries(values.entries).flatMap(([name, entry]) =>
          entryOf(from, name) === undefined && !entry.on ? [name] : [],
        ),
      ]
    : Object.keys(values.entries);
  return {
    shared: take(declaration.shared, values.shared, from.shared),
    entries: Object.fromEntries(
      names.flatMap((name) => {
        const entry = entryOf(values, name);
        const source = entryOf(from, name);
        if (entry === undefined) return source === undefined ? [] : [[name, source]];
        return [
          [
            name,
            {
              on: entry.on,
              values: take(declaration.fields, entry.values, source?.values ?? {}),
            },
          ],
        ];
      }),
    ),
  };
};

/**
 * Saved values as they count now, once adopted: the declaration's defaults where a field (one
 * added since, say) has no value, fields it no longer declares left out, and the files' confirm
 * fields and, where the files decide them, entries over them.
 */
const asNow = (
  declared: Pick<Declared, "declaration" | "seed" | "adopted">,
  values: WorkflowSettingsValues,
): WorkflowSettingsValues => {
  const adopted = declared.adopted(values);
  return filled(
    declared.declaration,
    declared.seed === undefined
      ? adopted
      : withConfirmed(declared.declaration, adopted, declared.seed.values),
  );
};

/** The entries the files list, where they say which entries there are; else undefined. */
export const entriesFromFiles = (declared: Pick<Declared, "declaration" | "seed">) =>
  declared.seed !== undefined && declared.declaration.fields.some((field) => field.confirm)
    ? declared.seed.values.entries
    : undefined;

/** The entries of `values` the files don't list yet, where they say which entries there are. */
export const waitingIn = (
  declared: Pick<Declared, "declaration" | "seed">,
  values: WorkflowSettingsValues,
): ReadonlySet<string> => {
  const listed = entriesFromFiles(declared);
  return new Set(
    listed === undefined
      ? []
      : Object.keys(values.entries).filter(
          (name) => entryOf({ shared: {}, entries: listed }, name) === undefined,
        ),
  );
};

/**
 * Two versions read for what the later one changed, leaving out what the files did: no confirm
 * fields, only the entries both have where the files say which there are, and both adopted without
 * today's files, the later over the earlier.
 */
export const compared = (
  declared: Pick<Declared, "declaration" | "seed" | "adopted">,
  before: WorkflowSettingsValues,
  after: WorkflowSettingsValues,
  later: ReadonlyArray<WorkflowSettingsValues>,
) => {
  const { declaration } = declared;
  const unconfirmed = (
    fields: ReadonlyArray<WorkflowSettingsField>,
    given: Record<string, Schema.Json>,
  ) =>
    Object.fromEntries(
      Object.entries(given).filter(
        ([key]) => !fields.some((field) => field.key === key && field.confirm),
      ),
    );
  const read = (saved: WorkflowSettingsValues, files: Seed["values"] = {}) => {
    const values = filled(declaration, declared.adopted(saved, files));
    return {
      shared: unconfirmed(declaration.shared, values.shared),
      entries: Object.fromEntries(
        Object.entries(values.entries).map(([name, entry]) => [
          name,
          { on: entry.on, values: unconfirmed(declaration.fields, entry.values) },
        ]),
      ),
    };
  };
  // An entry the files list came and goes with them; one they don't is the app's to add.
  const listed = entriesFromFiles(declared);
  const both = (one: WorkflowSettingsValues, other: WorkflowSettingsValues) =>
    listed === undefined
      ? one
      : {
          ...one,
          entries: Object.fromEntries(
            Object.entries(one.entries).filter(
              ([name]) =>
                entryOf(other, name) !== undefined ||
                entryOf({ shared: {}, entries: listed }, name) === undefined,
            ),
          ),
        };
  const [was, made] = [read(before), read(after, before)];
  return {
    before: both(was, made),
    after: both(made, was),
    later: later.map((version) => read(version)),
  };
};

/** The declaration with only the fields the files give. */
const confirmOnly = (declaration: WorkflowSettingsDeclaration): WorkflowSettingsDeclaration => ({
  ...declaration,
  shared: declaration.shared.filter((field) => field.confirm),
  fields: declaration.fields.filter((field) => field.confirm),
});

/** A problem as one line: where, then what. */
export const problemText = (problem: WorkflowSettingsProblem) =>
  [problem.entry, problem.message].filter((part) => part !== null).join(": ");

const seedValues = (values: Seed["values"]): WorkflowSettingsValues => ({
  shared: { ...(values.shared as Record<string, Schema.Json> | undefined) },
  entries: Object.fromEntries(
    Object.entries(values.entries ?? {}).map(([name, entry]) => [
      name,
      { on: entry.on ?? true, values: { ...(entry.values as Record<string, Schema.Json>) } },
    ]),
  ),
});

/**
 * Declare a workflow file's settings. V3 Studio draws the form from what each field declares and
 * checks a value against it before saving; the file's code reads them through what this returns.
 */
export const declare = (
  name: string,
  input: SettingsInput,
  source: SettingsSource = noSettings,
): Declared => {
  const where = `settings("${name}")`;
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new Error(
      `Name settings with letters, digits, dashes and underscores, as in settings("loop", …).`,
    );
  }
  if (!isRecord(input)) throw new Error(`${where} takes its title and fields.`);
  checkOptions(where, input, [
    "title",
    "description",
    "entries",
    "shared",
    "fields",
    "check",
    "seed",
    "adopt",
    "outside",
    "choices",
  ]);
  if (typeof input.title !== "string" || input.title.trim() === "") {
    throw new Error(`${where} needs a title, its name in plain words.`);
  }
  if (
    input.entries !== undefined &&
    (typeof input.entries !== "string" || input.entries.trim() === "")
  ) {
    throw new Error(`${where}'s entries is what one entry is, as in entries: "project".`);
  }
  if (input.fields !== undefined && input.entries === undefined) {
    throw new Error(
      `${where} has fields for each entry but no entries: name what one is, as in entries: "project".`,
    );
  }
  if (input.description !== undefined && typeof input.description !== "string") {
    throw new Error(`${where}'s description is text.`);
  }
  if (input.check !== undefined && typeof input.check !== "function") {
    throw new Error(`${where}'s check is a function of the values that returns their problems.`);
  }
  if (input.outside !== undefined && typeof input.outside !== "function") {
    throw new Error(
      `${where}'s outside is a function of the values that returns what is set outside the app.`,
    );
  }
  if (input.choices !== undefined && typeof input.choices !== "function") {
    throw new Error(`${where}'s choices is a function that lists what a folder's picker offers.`);
  }
  if (input.adopt !== undefined && typeof input.adopt !== "function") {
    throw new Error(`${where}'s adopt is a function of the saved values that returns them as now.`);
  }
  if (input.seed !== undefined && typeof input.seed !== "function") {
    throw new Error(`${where}'s seed is a function that returns what the workflow's files hold.`);
  }
  const declaration: WorkflowSettingsDeclaration = {
    name,
    title: input.title.trim(),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.entries === undefined ? {} : { entryNoun: input.entries.trim() }),
    shared: fieldsOf(`${where}'s shared`, input.shared),
    fields: fieldsOf(where, input.fields),
  };
  const keys = [...declaration.shared, ...declaration.fields].map((field) => field.key);
  const twice = keys.find((key, at) => keys.indexOf(key) !== at);
  if (twice !== undefined) throw new Error(`${where} names the field "${twice}" twice.`);
  if (declaration.shared.some((field) => field.folders !== undefined)) {
    throw new Error(`${where}'s shared fields have no repository to pick \`folders\` of.`);
  }
  for (const { key, folders, foldersBy } of declaration.fields) {
    if (foldersBy === undefined) continue;
    const named = (by: string) => declaration.fields.some((field) => field.key === by);
    if (folders === undefined || !foldersBy.every(named)) {
      throw new Error(
        `${where}'s "${key}": only \`folders\` take \`foldersBy\`, a list of its fields.`,
      );
    }
  }
  if (
    input.choices === undefined &&
    declaration.fields.some((field) => field.folders !== undefined)
  ) {
    throw new Error(`${where} has a field with \`folders\`, so it needs \`choices\` to list them.`);
  }

  const given = input.seed?.();
  const seed =
    given?.values === undefined
      ? undefined
      : { from: String(given.from), values: filled(declaration, seedValues(given.values)) };
  const adopted: Declared["adopted"] = (values, files = seed?.values ?? {}) =>
    input.adopt?.(values, files) ?? values;
  if (seed !== undefined) {
    // Once values are saved, the seed gives only the confirm fields, so only they must be right:
    // each on its own, and under the workflow's rules beside the saved values they join.
    const stored = source.get(name);
    const confirmKeys = new Set(
      [...declaration.shared, ...declaration.fields]
        .filter((field) => field.confirm)
        .map((field) => field.key),
    );
    // An entry the files bring in is checked whole, as a first import is. A rule's problem that
    // names no field may come from the files (the reviewers as a whole, say), so it counts too,
    // unless the values as saved have it without them: the app fixes that once the file loads.
    const merged =
      stored === undefined ? seed.values : asNow({ declaration, seed, adopted }, stored.values);
    const brought =
      stored === undefined
        ? []
        : Object.keys(merged.entries).filter(
            (entry) => entryOf(stored.values, entry) === undefined,
          );
    const rulesOnly = { ...declaration, shared: [], fields: [] };
    const already = new Set(
      stored === undefined
        ? []
        : problems(
            { declaration: rulesOnly, check: input.check },
            filled(declaration, {
              shared: stored.values.shared,
              entries: Object.fromEntries(
                Object.entries(adopted(stored.values).entries).filter(
                  ([entry]) => entryOf(merged, entry) !== undefined,
                ),
              ),
            }),
          ).map(problemText),
    );
    const wrong =
      stored === undefined
        ? problems({ declaration, check: input.check }, seed.values)
        : [
            ...problems({ declaration: confirmOnly(declaration), check: undefined }, seed.values),
            // Each field of an entry the files brought in.
            ...problems({ declaration, check: undefined }, merged).filter(
              (problem) => problem.entry !== null && brought.includes(problem.entry),
            ),
            // The workflow's rules, run whatever an older saved value's own field says, so one
            // out of date there can't let a new entry or a file's confirm value past them.
            ...problems({ declaration: rulesOnly, check: input.check }, merged).filter(
              (problem) =>
                (problem.field !== null && confirmKeys.has(problem.field)) ||
                (problem.entry !== null && brought.includes(problem.entry)) ||
                (problem.field === null && !already.has(problemText(problem))),
            ),
          ];
    const seen = new Set<string>();
    const distinct = wrong.filter((problem) => {
      const key = problemText(problem);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (distinct.length > 0) {
      throw new Error(
        `${where}: what ${seed.from} holds is not right: ${distinct.map(problemText).join("; ")}`,
      );
    }
  }
  const empty: WorkflowSettingsValues = { shared: defaultsOf(declaration.shared), entries: {} };
  const now = (): SettingsNow => {
    const stored = source.get(name);
    if (stored === undefined) return { version: 0, ...(seed?.values ?? empty) };
    return { version: stored.version, ...asNow({ declaration, seed, adopted }, stored.values) };
  };
  const handle: SettingsHandle = {
    name,
    now,
    entry: (entry) => {
      const found = entryOf(now(), entry);
      return found === undefined || !found.on ? undefined : found.values;
    },
    save: (change, by, note) =>
      source.save?.(name, change, by, note) ??
      Effect.fail(
        new WorkflowSettingsError({ message: `${where} can't be saved here.`, problems: [] }),
      ),
  };
  return {
    declaration,
    check: input.check,
    outside: input.outside,
    choices: input.choices,
    filesName: given?.from,
    seed,
    adopted,
    handle,
  };
};

/**
 * Declare settings once at the top of a workflow file, as in settings("loop", { title, fields }).
 * The server keeps their values, and a client draws the form from what each field declares.
 */
export const settings = (name: string, input: SettingsInput): SettingsHandle =>
  declare(name, input).handle;
