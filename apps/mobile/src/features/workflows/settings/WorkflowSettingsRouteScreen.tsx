import { useAtomValue } from "@effect/atom-react";
import { PROJECT_SETTINGS } from "@t3tools/client-runtime/project-setup";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  changedCount,
  changeLines,
  fieldGroups,
  foldedNotes,
  foundFor,
  isEmptyText,
  newEntry,
  newEntryProblem,
  pickedEntry,
  type PlacedField,
  neededOnServer,
  placedFields,
  placedValue,
  problemsAt,
  sameValue,
  type SettingsNames,
  settingsNames,
  shownFields,
  startsOpen,
  valueText,
  versionText,
  waitingEntries,
  withEntry,
  withField,
  type WorkflowSettingsJson as Json,
  zoneText,
} from "@t3tools/client-runtime/workflow-settings";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  type WorkflowSettingsField,
  type WorkflowSettingsGroup,
  type WorkflowSettingsOutside,
  WorkflowSettingsError,
} from "@t3tools/contracts/workflowSettings";
import { usePreventRemove, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../../components/EnvironmentMachineSymbol";
import { RelativeTime } from "../../../components/RelativeTime";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ScreenNotice } from "../../../components/ui/ScreenNotice";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { cn } from "../../../lib/cn";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { saveMobilePreferences } from "../../../state/preferences";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { ListMenuPill } from "../../layout/workspace/ListFilterMenu";
import { useWorkspaceMenusInPage } from "../../layout/workspace/useSystemWorkspaceTabBar";
import { SelectRow } from "../../settings/components/SettingsRows";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { FieldControl } from "./WorkflowSettingsFields";
import { MoreSettings } from "./WorkflowSettingsMore";
import {
  basisOf,
  busyOf,
  forgetSettingsDrafts,
  useSettingsDraft,
  useSettingsLeaving,
} from "./settingsDraft";
import { workflowSettingsServers } from "./workflowSettingsServer.logic";

export type WorkflowSettingsParams = {
  readonly environmentId: string;
  /** The entry the settings open on; the first when none is named. */
  readonly entry?: string;
};

const isSettingsError = Schema.is(WorkflowSettingsError);

/** The settings the workflow files on a server declare, each drawn as a form from its fields. */
export function WorkflowSettingsRouteScreen({ route }: StaticScreenProps<WorkflowSettingsParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const query = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
  );
  const groups = query.data?.groups ?? null;
  const leaving = useSettingsLeaving(environmentId, groups);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the forms' drafts go with the screen, so the next visit starts from the server's values
  useEffect(() => () => forgetSettingsDrafts(environmentId), [environmentId]);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the server on screen as the last used; a tap can still be cancelled by the unsaved-changes prompt
  useEffect(() => {
    void savePreferences({ workflowSettingsEnvironmentId: environmentId });
  }, [environmentId, savePreferences]);
  const confirmLeaving = (leave: () => void) => {
    if (leaving === null) return leave();
    if (leaving === "saving") {
      Dialog.alert(gt`Saving settings`, gt`Wait for the settings to finish saving before leaving.`);
      return;
    }
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => {
          forgetSettingsDrafts(environmentId);
          leave();
        },
      },
    ]);
  };
  usePreventRemove(leaving !== null, ({ data }) =>
    confirmLeaving(() => navigation.dispatch(data.action)),
  );
  const { environments } = useEnvironments();
  const servers = workflowSettingsServers(environments);
  const server = environments.find((entry) => entry.environmentId === environmentId);
  const switchTo = (next: EnvironmentId) =>
    confirmLeaving(() => navigation.setParams({ environmentId: next, entry: undefined }));
  const canSwitch = servers.some((entry) => entry.environmentId !== environmentId);
  const machineKind = resolveEnvironmentMachineKind(server?.serverConfig ?? null);
  const serverMenu: AppBarMenu = {
    title: gt`Environment`,
    icon: "line.3.horizontal.decrease",
    items: servers.map((entry) => ({
      id: entry.environmentId,
      title: entry.label,
      icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)],
      subtitle: entry.displayUrl ?? undefined,
      selected: entry.environmentId === environmentId,
      onPress: () => {
        if (entry.environmentId !== environmentId) switchTo(entry.environmentId);
      },
    })),
  };
  const menusInPage = useWorkspaceMenusInPage();
  const serverLabel = server?.label ?? serverMenu.title;
  const serverName =
    menusInPage && canSwitch ? (
      <View className="flex-row">
        <ListMenuPill
          label={serverLabel}
          accessibilityLabel={gt`${{ label: serverMenu.title }}, ${{ value: serverLabel }}`}
          selectionIcon={ENVIRONMENT_MACHINE_SYMBOLS[machineKind]}
          items={serverMenu.items}
        />
      </View>
    ) : environments.length > 1 && server ? (
      <View className="flex-row items-center gap-2 px-1">
        <EnvironmentMachineSymbol
          kind={machineKind}
          size={18}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="min-w-0 flex-1 text-base text-foreground-muted" numberOfLines={1}>
          {server.label}
        </Text>
      </View>
    ) : null;
  return (
    <SettingsScreen
      title={gt`Workflow settings`}
      guardBack={leaving !== null}
      menus={canSwitch && !menusInPage ? [serverMenu] : undefined}
    >
      {!groups?.length ? (
        <ScreenNotice>
          {serverName === null ? null : <View className="px-5 pt-4">{serverName}</View>}
          {groups !== null ? (
            <EmptyState
              variant="plain"
              title={gt`No workflow has settings`}
              detail={gt`A workflow file that declares settings with T3.settings gets its form here.`}
            />
          ) : query.error === null ? (
            <Text className="p-5 text-base text-foreground-muted">
              <T>Loading workflow settings…</T>
            </Text>
          ) : (
            <EmptyState
              variant="plain"
              title={gt`Workflow settings could not be read`}
              detail={query.error}
            />
          )}
        </ScreenNotice>
      ) : (
        <ScreenScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-8 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {serverName}
          {groups.map((group) => (
            // New values on the server, a version or what the files give, start the form again.
            <GroupForm
              key={`${environmentId}/${group.declaration.name}@${basisOf(group)}`}
              environmentId={environmentId}
              group={group}
              asked={route.params.entry ?? null}
            />
          ))}
        </ScreenScrollView>
      )}
    </SettingsScreen>
  );
}

