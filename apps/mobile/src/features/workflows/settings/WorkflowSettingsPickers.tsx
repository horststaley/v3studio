import { useAtomValue } from "@effect/atom-react";
import { projectSetupForm, setupEdit } from "@t3tools/client-runtime/project-setup";
import {
  branchNames,
  folderName,
  modelSlots,
  savedFirst,
  savedFolders,
  withEntry,
  withFolder,
  withoutFolder,
  withSlot,
  withValue,
  type WorkflowSettingsJson as Json,
} from "@t3tools/client-runtime/workflow-settings";
import { zoneChoices, zoneName, zoneTime } from "@t3tools/client-runtime/workflow-settings-picks";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSettingsGroup } from "@t3tools/contracts/workflowSettings";
import { refSearchMatches } from "@t3tools/shared/git";
import { createModelSelection } from "@t3tools/shared/model";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ScreenNotice } from "../../../components/ui/ScreenNotice";
import { SelectionRow } from "../../../components/ui/SelectionRow";
import { useSearchToolbarInset } from "../../../components/ui/useBarInset";
import { buildSettingModelOptions, groupByProvider } from "../../../lib/modelOptions";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { useNowMinuteMs } from "../../../lib/clock";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { useDebouncedValue, usePaginatedBranches } from "../../../state/queries";
import { serverEnvironment } from "../../../state/server";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { BranchPickerScreen } from "../../threads/NewTaskContextPickerScreens";
import { ThreadSettingsPickerScreen } from "../../threads/ThreadSettingsSheet";
import {
  ChoicesGone,
  missingChoices,
  PROJECT_SETUP_FORM,
  selectionOf,
  useChoiceList,
  type FieldTarget,
} from "./WorkflowSettingsFields";
import { useSetupChoices } from "../setup/useProjectSetup";
import { busyOf, useSettingsDraft } from "./settingsDraft";

/** The field a picker screen changes, read from the form's draft and written back to it. */
type FieldHandle = {
  readonly target: FieldTarget;
  readonly field: WorkflowSettingsGroup["declaration"]["fields"][number];
  readonly value: Json | undefined;
  readonly project: ProjectId | null;
  /** Set while the form saves, or when the app may not change the field. */
  readonly locked: boolean;
  /** For a field of folders: the title of a changed field to save before one is picked, if any. */
  readonly first: string | null;
  readonly set: (value: Json | undefined) => void;
};

function useFieldHandle(target: FieldTarget, group: WorkflowSettingsGroup) {
  const { draft, update } = useSettingsDraft(target.environmentId, group);
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(target.environmentId),
  );
  const declared = target.entry === null ? group.declaration.shared : group.declaration.fields;
  const field = declared.find((candidate) => candidate.key === target.field);
  const values =
    target.entry === null ? draft.values.shared : draft.values.entries[target.entry]?.values;
  const raw = values?.[target.field];
  const slot = modelSlots(raw).find((candidate) => candidate.name === target.slot);
  const value = target.slot === undefined ? raw : slot?.model;
  const projectValue = field?.project === undefined ? undefined : values?.[field.project];
  const locked = busyOf(draft, group) || !canSave || field?.confirm === true;
  const write = (inner: Readonly<Record<string, Json>>, next: Json | undefined) => {
    if (target.slot === undefined) return withValue(inner, target.field, next);
    if (next === undefined) return inner;
    const slots = modelSlots(inner[target.field]);
    return withValue(inner, target.field, withSlot(slots, target.slot, { model: next }));
  };
  const set = (next: Json | undefined) => {
    if (locked) return;
    update((current) => ({
      ...current,
      values:
        target.entry === null
          ? { ...current.values, shared: write(current.values.shared, next) }
          : withEntry(current.values, target.entry, (entry) => ({
              ...entry,
              values: write(entry.values, next),
            })),
    }));
  };
  return field === undefined ||
    values === undefined ||
    (target.slot !== undefined && slot === undefined)
    ? null
    : {
        target,
        field,
        value,
        project: typeof projectValue === "string" ? (projectValue as ProjectId) : null,
        locked,
        first: target.entry === null ? null : savedFirst(group, target.entry, field, draft.values),
        set,
      };
}

