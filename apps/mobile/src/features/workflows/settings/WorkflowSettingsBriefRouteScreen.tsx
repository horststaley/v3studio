import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  lostBlanks,
  problemsAt,
  savedAlone,
  settingsNames,
  withField,
} from "@t3tools/client-runtime/workflow-settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type WorkflowSettingsField,
  type WorkflowSettingsGroup,
  WorkflowSettingsError,
} from "@t3tools/contracts/workflowSettings";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, Var } from "gt-react-native";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../../components/ui/KeyboardSheetBody";
import { ScreenNotice } from "../../../components/ui/ScreenNotice";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { cn } from "../../../lib/cn";
import { useProjects } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { SettingsSection } from "../../settings/components/SettingsSection";
import type { FieldTarget } from "./WorkflowSettingsFields";
import { busyOf, useSettingsDraft } from "./settingsDraft";

const isSettingsError = Schema.is(WorkflowSettingsError);

/** The text being edited, held by the screen so nothing the server sends can drop it. */
type BriefEdit = {
  /** The saved text the edit started from. */
  readonly base: string;
  readonly text: string;
  readonly saving: boolean;
  /** The version its save made. Until the server lists it, the text shown is this one. */
  readonly made: number | null;
};

/** One brief on a screen of its own: its text to read or edit, and the blanks the app fills in. */
export function WorkflowSettingsBriefRouteScreen({ route }: StaticScreenProps<FieldTarget>) {
  const { name, entry, field: key } = route.params;
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const gt = useGT();
  const navigation = useNavigation();
  const [edit, setEdit] = useState<BriefEdit | null>(null);
  const saving = edit?.saving === true;
  const unsaved = edit !== null && edit.made === null && edit.text !== edit.base;
  usePreventRemove(saving || unsaved, ({ data }) => {
    if (saving) {
      Dialog.alert(gt`Saving settings`, gt`Wait for the settings to finish saving before leaving.`);
      return;
    }
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => {
          setEdit(null);
          navigation.dispatch(data.action);
        },
      },
    ]);
  });
  const query = useEnvironmentQuery(
    serverEnvironment.workflowSettings({ environmentId, input: {} }),
  );
  const listed = query.data?.groups.find(({ declaration }) => declaration.name === name);
  // The last one listed stays while the server is away, so the text on screen does too.
  const [known, setKnown] = useState(listed);
  if (listed !== undefined && listed !== known) setKnown(listed);
  const group = listed ?? known;
  const declared = entry === null ? group?.declaration.shared : group?.declaration.fields;
  const field = declared?.find((candidate) => candidate.key === key);
  return (
    <SettingsScreen title={field?.title ?? ""} guardBack={saving || unsaved}>
      {group === undefined || field === undefined ? (
        <ScreenNotice>
          <Text className="p-5 text-base text-foreground-muted">
            <T>This setting is no longer here. Go back to see the settings as they are now.</T>
          </Text>
        </ScreenNotice>
      ) : (
        <Brief
          environmentId={environmentId}
          group={group}
          entry={entry}
          field={field}
          edit={edit}
          setEdit={setEdit}
        />
      )}
    </SettingsScreen>
  );
}

