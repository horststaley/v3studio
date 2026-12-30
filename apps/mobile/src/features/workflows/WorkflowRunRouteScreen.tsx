import { useAtomValue } from "@effect/atom-react";
import { setupProjectOf, setupRunResult } from "@t3tools/client-runtime/project-setup";
import { workflowStartedAgo } from "@t3tools/client-runtime/relative-time";
import {
  workflowChatOf,
  workflowListTitle,
  workflowProjectOf,
} from "@t3tools/client-runtime/workflow-list";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  workflowAnswer,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunState,
  type WorkflowBeat,
  type WorkflowRunNode,
  withWorkflowRun,
  workflowFeedBeats,
  workflowNameLabel,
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
  workflowPicturedSteps,
  workflowStepTitle,
  workflowSubjectOpens,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_PROPOSAL_WORKFLOW, PROJECT_SETUP_WORKFLOW } from "@t3tools/contracts/projectSetup";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { cn } from "../../lib/cn";
import { useProjects, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Card, reportFailure, workflowRunFeedOf, Details } from "./WorkflowStepCard";
import { ProjectSetupOutcome } from "./setup/ProjectSetupOutcome";
import { useWorkflowThreadOpener } from "./useWorkflowThreadOpener";
import { WORKFLOW_TONE_CLASS } from "./WorkflowsScreen";
import { WorkflowWakeLog } from "./WorkflowWakeLog";
import { useWorkflowSubjectOpener } from "./WorkflowSubject";
import { WorkflowTimeline } from "./WorkflowTimeline";
import { ScreenNotice } from "../../components/ui/ScreenNotice";
import { useNowMinuteMs } from "../../lib/clock";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { workflowSubjectProject } from "./WorkflowMarkdown";
import { WorkflowQuestionCard, type WorkflowQuestionReason } from "./WorkflowQuestionCard";

export type WorkflowRunParams = {
  readonly environmentId: string;
  readonly runId: string;
};

