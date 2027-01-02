import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  WorkflowSettingsBlank,
  WorkflowSettingsChange,
  WorkflowSettingsDeclaration,
  WorkflowSettingsEntry,
  WorkflowSettingsField,
  WorkflowSettingsFolder,
  WorkflowSettingsFound,
  WorkflowSettingsGroup,
  WorkflowSettingsOutside,
  WorkflowSettingsProblem,
  WorkflowSettingsValues,
  WorkflowSettingsVersion,
} from "@t3tools/contracts/workflowSettings";
import type { WorkflowRun } from "@t3tools/contracts/workflow";

import { isReasoningSelect } from "./modelTraits.ts";
import { resolveModelShortName } from "./providerClients.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";
import { pickOf, timeText, wordsIn, zoneName } from "./workflowSettingsPicks.ts";

export type WorkflowSettingsJson = WorkflowSettingsEntry["values"][string];

/** `values` with `key` set to `value`, or without `key` when `value` is undefined. */
export const withValue = (
  values: Readonly<Record<string, WorkflowSettingsJson>>,
  key: string,
  value: WorkflowSettingsJson | undefined,
): Record<string, WorkflowSettingsJson> => {
  const next = { ...values };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
};

/** `draft` with entry `name` changed, or as it is when it has no such entry. */
export const withEntry = (
  draft: WorkflowSettingsValues,
  name: string,
  change: (entry: WorkflowSettingsEntry) => WorkflowSettingsEntry,
): WorkflowSettingsValues => {
  const was = draft.entries[name];
  return was === undefined
    ? draft
    : { ...draft, entries: { ...draft.entries, [name]: change(was) } };
};

/**
 * The entry a form shows when `asked` is wanted: that one, or else one of the others, so an address
 * naming one that isn't there still shows something. Which one goes by the stored names, not by the
 * order they come in: a page sorts them by title, and a title that loads or changes would switch
 * the form to another entry under the person's hands. Null when there is none.
 */
export const pickedEntry = (names: ReadonlyArray<string>, asked: string | null): string | null =>
  asked !== null && names.includes(asked) ? asked : ([...names].sort()[0] ?? null);

/** What a page calls the settings' entries, and the values that are ids. */
export interface SettingsNames {
  readonly entry: (name: string) => string;
  /** The name of what `value` is the id of; undefined where it is no id. */
  readonly value: (field: WorkflowSettingsField, value: unknown) => string | undefined;
}
const OWN_NAMES: SettingsNames = { entry: (name) => name, value: () => undefined };

/**
 * What each entry goes by: its V3 Studio project's title, with the entry's own name where two have
 * one title, and its own name where it has no project that `titleOf` knows.
 */
const entryTitles = (
  declaration: Pick<WorkflowSettingsDeclaration, "fields">,
  entries: WorkflowSettingsValues["entries"],
  titleOf: (projectId: string) => string | undefined,
): ReadonlyMap<string, string> => {
  const project = declaration.fields.find((field) => field.from === "projects")?.key;
  const titles = Object.entries(entries).map(([name, entry]) => {
    const id = project === undefined ? undefined : entry.values[project];
    return [name, (typeof id === "string" ? titleOf(id) : undefined) ?? name] as const;
  });
  return new Map(
    titles.map(([name, title]) => [
      name,
      title !== name && titles.some(([other, same]) => other !== name && same === title)
        ? `${title} (${name})`
        : title,
    ]),
  );
};

export const SPAN_UNITS = ["minutes", "hours", "days", "weeks", "seconds", "millis"] as const;
export type SpanUnit = (typeof SPAN_UNITS)[number];

/** A span such as "4 hours" as a number and a unit, or null for text that is no span. */
export const spanParts = (
  text: unknown,
): { readonly amount: number; readonly unit: SpanUnit } | null => {
  if (typeof text !== "string") return null;
  const match = /^(\d+) (?:(millis)|(second|minute|hour|day|week)s?)$/.exec(text);
  if (match === null) return null;
  return { amount: Number(match[1]), unit: (match[2] ?? `${match[3]}s`) as SpanUnit };
};

/** A number and a unit as the server writes a span: "1 hour", "4 hours", "500 millis". */
export const spanText = (amount: number, unit: SpanUnit) =>
  `${amount} ${amount === 1 && unit !== "millis" ? unit.slice(0, -1) : unit}`;

/**
 * The branch names a base can be: local branches, then branches only origin has, under the name
 * the repository knows them by ("origin/develop" as "develop"), each once. A run's worktree
 * starts from a local or an origin branch, so another remote's would not be the base it gets.
 */
