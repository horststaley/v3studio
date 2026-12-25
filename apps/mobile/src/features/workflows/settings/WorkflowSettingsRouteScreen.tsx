import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  changedCount,
  fieldGroups,
  formKey,
  pickedEntry,
  problemsAt,
  sameValue,
  valueText,
  withEntry,
  withValue,
  type WorkflowSettingsJson as Json,
} from "@t3tools/client-runtime/workflow-settings";
import {
  EnvironmentId,
  type ProjectId,
  type WorkflowSettingsField,
  type WorkflowSettingsGroup,
  WorkflowSettingsError,
} from "@t3tools/contracts";
import { usePreventRemove, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, Var } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../../components/RelativeTime";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { cn } from "../../../lib/cn";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SelectRow } from "../../settings/components/SettingsRows";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { FieldControl, type FieldTarget } from "./WorkflowSettingsFields";
import { forgetSettingsDrafts, useSettingsDraft, useSettingsLeaving } from "./settingsDraft";

export type WorkflowSettingsParams = { readonly environmentId: string };

const isSettingsError = Schema.is(WorkflowSettingsError);
// The shared fields' menu id: native menus pass ids back as text, and an entry is never named so.
const SHARED = "t3:shared";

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
  usePreventRemove(leaving !== null, ({ data }) => {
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
          navigation.dispatch(data.action);
        },
      },
    ]);
  });
  return (
    <SettingsScreen title={gt`Workflow settings`} guardBack={leaving !== null}>
      {groups === null ? (
        query.error === null ? (
          <Text className="p-5 text-base text-foreground-muted">
            <T>Loading workflow settings…</T>
          </Text>
        ) : (
          <EmptyState
            variant="plain"
            title={gt`Workflow settings could not be read`}
            detail={query.error}
          />
        )
      ) : groups.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No workflow has settings`}
          detail={gt`A workflow file that declares settings with T3.settings gets its form here.`}
        />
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
          {groups.map((group) => (
            // New values on the server, a version or what the files give, start the form again.
            <GroupForm
              key={`${group.declaration.name}@${group.version}:${formKey(group)}`}
              environmentId={environmentId}
              group={group}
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
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
}) {
  const gt = useGT();
  const { declaration } = group;
  const { draft, update } = useSettingsDraft(environmentId, group);
  // Counted up by Discard, so each control starts again from the saved value.
  const [discards, setDiscards] = useState(0);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const busy = draft.saving || (draft.made !== null && group.version < draft.made);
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
  const names = Object.keys(draft.values.entries).sort();
  const hasShared = declaration.shared.length > 0;
  const picked = pickedEntry(names, draft.entry, hasShared);
  const shownShared = picked === null;
  const changed = changedCount(declaration, group.values, draft.values);

  const fail = (error: unknown) => {
    if (isSettingsError(error)) {
      update((current) => ({ ...current, problems: error.problems }));
      Dialog.alert(gt`Nothing was saved`, error.message);
      return;
    }
    Dialog.alert(gt`Nothing was saved`, error instanceof Error ? error.message : String(error));
  };
  const saveNow = async () => {
    if (acting.current || busy || changed === 0) return;
    acting.current = true;
    update((current) => ({ ...current, saving: true }));
    const result = await save({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, values: draft.values },
    });
    acting.current = false;
    if (result._tag === "Failure") {
      update((current) => ({ ...current, saving: false }));
      if (!isAtomCommandInterrupted(result)) fail(squashAtomCommandFailure(result));
      return;
    }
    update((current) => ({ ...current, saving: false, made: result.value.version, problems: [] }));
  };
  const undoNow = async (version: number) => {
    if (acting.current || busy) return;
    acting.current = true;
    update((current) => ({ ...current, saving: true }));
    const result = await undo({
      environmentId,
      input: { name: declaration.name, baseVersion: group.version, version },
    });
    acting.current = false;
    update((current) => ({
      ...current,
      saving: false,
      ...(result._tag === "Success" ? { made: result.value.version } : {}),
    }));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      fail(squashAtomCommandFailure(result));
    }
  };

  const shownEntry = shownShared ? undefined : draft.values.entries[picked];
  const savedEntry = shownShared ? undefined : group.values.entries[picked];
  const fields = shownShared ? declaration.shared : declaration.fields;
  const values = shownShared ? draft.values.shared : (shownEntry?.values ?? {});
  const savedValues = shownShared ? group.values.shared : (savedEntry?.values ?? {});
  const where = shownShared ? null : picked;
  const projectOf = (field: WorkflowSettingsField) => {
    const project = field.project === undefined ? undefined : values[field.project];
    return typeof project === "string" ? (project as ProjectId) : null;
  };
  const setValue = (key: string, value: Json | undefined) =>
    update((current) => ({
      ...current,
      values: shownShared
        ? { ...current.values, shared: withValue(current.values.shared, key, value) }
        : withEntry(current.values, picked, (entry) => ({
            ...entry,
            values: withValue(entry.values, key, value),
          })),
    }));
  const problemLines = [
    ...problemsAt(draft.problems, where, null),
    ...(shownShared ? [] : problemsAt(draft.problems, null, null)),
  ];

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
          value={shownShared ? gt`Shared` : picked}
          actions={[
            ...names.map((name) => ({
              id: name,
              title: draft.values.entries[name]?.on === false ? gt`${{ name }} (off)` : name,
              state: name === picked ? ("on" as const) : undefined,
            })),
            ...(hasShared
              ? [
                  {
                    id: SHARED,
                    title: gt`Shared`,
                    state: shownShared ? ("on" as const) : undefined,
                  },
                ]
              : []),
          ]}
          onSelect={(id) => update((current) => ({ ...current, entry: id === SHARED ? "" : id }))}
        />
        {shownShared || shownEntry === undefined ? null : (
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              <T>Starts runs</T>
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Starts runs`}
              value={shownEntry.on}
              disabled={!canSave || busy}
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
      <Text className="px-1 text-sm text-foreground-muted">
        {group.runsUnderWay > 0 ? (
          <T>
            Runs under way (<Var>{group.runsUnderWay}</Var>) keep the settings they started with. A
            change applies to runs that start after you save.
          </T>
        ) : (
          <T>
            A change applies to runs that start after you save. Runs keep what they started with.
          </T>
        )}
      </Text>
      {shownEntry !== undefined && !shownEntry.on ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>Turned off: no new runs start for it. Its settings are kept.</T>
        </Text>
      ) : null}
      {problemLines.map((problem) => (
        <Text key={problem.message} className="px-1 text-sm text-danger-foreground">
          {problem.message}
        </Text>
      ))}

      {fieldGroups(fields).map(({ group: title, fields: grouped }) => (
        <SettingsSection key={title ?? ""} title={title ?? declaration.title}>
          {grouped.map((field, index) => {
            const target: FieldTarget = {
              environmentId,
              name: declaration.name,
              entry: where,
              field: field.key,
            };
            return (
              <FieldBlock
                // Per entry, so a control's own state never carries over to another entry.
                key={`${discards}/${where ?? ""}/${field.key}`}
                first={index === 0}
                field={field}
                value={values[field.key]}
                saved={savedValues[field.key]}
                problems={problemsAt(draft.problems, where, field.key).map(
                  (problem) => problem.message,
                )}
              >
                <FieldControl
                  target={target}
                  field={field}
                  value={values[field.key]}
                  project={projectOf(field)}
                  disabled={!canSave || busy || field.confirm}
                  onChange={(value) => setValue(field.key, value)}
                />
              </FieldBlock>
            );
          })}
        </SettingsSection>
      ))}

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

      <History
        group={group}
        busy={busy || !canSave}
        onUndo={(version) =>
          Dialog.alert(
            gt`Undo version ${{ version }}?`,
            gt`What that version changed is set back, as a new version. Later changes stay.`,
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

function FieldBlock({
  field,
  value,
  saved,
  problems,
  first,
  children,
}: {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly saved: Json | undefined;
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
  if (field.confirm) {
    notes.push({
      key: "confirm",
      text: gt`Read only. A change here loosens a check, so it waits for your confirmation at the warden. Until the app can ask for that, change it in the workflow's files on the server.`,
    });
  }
  if (field.help) notes.push({ key: "help", text: field.help });
  if (shownDefault !== null && field.kind !== "long-text") {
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
  group,
  busy,
  onUndo,
}: {
  readonly group: WorkflowSettingsGroup;
  readonly busy: boolean;
  readonly onUndo: (version: number) => void;
}) {
  const gt = useGT();
  const fields = new Map(
    [...group.declaration.shared, ...group.declaration.fields].map((field) => [field.key, field]),
  );
  const describe = (change: WorkflowSettingsGroup["history"][number]["changes"][number]) => {
    const where = change.entry === null ? "" : `${change.entry}: `;
    if (change.field === null) {
      return change.before === undefined
        ? gt`${{ where }}added`
        : change.after === undefined
          ? gt`${{ where }}removed`
          : change.after === false
            ? gt`${{ where }}turned off`
            : gt`${{ where }}turned on`;
    }
    const field = fields.get(change.field);
    const title = field?.title ?? change.field;
    if (field === undefined || field.kind === "long-text")
      return gt`${{ where }}${{ title }} edited`;
    // valueText leaves a switch to its caller.
    const text = (value: Json | undefined) =>
      field.kind === "switch" && typeof value === "boolean"
        ? value
          ? gt`on`
          : gt`off`
        : (valueText(field, value) ?? gt`none`);
    const before = text(change.before);
    const after = text(change.after);
    return gt`${{ where }}${{ title }}: ${{ before }} → ${{ after }}`;
  };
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
              {` · ${version.savedBy}${version.note ? ` · ${version.note}` : ""}`}
            </Text>
            {version.changes.map((change) => (
              <Text
                key={`${change.entry ?? ""}/${change.field ?? ""}`}
                className="text-sm text-foreground"
              >
                {describe(change)}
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