/** A choice of a project's setup, read from and written to what its page shows. */
function useSetupHandle(target: FieldTarget): FieldHandle | null {
  const m = useMessages();
  const project = (target.entry ?? "") as ProjectId;
  const setup = useSetupChoices(target.environmentId, project);
  if (setup === null) return null;
  const { proposal, values, locked, edit } = setup;
  const form = projectSetupForm(proposal, values, m);
  const row = [...form.first, ...form.models, ...form.more].find(
    ({ choice }) => choice === target.field,
  );
  if (row === undefined) return null;
  const slots = modelSlots(row.value);
  const slot = slots.find(({ name }) => name === target.slot);
  if (target.slot !== undefined && slot === undefined) return null;
  const write = (next: Json | undefined) => {
    if (target.slot === undefined) return next;
    return next === undefined ? row.value : withSlot(slots, target.slot, { model: next });
  };
  return {
    target,
    field: row.field,
    value: target.slot === undefined ? row.value : slot?.model,
    project,
    locked,
    first: null,
    set: (next) => {
      if (!locked) edit(setupEdit(proposal, row.choice, write(next)));
    },
  };
}

function SetupField(props: {
  readonly target: FieldTarget;
  readonly children: (handle: FieldHandle) => ReactNode;
}) {
  const handle = useSetupHandle(props.target);
  return handle === null ? <Gone /> : props.children(handle);
}

/** The field the route names, or a line saying it's gone (the form closed, or the file changed). */
function WithField(props: {
  readonly params: FieldTarget;
  readonly children: (handle: FieldHandle) => ReactNode;
}) {
  const environmentId = EnvironmentId.make(props.params.environmentId);
  const query = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
  );
  const group = query.data?.groups.find(
    (candidate) => candidate.declaration.name === props.params.name,
  );
  if (props.params.name === PROJECT_SETUP_FORM) {
    return <SetupField target={{ ...props.params, environmentId }}>{props.children}</SetupField>;
  }
  return group === undefined ? (
    <Gone />
  ) : (
    <FieldOf target={{ ...props.params, environmentId }} group={group}>
      {props.children}
    </FieldOf>
  );
}

function FieldOf(props: {
  readonly target: FieldTarget;
  readonly group: WorkflowSettingsGroup;
  readonly children: (handle: FieldHandle) => ReactNode;
}) {
  const handle = useFieldHandle(props.target, props.group);
  return handle === null ? <Gone /> : props.children(handle);
}

