import type {
  WorkflowSettingsDeclaration,
  WorkflowSettingsField,
  WorkflowSettingsGroup,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";

/** What the app calls the settings' entries, and the values that are ids. */
export interface SettingsNames {
  readonly entry: (name: string) => string;
  /** The name of what `value` is the id of; undefined where it is no id. */
  readonly value: (field: WorkflowSettingsField, value: unknown) => string | undefined;
}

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

/** The names for settings with `entries`: `titleOf` gives a V3 Studio project's title by its id. */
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
      return Object.values(group.outside?.entries ?? {})
        .flatMap(({ choices }) => choices?.[field.key] ?? [])
        .find((found) => found.value === value)?.label;
    },
  };
};
