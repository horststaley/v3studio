// A workflow file's settings: what it declares (each field's kind, default and help, so a client
// draws the form), the checks a value passes before it is saved, and the handle its code reads
// them through. The values live in the server's own table (`WorkflowSettings.ts`), never in the
// store, which agents can write.
import {
  type WorkflowSettingsBlank,
  type WorkflowSettingsChange,
  type WorkflowSettingsDeclaration,
  type WorkflowSettingsEntry,
  WorkflowSettingsError,
  type WorkflowSettingsField,
  type WorkflowSettingsFieldKind,
  type WorkflowSettingsOutside,
  type WorkflowSettingsProblem,
  type WorkflowSettingsSource,
  type WorkflowSettingsValues,
} from "@t3tools/contracts";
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
  readonly default?: unknown;
  readonly optional?: boolean;
  /** What leaving an optional field empty means, which the app says for its empty choice. */
  readonly empty?: string;
  readonly confirm?: boolean;
  /**
   * For model slots: their names, and so how many there are, come from the files (`seed`) as a
   * `confirm` field's value does, while each slot's model is changed in the app.
   */
  readonly fixedNames?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly options?: ReadonlyArray<string | { readonly value: string; readonly label: string }>;
  readonly from?: WorkflowSettingsSource;
  readonly project?: string;
  readonly spans?: ReadonlyArray<string>;
  /** For long text: the blanks the workflow fills in, `{{name}}` in the text, and what each becomes. */
  readonly blanks?: ReadonlyArray<WorkflowSettingsBlank>;
}

export type ProblemInput =
  | string
  | { readonly entry?: string; readonly field?: string; readonly message: string };

/** What the workflow's own files hold, for an import when nothing was saved yet. */
export interface Seed {
  /** Where the values came from, as the history names it: "projects.json". */
  readonly from: string;
  readonly values: {
    readonly shared?: Readonly<Record<string, unknown>>;
    readonly entries?: Readonly<
      Record<string, { readonly on?: boolean; readonly values: Readonly<Record<string, unknown>> }>
    >;
  };
}