function GroupForm({
  environmentId,
  group,
  asked,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  /** The entry shown until another is picked. */
  readonly asked: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const projects = useProjects();
  const { declaration } = group;
  const { draft, update, answer } = useSettingsDraft(environmentId, group);
  // Counted up by Discard, so each control starts again from the saved value.
  const [discards, setDiscards] = useState(0);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const busy = busyOf(draft, group);
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.saveWorkflowSettings, {
    label: "workflow settings save",
    reportFailure: false,
  });
  const undo = useAtomCommand(serverEnvironment.undoWorkflowSettings, {
    label: "workflow settings undo",
    reportFailure: false,
  });
  const titleOf = (id: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)?.title;
  const called = settingsNames(group, draft.values.entries, titleOf);
  const names = Object.keys(draft.values.entries).sort((a, b) =>
    called.entry(a).localeCompare(called.entry(b)),
  );
  const picked = pickedEntry(names, draft.entry ?? asked);
  const placed = shownFields(
    placedFields(declaration, picked),
    group.values,
    draft.values,
    draft.problems,
    group.outside,
  );
  const changed = changedCount(declaration, group.values, draft.values);
  const waiting = waitingEntries(group, draft.values);

  const fail = (error: unknown) => {
    if (isSettingsError(error)) {
      answer((current) => ({ ...current, problems: error.problems }));
      Dialog.alert(gt`Nothing was saved`, error.message);
      return;
    }
    Dialog.alert(gt`Nothing was saved`, error instanceof Error ? error.message : String(error));
  };
  const saveNow = async () => {
    if (acting.current || busy || changed === 0) return;
    acting.current = true;
    update((current) => ({ ...current, saving: true, carried: null }));
    const result = await save({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, values: draft.values },
    });
    acting.current = false;
    if (result._tag === "Failure") {
      answer((current) => ({ ...current, saving: false }));
      if (!isAtomCommandInterrupted(result)) fail(squashAtomCommandFailure(result));
      return;
    }
    answer((current) => ({ ...current, saving: false, made: result.value.version, problems: [] }));
  };
  const undoNow = async (version: number) => {
    if (acting.current || busy) return;
    acting.current = true;
    update((current) => ({ ...current, saving: true, carried: null }));
    const result = await undo({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, version },
    });
    acting.current = false;
    answer((current) => ({
      ...current,
      saving: false,
      ...(result._tag === "Success" ? { made: result.value.version } : {}),
    }));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      fail(squashAtomCommandFailure(result));
    }
  };

  const shownEntry = picked === null ? undefined : draft.values.entries[picked];
  const savedEntry = picked === null ? undefined : group.values.entries[picked];
  const shownWaiting = picked !== null && waiting.has(picked);
  // Only an entry added in the app can be taken out here: the files bring back one they list.
  const removable = picked !== null && (shownWaiting || savedEntry === undefined);
  const noun = declaration.entryNoun;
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
    Dialog.prompt({
      title: gt`Add ${{ noun: noun ?? "" }}`,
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
  const removeEntry = (name: string) =>
    update((current) => ({
      ...current,
      entry: null,
      values: {
        ...current.values,
        entries: Object.fromEntries(
          Object.entries(current.values.entries).filter(([other]) => other !== name),
        ),
      },
    }));
  /** The values beside a field: those of its entry, or the shared ones. */
  const valuesAt = (at: string | null) =>
    at === null ? draft.values.shared : (draft.values.entries[at]?.values ?? {});
  const projectOf = ({ entry: at, field }: PlacedField) => {
    const project = field.project === undefined ? undefined : valuesAt(at)[field.project];
    return typeof project === "string" ? (project as ProjectId) : null;
  };
  const zoneOf = ({ entry: at, field }: PlacedField) =>
    zoneText(field, at === null ? declaration.shared : declaration.fields, valuesAt(at), m);
  const folded = foldedNotes(placed.more, group.values, draft.values, draft.problems);
  const moreOpen = draft.more ?? startsOpen(folded.notes);
  const problemLines = [
    ...problemsAt(draft.problems, picked, null),
    ...(picked === null ? [] : problemsAt(draft.problems, null, null)),
  ];
  const sectionsOf = (listed: ReadonlyArray<PlacedField>) =>
    [...(picked === null ? [] : [picked]), null].flatMap((at) =>
      fieldGroups(listed.filter((one) => one.entry === at).map(({ field }) => field)).map(
        ({ group: title, fields }) => ({
          at,
          title: title ?? (at === null && picked !== null ? gt`Shared by all` : declaration.title),
          fields,
        }),
      ),
    );
  const sections = (listed: ReadonlyArray<PlacedField>) =>
    sectionsOf(listed).map(({ at, title, fields }) => (
      <SettingsSection key={`${at ?? ""}/${title}`} title={title}>
        {fields.map((field, index) => {
          const one = { entry: at, field };
          const value = placedValue(draft.values, one);
          const saved = placedValue(group.values, one);
          const target = { environmentId, name: declaration.name, entry: at, field: field.key };
          const problems = problemsAt(draft.problems, at, field.key).map(
            (problem) => problem.message,
          );
          return field.kind === "long-text" ? (
            <BriefRow
              key={field.key}
              first={index === 0}
              field={field}
              value={value}
              changed={!sameValue(value, saved)}
              problems={problems}
              onOpen={() => {
                update((current) => ({ ...current, more: current.more ?? (moreOpen || null) }));
                navigation.navigate("WorkflowSettingsBrief", target);
              }}
            />
          ) : (
            <FieldBlock
              // Per entry, so a control's own state never carries over to another entry.
              key={`${discards}/${at ?? ""}/${field.key}`}
              first={index === 0}
              field={field}
              value={value}
              saved={saved}
              zone={zoneOf(one)}
              problems={problems}
            >
              <FieldControl
                target={target}
                field={field}
                value={value}
                project={projectOf(one)}
                found={foundFor(group, at, field, draft.values)}
                disabled={!canSave || busy || field.confirm}
                onChange={(next) =>
                  update((current) => ({
                    ...current,
                    // Open for what was missing or wrong, it stays so once that is put right.
                    more: current.more ?? (moreOpen || null),
                    values: withField(current.values, at, field.key, next),
                  }))
                }
              />
            </FieldBlock>
          );
        })}
      </SettingsSection>
    ));
  const moreSections = sectionsOf(placed.more);

  return (
    <View className="gap-5">
      <View className="gap-1 px-1">
        <Text textRole="headline" className="text-foreground">
          {declaration.title}
        </Text>
        {declaration.description ? (
          <Text className="text-sm text-foreground-muted">{declaration.description}</Text>
        ) : null}
      </View>
      <SettingsSection>
        <SelectRow
          label={gt`Settings for`}
          value={picked === null ? gt`None` : called.entry(picked)}
          actions={names.map((name) => ({
            id: name,
            title: waiting.has(name)
              ? gt`${{ name: called.entry(name) }} (waiting)`
              : draft.values.entries[name]?.on === false
                ? gt`${{ name: called.entry(name) }} (off)`
                : called.entry(name),
            state: name === picked ? ("on" as const) : undefined,
          }))}
          onSelect={(id) => update((current) => ({ ...current, entry: id }))}
        />
        {picked === null || shownEntry === undefined ? null : (
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              <T>Starts runs</T>
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Starts runs`}
              value={shownEntry.on}
              disabled={!canSave || busy || (shownWaiting && !shownEntry.on)}
              onValueChange={(on) =>
                update((current) => ({
                  ...current,
                  values: withEntry(current.values, picked, (entry) => ({ ...entry, on })),
                }))
              }
            />
          </View>
        )}
      </SettingsSection>
      {noun === undefined && !removable ? null : (
        <View className="flex-row flex-wrap gap-3">
          {noun === undefined ? null : (
            <Button
              tone="secondary"
              disabled={declaration.name !== PROJECT_SETTINGS && (!canSave || busy)}
              label={
                declaration.name === PROJECT_SETTINGS ? gt`Set up a project` : gt`Add ${{ noun }}`
              }
              onPress={() =>
                declaration.name === PROJECT_SETTINGS
                  ? navigation.navigate("WorkflowSettingsSetup", { environmentId })
                  : askName("")
              }
            />
          )}
          {removable && picked !== null ? (
            <Button
              tone="secondary"
              disabled={!canSave || busy}
              label={gt({ context: "take a workflow project out of the settings" })`Remove`}
              onPress={() => removeEntry(picked)}
            />
          ) : null}
        </View>
      )}
      {group.runsUnderWay === 0 && changed === 0 ? null : (
        <Text className="px-1 text-sm text-foreground-muted">
          {group.runsUnderWay > 0 ? (
            <T>
              Runs under way (<Var>{group.runsUnderWay}</Var>) keep the settings they started with.
              A change applies to runs that start after you save.
            </T>
          ) : (
            <T>
              A change applies to runs that start after you save. Runs keep what they started with.
            </T>
          )}
        </Text>
      )}
      {shownWaiting && group.waiting !== undefined ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>
            It stays off until the server has it on its list. Its read-only settings come from there
            too.
          </T>
        </Text>
      ) : shownEntry !== undefined && !shownEntry.on ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>Turned off: no new runs start for it. Its settings are kept.</T>
        </Text>
      ) : null}
      {problemLines.map((problem) => (
        <Text key={problem.message} className="px-1 text-sm text-danger-foreground">
          {problem.message}
        </Text>
      ))}

      {picked === null || group.outside === undefined ? null : (
        <BeforeItRuns outside={group.outside} entry={picked} saved={savedEntry !== undefined} />
      )}

      {sections(placed.first)}
      {placed.more.length === 0 ? null : (
        <MoreSettings
          open={moreOpen}
          onToggle={() => update((current) => ({ ...current, more: !moreOpen }))}
          groups={moreSections.map(({ title }) => title)}
          notes={folded.notes}
          others={folded.others}
          sharedTitle={gt`Shared by all`}
          zoneOf={zoneOf}
          names={called}
        >
          {sections(placed.more)}
        </MoreSettings>
      )}

      <View className="gap-3">
        <Button
          tone="primary"
          fullWidth
          loading={busy}
          disabled={changed === 0 || busy || !canSave}
          onPress={() => void saveNow()}
          label={gt`${plural(
            { changed },
            {
              "=0": "Save",
              one: part`Save ${{ changed }} change`,
              other: part`Save ${{ changed }} changes`,
            },
          )}`}
        />
        <Button
          tone="secondary"
          fullWidth
          disabled={changed === 0 || busy}
          label={gt`Discard`}
          onPress={() => {
            update((current) => ({ ...current, values: group.values, problems: [] }));
            setDiscards((count) => count + 1);
          }}
        />
      </View>

      {group.outside === undefined ? null : <Outside outside={group.outside} entry={picked} />}

      <History
        environmentId={environmentId}
        group={group}
        // The saved ones: an edit not saved yet renames nothing that was.
        called={settingsNames(group, group.values.entries, titleOf)}
        busy={busy || !canSave}
        onUndo={(version) =>
          Dialog.alert(
            gt`Undo version ${{ version }}?`,
            gt`Each setting that version changed goes back to what it was before it, even if a later version changed it too. Later changes to other settings stay. The undo is saved as a new version.`,
            [
              { text: gt`Cancel`, style: "cancel" },
              {
                text: gt({ context: "set back what one saved change did" })`Undo`,
                onPress: () => void undoNow(version),
              },
            ],
          )
        }
      />
    </View>
  );
}

/** What an entry still needs on the server, or no one can tell from here; nothing when all is there. */
function BeforeItRuns({
  outside,
  entry,
  saved,
}: {
  readonly outside: WorkflowSettingsOutside;
  readonly entry: string;
  readonly saved: boolean;
}) {
  const gt = useGT();
  const items = neededOnServer(outside, entry);
  if (items.length === 0 && saved) return null;
  return (
    <SettingsSection title={gt`Before it can run`}>
      {items.length === 0 ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Save it to see what it needs on the server.</T>
        </Text>
      ) : (
        items.map((item, index) => (
          <View
            key={item.label}
            className={cn(
              "gap-0.5 px-4 py-3",
              index === 0 ? undefined : "border-t border-border-subtle",
            )}
          >
            <Text
              className={cn(
                "text-sm",
                item.done === false ? "text-warning-foreground" : "text-foreground-muted",
              )}
            >
              {item.done === false
                ? gt({ context: "a checklist item still to do" })`To do`
                : gt({
                    context: "a checklist item the app can't check",
                  })`Can't be checked from here`}
            </Text>
            <Text textRole="body" className="text-foreground">
              {item.label}
            </Text>
            {item.how === undefined ? null : (
              <Text className="text-sm text-foreground-muted">{item.how}</Text>
            )}
          </View>
        ))
      )}
      {items.length === 0 || outside.guide === undefined ? null : (
        <GuideRow guide={outside.guide} />
      )}
    </SettingsSection>
  );
}

