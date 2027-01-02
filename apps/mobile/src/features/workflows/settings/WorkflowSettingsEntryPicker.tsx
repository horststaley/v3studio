import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { PROJECT_SETTINGS } from "@t3tools/client-runtime/project-setup";
import {
  newEntry,
  newEntryProblem,
  pickedEntry,
  settingsNames,
  waitingEntries,
} from "@t3tools/client-runtime/workflow-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSettingsGroup } from "@t3tools/contracts/workflowSettings";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { useProjects } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { busyOf, useSettingsDraft } from "./settingsDraft";

const ADD = "t3:add";
const ENTRY = "entry:";

/** Which entry a group's settings are shown for, and how the page names them all. */
export function useShownEntry(
  environmentId: EnvironmentId,
  group: WorkflowSettingsGroup,
  /** The entry shown until another is picked. */
  asked: string | null,
) {
  const projects = useProjects();
  const { draft } = useSettingsDraft(environmentId, group);
  const titleOf = (id: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)?.title;
  const called = settingsNames(group, draft.values.entries, titleOf);
  const names = Object.keys(draft.values.entries).sort((a, b) =>
    called.entry(a).localeCompare(called.entry(b)),
  );
  return { titleOf, called, names, picked: pickedEntry(names, draft.entry ?? asked) };
}

/** Picks the project that everything below it is for, and adds one. It is no setting itself. */
export function EntryPicker({
  environmentId,
  group,
  asked,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  readonly asked: string | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { declaration } = group;
  const { draft, update } = useSettingsDraft(environmentId, group);
  const { called, names, picked } = useShownEntry(environmentId, group, asked);
  const waiting = waitingEntries(group, draft.values);
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(environmentId),
  );
  const noun = declaration.entryNoun ?? "";
  // A project of the loop needs more than its settings, so its setup makes the entry.
  const setsUp = declaration.name === PROJECT_SETTINGS;
  const titled = (name: string) =>
    waiting.has(name)
      ? gt`${{ name: called.entry(name) }} (waiting)`
      : draft.values.entries[name]?.on === false
        ? gt`${{ name: called.entry(name) }} (off)`
        : called.entry(name);
  const addEntry = (name: string, from: string | null) =>
    update((current) => ({
      ...current,
      entry: name,
      values: {
        ...current.values,
        entries: {
          ...current.values.entries,
          [name]: newEntry(declaration, from === null ? undefined : current.values.entries[from]),
        },
      },
    }));
  const startFrom = (name: string) =>
    names.length === 0
      ? addEntry(name, null)
      : Dialog.choose(gt`Start from`, [
          { text: gt`The defaults`, onPress: () => addEntry(name, null) },
          ...names.map((other) => ({
            text: gt`A copy of ${{ from: called.entry(other) }}`,
            onPress: () => addEntry(name, other),
          })),
        ]);
  const askName = (initialValue: string) =>
    void Dialog.prompt({
      title: gt`Add ${{ noun }}`,
      message: gt`It starts off. Pick its settings and save: the page then says what it still needs before it can run. Read-only settings are never copied.`,
      initialValue,
      confirmText: gt({ context: "add a workflow project to the settings" })`Add`,
      onConfirm: (typed) => {
        const name = typed.trim();
        const problem = newEntryProblem(name, names);
        if (problem === null) return startFrom(name);
        if (problem === "empty") return;
        Dialog.alert(
          problem === "taken"
            ? gt`That name is taken.`
            : gt`Letters, digits, dashes and underscores, starting with a letter or digit.`,
          undefined,
          [{ text: gt`OK`, onPress: () => askName(name) }],
        );
      },
    });
  const label = picked === null ? gt`No ${{ noun }} yet` : titled(picked);
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={picked === null ? label : gt`Settings for ${{ name: label }}`}
      actions={[
        ...names.map((name) => ({
          id: ENTRY + name,
          title: titled(name),
          state: name === picked ? ("on" as const) : undefined,
        })),
        ...(setsUp || (canSave && !busyOf(draft, group))
          ? [{ id: ADD, title: setsUp ? gt`Set up a project` : gt`Add ${{ noun }}`, image: "plus" }]
          : []),
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        if (event.startsWith(ENTRY)) {
          update((current) => ({ ...current, entry: event.slice(ENTRY.length) }));
        } else if (setsUp) {
          navigation.navigate("WorkflowSettingsSetup", { environmentId });
        } else {
          askName("");
        }
      }}
    >
      <Pressable className="min-h-11 max-w-full flex-row items-center gap-2 rounded-full bg-grouped-card px-4 py-2 active:opacity-70">
        <SymbolView
          name="folder"
          size={17}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <Text textRole="headline" className="shrink text-foreground" numberOfLines={1}>
          {label}
        </Text>
        <SymbolView
          name="chevron.down"
          size={13}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}