export const branchNames = (
  refs: ReadonlyArray<{ readonly name: string; readonly isRemote?: boolean | undefined }>,
) => {
  const local = refs.filter((ref) => ref.isRemote !== true).map((ref) => ref.name);
  const remote = refs
    .filter((ref) => ref.isRemote === true && ref.name.startsWith("origin/"))
    .map((ref) => ref.name.slice("origin/".length))
    .filter((name) => name !== "HEAD");
  return [...new Set([...local, ...remote])];
};

/** The fields in the order they are declared, under their groups in the order each first shows. */
export const fieldGroups = (fields: ReadonlyArray<WorkflowSettingsField>) => {
  const groups: Array<{ group: string | null; fields: Array<WorkflowSettingsField> }> = [];
  for (const field of fields) {
    const group = field.group ?? null;
    const at = groups.find((entry) => entry.group === group);
    if (at === undefined) groups.push({ group, fields: [field] });
    else at.fields.push(field);
  }
  return groups;
};

const choicesFor = (
  group: Pick<WorkflowSettingsGroup, "outside">,
  entry: string,
  field: WorkflowSettingsField,
) => group.outside?.entries[entry]?.choices?.[field.key];

/**
 * What the server found that `field` of the entry can be; undefined where it doesn't say. It looked
 * with the saved values, so once `draft` picks another project, what is the old one's is no choice.
 */
export const foundFor = (
  group: Pick<WorkflowSettingsGroup, "outside" | "values">,
  entry: string | null,
  field: WorkflowSettingsField,
  draft: WorkflowSettingsValues,
): ReadonlyArray<WorkflowSettingsFound> | undefined => {
  if (entry === null) return undefined;
  const found = choicesFor(group, entry, field);
  const { project } = field;
  if (found === undefined || project === undefined) return found;
  const picked = (values: WorkflowSettingsValues) => values.entries[entry]?.values[project];
  return sameValue(picked(draft), picked(group.values)) ? found : [];
};

/** The names for a form with `entries`: `titleOf` gives a V3 Studio project's title by its id. */
export const settingsNames = (
  group: Pick<WorkflowSettingsGroup, "declaration" | "outside">,
  entries: WorkflowSettingsValues["entries"],
  titleOf: (projectId: string) => string | undefined,
): SettingsNames => {
  const titles = entryTitles(group.declaration, entries, titleOf);
  return {
    entry: (name) => titles.get(name) ?? name,
    value: (field, value) => {
      if (typeof value !== "string") return undefined;
      if (field.from === "projects") return titleOf(value);
      if (field.found !== true) return undefined;
      return Object.keys(group.outside?.entries ?? {})
        .flatMap((entry) => choicesFor(group, entry, field) ?? [])
        .find((found) => found.value === value)?.label;
    },
  };
};

/** A field as a form for one entry shows it: the entry's own, or one shared by all (null). */
export interface PlacedField {
  readonly entry: string | null;
  readonly field: WorkflowSettingsField;
}

/**
 * What the form for `entry` shows at once and what it folds under "More", as the declaration says.
 * The fields that every entry shares are folded too, last. With no entry there are only those, and
 * a server from before fields could fold gives none that does.
 */
export const placedFields = (
  declaration: Pick<WorkflowSettingsDeclaration, "shared" | "fields">,
  entry: string | null,
): { readonly first: ReadonlyArray<PlacedField>; readonly more: ReadonlyArray<PlacedField> } => {
  const shared = declaration.shared.map((field) => ({ entry: null, field }));
  const own = entry === null ? shared : declaration.fields.map((field) => ({ entry, field }));
  return {
    first: own.filter(({ field }) => field.more !== true),
    more: [...own.filter(({ field }) => field.more === true), ...(entry === null ? [] : shared)],
  };
};

const isUnset = (value: unknown) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0);

/**
 * Whether a save would refuse the field for having no value. One left out has its default, a long
 * text and a list with no `min` may be empty, and a read-only field is not for the form to set.
 */
const isMissing = (field: WorkflowSettingsField, value: unknown = field.default) =>
  !field.optional &&
  !field.confirm &&
  (field.kind === "long-text" || (Array.isArray(value) && !field.min)
    ? value === undefined || value === null
    : isUnset(value));

/** Whether a switch is on, or a choice at anything but its `off`. */
const isOn = (field: WorkflowSettingsField, value: unknown) =>
  value === true || (field.kind === "choice" && typeof value === "string" && value !== "off");

/**
 * The placed fields that do something now. One whose switches (`when`) are all off, or left out
 * themselves, is left out, and its value stays as it is. So is one that only `some` entries have,
 * unless `outside` names it for this one. One with an edit not saved yet, a problem
 * or no value where it needs one still shows: a save would be refused for what no one sees.
 */
