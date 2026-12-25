import { useAtomValue } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAnswer,
  workflowPausedBeat,
  workflowAnswerInput,
  workflowLabel,
  workflowFailureCause,
  workflowPauseAction,
  workflowShownResult,
  workflowResultWords,
  workflowResultBeyondWords,
  workflowPausedStepLabel,
  workflowRunNowMs,
  workflowRunOutcome,
  workflowPauseDetail,
  workflowPauseLine,
  workflowRunState,
  type WorkflowPicturedStep,
  workflowPicturedSteps,
  workflowStepTitle,
  type WorkflowBeat,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId, type WorkflowQuestion } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Card, Facts, plain, reportFailure, workflowRunFeedOf } from "./WorkflowStepCard";
import { useWorkflowThreadOpener } from "./useWorkflowThreadOpener";
import { WORKFLOW_TONE_CLASS, WorkflowChip } from "./WorkflowsScreen";
import { useWorkflowSubjectOpener, workflowSubjectLine } from "./WorkflowSubject";
import { WorkflowQuestionPictures } from "./WorkflowStepPictures";
import { WorkflowTimeline } from "./WorkflowTimeline";

export type WorkflowRunParams = {
  readonly environmentId: string;
  readonly runId: string;
};

// Opened by a choice the server refuses without a reason; it goes with the answer sent next.
type QuestionReason = { readonly for: string; readonly text: string };

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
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
  readonly reason: QuestionReason | null;
  readonly onReason: (reason: QuestionReason) => void;
}) {
  const { question, reason, onReason: setReason } = props;
  const view = readWorkflowQuestion(question);
  const gt = useGT();
  const [busy, setBusy] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const choose = async ({ value: choice, requireReason }: WorkflowQuestionChoice) => {
    if (busy !== null) return;
    const given = reason?.text.trim() ?? "";
    if (requireReason && given === "") {
      setReason({ for: choice, text: reason?.text ?? "" });
      return;
    }
    setBusy(choice);
    const result = await answer({
      environmentId: props.environmentId,
      input: workflowAnswerInput(question, choice, given),
    });
    setBusy(null);
    reportFailure(gt`Could not send the answer`, result);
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
            <T>
              asked{" "}
              <Var>
                <RelativeTime timestamp={question.askedAt} />
              </Var>
            </T>
          </Text>
        </View>
      )}
      <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
      {props.stepNamed === true ||
      props.stepTitle == null ||
      props.stepTitle === view.title ? null : (
        <Text className="text-xs text-foreground-muted">{props.stepTitle}</Text>
      )}
      {view.body === null ? null : (
        <Text className="text-sm text-foreground-secondary">{plain(view.body)}</Text>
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
          <View className="gap-1">
            <TextInput
              autoFocus
              value={reason.text}
              editable={busy === null && props.canAnswer}
              accessibilityLabel={gt`Reason for ${{ title: view.title }}`}
              placeholder={gt`Why, in a sentence. It goes with whichever answer you pick.`}
              onChangeText={(text) => setReason({ for: reason.for, text })}
            />
            {reason.text.trim() !== "" ? null : (
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{reason.for}</Var> needs a reason.
                </T>
              </Text>
            )}
          </View>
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

function RunBody(props: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
  /** What a person calls the run's workflow. */
  readonly workflow: string;
}) {
  const { environmentId, node } = props;
  const { run } = node;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const sessionId = useEnvironmentSessionId(environmentId);
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId),
  );
  const resume = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "workflow resume",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow cancel",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const [reasons, setReasons] = useState<Readonly<Record<string, QuestionReason>>>({});
  // Steps already there when the run opens are simply shown; later ones arrive with a fade.
  const [openedAtMs] = useState(() => Date.now());
  // Ticks while the run goes on, so a bookkeeping step that hangs shows without a new snapshot;
  // an ended run reads as it stood when it ended.
  const nowMs = workflowRunNowMs(
    node.run,
    Math.max(useNowMinuteMs(node.run.endedAt === null), openedAtMs),
  );
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    await work();
    acting.current = false;
    setBusy(false);
  };
  const target = { environmentId, input: { runId: run.runId } };
  const resumeRun = () =>
    act(async () => reportFailure(gt`Could not resume the run`, await resume(target)));
  const cancelRun = () =>
    act(
      () =>
        new Promise<void>((done) =>
          Dialog.alert(
            gt`Cancel this run?`,
            gt`Its agents stop and the run cannot be resumed.`,
            [
              { text: gt`Keep it`, style: "cancel", onPress: () => done() },
              {
                text: gt`Cancel run`,
                style: "destructive",
                onPress: () => {
                  void cancel(target).then((result) => {
                    reportFailure(gt`Could not cancel the run`, result);
                    done();
                  });
                },
              },
            ],
            { onDismiss: () => done() },
          ),
        ),
    );
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  const openStep = (step: string) =>
    navigation.dispatch(
      StackActions.push("WorkflowStep", {
        environmentId,
        runId: run.runId,
        step,
        ...(all ? { all } : {}),
      }),
    );

  const state = workflowRunState(node, m);
  const read = detail.data === null ? null : workflowRunFeedOf(node, detail.data, all, nowMs);
  const feed = read?.rows ?? null;
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = node.questions.filter(
    (question) => !beats.some((beat) => questionOf(beat) === question),
  );
  const stepTitleOf = (name: string) => {
    const step = detail.data?.steps.find((candidate) => candidate.name === name);
    return step === undefined ? null : workflowStepTitle(step);
  };
  const question = (asked: WorkflowQuestion, inline = false, stepNamed = inline) => {
    // A step asked again is a new question, so what was typed for the last one does not follow.
    const reasonKey = `${asked.name}:${asked.askedAt}`;
    return (
      <QuestionCard
        inline={inline}
        stepNamed={stepNamed}
        key={`question:${asked.name}`}
        environmentId={environmentId}
        question={asked}
        stepTitle={stepTitleOf(asked.name)}
        pictured={workflowPicturedSteps(detail.data?.steps)}
        canAnswer={canOperate}
        onOpenThread={asked.thread === null ? null : threadOpener(asked.thread)}
        reason={reasons[reasonKey] ?? null}
        onReason={(next) => setReasons((current) => ({ ...current, [reasonKey]: next }))}
      />
    );
  };
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status, run.detail);
  const pauseDetail = workflowPauseDetail(run, pausedAt);
  const pause = (
    <Card tone="failed">
      <Text className="font-t3-medium text-sm text-danger-foreground">
        {gt({ context: "workflow run status" })`Paused`}
      </Text>
      <Text className="text-sm text-foreground">
        {workflowPauseLine(
          run,
          m,
          // Among all steps a step goes by its name, as the web's pause card names it.
          pausedAt === null || !all ? pausedAt : { ...pausedAt, label: pausedAt.name },
        )}
      </Text>
      {/* A known kind of failure leads in words, and the line above holds only the first of
          several: what the step said goes under it in full. */}
      {pauseDetail === null ||
      (workflowFailureCause(pauseDetail, m) === null &&
        !pauseDetail.trim().includes("\n")) ? null : (
        <Text className="text-xs text-foreground-muted">{pauseDetail}</Text>
      )}
      <Text className="text-xs text-foreground-muted">
        {workflowPauseAction(run, m, pausedAt !== null || workflowPausedStepLabel(run) !== null)}
      </Text>
      <Button
        label={gt`Resume now`}
        tone="primary"
        disabled={busy || !canOperate || run.retired}
        loading={busy}
        onPress={() => void resumeRun()}
      />
    </Card>
  );
  const ended = run.endedAt !== null;
  // A list sends a large result cut short; the run itself has all of it.
  const result = detail.data?.run.result ?? run.result;
  // What a completed run came to, in its workflow's words, as the web's end card says it.
  const outcome = workflowRunOutcome(run);
  // Its fields show among all steps; otherwise only a result that is words, as one plain line,
  // when the run gave no outcome, as on the web.
  const resultLines = workflowShownResult(
    all || (run.detail?.trim() ?? "") === "" ? result : null,
    all,
  );
  // A result worth showing says more than the last answer it may only repeat.
  const lastAnswer = beats.findLast((beat) => beat.kind === "ask" && beat.status === "completed");
  const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
  const resultSaysMore =
    resultLines.length > 0 &&
    !(
      resultLines.length === 1 &&
      answered !== null &&
      // Its line is cleaned, so the answer is too before they are compared.
      [answered.choice, workflowResultWords(answered.choice)].includes(resultLines[0]?.value ?? "")
    );

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      // With the reason's keyboard up, a tap on a choice answers; it does not only put it away.
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4 pt-3"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="gap-1 px-1">
        <View className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-1 font-t3-bold text-lg text-foreground">{run.title}</Text>
          <Text className={cn("font-t3-medium text-sm", WORKFLOW_TONE_CLASS[state.tone])}>
            {state.word}
          </Text>
        </View>
        <View className="flex-row items-center gap-2">
          <WorkflowChip name={run.workflow} />
          <Text className="text-xs text-foreground-muted">
            <T>
              <Var>{props.workflow}</Var> · started{" "}
              <Var>
                <RelativeTime timestamp={run.startedAt} />
              </Var>
            </T>
          </Text>
        </View>
        {run.subject === undefined ? null : (
          <Pressable
            accessibilityRole="link"
            disabled={openSubject === null}
            onPress={openSubject ?? undefined}
            className="flex-row items-center gap-1.5 self-start pt-1 active:opacity-60"
          >
            <Text
              className={cn(
                "text-sm",
                openSubject === null ? "text-foreground-secondary" : "text-primary",
              )}
              numberOfLines={1}
            >
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
      </View>
      {feed === null ? (
        <>
          <Text className="px-1 text-sm text-foreground-muted">
            {detail.error ?? gt`Loading the run's steps…`}
          </Text>
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : feed.length === 0 && run.status === "paused" && loose.length === 0 ? (
        // Paused before any step shown: the pause is all there is to say, and all steps reach
        // any bookkeeping it has.
        <View className="gap-4">
          {pause}
          {(detail.data?.steps.length ?? 0) > 0 ? (
            <Button tone="text" label={gt`Show all steps`} onPress={() => setAll(true)} />
          ) : null}
        </View>
      ) : (
        <View className="gap-4">
          <WorkflowTimeline
            rows={feed}
            all={all}
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked, stepNamed) => question(asked, true, stepNamed)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
            openedAtMs={openedAtMs}
          />
          {/* Always there: besides bookkeeping, all steps show names and each result's fields, a
              run's with no steps too. */}
          {(detail.data?.steps.length ?? 0) > 0 ||
          workflowResultBeyondWords(detail.data?.run.result ?? run.result) ? (
            <Button
              tone="text"
              label={all ? gt`Show fewer steps` : gt`Show all steps`}
              onPress={() => setAll((shown) => !shown)}
            />
          ) : null}
          {/* What a completed run came to, in its workflow's words. */}
          {ended && outcome !== null ? (
            <Text className="text-sm text-foreground">{outcome}</Text>
          ) : null}
          {/* A result's fields are the workflow's code: they show only among all steps. */}
          {ended && run.status === "completed" && resultSaysMore ? (
            <View className="gap-2 border-t border-border pt-3">
              <Facts
                facts={resultLines.flatMap((line) =>
                  line.label === null ? [] : [{ label: line.label, value: line.value }],
                )}
              />
              {resultLines
                .filter((line) => line.label === null)
                .map((line) => (
                  <Text key={line.value} className="text-sm text-foreground">
                    {line.value}
                  </Text>
                ))}
            </View>
          ) : null}
        </View>
      )}
      {!ended && canOperate ? (
        <Button
          tone="text"
          label={gt`Cancel run`}
          disabled={busy}
          onPress={() => void cancelRun()}
        />
      ) : null}
    </ScreenScrollView>
  );
}

