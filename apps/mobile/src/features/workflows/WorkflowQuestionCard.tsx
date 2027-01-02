import {
  readWorkflowQuestion,
  workflowAnswerInput,
  type WorkflowBeat,
  type WorkflowPicturedStep,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import { askedAgo } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowMergeChange, WorkflowQuestion } from "@t3tools/contracts/workflow";
import { part, plural, T, Var, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardScrollTarget } from "../../components/ui/KeyboardScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SignedQuestionCard } from "../signed-yes/SignedQuestionCard";
import { WorkflowMarkdown, type WorkflowProject } from "./WorkflowMarkdown";
import { Card, reportFailure } from "./WorkflowStepCard";
import { WorkflowQuestionPictures } from "./WorkflowStepPictures";

// Opened by a choice the server refuses without a reason; it goes with the answer sent next.
export type WorkflowQuestionReason = { readonly for: string; readonly text: string };

/**
 * The dispatcher's advice under a question, with a button to answer `choice` with it as the
 * reason. It stays as first shown until the person asks for a newer one, so what they send is
 * always what they read.
 */
function WorkflowAdvice(props: {
  readonly advice: NonNullable<WorkflowQuestion["advice"]>;
  /** Null when the question takes no advice as a reason. */
  readonly choice: string | null;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onSend: (advice: string) => void;
}) {
  const gt = useGT();
  const { choice } = props;
  const [shown, setShown] = useState(props.advice.text);
  return (
    <View className="gap-2 rounded-lg border border-dashed border-border px-3 py-2">
      <Text className="text-xs text-foreground-muted">
        <Text className="font-t3-medium text-xs text-foreground">
          <T>The project's dispatcher advises:</T>
        </Text>{" "}
        {shown}
      </Text>
      {props.advice.text === shown ? null : (
        <Button
          tone="text"
          label={gt`Show its newer advice`}
          onPress={() => setShown(props.advice.text)}
        />
      )}
      {choice === null ? null : (
        <Button
          tone="secondary"
          fullWidth
          label={gt`${{ choice }} with this advice`}
          disabled={props.disabled}
          loading={props.loading}
          onPress={() => props.onSend(shown)}
        />
      )}
    </View>
  );
}

/**
 * What a merge question's builder and reviewers say of the change. Each is an agent's text, so it
 * shows as it is, never as Markdown, and set off from the card's own words.
 */
function WorkflowQuestionChange({ change }: { readonly change: WorkflowMergeChange }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { summary, points } = change;
  const count = points.length;
  return (
    <View className="gap-2">
      {summary === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>
            The pull request has no summary that can be shown here. Open it to see what changes.
          </T>
        </Text>
      ) : (
        <View className="gap-2 border-l-2 border-border pl-3">
          <View className="gap-0.5">
            <Text className="font-t3-medium text-xs text-foreground-muted">
              <T>What changes</T>
            </Text>
            <Text className="text-sm text-foreground">{summary.changes}</Text>
          </View>
          {summary.unsure === null ? null : (
            <View className="gap-0.5">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                <T>What isn't certain</T>
              </Text>
              <Text className="text-sm text-foreground">{summary.unsure}</Text>
            </View>
          )}
          <Text className="text-xs text-foreground-muted">
            <T>Written by the builder, checked by the reviewers</T>
          </Text>
        </View>
      )}
      {count === 0 ? null : (
        <View className="gap-1">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen(!open)}
            className="min-h-11 flex-row items-center gap-2 active:opacity-60"
          >
            <SymbolView
              name={open ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
              {gt`${plural({ count }, { one: part`${{ count }} small point from the reviewers`, other: part`${{ count }} small points from the reviewers` })}`}
            </Text>
          </Pressable>
          {open
            ? points.map((point, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- two reviewers can say the same, and the list never changes
                <Text key={index} className="pl-5 text-sm text-foreground">
                  {point}
                </Text>
              ))
            : null}
        </View>
      )}
    </View>
  );
}