export const shownFields = (
  placed: ReturnType<typeof placedFields>,
  saved: WorkflowSettingsValues,
  draft: WorkflowSettingsValues,
  problems: ReadonlyArray<WorkflowSettingsProblem>,
  outside?: WorkflowSettingsOutside,
): ReturnType<typeof placedFields> => {
  const all = [...placed.first, ...placed.more];
  const works = ({ entry, field }: PlacedField): boolean =>
    (field.some !== true ||
      (entry !== null && outside?.entries[entry]?.some?.includes(field.key) === true)) &&
    (field.when === undefined ||
      all.some(
        (other) =>
          other.entry === entry &&
          field.when?.includes(other.field.key) === true &&
          isOn(other.field, placedValue(draft, other) ?? other.field.default) &&
          works(other),
      ));
  const shown = (one: PlacedField) =>
    works(one) ||
    isMissing(one.field, placedValue(draft, one)) ||
    !sameValue(placedValue(draft, one), savedAs(saved, one)) ||
    problemsAt(problems, one.entry, one.field.key).length > 0;
  return { first: placed.first.filter(shown), more: placed.more.filter(shown) };
};

const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
export const sameValue = (left: unknown, right: unknown) => canonical(left) === canonical(right);

/** One text for a group's declaration and values, which changes whenever either does. */
export const formKey = (group: {
  readonly declaration: WorkflowSettingsDeclaration;
  readonly values: WorkflowSettingsValues;
}) => canonical([group.declaration, group.values]);

/** How many fields, and entry switches, the draft changes from what is saved. */
export const changedCount = (
  declaration: WorkflowSettingsDeclaration,
  saved: WorkflowSettingsValues,
  draft: WorkflowSettingsValues,
) => {
  let count = declaration.shared.filter(
    (field) => !sameValue(saved.shared[field.key], draft.shared[field.key]),
  ).length;
  count += Object.keys(saved.entries).filter((name) => !Object.hasOwn(draft.entries, name)).length;
  for (const [name, entry] of Object.entries(draft.entries)) {
    const was = saved.entries[name];
    if (was?.on !== entry.on) count++;
    count += declaration.fields.filter(
      (field) => !sameValue(was?.values[field.key], entry.values[field.key]),
    ).length;
  }
  return count;
};

/** The value a form holds, or that is saved, for a placed field. */
export const placedValue = (
  values: WorkflowSettingsValues,
  { entry, field }: PlacedField,
): WorkflowSettingsJson | undefined =>
  (entry === null ? values.shared : values.entries[entry]?.values)?.[field.key];

/** What an edit of a placed field is held against. An entry never saved has its defaults. */
const savedAs = (saved: WorkflowSettingsValues, placed: PlacedField) =>
  placed.entry !== null && saved.entries[placed.entry] === undefined
    ? placed.field.default
    : placedValue(saved, placed);

/** A folded field a person must still hear of. */
export interface FoldedNote extends PlacedField {
  readonly value: WorkflowSettingsJson | undefined;
  /** It needs a value and has none. */
  readonly missing: boolean;
  /** Its edit isn't saved yet. */
  readonly unsaved: boolean;
  /** What a save found wrong with it. */
  readonly problems: ReadonlyArray<string>;
}
/** How many values that only differ from the default a fold names; it counts the rest. */
const FOLDED_SHOWN = 4;

/**
 * What stands under "More" while it is folded: each field with a problem, with no value where it
 * needs one, or with an edit not saved yet, all of them, and then the first few whose saved value
 * isn't the default, with how many `others` there are. A field with no default has none to differ
 * from.
 */
export const foldedNotes = (
  more: ReadonlyArray<PlacedField>,
  saved: WorkflowSettingsValues,
  draft: WorkflowSettingsValues,
  problems: ReadonlyArray<WorkflowSettingsProblem>,
): { readonly notes: ReadonlyArray<FoldedNote>; readonly others: number } => {
  const all = more.map((placed): FoldedNote & { readonly changed: boolean } => {
    const { entry, field } = placed;
    const value = placedValue(draft, placed);
    return {
      ...placed,
      value,
      missing: isMissing(field, value),
      unsaved: !sameValue(value, savedAs(saved, placed)),
      problems: problemsAt(problems, entry, field.key).map((problem) => problem.message),
      changed: field.default !== undefined && !sameValue(value, field.default),
    };
  });
  const always = (note: FoldedNote) => note.missing || note.unsaved || note.problems.length > 0;
  const changed = all.filter((note) => note.changed && !always(note));
  return {
    notes: [...all.filter(always), ...changed.slice(0, FOLDED_SHOWN)],
    others: Math.max(0, changed.length - FOLDED_SHOWN),
  };
};