/** One run, read from top to bottom: what each agent said, the question it asks, how it ended. */
export function WorkflowRunRouteScreen({ route }: StaticScreenProps<WorkflowRunParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const { runId } = route.params;
  // A run the list leaves out is read on its own: the list holds only the newest runs.
  const lookUp = live.data !== null && !live.data.runs.some((run) => run.runId === runId);
  const unlisted = useEnvironmentQuery(
    lookUp ? serverEnvironment.workflowRun({ environmentId, input: { runId } }) : null,
  );
  const snapshot =
    live.data === null || (lookUp && unlisted.data === null && unlisted.error === null)
      ? null
      : withWorkflowRun(live.data, unlisted.data);
  const gt = useGT();
  const navigation = useNavigation();
  const groups =
    snapshot === null
      ? null
      : groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions);
  const node =
    groups === null
      ? undefined
      : allWorkflowRunNodes(groups).find((candidate) => candidate.run.runId === runId);
  const summary = snapshot?.workflows.find((workflow) => workflow.name === node?.run.workflow);
  const workflow =
    node === undefined ? null : summary === undefined ? node.run.workflow : workflowLabel(summary);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={workflow ?? gt({ context: "noun, page title for one workflow run" })`Run`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {snapshot === null ? (
        <EmptyState
          variant="plain"
          title={live.error === null ? gt`Loading the run…` : gt`Could not load the run`}
          detail={live.error ?? gt`One moment.`}
        />
      ) : node === undefined ? (
        <EmptyState
          variant="plain"
          title={gt`This run is not in the list`}
          detail={unlisted.error ?? gt`It may be older than the runs this server still lists.`}
        />
      ) : (
        <RunBody
          key={node.run.runId}
          environmentId={environmentId}
          node={node}
          workflow={workflow ?? node.run.workflow}
        />
      )}
    </View>
  );
}