interface WorkflowQuestionCardProps {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  /** Where the links in its text open; null when its run names no project. */
  readonly project: WorkflowProject | null;
  readonly canAnswer: boolean;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: ((thread: NonNullable<WorkflowBeat["thread"]>) => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
  /** Its step's title, which can say where the run stands. */
  readonly stepTitle?: string | null;
  /** Under its step's own row, which already says the step in its words. */
  readonly stepNamed?: boolean;
  /** The run's pictured steps, shown when it asks for them; null until the steps are read. */
  readonly pictured: ReadonlyArray<WorkflowPicturedStep> | null;
  /** Held by the run: the card is made again under its step once the steps load. */
  readonly reason: WorkflowQuestionReason | null;
  readonly onReason: (reason: WorkflowQuestionReason) => void;
  readonly onAnswered?: () => void;
}

/** A workflow question answered in place: on its run's page, and in Needs you. */
export function WorkflowQuestionCard(props: WorkflowQuestionCardProps) {
  const { question } = props;
  if (question.signed === undefined) return <PlainQuestionCard {...props} />;
  return (
    <SignedQuestionCard
      key={`${question.runId}:${question.name}:${question.asking}`}
      environmentId={props.environmentId}
      question={question}
      canAnswer={props.canAnswer}
      {...(props.inline === undefined ? {} : { inline: props.inline })}
      {...(props.onAnswered === undefined ? {} : { onAnswered: props.onAnswered })}
    />
  );
}

function PlainQuestionCard(props: WorkflowQuestionCardProps) {
  const { question, reason, onReason: setReason } = props;
  const view = readWorkflowQuestion(question);
  const gt = useGT();
  const [busy, setBusy] = useState<string | null>(null);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const answering = useRef(false);
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const choose = async ({ value: choice, requireReason }: WorkflowQuestionChoice) => {
    if (answering.current) return;
    const given = reason?.text.trim() ?? "";
    if (requireReason && given === "") {
      setReason({ for: choice, text: reason?.text ?? "" });
      return;
    }
    await send(choice, given);
  };
  const send = async (choice: string, given: string) => {
    if (answering.current) return;
    answering.current = true;
    setBusy(choice);
    const result = await answer({
      environmentId: props.environmentId,
      input: workflowAnswerInput(question, choice, given),
    });
    answering.current = false;
    setBusy(null);
    reportFailure(gt`Could not send the answer`, result);
    if (result._tag === "Success") props.onAnswered?.();
  };
  const thread = question.thread;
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
      <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
      {props.stepNamed === true ||
      props.stepTitle == null ||
      props.stepTitle === view.title ? null : (
        <Text className="text-xs text-foreground-muted">{props.stepTitle}</Text>
      )}
      {view.change !== null ? (
        <WorkflowQuestionChange change={view.change} />
      ) : view.body === null ? null : (
        <WorkflowMarkdown markdown={view.body} project={props.project} tone="input" />
      )}
      {view.pictures === null ? null : (
        <WorkflowQuestionPictures
          pictured={props.pictured}
          environmentId={props.environmentId}
          at={view.pictures.at}
        />
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => void tryOpenExternalUrl(link.url)}
        />
      ))}
      {question.advice === undefined ? null : (
        <WorkflowAdvice
          key={`${question.runId}:${question.name}:${question.askedAt}`}
          advice={question.advice}
          choice={view.adviceChoice}
          disabled={!props.canAnswer || busy !== null}
          loading={busy !== null && busy === view.adviceChoice}
          onSend={(advice) =>
            view.adviceChoice === null ? undefined : void send(view.adviceChoice, advice)
          }
        />
      )}
      {view.change === null || view.body === null ? null : (
        <Text className="text-xs text-foreground-muted">{view.body}</Text>
      )}
      <View className="gap-2 pt-1">
        {view.choices.map((choice, index) => (
          <View key={choice.value} className="gap-1">
            <Button
              label={choice.value}
              tone={index === 0 ? "primary" : "secondary"}
              fullWidth
              disabled={!props.canAnswer || (busy !== null && busy !== choice.value)}
              loading={busy === choice.value}
              onPress={() => void choose(choice)}
            />
            {choice.description === null ? null : (
              <Text className="text-xs text-foreground-muted">{choice.description}</Text>
            )}
          </View>
        ))}
        {reason === null ? null : (
          <KeyboardScrollTarget className="gap-1">
            <TextInput
              autoFocus
              value={reason.text}
              editable={busy === null && props.canAnswer}
              accessibilityLabel={gt`Reason for ${{ title: view.title }}`}
              placeholder={gt`Why, in a sentence`}
              onChangeText={(text) => setReason({ for: reason.for, text })}
            />
            {reason.text.trim() !== "" ? null : (
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{reason.for}</Var> needs a reason.
                </T>
              </Text>
            )}
          </KeyboardScrollTarget>
        )}
        {thread === null || props.onOpenThread === null ? null : (
          <Button
            tone="text"
            label={gt`Ask the agent first`}
            onPress={() => props.onOpenThread?.(thread)}
          />
        )}
      </View>
      {props.canAnswer ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>This connection can read runs but not answer them.</T>
        </Text>
      )}
    </Card>
  );
}