/** Whether "More" starts open: something under it has to be filled in or put right first. */
export const startsOpen = (notes: ReadonlyArray<FoldedNote>): boolean =>
  notes.some((note) => note.missing || note.problems.length > 0);

/**
 * The time zone a time of day is in, as in "Los Angeles time", or null for a field that names no
 * zone. `values` are those of the same entry.
 */
export const zoneText = (
  field: WorkflowSettingsField,
  fields: ReadonlyArray<WorkflowSettingsField>,
  values: Readonly<Record<string, WorkflowSettingsJson>>,
  resolve: M,
): string | null => {
  if (field.zone === undefined) return null;
  const zone =
    values[field.zone] ?? fields.find((candidate) => candidate.key === field.zone)?.default;
  if (typeof zone !== "string" || zone.trim() === "") return null;
  const place = (zone.trim().split("/").at(-1) ?? "").replaceAll("_", " ");
  return resolve(msg`${{ place }} time`);
};

/** The span that each of a number of times takes, where the field names one beside it (`takes`). */
export const takesOf = (
  field: WorkflowSettingsField,
  fields: ReadonlyArray<WorkflowSettingsField>,
  values: Readonly<Record<string, WorkflowSettingsJson>>,
): WorkflowSettingsJson | undefined =>
  field.takes === undefined
    ? undefined
    : (values[field.takes] ?? fields.find(({ key }) => key === field.takes)?.default);

/**
 * What a model value names, as a list shows it: its model, without the path some providers put
 * before its name, then its options' values.
 */
const modelLabel = (value: unknown): string | null => {
  if (typeof value !== "object" || value === null) return null;
  const model = (value as { readonly model?: unknown }).model;
  if (typeof model !== "string") return null;
  const options = (value as { readonly options?: ReadonlyArray<{ readonly value?: unknown }> })
    .options;
  const shown = (options ?? []).flatMap((option) =>
    typeof option.value === "string" ? [option.value] : [],
  );
  return [model.split("/").at(-1), ...shown].join(" · ");
};

/**
 * One of a field's model slots, a reviewer. Its name only tells it from the others and is never
 * shown: people read its number, which is its place in the list.
 */
export interface ModelSlot {
  readonly name: string;
  /** Not there until one is picked for a slot just added. */
  readonly model?: WorkflowSettingsJson;
  /** Whether it looks at pictures; a server from before slots were added here gives none. */
  readonly images?: boolean;
}

export const modelSlots = (value: unknown): ReadonlyArray<ModelSlot> =>
  Array.isArray(value)
    ? value.filter(
        (slot: unknown): slot is ModelSlot =>
          typeof slot === "object" && slot !== null && "name" in slot,
      )
    : [];

/** `slots` as the field's value, with the one named `name` changed, or taken out by null. */
export const withSlot = (
  slots: ReadonlyArray<ModelSlot>,
  name: string,
  change: Partial<Omit<ModelSlot, "name">> | null,
) =>
  slots.flatMap((slot) =>
    slot.name !== name ? [slot] : change === null ? [] : [{ ...slot, ...change }],
  ) as unknown as WorkflowSettingsJson;

/** `slots` as the field's value, with the one named `name` one place `up` or `down`. */
export const withMovedSlot = (
  slots: ReadonlyArray<ModelSlot>,
  name: string,
  way: "up" | "down",
) => {
  const from = slots.findIndex((slot) => slot.name === name);
  const to = way === "up" ? from - 1 : from + 1;
  const [moved, other] = [slots[from], slots[to]];
  const next = [...slots];
  if (moved !== undefined && other !== undefined) [next[from], next[to]] = [other, moved];
  return next as unknown as WorkflowSettingsJson;
};

/** `slots` as the field's value, and one more with no model yet. */
export const withNewSlot = (slots: ReadonlyArray<ModelSlot>) => {
  // Random, so it's not the name of one removed before, which an undo may bring back.
  let name: string;
  do {
    // oxlint-disable-next-line effecttsgo/global-random -- a form's edit, made outside Effect.
    name = `r-${Math.random().toString(36).slice(2, 10)}`;
  } while (slots.some((slot) => slot.name === name));
  return [...slots, { name, images: false }] as unknown as WorkflowSettingsJson;
};

/** The folders a field with `folders` holds, each with what is picked for it. */
export const savedFolders = (value: unknown): ReadonlyArray<WorkflowSettingsFolder> =>
  Array.isArray(value)
    ? value.filter(
        (each): each is WorkflowSettingsFolder =>
          typeof each === "object" &&
          each !== null &&
          ["folder", "id", "name"].every((key) => typeof each[key] === "string"),
      )
    : [];

/** A folder as the settings name it: "." is the whole repository. */
export const folderName = (folder: string, resolve: M) =>
  folder === "." ? resolve(msg`The whole repository`) : folder;