function GuideRow({ guide }: { readonly guide: NonNullable<WorkflowSettingsOutside["guide"]> }) {
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => void tryOpenExternalUrl(guide.url)}
      className="border-t border-border-subtle px-4 py-3 active:opacity-70"
    >
      <Text className="text-sm text-primary-text">{guide.title}</Text>
    </Pressable>
  );
}

/** What the workflow says is set outside the app, read-only: an entry's values, then all entries'. */
function Outside({
  outside,
  entry,
}: {
  readonly outside: WorkflowSettingsOutside;
  readonly entry: string | null;
}) {
  const own = entry === null ? [] : (outside.entries[entry]?.items ?? []);
  const items = [...own, ...outside.shared];
  // Once on the page: what an entry still needs links it too.
  const guide = neededOnServer(outside, entry).length > 0 ? undefined : outside.guide;
  const change = outside.guide === undefined && outside.change !== "" ? outside.change : undefined;
  if (
    outside.problem === null &&
    items.length === 0 &&
    guide === undefined &&
    change === undefined
  ) {
    return null;
  }
  return (
    <SettingsSection title={outside.title} {...(change === undefined ? {} : { footer: change })}>
      {outside.problem === null ? null : (
        <Text className="px-4 py-3 text-sm text-warning-foreground">{outside.problem}</Text>
      )}
      {items.map((item, index) => (
        <View
          key={item.label}
          className={cn(
            "gap-0.5 px-4 py-3",
            index === 0 && outside.problem === null ? undefined : "border-t border-border-subtle",
          )}
        >
          <Text className="text-sm text-foreground-muted">{item.label}</Text>
          <Text textRole="body" className="text-foreground">
            {item.value}
          </Text>
        </View>
      ))}
      {guide === undefined ? null : <GuideRow guide={guide} />}
    </SettingsSection>
  );
}

