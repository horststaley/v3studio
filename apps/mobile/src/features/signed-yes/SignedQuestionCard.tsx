import { useAtomValue } from "@effect/atom-react";
import { readSignedQuestion, type SignedQuestion } from "@t3tools/client-runtime/signed-answer";
import { askedAgo } from "@t3tools/client-runtime/relative-time";
import { readWorkflowQuestion, workflowAnswerInput } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  signedYesOutOfTime,
  UNSIGNED_CHOICE,
  type WorkflowQuestion,
} from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, Var, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { signYes } from "../../native/yesKey";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { Card, reportFailure } from "../workflows/WorkflowStepCard";
import { phoneKeyAtom, readPhoneKeyAgain } from "./phoneKey";
import { signAnswer } from "./signAnswer";

/** All that the signature covers, drawn as it is: nothing is folded, cut or read as Markdown. */
function SignedText({ shown }: { readonly shown: SignedQuestion }) {
  return (
    <View className="gap-2 rounded-lg border border-border bg-card px-3 py-2.5">
      <Text className="text-xs text-foreground-muted">
        <T>
          On the server <Var>{shown.server}</Var>
        </T>
      </Text>
      <Text className="font-t3-medium text-base text-foreground">{shown.title}</Text>
      {shown.blocks.map((block, index) =>
        block.kind === "words" ? (
          // Blocks can repeat; their place keeps each its own.
          // oxlint-disable-next-line react/no-array-index-key
          <Text key={index} className="text-sm text-foreground">
            {block.text}
          </Text>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- as above
          <View key={index} className="rounded-md border border-border bg-subtle px-2.5 py-2">
            <Text selectable className="font-mono text-xs text-foreground">
              {block.text}
            </Text>
          </View>
        ),
      )}
      {shown.choices.map(({ value, description }, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- as above
        <Text key={index} className="text-xs text-foreground-muted">
          {description === "" ? value : `${value}: ${description}`}
        </Text>
      ))}
    </View>
  );
}

/**
 * A question whose Yes this phone signs. It shows what it read first, and signs exactly that, so an
 * answer never covers a text that came later. Make it anew for another asking.
 */
export function SignedQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly canAnswer: boolean;
  readonly inline?: boolean;
  readonly onAnswered?: () => void;
}) {
  const [question] = useState(props.question);
  const [shown] = useState(() => readSignedQuestion(props.question));
  const gt = useGT();
  const key = useAtomValue(phoneKeyAtom);
  const hasKey = AsyncResult.isSuccess(key) && key.value !== null;
  const reading = AsyncResult.isInitial(key);
  const [busy, setBusy] = useState<string | null>(null);
  const [unsigned, setUnsigned] = useState<"stopped" | "gone" | "late" | null>(null);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const answering = useRef(false);
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });

  const send = async (choice: string) => {
    const signed = await signAnswer(shown, choice, signYes);
    if (signed.kind === "failed") {
      const { error } = signed;
      Dialog.alert(
        gt`Could not sign the answer`,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if (signed.kind !== "send") {
      setUnsigned(signed.kind);
      if (signed.kind === "gone") readPhoneKeyAgain();
      return;
    }
    const result = await answer({
      environmentId: props.environmentId,
      input: workflowAnswerInput(question, choice, "", signed.signed),
    });
    if (
      result._tag === "Failure" &&
      signed.signed !== undefined &&
      signedYesOutOfTime(signed.signed.signedAt, Date.now()) === "old"
    ) {
      setUnsigned("late");
      return;
    }
    reportFailure(gt`Could not send the answer`, result);
    if (result._tag === "Success") props.onAnswered?.();
  };
  const choose = async (choice: string) => {
    if (answering.current) return;
    answering.current = true;
    setBusy(choice);
    setUnsigned(null);
    await send(choice);
    answering.current = false;
    setBusy(null);
  };

  const view = readWorkflowQuestion(question);
  const { choices } = shown !== null && hasKey ? shown : view;
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View className="flex-row items-center gap-2">
          <Text className="font-t3-medium text-xs text-warning-foreground">
            {gt({ context: "workflow run status: it waits on a person" })`Needs you`}
          </Text>
          <Text className="text-xs text-foreground-muted">
            <RelativeTime timestamp={question.askedAt} sentence={askedAgo} />
          </Text>
        </View>
      )}
      {shown === null ? (
        <>
          <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
          <Text className="text-sm text-foreground">
            <T>
              This question holds text that your phone can't show exactly as it is, so it can't be
              signed. You can only say No.
            </T>
          </Text>
        </>
      ) : (
        <>
          <SignedText shown={shown} />
          <Text className="text-xs text-foreground-muted">
            {reading ? null : hasKey ? (
              <T>Your phone signs all of the text in this box, and nothing else.</T>
            ) : unsigned === "gone" ? (
              <T>
                This phone's key has ended, for example because its passcode was turned off. Turn on
                signing again and add the phone anew.
              </T>
            ) : (
              <T>Answer this on your phone. To use this one, turn on signing first.</T>
            )}
          </Text>
        </>
      )}
      <View className="gap-2 pt-1">
        {shown === null || reading || hasKey ? null : (
          <Button
            label={gt`Turn on signing in Settings`}
            tone="primary"
            fullWidth
            onPress={() => openSettings(rootNavigationRef, "SettingsAccess", { scope: "all" })}
          />
        )}
        {choices.map(({ value: choice }, index) => (
          <Button
            key={choice}
            label={choice}
            tone={index === 0 && choice !== UNSIGNED_CHOICE ? "primary" : "secondary"}
            fullWidth
            disabled={!props.canAnswer || (busy !== null && busy !== choice)}
            loading={busy === choice}
            onPress={() => void choose(choice)}
          />
        ))}
      </View>
      {unsigned !== "stopped" ? null : (
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground">
          <T>Your phone didn't confirm that it's you, so nothing was sent.</T>
        </Text>
      )}
      {unsigned !== "late" ? null : (
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground">
          <T>Your Yes has run out: it counts for an hour. Answer again.</T>
        </Text>
      )}
      {props.canAnswer ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>This connection can read runs but not answer them.</T>
        </Text>
      )}
    </Card>
  );
}
