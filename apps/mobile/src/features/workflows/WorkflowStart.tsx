import { workflowLabel, workflowStartInput } from "@t3tools/client-runtime/workflows";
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
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { startDrafts } from "./workflowStartDrafts";

export type WorkflowStartParams = {
  readonly environmentId: string;
  readonly workflow: string;
};

/** What a run of a workflow that takes a payload is started with, typed as JSON. */
export function WorkflowStartSheet({ route }: StaticScreenProps<WorkflowStartParams>) {
  const { environmentId, workflow } = route.params;
  // A Start for another workflow while the sheet is up gives this route new params: its draft,
  // problem and busy state are that workflow's, not the last one's.
  return (
    <WorkflowStartForm
      key={JSON.stringify([environmentId, workflow])}
      environmentId={EnvironmentId.make(environmentId)}
      name={workflow}
    />
  );
}

function WorkflowStartForm({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
}) {
  const navigation = useNavigation();
  const route = useRoute();
  const gt = useGT();
  const m = useMessages();
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const summary = live.data?.workflows.find((workflow) => workflow.name === name);
  // A definition changed since the sheet opened may no longer take one: its draft isn't sent.
  const takesPayload = summary === undefined || summary.payload !== undefined;
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });
  const [draft, setDraft] = useState(() => startDrafts.read(environmentId, name));
  const [problem, setProblem] = useState<string | null>(null);
  const [showsInput, setShowsInput] = useState(false);
  // From the tap until the start fails, or the run's screen takes the sheet's place.
  const [busy, setBusy] = useState(false);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  // Nothing takes the sheet away mid-start (swipe, header, Android back) but the start's own move
  // to its run.
  usePreventRemove(busy, ({ data }) => {
    if (data.action.type === "REPLACE") navigation.dispatch(data.action);
  });
  const shown = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a start settling after a Start for another workflow took the sheet over must not replace that workflow's sheet
  useLayoutEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const submit = async () => {
    if (acting.current) return;
    const request = workflowStartInput(name, takesPayload ? draft.text : "", draft.key, m);
    if ("problem" in request) return setProblem(request.problem);
    acting.current = true;
    setBusy(true);
    setProblem(null);
    const result = await start({ environmentId, input: request.input });
    if (result._tag === "Success") {
      startDrafts.started(environmentId, name, request.input.idempotencyKey);
      // This sheet's route, not whatever is on top now: a screen opened over it stays. Not once
      // another workflow's form has the route.
      if (shown.current) {
        navigation.dispatch({
          ...StackActions.replace("WorkflowRun", { environmentId, runId: result.value.runId }),
          source: route.key,
          target: navigation.getState()?.key,
        });
      }
      return;
    }
    acting.current = false;
    setBusy(false);
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setProblem(thrownErrorMessage(failure, m) ?? String(failure));
  };
  return (
    <FitSheet
      header={
        <SheetHeader
          title={summary === undefined ? name : workflowLabel(summary)}
          subtitle={gt`Start a run`}
          onCancel={() => navigation.goBack()}
          dismissDisabled={busy}
          confirm={{
            label: gt({ context: "verb, starts a workflow run" })`Start`,
            onPress: () => void submit(),
            disabled: !canStart,
            loading: busy,
          }}
        />
      }
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-5 pt-4"
    >
      {takesPayload ? (
        <>
          <View className="gap-1">
            <Text className="font-t3-medium text-sm text-foreground">
              <T>Payload</T>
            </Text>
            {summary?.payload === undefined ? null : (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showsInput }}
                  onPress={() => setShowsInput((shown) => !shown)}
                  className="flex-row items-center gap-1 self-start py-1"
                >
                  <SymbolView
                    name={showsInput ? "chevron.down" : "chevron.right"}
                    size={12}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text className="text-xs text-foreground-muted">
                    <T context="disclosure, shows the shape of the payload a workflow takes">
                      Input
                    </T>
                  </Text>
                </Pressable>
                {showsInput ? (
                  <Text selectable className="font-mono text-xs text-foreground-muted">
                    {summary.payload}
                  </Text>
                ) : null}
              </>
            )}
          </View>
          <TextInput
            multiline
            autoFocus
            // The text in flight goes with its key: an edit mid-start would make a new one.
            editable={!busy}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            accessibilityLabel={gt`Payload, as JSON`}
            value={draft.text}
            onChangeText={(text) => {
              setDraft(startDrafts.edit(environmentId, name, text));
              setProblem(null);
            }}
            placeholder="{}"
            textAlignVertical="top"
            className="min-h-32 rounded-xl bg-subtle px-4 py-3 font-mono text-sm"
          />
        </>
      ) : null}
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
