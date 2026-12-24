import type {
  WorkflowSettingsDeclaration,
  WorkflowSettingsField,
  WorkflowSettingsProblem,
  WorkflowSettingsValues,
} from "@t3tools/contracts";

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
 * The branch names a base can be: local branches, then branches only a remote has, under the
 * name the repository knows them by ("origin/develop" as "develop"), each once.
 */
export const branchNames = (
  refs: ReadonlyArray<{
    readonly name: string;
    readonly isRemote?: boolean | undefined;
    readonly remoteName?: string | undefined;
  }>,
) => {
  const local = refs.filter((ref) => ref.isRemote !== true).map((ref) => ref.name);
  const remote = refs
    .filter((ref) => ref.isRemote === true)
    .map((ref) =>
      ref.remoteName !== undefined && ref.name.startsWith(`${ref.remoteName}/`)
        ? ref.name.slice(ref.remoteName.length + 1)
        : ref.name,
    )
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
          Object.entries(inner as Record<string, unknown>).toSorted(([a], [b]) =>
            a.localeCompare(b),
          ),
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
  for (const [name, entry] of Object.entries(draft.entries)) {
    const was = saved.entries[name];
    if (was?.on !== entry.on) count++;
    count += declaration.fields.filter(
      (field) => !sameValue(was?.values[field.key], entry.values[field.key]),
    ).length;
  }
  return count;
};

/** What a model value names, as a list shows it: its model, then its options' values. */
const modelLabel = (value: unknown): string | null => {
  if (typeof value !== "object" || value === null) return null;
  const model = (value as { readonly model?: unknown }).model;
  if (typeof model !== "string") return null;
  const options = (value as { readonly options?: ReadonlyArray<{ readonly value?: unknown }> })
    .options;
  const shown = (options ?? []).flatMap((option) =>
    typeof option.value === "string" ? [option.value] : [],
  );
  return [model, ...shown].join(" · ");
};

/**
 * A value in short, as a default or the history shows it, or null where the caller says it in
 * its own words: nothing set, a switch, or a long text.
 */
export const valueText = (field: WorkflowSettingsField, value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  switch (field.kind) {
    case "switch":
    case "long-text":
      return null;
    case "model":
      return modelLabel(value);
    case "model-slots":
      return Array.isArray(value)
        ? value
            .map(
              (slot: { readonly name?: unknown; readonly model?: unknown }) =>
                `${String(slot.name)}: ${modelLabel(slot.model) ?? ""}`,
            )
            .join(", ")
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
