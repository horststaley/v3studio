import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
  workflowBeatText,
  workflowRunNowMs,
  workflowShownResult,
  workflowStepText,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId, readableWorkflowStepName } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useNowMinuteMs } from "../../lib/clock";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionId } from "../../state/session";
import { BeatCard, Card, Facts, workflowRunFeedOf } from "./WorkflowStepCard";
import { useWorkflowThreadOpener } from "./useWorkflowThreadOpener";

export type WorkflowStepParams = {
  readonly environmentId: string;
  readonly runId: string;
  readonly step: string;
  /** Opened from all the steps, which show the journal's names and fields. */
  readonly all?: boolean;
};

/** One step of a run, opened from its node in the flow: what it came to, what it said, its links. */
export function WorkflowStepSheet({ route }: StaticScreenProps<WorkflowStepParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const sessionId = useEnvironmentSessionId(environmentId);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detail = useEnvironmentQuery(
    serverEnvironment.workflowRun({ environmentId, input: { runId: route.params.runId } }),
  );
  const snapshot = live.data === null ? null : withWorkflowRun(live.data, detail.data);
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === route.params.runId);
  const all = route.params.all === true;
  // Ticks while the run goes on, as its run screen does, so both leave out the same steps.
  const clockMs = useNowMinuteMs(node !== undefined && node.run.endedAt === null);
  const nowMs = node === undefined ? clockMs : workflowRunNowMs(node.run, clockMs);
  const feedOf = (every: boolean) =>
    node === undefined || detail.data === null
      ? []
      : workflowRunFeedOf(node, detail.data, every, nowMs).rows;
  const beatIn = (rows: ReturnType<typeof feedOf>) =>
    rows
      .flatMap((row) => (row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row]))
      .find((candidate) => candidate.name === route.params.step);
  const feed = feedOf(all);
  // A pill of quick steps is opened by its first one, and a step can join a pill once it ends.
  const quick = feed.find(
    (row) => row.kind === "quick" && row.steps.some((step) => step.name === route.params.step),
  );
  const quickSteps = quick?.kind === "quick" ? quick.steps : [];
  // A step can drop out of the shown ones while its sheet is open, as a stuck bookkeeping step
  // does once it ends: it is still the step, read among all of them.
  const beat = beatIn(feed) ?? (all || quickSteps.length > 0 ? undefined : beatIn(feedOf(true)));
  // A thread or a run replaces the leaf sheet so workspace back navigation still works.
  const threadOpener = useWorkflowThreadOpener(
    environmentId,
    (thread) => navigation.dispatch(StackActions.replace("Thread", thread)),
    { replace: true },
  );
  const openRun = (runId: string) =>
    navigation.dispatch(StackActions.replace("WorkflowRun", { environmentId, runId }));
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={
          all
            ? quickSteps.length > 1
              ? quickSteps.map((step) => step.name).join(" · ")
              : route.params.step
            : quickSteps.length > 0
              ? quickSteps.map(workflowStepText).join(" · ")
              : beat === undefined
                ? readableWorkflowStepName(route.params.step)
                : workflowBeatText(beat)
        }
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {quickSteps.length > 0 ? (
            <Card>
              {quickSteps.map((step) => {
                // A result's fields and JSON show among all steps; otherwise only words do.
                const lines = workflowShownResult(step.result, all);
                return (
                  <View key={step.name} className="gap-1">
                    <Text className="font-t3-medium text-sm text-foreground">
                      {all ? step.name : workflowStepText(step)}
                    </Text>
                    <Facts
                      facts={lines.flatMap((line) =>
                        line.label === null ? [] : [{ label: line.label, value: line.value }],
                      )}
                    />
                    {lines
                      .filter((line) => line.label === null)
                      .map((line) => (
                        <Text key={line.value} className="text-sm text-foreground-secondary">
                          {line.value}
                        </Text>
                      ))}
                  </View>
                );
              })}
            </Card>
          ) : beat === undefined ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {detail.error ?? live.error ?? gt`Loading the step…`}
            </Text>
          ) : (
            <BeatCard
              beat={beat}
              environmentId={environmentId}
              references={detail.data?.references ?? []}
              all={all}
              sessionId={sessionId}
              onOpenThread={beat.thread === null ? null : threadOpener(beat.thread)}
              onOpenRun={openRun}
            />
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