export interface SettingsInput {
  readonly title: string;
  readonly description?: string;
  /** What one entry is, as in "project": the settings then hold one set of `fields` per entry. */
  readonly entries?: string;
  readonly shared?: Readonly<Record<string, FieldInput>>;
  readonly fields?: Readonly<Record<string, FieldInput>>;
  /** Rules across fields and entries, as problems; nothing is saved while one is found. */
  readonly check?: (values: WorkflowSettingsValues) => ReadonlyArray<ProblemInput>;
  /**
   * What the workflow's own files say. Imported once while nothing is saved, and the source of
   * every `confirm` field each time the file loads, until the app can confirm such a change.
   */
  readonly seed?: () => Seed | undefined;
  /**
   * What is set outside the app, shown read-only beside the form (the warden's config, say), and
   * for each entry what still needs a hand on the server. Read for the values saved now.
   */
  readonly outside?: (
    values: WorkflowSettingsValues,
  ) => WorkflowSettingsOutside | Promise<WorkflowSettingsOutside>;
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
  /** What `seed` gave as the file loaded, checked; undefined when it gave nothing. */
  readonly seed: { readonly from: string; readonly values: WorkflowSettingsValues } | undefined;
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
  "default",
  "optional",
  "empty",
  "confirm",
  "fixedNames",
  "min",
  "max",
  "options",
  "from",
  "project",
  "spans",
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

/** Whether the files give some of a field's value: all of it (`confirm`), or its slots' names. */
const fromTheFiles = (field: WorkflowSettingsField) => field.confirm || field.fixedNames === true;

/** Model slots' names in order, or undefined for a value that is no list. */
export const slotNames = (value: unknown): ReadonlyArray<unknown> | undefined =>
  Array.isArray(value) ? value.map((slot) => (isRecord(slot) ? slot["name"] : slot)) : undefined;

/** The model `slots` gives the slot named `name`, if it has one. */
const slotModel = (slots: unknown, name: unknown): Schema.Json | undefined => {
  if (!Array.isArray(slots)) return undefined;
  const found: unknown = slots.find((slot) => isRecord(slot) && slot["name"] === name);
  return isRecord(found) ? (found["model"] as Schema.Json) : undefined;
};

/** The files' slots, each on the model `own` gives the slot of its name, where it has one. */
const slotsOver = (files: Schema.Json, own: Schema.Json | undefined): Schema.Json =>
  Array.isArray(files)
    ? files.map((slot) => {
        if (!isRecord(slot)) return slot;
        const model = slotModel(own, slot["name"]);
        return model === undefined ? slot : { ...slot, model };
      })
    : files;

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

/** What is wrong with `value` as `field`'s, in words for the owner; undefined when nothing is. */
const valueProblem = (field: WorkflowSettingsField, value: unknown): string | undefined => {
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
      return isModel(value) ? undefined : `${field.title} is a model and its options.`;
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
        return `${field.title} is a list of names, each with a model.`;
      }
      const names = value.map((slot: { readonly name: string }) => slot.name);
      if (new Set(names).size !== names.length) return `${field.title} names one twice.`;
      return field.min !== undefined && value.length < field.min
        ? `${field.title} needs at least ${field.min}.`
        : undefined;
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
  if (sources.length > 0 && input.options === undefined && input.from === undefined) {
    throw new Error(`${at} lists its \`options\` or names where they come \`from\`.`);
  }
  for (const text of ["help", "group", "project", "empty"] as const) {
    if (input[text] !== undefined && typeof input[text] !== "string") {
      throw new Error(`${at}'s ${text} is text.`);
    }
  }
  for (const bound of ["min", "max"] as const) {
    if (input[bound] !== undefined && !Number.isFinite(input[bound])) {
      throw new Error(`${at}'s ${bound} is a number.`);
    }
  }
  // A protected field must not turn writable through a typo such as confirm: "true".
  for (const flag of ["optional", "confirm", "fixedNames"] as const) {
    if (input[flag] !== undefined && typeof input[flag] !== "boolean") {
      throw new Error(`${at}'s ${flag} is true or false.`);
    }
  }
  if (input.empty !== undefined && input.optional !== true) {
    throw new Error(`${at}: only an optional field says what empty means.`);
  }
  if (input.fixedNames === true && input.kind !== "model-slots") {
    throw new Error(`${at}: only model slots have fixedNames.`);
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
    optional: input.optional === true,
    ...(input.empty === undefined ? {} : { empty: input.empty }),
    confirm: input.confirm === true,
    ...(input.fixedNames === true ? { fixedNames: true } : {}),
    ...(input.min === undefined ? {} : { min: input.min }),
    ...(input.max === undefined ? {} : { max: input.max }),
    ...(options === undefined ? {} : { options }),
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.kind === "span" ? { spans: input.spans ?? DEFAULT_SPANS } : {}),
    ...(blanks === undefined ? {} : { blanks }),
  };
  for (const span of field.spans ?? []) {
    const bad = valueProblem(field, span);
    if (bad !== undefined) throw new Error(`${at}'s spans: ${bad}`);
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
  for (const field of made) {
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
): ReadonlyArray<WorkflowSettingsProblem> => {
  const { declaration } = declared;
  const own = [
    ...declaration.shared.flatMap((field) => {
      const wrong = valueProblem(field, values.shared[field.key]);
      return wrong === undefined ? [] : [{ entry: null, field: field.key, message: wrong }];
    }),
    ...Object.entries(values.entries).flatMap(([name, entry]) => [
      ...(NAME.test(name) && !Object.hasOwn(Object.prototype, name)
        ? []
        : [{ entry: name, field: null, message: `${name} is not a name an entry can have.` }]),
      ...declaration.fields.flatMap((field) => {
        if (fromTheFiles(field) && waiting.has(name)) return [];
        const wrong = valueProblem(field, entry.values[field.key]);
        return wrong === undefined ? [] : [{ entry: name, field: field.key, message: wrong }];
      }),
    ]),
  ];
  // The workflow's own rules read whole values, so they wait until each field is right.
  if (own.length > 0 || declared.check === undefined) return own;
  try {
    return declared.check(values).map(problemOf);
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
  // Slots whose names the files give go back one by one: a slot the version moved to another
  // model goes back to the one before, and the rest keep what they have now.
  const fixed = new Set(
    [...declaration.shared, ...declaration.fields]
      .filter((field) => field.fixedNames === true)
      .map((field) => field.key),
  );
  const back = (
    key: string,
    was: Schema.Json | undefined,
    made: Schema.Json | undefined,
    now: Schema.Json | undefined,
  ): Schema.Json | undefined =>
    !fixed.has(key) || !Array.isArray(now)
      ? was
      : now.map((slot) => {
          if (!isRecord(slot)) return slot;
          const [from, to] = [slotModel(was, slot["name"]), slotModel(made, slot["name"])];
          return from === undefined || to === undefined || same(from, to)
            ? slot
            : { ...slot, model: from };
        });
  for (const change of changes(declaration, before, after)) {
    if (change.entry === null) {
      const key = change.field;
      if (key !== null) {
        setBack(shared, key, back(key, before.shared[key], after.shared[key], shared[key]));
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
    if (key !== null)
      setBack(values, key, back(key, was.values[key], made.values[key], values[key]));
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
      if (!fromTheFiles(field)) continue;
      const value = source[field.key];
      if (value === undefined) delete next[field.key];
      else next[field.key] = field.confirm ? value : slotsOver(value, into[field.key]);
    }
    return next;
  };
  const filesDecide = declaration.fields.some(fromTheFiles);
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
 * Saved values as they count now: the declaration's defaults where a field (one added since,
 * say) has no value, fields it no longer declares left out, and the files' confirm fields and,
 * where the files decide them, entries over them.
 */
const asNow = (
  declared: Pick<Declared, "declaration" | "seed">,
  values: WorkflowSettingsValues,
): WorkflowSettingsValues =>
  filled(
    declared.declaration,
    declared.seed === undefined
      ? values
      : withConfirmed(declared.declaration, values, declared.seed.values),
  );

/** The entries the files list, where they say which entries there are; else undefined. */
export const entriesFromFiles = (declared: Pick<Declared, "declaration" | "seed">) =>
  declared.seed !== undefined && declared.declaration.fields.some(fromTheFiles)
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
 * Two versions read for what the later one changed (its history, its undo), leaving out what the
 * files changed: no confirm fields (the app can't change one), and where the files say which
 * entries there are, only the entries both versions have.
 */
export const compared = (
  declared: Pick<Declared, "declaration" | "seed">,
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
  const read = (values: WorkflowSettingsValues): WorkflowSettingsValues => ({
    shared: unconfirmed(declaration.shared, values.shared),
    entries: Object.fromEntries(
      Object.entries(values.entries).map(([name, entry]) => [
        name,
        { on: entry.on, values: unconfirmed(declaration.fields, entry.values) },
      ]),
    ),
  });
  // Slots under the names the files give now, as the page shows them. One the earlier version
  // has no model for is on the files' model; one the later has none for kept the earlier's.
  const files = declared.seed === undefined ? undefined : seedValues(declared.seed);
  const paired = (
    fields: ReadonlyArray<WorkflowSettingsField>,
    was: Record<string, Schema.Json>,
    made: Record<string, Schema.Json>,
    source: Record<string, Schema.Json> | undefined,
  ) => {
    const [one, other] = [{ ...was }, { ...made }];
    for (const field of fields) {
      const value = source?.[field.key];
      if (field.fixedNames !== true || value === undefined) continue;
      const earlier = slotsOver(value, was[field.key]);
      one[field.key] = earlier;
      other[field.key] = slotsOver(earlier, made[field.key]);
    }
    return [one, other] as const;
  };
  const pair = (
    before: WorkflowSettingsValues,
    after: WorkflowSettingsValues,
  ): readonly [WorkflowSettingsValues, WorkflowSettingsValues] => {
    const [was, made] = [filled(declaration, before), filled(declaration, after)];
    const [sharedWas, sharedMade] = paired(
      declaration.shared,
      was.shared,
      made.shared,
      files?.shared,
    );
    const [wasEntries, madeEntries] = [{ ...was.entries }, { ...made.entries }];
    for (const [name, entry] of Object.entries(made.entries)) {
      const earlier = entryOf(was, name);
      if (earlier === undefined) continue;
      const [one, other] = paired(
        declaration.fields,
        earlier.values,
        entry.values,
        files === undefined ? undefined : entryOf(files, name)?.values,
      );
      wasEntries[name] = { on: earlier.on, values: one };
      madeEntries[name] = { on: entry.on, values: other };
    }
    return [
      read({ shared: sharedWas, entries: wasEntries }),
      read({ shared: sharedMade, entries: madeEntries }),
    ];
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
  const [was, made] = pair(before, after);
  return {
    before: both(was, made),
    after: both(made, was),
    later: later.map((values) => read(filled(declaration, values))),
  };
};

/** The declaration with only the fields the files give some of. */
const confirmOnly = (declaration: WorkflowSettingsDeclaration): WorkflowSettingsDeclaration => ({
  ...declaration,
  shared: declaration.shared.filter(fromTheFiles),
  fields: declaration.fields.filter(fromTheFiles),
});

/** A problem as one line: where, then what. */
export const problemText = (problem: WorkflowSettingsProblem) =>
  [problem.entry, problem.message].filter((part) => part !== null).join(": ");

const seedValues = (seed: Seed): WorkflowSettingsValues => ({
  shared: { ...(seed.values.shared as Record<string, Schema.Json> | undefined) },
  entries: Object.fromEntries(
    Object.entries(seed.values.entries ?? {}).map(([name, entry]) => [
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
    "outside",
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

  const given = input.seed?.();
  const seed =
    given === undefined || given === null
      ? undefined
      : { from: String(given.from), values: filled(declaration, seedValues(given)) };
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
    const merged = stored === undefined ? seed.values : asNow({ declaration, seed }, stored.values);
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
                Object.entries(stored.values.entries).filter(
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
    return { version: stored.version, ...asNow({ declaration, seed }, stored.values) };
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
  return { declaration, check: input.check, outside: input.outside, seed, handle };
};

/**
 * Declare settings once at the top of a workflow file, as in settings("loop", { title, fields }).
 * The server keeps their values, and a client draws the form from what each field declares.
 */
export const settings = (name: string, input: SettingsInput): SettingsHandle =>
  declare(name, input).handle;
