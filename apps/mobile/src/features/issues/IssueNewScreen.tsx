import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { issueLabelNames, type NewIssueTarget } from "@t3tools/client-runtime/issue-list";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import { issueCommandError } from "./issuePresentation";

const targetLabel = (target: NewIssueTarget) => `${target.projectTitle} · ${target.scope}`;

/** Files an issue in one of the list's scopes, then opens it. */
export function IssueNewScreen({
  route,
}: StaticScreenProps<{ readonly targets: ReadonlyArray<NewIssueTarget> }>) {
  const { targets } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const [targetIndex, setTargetIndex] = useState(0);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [labels, setLabels] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const target = targets[targetIndex] ?? targets[0];
  const invalid = title.trim() === "";

  const submit = async () => {
    if (target === undefined || invalid || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId: target.environmentId,
      input: {
        projectId: target.projectId,
        tracker: target.tracker,
        ...(target.host === undefined ? {} : { host: target.host }),
        scope: target.scope,
        title: title.trim(),
        body,
        labels: target.labels ? issueLabelNames(labels) : [],
        assignees: [],
      },
    });
    inFlight.current = false;
    setBusy(false);
    if (!AsyncResult.isSuccess(result)) {
      setError(issueCommandError(result) ?? gt`The issue could not be filed.`);
      return;
    }
    refreshIssueLists(target.environmentId);
    navigation.dispatch(
      StackActions.replace("Issue", {
        environmentId: String(target.environmentId),
        projectId: String(target.projectId),
        tracker: target.tracker,
        ...(target.host === undefined ? {} : { host: target.host }),
        scope: target.scope,
        issueKey: result.value.key,
      }),
    );
  };

  const fieldClass = "min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground";
  return (
    <PullRequestSheetContent
      busy={busy}
      title={gt`New issue`}
      subtitle={target === undefined ? "" : gt`Filed in ${{ target: targetLabel(target) }}.`}
      footer={
        <Button
          fullWidth
          tone="contrast"
          label={busy ? gt`Filing…` : gt`Create issue`}
          loading={busy}
          disabled={target === undefined || invalid}
          onPress={() => void submit()}
        />
      }
    >
      {targets.length > 1 ? (
        <View className="overflow-hidden rounded-[20px] bg-grouped-card">
          {targets.map((option, index) => (
            <Pressable
              key={`${option.environmentId}:${option.projectId}:${option.tracker}:${option.scope}`}
              accessibilityRole="radio"
              accessibilityState={{ selected: index === targetIndex, disabled: busy }}
              disabled={busy}
              onPress={() => setTargetIndex(index)}
              className="flex-row items-center gap-3 px-4 py-3 active:opacity-70"
            >
              <Text className="min-w-0 flex-1 text-base" numberOfLines={1}>
                {targetLabel(option)}
              </Text>
              {index === targetIndex ? (
                <SymbolView name="checkmark" size={14} tintColorClassName="accent-icon" />
              ) : null}
            </Pressable>
          ))}
        </View>
      ) : null}
      <TextInput
        editable={!busy}
        autoFocus
        accessibilityLabel={gt`Issue title`}
        placeholder={gt({ context: "issue title field" })`Title`}
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={1024}
        value={title}
        onChangeText={setTitle}
        className={fieldClass}
      />
      <TextInput
        multiline
        editable={!busy}
        accessibilityLabel={gt`Issue description`}
        placeholder={gt`Write in Markdown…`}
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={65536}
        value={body}
        onChangeText={setBody}
        className="min-h-36 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      {target?.labels === true ? (
        <TextInput
          editable={!busy}
          autoCapitalize="none"
          accessibilityLabel={gt`Labels`}
          placeholder={gt`Labels, separated by commas`}
          placeholderTextColorClassName="accent-foreground-muted"
          value={labels}
          onChangeText={setLabels}
          className={fieldClass}
        />
      ) : null}
      {error ? (
        <Text selectable className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </PullRequestSheetContent>
  );
}
