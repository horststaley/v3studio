import type {
  WorkflowSettingsDeclaration,
  WorkflowSettingsValues,
} from "@t3tools/contracts/workflowSettings";

/**
 * What each entry goes by: its V3 Studio project's title, with the entry's own name where two have
 * one title, and its own name where it has no project that `titleOf` knows.
 */
export const entryTitles = (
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