/**
 * The title of a field to save before a folder is picked for `field`, or null. The folders listed
 * are those of the saved repository, so while `draft` names another they are no choice.
 */
export const savedFirst = (
  group: Pick<WorkflowSettingsGroup, "declaration" | "values">,
  entry: string,
  field: WorkflowSettingsField,
  draft: WorkflowSettingsValues,
): string | null => {
  const saved = group.values.entries[entry]?.values;
  // The server says to save an entry it doesn't know.
  if (saved === undefined) return null;
  const changed = group.declaration.fields.find(
    ({ key }) =>
      field.foldersBy?.includes(key) === true &&
      !sameValue(saved[key], draft.entries[entry]?.values[key]),
  );
  return changed?.title ?? null;
};

/** `value` with `picked` for its folder. */
export const withFolder = (
  value: unknown,
  picked: WorkflowSettingsFolder,
): WorkflowSettingsJson => {
  const others = savedFolders(value).filter(({ folder }) => folder !== picked.folder);
  return [...others, picked]
    .sort((a, b) => (a.folder < b.folder ? -1 : 1))
    .map(({ folder, id, name }) => ({ folder, id, name }));
};

/** `value` without `folder`; undefined once none is left, as for a field never set. */
export const withoutFolder = (value: unknown, folder: string): WorkflowSettingsJson | undefined => {
  const left = savedFolders(value).filter((each) => each.folder !== folder);
  return left.length === 0
    ? undefined
    : left.map(({ folder: at, id, name }) => ({ folder: at, id, name }));
};

/**
 * A value in short, as a default or the history shows it, or null where the caller says it in
 * its own words: nothing set, a switch, a long text, or model slots.
 */
export const valueText = (field: WorkflowSettingsField, value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  switch (field.kind) {
    case "switch":
    case "long-text":
    case "model-slots":
      return null;
    case "model":
      return modelLabel(value);
    case "choices":
      if (field.folders !== undefined) {
        return savedFolders(value)
          .map(({ folder, name }) => `${folder}: ${name}`)
          .join(", ");
      }
      return Array.isArray(value) ? value.join(", ") : null;
    case "choice": {
      const option = field.options?.find((candidate) => candidate.value === value);
      return option?.label ?? String(value);
    }
    case "text":
      switch (pickOf(field)) {
        case "zone":
          return zoneName(String(value));
        case "time":
          return timeText(String(value));
        case "times":
          return wordsIn(value).map(timeText).join(", ");
        case "sites":
          return wordsIn(value).join(", ");
        case null:
          return String(value);
      }
      break;
    default:
      return String(value);
  }
};

/** A value as a line about its field says it, whatever kind it is: "on", "none", "edited". */
export const saidValue = (
  field: WorkflowSettingsField,
  value: unknown,
  names: SettingsNames,
  resolve: M,
): string => {
  if (isUnset(value)) return field.empty ?? resolve(msg`none`);
  if (field.kind === "switch") return value === true ? resolve(msg`on`) : resolve(msg`off`);
  if (field.kind === "long-text") return resolve(msg`edited`);
  const named = names.value(field, value);
  if (named !== undefined) return named;
  if (field.folders !== undefined) {
    return savedFolders(value)
      .map(({ folder, name }) => `${folderName(folder, resolve)}: ${name}`)
      .join(", ");
  }
  // What it holds is an id, which says nothing to the person reading it.
  if (field.found === true || field.from === "projects") return resolve(msg`one not listed here`);
  return valueText(field, value) ?? resolve(msg`edited`);
};

/** Who saved a version and its note, without naming twice the files that a version came from. */
export const versionText = ({
  savedBy,
  note,
}: Pick<WorkflowSettingsVersion, "savedBy" | "note">): string =>
  note === null ? savedBy : note.endsWith(` from ${savedBy}`) ? note : `${savedBy} · ${note}`;

/** What an entry still needs on the server, or no one can tell from the app. */
export const neededOnServer = (outside: WorkflowSettingsOutside, entry: string | null) =>
  entry === null
    ? []
    : (outside.entries[entry]?.checklist ?? []).filter((item) => item.done !== true);

interface SavedModel {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
}
const savedModel = (value: unknown): SavedModel | null =>
  typeof value === "object" && value !== null && "instanceId" in value && "model" in value
    ? (value as SavedModel)
    : null;

/**
 * What one change in the history did, a line for each thing it changed, in the names the settings
 * page uses. A model that no provider lists any more is named by its id.
 */
