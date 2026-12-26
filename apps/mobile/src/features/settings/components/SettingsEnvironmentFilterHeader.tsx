import { useGT, plural, part } from "gt-react-native";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { ScrollView } from "react-native";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { ListMenuPill } from "../../layout/workspace/ListFilterMenu";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

/** The settings scope filter, as an `AppBar` menu. */
export function useSettingsEnvironmentMenu(): AppBarMenu {
  const gt = useGT();
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  return {
    title: gt`Filter settings environments and projects`,
    icon:
      selectedIds === null && selectedProjectKey === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [
      {
        id: "environments",
        title:
          selectedIds === null
            ? gt`All environments`
            : gt`${plural(
                { count: selectedTargets.length },
                {
                  one: part`${{ count: selectedTargets.length }} environment`,
                  other: part`${{ count: selectedTargets.length }} environments`,
                },
              )}`,
        items: [
          {
            id: "all",
            title: gt`All connected environments`,
            selected: selectedIds === null,
            onPress: selectAll,
          },
          ...availableTargets.map((entry) => ({
            id: `environment:${entry.environmentId}`,
            title: entry.label,
            icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)],
            subtitle: entry.displayUrl ?? undefined,
            selected: selectedIds === null || selectedIds.has(entry.environmentId),
            onPress: () => toggleEnvironment(entry.environmentId),
          })),
        ],
      },
      {
        id: "projects",
        title:
          selectableProjectGroups.find((group) => group.key === selectedProjectKey)?.label ??
          (selectedProjectKey === null ? gt`All projects` : gt`Unavailable project`),
        items: [
          {
            id: "project:all",
            title: gt`All projects`,
            selected: selectedProjectKey === null,
            onPress: () => selectProject(null),
          },
          ...selectableProjectGroups.map((group) => ({
            id: `project:${group.key}`,
            title: group.archived ? gt`${{ project: group.label }} · Archived` : group.label,
            selected: selectedProjectKey === group.key,
            onPress: () => selectProject(group.key),
          })),
        ],
      },
    ],
  };
}

/** The same filter as pills over the Settings list, where the bar has no room for its menu. */
export function SettingsEnvironmentFilterPills() {
  const gt = useGT();
  const { selectedIds, selectedProjectKey } = useSettingsEnvironmentFilter();
  const { items } = useSettingsEnvironmentMenu();
  const pills: Record<string, { readonly name: string; readonly active: boolean }> = {
    environments: { name: gt`Filter settings by environment`, active: selectedIds !== null },
    projects: { name: gt`Filter settings by project`, active: selectedProjectKey !== null },
  };
  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      className="-mx-5"
      contentContainerClassName="gap-2 px-5 py-0.5"
    >
      {items.map((item) => {
        const pill = pills[item.id];
        return pill && "items" in item ? (
          <ListMenuPill
            key={item.id}
            label={item.title ?? ""}
            accessibilityLabel={pill.name}
            active={pill.active}
            items={item.items}
          />
        ) : null;
      })}
    </ScrollView>
  );
}