/** A long text as one row: its name and what it is for. It opens on its own page. */
function BriefRow({
  field,
  value,
  changed,
  problems,
  first,
  onOpen,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly changed: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly first: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onOpen}
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70",
        first ? undefined : "border-t border-border-subtle",
      )}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground">
          {field.title}
        </Text>
        {changed ? (
          <Text className="text-sm text-warning-foreground">
            <T context="a setting edited and not saved yet">Changed</T>
          </Text>
        ) : null}
        {field.confirm ? (
          <Text className="text-sm text-foreground-muted">
            <T context="a setting the app cannot change">Read only</T>
          </Text>
        ) : null}
        {field.help ? <Text className="text-sm text-foreground-muted">{field.help}</Text> : null}
        {isEmptyText(value) ? (
          <Text className="text-sm text-foreground-secondary">
            <T context="a long text with nothing in it">Empty</T>
          </Text>
        ) : null}
        {problems.map((problem) => (
          <Text key={problem} className="text-sm text-danger-foreground">
            {problem}
          </Text>
        ))}
      </View>
      <SymbolView
        name="chevron.right"
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </Pressable>
  );
}

export function FieldBlock({
  field,
  value,
  saved,
  zone,
  problems,
  first,
  children,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly saved: Json | undefined;
  /** For a time of day: the zone it is in. */
  readonly zone: string | null;
  readonly problems: ReadonlyArray<string>;
  readonly first: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const shownDefault = field.default === undefined ? null : valueText(field, field.default);
  const notes: Array<{ readonly key: string; readonly text: string; readonly tone?: string }> = [];
  if (!sameValue(value, saved)) {
    notes.push({
      key: "changed",
      text: gt({ context: "a setting edited and not saved yet" })`Changed`,
      tone: "text-warning-foreground",
    });
  }
  if (zone !== null) notes.push({ key: "zone", text: zone, tone: "text-foreground" });
  if (field.confirm) {
    notes.push({
      key: "confirm",
      text: gt`Read only. A change here loosens a check, so it needs your confirmation. Until the app can ask for that, change it in the workflow's files on the server.`,
    });
  }
  if (field.help) notes.push({ key: "help", text: field.help });
  if (sameValue(value, field.default)) {
    // Nothing to compare with.
  } else if (shownDefault !== null) {
    notes.push({ key: "default", text: gt`Default: ${{ value: shownDefault }}` });
  } else if (field.kind === "switch" && field.default !== undefined) {
    notes.push({
      key: "default",
      text: field.default === true ? gt`Default: on` : gt`Default: off`,
    });
  }
  for (const problem of problems) {
    notes.push({ key: `problem:${problem}`, text: problem, tone: "text-danger-foreground" });
  }
  return (
    <View className={first ? undefined : "border-t border-border-subtle"}>
      {children}
      {notes.length === 0 ? null : (
        <View className="gap-1 px-4 pb-3">
          {notes.map((note) => (
            <Text key={note.key} className={cn("text-sm text-foreground-muted", note.tone)}>
              {note.text}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

function History({
  environmentId,
  group,
  called,
  busy,
  onUndo,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  readonly called: SettingsNames;
  readonly busy: boolean;
  readonly onUndo: (version: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = useEnvironmentServerConfig(environmentId)?.providers ?? [];
  return (
    <SettingsSection title={gt`History`}>
      {group.history.length === 0 ? (
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Nothing was saved yet. The settings shown are the workflow's own.</T>
        </Text>
      ) : (
        group.history.map((version, index) => (
          <View
            key={version.version}
            className={cn("gap-1 px-4 py-3", index === 0 ? null : "border-t border-border-subtle")}
          >
            <Text className="text-xs text-foreground-muted">
              <RelativeTime timestamp={version.savedAt} />
              {` · ${versionText(version)}`}
            </Text>
            {version.changes
              .flatMap((change) => changeLines(group.declaration, change, providers, m, called))
              .map((line) => (
                <Text key={line} className="text-sm text-foreground">
                  {line}
                </Text>
              ))}
            {version.version > 1 && version.changes.length > 0 ? (
              <View className="self-start pt-1">
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={busy}
                  label={gt({ context: "set back what one saved change did" })`Undo`}
                  accessibilityLabel={gt`Undo version ${{ version: version.version }}`}
                  onPress={() => onUndo(version.version)}
                />
              </View>
            ) : null}
          </View>
        ))
      )}
    </SettingsSection>
  );
}