export const changeLines = (
  declaration: Pick<WorkflowSettingsDeclaration, "shared" | "fields">,
  change: WorkflowSettingsChange,
  providers: ReadonlyArray<ServerProvider>,
  resolve: M,
  names: SettingsNames = OWN_NAMES,
): ReadonlyArray<string> => {
  const where = change.entry === null ? "" : `${names.entry(change.entry)}: `;
  if (change.field === null) {
    return [
      change.before === undefined
        ? resolve(msg`${{ where }}added`)
        : change.after === undefined
          ? resolve(msg`${{ where }}removed`)
          : change.after === false
            ? resolve(msg`${{ where }}turned off`)
            : resolve(msg`${{ where }}turned on`),
    ];
  }
  const field = (change.entry === null ? declaration.shared : declaration.fields).find(
    (candidate) => candidate.key === change.field,
  );
  const title = field?.title ?? change.field;
  const edited = [resolve(msg`${{ where }}${{ title }} edited`)];
  const none = resolve(msg`none`);

  const providerOf = (model: SavedModel) =>
    providers.find((provider) => provider.instanceId === model.instanceId);
  const listed = (model: SavedModel) =>
    providerOf(model)?.models.find((candidate) => candidate.slug === model.model);
  const nameOf = (model: SavedModel) => {
    const found = listed(model);
    return found === undefined
      ? model.model
      : (resolveModelShortName(found, providerOf(model)?.driver) ?? found.name);
  };
  /** One of a model's options as the page says it, or null where the model has it unset. */
  const optionOf = (model: SavedModel, id: string) => {
    const value = model.options?.find((option) => option.id === id)?.value;
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? resolve(msg`on`) : resolve(msg`off`);
    const descriptor = listed(model)?.capabilities?.optionDescriptors?.find((one) => one.id === id);
    const choice =
      descriptor?.type === "select"
        ? descriptor.options.find((option) => option.id === value)
        : undefined;
    return choice?.label ?? String(value);
  };
  /** What changed from one model to another, of the builder, a reviewer or another in `who`. */
  const modelLines = (who: string, was: SavedModel | null, now: SavedModel | null) => {
    const same = was !== null && now !== null && was.model === now.model;
    if (!same || was.instanceId !== now.instanceId) {
      const names = [was, now].map((model) => (model === null ? none : nameOf(model)));
      // The same model from another provider: only the provider's name tells them apart.
      const [before = none, after = none] =
        was !== null && now !== null && names[0] === names[1]
          ? [was, now].map(
              (model) => `${nameOf(model)} (${providerOf(model)?.displayName ?? model.instanceId})`,
            )
          : names;
      return [resolve(msg`${{ where }}${{ who }}: ${{ before }} → ${{ after }}`)];
    }
    const ids = new Set([...(was.options ?? []), ...(now.options ?? [])].map(({ id }) => id));
    return [...ids].flatMap((id) => {
      const before = optionOf(was, id) ?? resolve(msg`default`);
      const after = optionOf(now, id) ?? resolve(msg`default`);
      if (before === after) return [];
      const descriptor = listed(now)?.capabilities?.optionDescriptors?.find((one) => one.id === id);
      if (
        REASONING_EFFORT_OPTION_IDS.includes(id) ||
        (descriptor !== undefined && isReasoningSelect(descriptor))
      ) {
        return [resolve(msg`${{ where }}${{ who }}: reasoning ${{ before }} → ${{ after }}`)];
      }
      const option = descriptor?.label ?? id;
      return [resolve(msg`${{ where }}${{ who }}: ${{ option }} ${{ before }} → ${{ after }}`)];
    });
  };

  if (field === undefined || field.kind === "long-text") return edited;
  if (field.kind === "model") {
    const lines = modelLines(title, savedModel(change.before), savedModel(change.after));
    return lines.length === 0 ? edited : lines;
  }
  if (field.kind === "model-slots") {
    const [was, now] = [modelSlots(change.before), modelSlots(change.after)];
    const modelName = (slot: ModelSlot) => {
      const model = savedModel(slot.model);
      return model === null ? none : nameOf(model);
    };
    const lines = [
      ...was.flatMap((slot, at) =>
        now.some((other) => other.name === slot.name)
          ? []
          : [
              resolve(
                msg`${{ where }}Removed Reviewer ${{ number: at + 1 }}: ${{ model: modelName(slot) }}`,
              ),
            ],
      ),
      ...now.flatMap((slot, at) => {
        const before = was.find((other) => other.name === slot.name);
        if (before === undefined) {
          return [
            resolve(
              msg`${{ where }}Added Reviewer ${{ number: at + 1 }}: ${{ model: modelName(slot) }}`,
            ),
          ];
        }
        // One that moved up or down has both numbers, so it isn't taken for one removed or added.
        const [number, moved] = [was.indexOf(before) + 1, at + 1];
        const who =
          number === moved
            ? resolve(msg`Reviewer ${{ number }}`)
            : resolve(msg`Reviewer ${{ number }} (now ${{ moved }})`);
        return [
          ...modelLines(who, savedModel(before.model), savedModel(slot.model)),
          ...((before.images === true) === (slot.images === true)
            ? []
            : [
                slot.images === true
                  ? resolve(msg`${{ where }}${{ who }}: now looks at pictures`)
                  : resolve(msg`${{ where }}${{ who }}: no longer looks at pictures`),
              ]),
        ];
      }),
    ];
    return lines.length === 0 ? edited : lines;
  }
  const [before, after] = [
    saidValue(field, change.before, names, resolve),
    saidValue(field, change.after, names, resolve),
  ];
  return [resolve(msg`${{ where }}${{ title }}: ${{ before }} → ${{ after }}`)];
};