function Gone() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Workflow settings`}>
      <ScreenNotice>
        <Text className="p-5 text-base text-foreground-muted">
          <T>This setting is no longer in the form. Go back to the settings.</T>
        </Text>
      </ScreenNotice>
    </SettingsScreen>
  );
}

export function WorkflowSettingsModelRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  return <WithField params={route.params}>{(handle) => <ModelPicker handle={handle} />}</WithField>;
}

function ModelPicker({ handle }: { readonly handle: FieldHandle }) {
  const navigation = useNavigation();
  const config = useEnvironmentServerConfig(handle.target.environmentId);
  const selection = selectionOf(handle.value);
  const providerGroups = groupByProvider(
    buildSettingModelOptions(config, selection, handle.project, handle.field.models),
  );
  return (
    <ThreadSettingsPickerScreen
      environmentId={handle.target.environmentId}
      projectId={handle.project}
      cwd={null}
      providerGroups={providerGroups}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => undefined}
      // Saved as the web page saves a model: its instance, slug and options, nothing else.
      onSelectModel={(option) =>
        handle.set(
          createModelSelection(
            option.selection.instanceId,
            option.selection.model,
            option.selection.options,
          ) as unknown as Json,
        )
      }
      onUpdateOptionSelections={(options) => {
        if (selection !== null) {
          handle.set(
            createModelSelection(selection.instanceId, selection.model, options) as unknown as Json,
          );
        }
      }}
      runtimeMode={DEFAULT_RUNTIME_MODE}
      onUpdateRuntimeMode={() => undefined}
      isSetting
      onClose={() => navigation.goBack()}
    />
  );
}

export function WorkflowSettingsBranchRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  return (
    <WithField params={route.params}>{(handle) => <BranchPicker handle={handle} />}</WithField>
  );
}

function BranchPicker({ handle }: { readonly handle: FieldHandle }) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = handle.target;
  const project =
    useProjects().find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === handle.project,
    ) ?? null;
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query, 150);
  const branches = usePaginatedBranches({
    environmentId,
    cwd: project?.workspaceRoot ?? null,
    query: debouncedQuery,
  });
  // Local branches, then those only origin has, under the name the repository knows them by.
  const refs = branchNames(branches.refs).flatMap((name) => {
    const ref =
      branches.refs.find((candidate) => candidate.isRemote !== true && candidate.name === name) ??
      branches.refs.find(
        (candidate) => candidate.isRemote === true && candidate.name === `origin/${name}`,
      );
    return ref === undefined || !refSearchMatches(name, query.trim()) ? [] : [{ ...ref, name }];
  });
  // A saved branch the list hasn't shown stays a row, as on the web, until another is picked.
  const saved = typeof handle.value === "string" ? handle.value : null;
  const shown =
    saved !== null &&
    !refs.some((ref) => ref.name === saved) &&
    refSearchMatches(saved, query.trim())
      ? [{ name: saved, current: false, isDefault: false, worktreePath: null }, ...refs]
      : refs;
  return (
    <BranchPickerScreen
      title={handle.field.title}
      project={project}
      branches={shown}
      // None saved highlights none, not the checkout's current branch.
      selectedBranchName={saved ?? ""}
      query={query}
      onQueryChange={setQuery}
      loading={
        query.trim() !== debouncedQuery.trim() || (branches.isPending && branches.data === null)
      }
      error={
        project === null
          ? gt`The project isn't on this server, so its branches can't be listed.`
          : branches.error
      }
      refreshing={branches.isFetchingNextPage}
      hasMore={branches.data?.nextCursor != null}
      onRefresh={branches.refresh}
      onLoadMore={branches.loadNext}
      selectionDisabled={handle.locked}
      onSelect={(branch) => {
        void Haptics.selectionAsync();
        handle.set(branch.name);
        navigation.goBack();
      }}
    />
  );
}

export function WorkflowSettingsFolderRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  return (
    <WithField params={route.params}>{(handle) => <FolderPicker handle={handle} />}</WithField>
  );
}

/** Picks a folder first, where the target names none, and then what goes with it. */
function FolderPicker({ handle }: { readonly handle: FieldHandle }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { target, field, value } = handle;
  const saved = savedFolders(value);
  const [picked, setPicked] = useState<string | null>(null);
  const folder = target.folder ?? picked;
  const current = saved.find((each) => each.folder === folder);
  const [query, setQuery] = useState("");
  const settled = useDebouncedValue(query, 250);
  const unsaved = folder === null ? handle.first : null;
  const listed = useEnvironmentQuery(
    target.entry === null || unsaved !== null
      ? null
      : serverEnvironment.workflowSettingsChoices({
          environmentId: target.environmentId,
          input: {
            from: folder === null ? "folders" : "linked",
            settings: target.name,
            entry: target.entry,
            field: field.key,
            search: settled,
          },
        }),
  );
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search`,
    accessibilityLabel: gt`Search`,
    clearAccessibilityLabel: gt`Clear search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const choices = (listed.data?.choices ?? []).filter(
    (choice) => folder !== null || !saved.some((each) => each.folder === choice.value),
  );
  const problem =
    unsaved === null
      ? (listed.error ?? listed.data?.problem ?? null)
      : gt`Save the change to “${{ field: unsaved }}” first, then pick a folder.`;
  return (
    <SettingsScreen
      title={folder === null ? gt`Pick a folder` : (field.folders ?? field.title)}
      search={search}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: searchToolbarInset
            ? searchToolbarInset + 16
            : Math.max(insets.bottom, 16) + 16,
        }}
      >
        {folder === null ? null : (
          <Text className="px-2 pb-3 text-sm text-foreground-muted">
            <T>
              For <Var>{folderName(folder, m)}</Var>
            </T>
          </Text>
        )}
        {problem === null ? null : (
          <Text className="px-2 pb-3 text-sm text-foreground-muted">{problem}</Text>
        )}
        {current === undefined ? null : (
          <View className="pb-4">
            <SelectionRow
              title={gt`Remove this folder`}
              selected={false}
              disabled={handle.locked}
              isFirst
              isLast
              onPress={() => {
                void Haptics.selectionAsync();
                handle.set(withoutFolder(value, current.folder));
                navigation.goBack();
              }}
            />
          </View>
        )}
        {choices.length === 0 ? (
          problem === null ? (
            <Text className="p-5 text-center text-sm text-foreground-muted">
              {listed.data === null || settled !== query ? <T>Loading…</T> : <T>No matches</T>}
            </Text>
          ) : null
        ) : (
          <View>
            {choices.map((choice, index) => (
              <SelectionRow
                key={choice.value}
                title={folder === null ? folderName(choice.value, m) : choice.label}
                {...(choice.usedAt === undefined
                  ? {}
                  : {
                      subtitle: gt`Last used ${{ ago: formatRelativeTimeLabel(choice.usedAt, m) }}`,
                    })}
                selected={choice.value === current?.id}
                disabled={handle.locked}
                isFirst={index === 0}
                isLast={index === choices.length - 1}
                onPress={() => {
                  void Haptics.selectionAsync();
                  if (folder === null) {
                    setPicked(choice.value);
                    setQuery("");
                    return;
                  }
                  handle.set(withFolder(value, { folder, id: choice.value, name: choice.label }));
                  navigation.goBack();
                }}
              />
            ))}
          </View>
        )}
        {listed.data?.more === true ? (
          <Text className="px-2 pt-3 text-sm text-foreground-muted">
            <T>There are more. Search to find them.</T>
          </Text>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

export function WorkflowSettingsZoneRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  return <WithField params={route.params}>{(handle) => <ZonePicker handle={handle} />}</WithField>;
}

function ZonePicker({ handle }: { readonly handle: FieldHandle }) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const [query, setQuery] = useState("");
  const now = useNowMinuteMs();
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search`,
    accessibilityLabel: gt`Search`,
    clearAccessibilityLabel: gt`Clear search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const device = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const choices = zoneChoices(handle.field, handle.value, device, query, m);
  const used = typeof handle.value === "string" ? handle.value.trim() : null;
  return (
    <SettingsScreen title={handle.field.title} search={search}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={choices}
        keyExtractor={(choice) => choice.zone}
        extraData={`${used} ${now}`}
        estimatedItemSize={64}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: searchToolbarInset
            ? searchToolbarInset + 16
            : Math.max(insets.bottom, 16) + 16,
        }}
        ListEmptyComponent={
          <Text className="p-5 text-center text-sm text-foreground-muted">
            <T>No matches</T>
          </Text>
        }
        // A zone's time is worked out only for the rows on the screen.
        renderItem={({ item, index }) => (
          <View>
            {item.heading === null ? null : (
              <Text
                accessibilityRole="header"
                className="px-2 pt-5 pb-2 text-sm text-foreground-muted"
              >
                {item.heading}
              </Text>
            )}
            <SelectionRow
              title={zoneName(item.zone)}
              subtitle={[zoneTime(item.zone, now), ...item.whose]
                .filter((text) => text !== "")
                .join(" · ")}
              selected={item.zone === used}
              disabled={handle.locked}
              isFirst={index === 0 || item.heading !== null}
              isLast={index === choices.length - 1 || choices[index + 1]?.heading !== null}
              onPress={() => {
                void Haptics.selectionAsync();
                // The one in use stays as it is written.
                if (item.zone !== used) handle.set(item.zone);
                navigation.goBack();
              }}
            />
          </View>
        )}
      />
    </SettingsScreen>
  );
}

export function WorkflowSettingsChoicesRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  return (
    <WithField params={route.params}>{(handle) => <ChoicesPicker handle={handle} />}</WithField>
  );
}

function ChoicesPicker({ handle }: { readonly handle: FieldHandle }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { field } = handle;
  const fromTracker = field.from === "tracker-labels";
  const { known, problem } = useChoiceList(handle.target.environmentId, field, handle.project);
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: fromTracker ? gt`Search labels` : gt`Search`,
    accessibilityLabel: fromTracker ? gt`Search labels` : gt`Search`,
    clearAccessibilityLabel: gt`Clear search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const saved = Array.isArray(handle.value)
    ? handle.value.filter((item) => typeof item === "string")
    : [];
  const listed = known?.map((choice) => choice.value) ?? [];
  const label = (item: string) => known?.find((choice) => choice.value === item)?.label ?? item;
  // Saved values stay whether or not the list has them now.
  const items = [...new Set([...saved, ...listed])].filter((item) =>
    label(item).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const missing = missingChoices(saved, known, problem);
  return (
    <SettingsScreen title={field.title} search={search}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: searchToolbarInset
            ? searchToolbarInset + 16
            : Math.max(insets.bottom, 16) + 16,
        }}
      >
        {problem === null ? null : (
          <Text className="px-2 pb-3 text-sm text-foreground-muted">{problem}</Text>
        )}
        {missing.length > 0 ? (
          <Text className="px-2 pb-3 text-sm text-warning-foreground">
            <ChoicesGone fromTracker={fromTracker} />
          </Text>
        ) : null}
        {items.length === 0 ? (
          <Text className="p-5 text-center text-sm text-foreground-muted">
            {fromTracker ? <T>No labels</T> : <T>No matches</T>}
          </Text>
        ) : (
          <View>
            {items.map((item, index) => {
              const on = saved.includes(item);
              return (
                <SelectionRow
                  key={item}
                  role="checkbox"
                  title={missing.includes(item) ? gt`${{ value: item }} (not found)` : label(item)}
                  selected={on}
                  disabled={handle.locked}
                  isFirst={index === 0}
                  isLast={index === items.length - 1}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    handle.set(on ? saved.filter((other) => other !== item) : [...saved, item]);
                  }}
                />
              );
            })}
          </View>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
