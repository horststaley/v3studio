import {
  editWorkflowStartDraft,
  workflowStartInput,
  workflowStartRefused,
} from "@t3tools/client-runtime/workflows";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export type WorkflowStartParams = {
  readonly environmentId: string;
  readonly workflow: string;
};

/** What a run of a workflow that takes a payload is started with, typed as JSON. */
export function WorkflowStartSheet({ route }: StaticScreenProps<WorkflowStartParams>) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const name = route.params.workflow;
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const summary = live.data?.workflows.find((workflow) => workflow.name === name);
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(() => ({ text: "", key: uuidv4() }));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  // Held from the tap until the run's screen replaces the sheet, which happens a frame after the
  // start returns; only the replacement itself may take the sheet away.
  const locked = busy || started !== null;
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  // Leaving mid-start (swipe, header, Android back) would drop the key a retry needs.
  usePreventRemove(busy, () => {});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the router to the started run once usePreventRemove has let go, which the start handler can't wait for
  useEffect(() => {
    if (started === null) return;
    const frame = requestAnimationFrame(() =>
      navigation.dispatch(StackActions.replace("WorkflowRun", { environmentId, runId: started })),
    );
    return () => cancelAnimationFrame(frame);
  }, [started, navigation, environmentId]);
  const submit = async () => {
    if (acting.current) return;
    const request = workflowStartInput(name, draft.text, draft.key, m);
    if ("problem" in request) return setProblem(request.problem);
    acting.current = true;
    setBusy(true);
    setProblem(null);
    const result = await start({ environmentId, input: request.input });
    acting.current = false;
    setBusy(false);
    if (result._tag === "Success") {
      setStarted(result.value.runId);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (workflowStartRefused(failure)) setDraft({ text: draft.text, key: uuidv4() });
      setProblem(thrownErrorMessage(failure, m) ?? String(failure));
    }
  };
  return (
    <FitSheet
      header={
        <SheetHeader
          title={name}
          subtitle={gt`Start a run`}
          onCancel={() => navigation.goBack()}
          dismissDisabled={locked}
          confirm={{
            label: gt({ context: "verb, starts a workflow run" })`Start`,
            onPress: () => void submit(),
            disabled: !canStart || started !== null,
            loading: busy,
          }}
        />
      }
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-5 pt-4"
    >
      <View className="gap-1">
        <Text className="font-t3-medium text-sm text-foreground">
          <T>Payload</T>
        </Text>
        {summary?.payload === undefined ? null : (
          <Text selectable className="font-mono text-xs text-foreground-muted">
            {summary.payload}
          </Text>
        )}
      </View>
      <TextInput
        multiline
        autoFocus
        // The text in flight goes with its key: an edit mid-start would make a new one.
        editable={!locked}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        accessibilityLabel={gt`Payload, as JSON`}
        value={draft.text}
        onChangeText={(text) => {
          setDraft(editWorkflowStartDraft(draft, text, uuidv4));
          setProblem(null);
        }}
        placeholder="{}"
        textAlignVertical="top"
        className="min-h-32 rounded-xl bg-subtle px-4 py-3 font-mono text-sm"
      />
      {problem === null ? (
        <Text className="text-xs text-foreground-muted">
          <T>The workflow checks what you give it before the run starts.</T>
        </Text>
      ) : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {problem}
        </Text>
      )}
    </FitSheet>
  );
}