/** The problems a save found at one field, or at the entry itself when `field` is null. */
export const problemsAt = (
  problems: ReadonlyArray<WorkflowSettingsProblem>,
  entry: string | null,
  field: string | null,
) => problems.filter((problem) => problem.entry === entry && problem.field === field);

// As the server checks an entry's name.
const ENTRY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Why `name` can't name a new entry beside `names`, or null when it can. */
export const newEntryProblem = (
  name: string,
  names: ReadonlyArray<string>,
): "empty" | "name" | "taken" | null =>
  name === ""
    ? "empty"
    : !ENTRY_NAME.test(name) || Object.hasOwn(Object.prototype, name)
      ? "name"
      : names.includes(name)
        ? "taken"
        : null;

/**
 * A new entry, off, with each field's default, or a copy of `from`'s values. It never takes what
 * the workflow's files give (read-only fields, and an older server's fixed-name slots), and a
 * copy leaves out which project it is.
 */
export const newEntry = (
  declaration: WorkflowSettingsDeclaration,
  from?: WorkflowSettingsEntry,
): WorkflowSettingsEntry => ({
  on: false,
  values: Object.fromEntries(
    declaration.fields.flatMap((field) => {
      if (field.confirm || field.fixedNames === true) return [];
      const own =
        field.from === "projects" || field.from === "repos" || field.project !== undefined;
      const value = from === undefined || own ? field.default : from.values[field.key];
      return value === undefined ? [] : [[field.key, value]];
    }),
  ),
});

/**
 * The draft's entries that stay off until the workflow's files list them: those saved so, and
 * those added since. None where the files don't say which entries there are.
 */
export const waitingEntries = (
  group: Pick<WorkflowSettingsGroup, "values" | "waiting">,
  draft: WorkflowSettingsValues,
): ReadonlySet<string> =>
  new Set(
    group.waiting === undefined
      ? []
      : Object.keys(draft.entries).filter(
          (name) =>
            group.waiting?.entries.includes(name) === true ||
            !Object.hasOwn(group.values.entries, name),
        ),
  );

/** Whether a long text has no words in it, which is all its row says of what it holds. */
export const isEmptyText = (text: unknown) => typeof text !== "string" || text.trim() === "";

// As the loop's briefs are filled in: `{{name}}`, spaces allowed inside the braces.
const blankNames = (text: string) =>
  new Set([...text.matchAll(/\{\{\s*([A-Za-z][\w.]*)\s*\}\}/g)].map((match) => match[1]));

/** The blanks `field` declares that `before` has and `after` lost, in the order it declares them. */
export const lostBlanks = (
  field: WorkflowSettingsField,
  before: string,
  after: string,
): ReadonlyArray<WorkflowSettingsBlank> => {
  const had = blankNames(before);
  const has = blankNames(after);
  return (field.blanks ?? []).filter((blank) => had.has(blank.name) && !has.has(blank.name));
};

/** `values` with one field set, in the entry named, or among the shared ones when `entry` is null. */
export const withField = (
  values: WorkflowSettingsValues,
  entry: string | null,
  key: string,
  value: WorkflowSettingsJson | undefined,
): WorkflowSettingsValues =>
  entry === null
    ? { ...values, shared: withValue(values.shared, key, value) }
    : withEntry(values, entry, (was) => ({ ...was, values: withValue(was.values, key, value) }));

/** A form's edits when one of its fields was saved on its own, as `version`. */
export interface CarriedEdits {
  readonly version: number;
  /** What that save sent. */
  readonly saved: WorkflowSettingsValues;
  /** The form as it was edited then. */
  readonly draft: WorkflowSettingsValues;
}

/**
 * One field saved on its own from a form with other edits: the values to send, which are the
 * server's with only that field changed, and those edits to make again on the version it makes.
 */