function Brief({
  environmentId,
  group,
  entry,
  field,
  edit,
  setEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: WorkflowSettingsGroup;
  readonly entry: string | null;
  readonly field: WorkflowSettingsField;
  readonly edit: BriefEdit | null;
  readonly setEdit: Dispatch<SetStateAction<BriefEdit | null>>;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { draft, update, answer } = useSettingsDraft(environmentId, group);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const canSave = useAtomValue(
    serverEnvironment.saveWorkflowSettings.permissionAtom(environmentId),
  );
  const save = useAtomCommand(serverEnvironment.saveWorkflowSettings, {
    label: "workflow settings save",
    reportFailure: false,
  });
  const environment = useEnvironments().environments.find(
    (candidate) => candidate.environmentId === environmentId,
  );
  const away = environment?.connection.phase !== "connected";
  const projects = useProjects();
  const called =
    entry === null
      ? null
      : settingsNames(
          group,
          draft.values.entries,
          (id) =>
            projects.find((project) => project.environmentId === environmentId && project.id === id)
              ?.title,
        ).entry(entry);
  const values = entry === null ? draft.values.shared : draft.values.entries[entry]?.values;
  const value = values?.[field.key];
  const saved = typeof value === "string" ? value : "";
  // Over once the server lists the version its save made.
  const shown = edit === null || (edit.made !== null && group.version >= edit.made) ? null : edit;
  const editing = shown !== null && shown.made === null;
  const text = shown?.text ?? saved;
  // The entry is only in the form yet, so its text is kept there and saved with it.
  const unsavedEntry = entry !== null && group.values.entries[entry] === undefined;
  const locked = busyOf(draft, group) || !canSave || away;
  const problems = problemsAt(draft.problems, entry, field.key);

  const saveNow = async () => {
    if (acting.current || locked) return;
    if (unsavedEntry) {
      // New values on the server took the entry out of the form: the text stays here to be copied.
      if (draft.values.entries[entry] === undefined) {
        Dialog.alert(
          gt`Nothing was saved`,
          gt`This setting is no longer in the form. Go back to the settings.`,
        );
        return;
      }
      update((current) => ({
        ...current,
        values: withField(current.values, entry, field.key, text),
      }));
      setEdit(null);
      return;
    }
    acting.current = true;
    const alone = savedAlone(group, draft.values, entry, field.key, text);
    setEdit((current) => (current === null ? null : { ...current, saving: true }));
    // Before the save: the new version can be listed before the save answers.
    update((current) => ({ ...current, saving: true, carried: alone.carried }));
    const result = await save({
      environmentId,
      input: {
        name: group.declaration.name,
        baseVersion: group.version,
        values: alone.values,
      },
    });
    acting.current = false;
    if (result._tag === "Success") {
      const made = result.value.version;
      answer((current) => ({ ...current, saving: false, made, problems: [] }));
      setEdit((current) => (current === null ? null : { ...current, saving: false, made }));
      return;
    }
    setEdit((current) => (current === null ? null : { ...current, saving: false }));
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    // Still carried: another device's save may have made this one fail, and restarts the form.
    answer((current) => ({
      ...current,
      saving: false,
      ...(isSettingsError(error) ? { problems: error.problems } : {}),
    }));
    if (error !== null) {
      Dialog.alert(gt`Nothing was saved`, error instanceof Error ? error.message : String(error));
    }
  };
  const askSave = () => {
    const lost = lostBlanks(field, saved, text);
    if (lost.length === 0) return void saveNow();
    const list = lost.map((blank) => `{{${blank.name}}}: ${blank.becomes}`).join("\n");
    Dialog.alert(
      gt`${plural(
        { count: lost.length },
        {
          one: part`Save without this blank?`,
          other: part`Save without these ${{ count: lost.length }} blanks?`,
        },
      )}`,
      `${gt`Your text leaves this out, so the agent won't be told:`}\n${list}`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        { text: gt`Save anyway`, onPress: () => void saveNow() },
      ],
    );
  };
  const cancel = () => {
    if (edit === null || edit.text === edit.base) return setEdit(null);
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      { text: gt`Discard changes`, style: "destructive", onPress: () => setEdit(null) },
    ]);
  };

  const notes = (
    <>
      {away && environment !== undefined ? (
        <Text className="text-sm text-warning-foreground">
          <T>
            <Var>{environment.label}</Var> is not connected. Your text stays here until it is.
          </T>
        </Text>
      ) : null}
      {editing && !shown.saving && saved !== shown.base ? (
        <Text className="text-sm text-warning-foreground">
          <T>
            This text was changed on the server while you were editing. Saving replaces that change;
            Cancel shows it.
          </T>
        </Text>
      ) : null}
      {problems.map((problem) => (
        <Text key={problem.message} className="text-sm text-danger-foreground">
          {problem.message}
        </Text>
      ))}
    </>
  );

  if (editing) {
    return (
      <KeyboardSheetBody
        toolbar={
          <>
            <Button
              label={gt`Cancel`}
              tone="secondary"
              size="compact"
              disabled={shown.saving}
              onPress={cancel}
            />
            <View className="flex-1" />
            <Button
              label={
                unsavedEntry
                  ? gt({
                      context: "keep an edited text in the form, to be saved with it",
                    })`Keep text`
                  : gt({ context: "verb, save one edited text" })`Save`
              }
              tone="primary"
              size="compact"
              loading={shown.saving}
              disabled={shown.text === saved || locked}
              onPress={askSave}
            />
          </>
        }
      >
        <View className="gap-1 pb-2">{notes}</View>
        <TextInput
          accessibilityLabel={field.title}
          value={shown.text}
          onChangeText={(next) =>
            setEdit((current) => (current === null ? null : { ...current, text: next }))
          }
          readOnly={shown.saving}
          autoFocus
          multiline
          scrollEnabled
          textAlignVertical="top"
          className="min-h-0 flex-1 font-sans text-base text-foreground"
        />
      </KeyboardSheetBody>
    );
  }
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <View className="gap-1 px-1">
        {called === null ? null : (
          <Text className="font-t3-medium text-sm text-foreground">{called}</Text>
        )}
        {field.help ? <Text className="text-sm text-foreground-muted">{field.help}</Text> : null}
        <Text className="text-sm text-foreground-muted">
          {field.confirm ? (
            gt`Read only. A change here loosens a check, so it needs your confirmation. Until the app can ask for that, change it in the workflow's files on the server.`
          ) : unsavedEntry ? (
            <T>
              <Var>{called}</Var> isn't saved yet. This text is kept in the form and saved with it.
            </T>
          ) : (
            <T>
              A change applies to runs that start after you save. Runs keep what they started with.
            </T>
          )}
        </Text>
        {notes}
      </View>
      {field.confirm ? null : (
        <Button
          label={gt({ context: "verb, edit one long text" })`Edit`}
          icon="pencil"
          tone="secondary"
          loading={shown !== null}
          disabled={locked}
          onPress={() => setEdit({ base: saved, text: saved, saving: false, made: null })}
        />
      )}
      <View className="border-continuous rounded-2xl bg-grouped-card px-4 py-3">
        <Text
          selectable
          className={cn(
            "text-base",
            text.trim() === "" ? "text-foreground-muted" : "text-foreground",
          )}
        >
          {text.trim() === "" ? <T context="a long text with nothing in it">Empty</T> : text}
        </Text>
      </View>
      {field.blanks === undefined || field.blanks.length === 0 ? null : (
        <SettingsSection
          title={gt`Blanks the app fills in`}
          footer={gt`Write one in the text and each run puts its own words there.`}
        >
          {field.blanks.map((blank, index) => (
            <View
              key={blank.name}
              className={cn(
                "gap-0.5 px-4 py-3",
                index === 0 ? undefined : "border-t border-border-subtle",
              )}
            >
              <Text className="font-mono text-sm text-foreground">{`{{${blank.name}}}`}</Text>
              <Text className="text-sm text-foreground-muted">{blank.becomes}</Text>
            </View>
          ))}
        </SettingsSection>
      )}
    </ScreenScrollView>
  );
}