function RunBody(props: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkflowRunNode;
  /** What a person calls the run's workflow. */
  readonly workflow: string;
  /** What the run is called. */
  readonly title: string;
  /** Whether it is a project's dispatcher, read as the times it was woken. */
  readonly dispatcher: boolean;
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
  // The sections opened here, by name: they stay as left while the run goes on.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [reasons, setReasons] = useState<Readonly<Record<string, WorkflowQuestionReason>>>({});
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
  const subjectOpens = run.subject === undefined ? null : workflowSubjectOpens(run.subject, m);
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  const chat = workflowChatOf(run, props.dispatcher, detail.data?.steps);
  const openChat = chat === null ? null : threadOpener(chat);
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
  const read = detail.data === null ? null : workflowRunFeedOf(node, detail.data, all, nowMs, m);
  const feed = read?.rows ?? null;
  const beats = workflowFeedBeats(feed ?? []);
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
      <WorkflowQuestionCard
        inline={inline}
        stepNamed={stepNamed}
        key={`question:${asked.name}`}
        environmentId={environmentId}
        question={asked}
        project={workflowSubjectProject(environmentId, run.subject)}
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
      <Text className="text-sm text-foreground">{workflowPauseLine(run, m, pausedAt)}</Text>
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
  const setupProject = run.workflow === PROJECT_SETUP_WORKFLOW ? setupProjectOf(run) : null;
  // The setup's page shows what a proposal holds, in words of its own.
  const showsFields = run.workflow !== PROJECT_PROPOSAL_WORKFLOW;
  // A list sends a large result cut short; the run itself has all of it.
  const result = detail.data?.run.result ?? run.result;
  // What a completed run came to, in its workflow's words, as the web's end card says it.
  const outcome = workflowRunOutcome(run);
  const cameTo =
    ended && outcome !== null ? <Text className="text-sm text-foreground">{outcome}</Text> : null;
  const setupOutcome =
    ended && setupProject !== null ? (
      <ProjectSetupOutcome
        environmentId={environmentId}
        projectId={ProjectId.make(setupProject)}
        result={setupRunResult(run, { data: detail.data, problem: detail.error })}
      />
    ) : null;
  // A result that is words shows as one plain line when the run gave no outcome, as on the web;
  // its fields only behind "Show details".
  const resultLines = workflowShownResult((run.detail?.trim() ?? "") === "" ? result : null);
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
    <KeyboardScrollView
      contentInsetAdjustmentBehavior="automatic"
      // With the reason's keyboard up, a tap on a choice answers; it does not only put it away.
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4 pt-3"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="gap-1 px-1">
        <View className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-1 font-t3-bold text-lg text-foreground">{props.title}</Text>
          <Text className={cn("font-t3-medium text-sm", WORKFLOW_TONE_CLASS[state.tone])}>
            {state.word}
          </Text>
        </View>
        <Text className="text-xs text-foreground-muted">
          <RelativeTime timestamp={run.startedAt} sentence={workflowStartedAgo(props.workflow)} />
        </Text>
        {subjectOpens === null || openSubject === null ? null : (
          <Pressable
            accessibilityRole="link"
            onPress={openSubject}
            className="self-start pt-1 active:opacity-60"
          >
            <Text className="text-sm text-primary-text" numberOfLines={1}>
              {subjectOpens}
            </Text>
          </Pressable>
        )}
      </View>
      {openChat === null ? null : (
        <Button
          tone={props.dispatcher ? "primary" : "secondary"}
          fullWidth
          label={gt`Open its chat`}
          onPress={openChat}
        />
      )}
      {feed === null ? (
        <>
          <Text className="px-1 text-sm text-foreground-muted">
            {detail.error ?? gt`Loading the run's steps…`}
          </Text>
          {/* What a setup came to can be gone on from without its steps. */}
          {detail.error !== null && setupOutcome !== null ? (
            <View className="gap-4">
              {cameTo}
              {setupOutcome}
            </View>
          ) : null}
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : props.dispatcher && !all ? (
        <View className="gap-4">
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
          <WorkflowWakeLog steps={detail.data?.steps ?? []} onOpenStep={openStep} />
          {(detail.data?.steps.length ?? 0) > 0 ? (
            <Button tone="text" label={gt`Show all steps`} onPress={() => setAll(true)} />
          ) : null}
        </View>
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
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked, stepNamed) => question(asked, true, stepNamed)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
            opened={opened}
            onFold={(section) =>
              setOpened((current) => {
                const next = new Set(current);
                if (!next.delete(section)) next.add(section);
                return next;
              })
            }
            openedAtMs={openedAtMs}
          />
          {/* Always there: all steps show the bookkeeping too. */}
          {(detail.data?.steps.length ?? 0) > 0 ? (
            <Button
              tone="text"
              label={all ? gt`Show fewer steps` : gt`Show all steps`}
              onPress={() => setAll((shown) => !shown)}
            />
          ) : null}
          {cameTo}
          {setupOutcome}
          {/* A result's fields are the workflow's code: they show only behind "Show details". */}
          {ended && setupProject === null && run.status === "completed" && resultSaysMore ? (
            <View className="gap-2 border-t border-border pt-3">
              {resultLines.map((line) => (
                <Text key={line.value} className="text-sm text-foreground">
                  {line.value}
                </Text>
              ))}
            </View>
          ) : null}
          {ended && setupProject === null && showsFields && workflowResultBeyondWords(result) ? (
            <Details lines={workflowResultLines(result, m)} />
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
    </KeyboardScrollView>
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
  const locale = useFormattingLocale();
  const m = useMessages();
  const threads = useThreadShells();
  const projects = useProjects();
  const project =
    node === undefined
      ? null
      : workflowProjectOf(node.run, {
          environmentId,
          threadOf: (at, id) =>
            threads.find((thread) => thread.environmentId === at && thread.id === id),
          projectTitle: (at, id) =>
            projects.find((one) => one.environmentId === at && one.id === id)?.title ?? null,
        }).title;
  const workflow =
    node === undefined ? null : workflowNameLabel(node.run.workflow, snapshot?.workflows);
  const dispatcher =
    snapshot?.workflows.find((one) => one.name === node?.run.workflow)?.listed === "dispatcher";
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        // A dispatcher goes by one name, its project's, which the page's heading says.
        title={
          workflow === null || dispatcher
            ? gt({ context: "noun, page title for one workflow run" })`Run`
            : workflow
        }
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {snapshot === null ? (
        <ScreenNotice>
          <EmptyState
            variant="plain"
            title={live.error === null ? gt`Loading the run…` : gt`Could not load the run`}
            detail={live.error ?? gt`One moment.`}
          />
        </ScreenNotice>
      ) : node === undefined ? (
        <ScreenNotice>
          <EmptyState
            variant="plain"
            title={gt`This run is not in the list`}
            detail={unlisted.error ?? gt`It may be older than the runs this server still lists.`}
          />
        </ScreenNotice>
      ) : (
        <RunBody
          key={node.run.runId}
          environmentId={environmentId}
          node={node}
          workflow={workflow ?? node.run.workflow}
          title={workflowListTitle(node.run, project, snapshot.workflows, m, locale)}
          dispatcher={dispatcher}
        />
      )}
    </View>
  );
}