export const savedAlone = (
  group: Pick<WorkflowSettingsGroup, "declaration" | "values" | "version">,
  draft: WorkflowSettingsValues,
  entry: string | null,
  key: string,
  value: WorkflowSettingsJson,
): { readonly values: WorkflowSettingsValues; readonly carried: CarriedEdits | null } => {
  const values = withField(group.values, entry, key, value);
  return {
    values,
    carried:
      changedCount(group.declaration, group.values, draft) === 0
        ? null
        : {
            version: group.version + 1,
            saved: values,
            draft: withField(draft, entry, key, value),
          },
  };
};

/**
 * What a form starts from: the server's values, with the edits carried over a field's own save made
 * again on top. They hold from the version that save began on to the one it makes, so a reload of
 * the workflow's files between the two can't hide them and the next version bring them back.
 */
export const startingValues = (
  group: Pick<WorkflowSettingsGroup, "declaration" | "values" | "version">,
  carried: CarriedEdits | null,
): WorkflowSettingsValues => {
  if (
    carried === null ||
    (group.version !== carried.version && group.version !== carried.version - 1)
  ) {
    return group.values;
  }
  const { saved, draft } = carried;
  const edited = (
    fields: ReadonlyArray<WorkflowSettingsField>,
    from: Readonly<Record<string, WorkflowSettingsJson>>,
    to: Readonly<Record<string, WorkflowSettingsJson>>,
    onto: Readonly<Record<string, WorkflowSettingsJson>>,
  ) =>
    fields.reduce(
      (values, { key }) =>
        sameValue(from[key], to[key]) ? values : withValue(values, key, to[key]),
      onto,
    );
  const entries = { ...group.values.entries };
  for (const name of Object.keys(saved.entries)) {
    if (!Object.hasOwn(draft.entries, name)) delete entries[name];
  }
  for (const [name, entry] of Object.entries(draft.entries)) {
    const was = saved.entries[name];
    const now = entries[name];
    if (now === undefined) {
      if (was === undefined) entries[name] = entry;
    } else if (was !== undefined) {
      entries[name] = {
        on: was.on === entry.on ? now.on : entry.on,
        values: edited(group.declaration.fields, was.values, entry.values, now.values),
      };
    }
  }
  return {
    shared: edited(group.declaration.shared, saved.shared, draft.shared, group.values.shared),
    entries,
  };
};

/** The settings `loop/workflows` declares, whose entries turn each project's dispatcher on. */
const LOOP_SETTINGS = "loop";
/** How long a dispatcher's ended run may go without a next one before it reads as stopped. */
const DISPATCHER_NEXT_RUN_WITHIN_MS = 3 * 60_000;

/** The workflow of a project's dispatcher runs, which `loop/workflows` declares. */
const DISPATCHER_WORKFLOW = "loop-dispatcher";
/** How `loop/workflows` titles a dispatcher run: by the loop's entry for its project. */
const DISPATCHER_TITLE = /^(.*)'s dispatcher$/;

/**
 * Whether `projectId`'s dispatcher is on and not running: its thread's `run` isn't going and no
 * other of its `runs` is (one waiting for the thread, or one in a newer thread). Says since when,
 * whether it paused, and from when (epoch ms) to say so: an ended run's next one is a minute away.
 */
export function dispatcherStopped(
  groups: ReadonlyArray<WorkflowSettingsGroup>,
  projectId: string,
  run: Pick<WorkflowRun, "status" | "endedAt" | "updatedAt" | "title">,
  runs: ReadonlyArray<Pick<WorkflowRun, "workflow" | "status" | "title">>,
): { readonly paused: boolean; readonly since: string; readonly fromMs: number } | null {
  const loop = groups.find((group) => group.declaration.name === LOOP_SETTINGS);
  const names = Object.entries(loop?.values.entries ?? {}).flatMap(([name, entry]) =>
    entry.on && entry.values.dispatcher === true && entry.values.project === projectId
      ? [name]
      : [],
  );
  // One not titled yet may be this project's.
  const ours = (one: Pick<WorkflowRun, "title">) => {
    const entry = DISPATCHER_TITLE.exec(one.title)?.[1];
    return entry === undefined || names.includes(entry);
  };
  // A thread moved from another project still names that project's run.
  if (names.length === 0 || !ours(run) || run.status === "running" || run.status === "waiting") {
    return null;
  }
  const another = runs.some(
    (one) =>
      one.workflow === DISPATCHER_WORKFLOW &&
      (one.status === "running" || one.status === "waiting") &&
      ours(one),
  );
  if (another) return null;
  const since = run.endedAt ?? run.updatedAt;
  return {
    paused: run.status === "paused",
    since,
    fromMs: run.status === "completed" ? Date.parse(since) + DISPATCHER_NEXT_RUN_WITHIN_MS : 0,
  };
}
