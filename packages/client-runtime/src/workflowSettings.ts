import type {
  WorkflowSettingsBlank,
  WorkflowSettingsDeclaration,
  WorkflowSettingsEntry,
  WorkflowSettingsField,
  WorkflowSettingsGroup,
  WorkflowSettingsProblem,
  WorkflowSettingsValues,
  WorkflowRun,
} from "@t3tools/contracts";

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
 * The entry a form shows when `asked` is wanted: that entry, the shared fields for "" (null), and
 * otherwise the first entry, so an address naming one that isn't there still shows something.
 */
export const pickedEntry = (
  names: ReadonlyArray<string>,
  asked: string | null,
  hasShared: boolean,
): string | null =>
  asked !== null && names.includes(asked)
    ? asked
    : hasShared && asked === ""
      ? null
      : (names[0] ?? null);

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

/**
 * A value in short, as a default or the history shows it, or null where the caller says it in
 * its own words: nothing set, a switch, or a long text. `slotText` says one model slot.
 */
export const valueText = (
  field: WorkflowSettingsField,
  value: unknown,
  slotText: (slot: {
    readonly number: number;
    readonly model: string;
    readonly images: boolean;
  }) => string,
): string | null => {
  if (value === undefined || value === null) return null;
  switch (field.kind) {
    case "switch":
    case "long-text":
      return null;
    case "model":
      return modelLabel(value);
    case "model-slots":
      return Array.isArray(value)
        ? modelSlots(value)
            .map((slot, at) =>
              slotText({
                number: at + 1,
                model: modelLabel(slot.model) ?? "",
                images: slot.images === true,
              }),
            )
            .join("; ")
        : null;
    case "choices":
      return Array.isArray(value) ? value.join(", ") : null;
    case "choice": {
      const option = field.options?.find((candidate) => candidate.value === value);
      return option?.label ?? String(value);
    }
    default:
      return String(value);
  }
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

/** The first line of a long text with words on it, as its row shows it; "" when it has none. */
export const firstLine = (text: unknown): string =>
  typeof text === "string"
    ? (text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "") ?? "")
    : "";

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
