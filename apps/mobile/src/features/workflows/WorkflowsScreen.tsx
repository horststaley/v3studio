import {
  defaultWorkflowListTab,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowChip,
  workflowQuestionKinds,
  workflowRunAsksKind,
  workflowRunLists,
  workflowRunNow,
  workflowRunState,
  type WorkflowListTab,
  type WorkflowRunNode,
  type WorkflowRunTone,
  workflowLabel,
  workflowNameLabel,
  workflowRunTitle,
  workflowStartGroups,
  workflowStartStep,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunsSnapshot, WorkflowSummary } from "@t3tools/contracts/workflow";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, use, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkflowSubjectOpener, workflowSubjectLine } from "./WorkflowSubject";
import { AppBar } from "../../components/ui/AppBar";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenNotice } from "../../components/ui/ScreenNotice";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useServerConfigs } from "../../state/entities";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { reportFailure } from "./WorkflowStepCard";
import { useWorkflowSettingsOpener } from "./useWorkflowSettingsOpener";
import { workflowStartSections } from "./workflowStart.logic";
import { startDrafts } from "./workflowStartDrafts";

const TABS = [
  {
    value: "needs-you",
    label: msg({ context: "tab, workflow runs waiting on the user" })`Needs you`,
  },
  { value: "running", label: msg({ context: "tab, workflow runs under way" })`Running` },
  { value: "all", label: msg({ context: "tab, all workflow runs" })`All` },
] as const satisfies ReadonlyArray<{
  readonly value: WorkflowListTab;
  readonly label: string | Msg;
}>;

const NOTHING: Record<WorkflowListTab, string> = {
  "needs-you": msg("Nothing waits on you."),
  running: msg("Nothing is running."),
  all: msg("No runs yet."),
};

export const WORKFLOW_TONE_CLASS: Record<WorkflowRunTone, string> = {
  input: "text-warning-foreground",
  failed: "text-danger-foreground",
  working: "text-primary-text",
  quiet: "text-foreground-muted",
  done: "text-foreground-muted",
};

// The same few colours every time for one workflow, so a list is read by its marks.
const CHIP_CLASS = [
  "bg-primary/15 text-primary-text",
  "bg-warning/20 text-warning-foreground",
  "bg-danger/15 text-danger-foreground",
  "bg-subtle-strong text-foreground-secondary",
  "bg-foreground/10 text-foreground",
] as const;

export function WorkflowChip(props: { readonly name: string }) {
  const chip = workflowChip(props.name);
  const [surface, text] = (CHIP_CLASS[chip.tone % CHIP_CLASS.length] ?? CHIP_CLASS[0]).split(" ");
  return (
    <View className={cn("h-5 w-6 items-center justify-center rounded-md", surface)}>
      <Text className={cn("font-t3-bold text-3xs", text)}>{chip.letters}</Text>
    </View>
  );
}

function RunRow(props: {
  readonly node: WorkflowRunNode;
  /** What a person calls the run's workflow. */
  readonly workflow: string;
  /** What the run is called. */
  readonly title: string;
  readonly onOpen: () => void;
  /** Null when the run has no subject, or one this device cannot open. */
  readonly onOpenSubject: (() => void) | null;
}) {
  const { run } = props.node;
  const m = useMessages();
  const state = workflowRunState(props.node, m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.title}, ${state.word}`}
      className="gap-1 border-b border-border-subtle px-5 py-3 active:bg-subtle"
      onPress={props.onOpen}
    >
      <View className="flex-row items-center gap-2">
        <WorkflowChip name={run.workflow} />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {props.workflow}
        </Text>
        <Text className={cn("font-t3-medium text-xs", WORKFLOW_TONE_CLASS[state.tone])}>
          {state.word}
        </Text>
      </View>
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
        {props.title}
      </Text>
      {run.subject === undefined ? null : (
        <Pressable
          accessibilityRole="link"
          disabled={props.onOpenSubject === null}
          onPress={props.onOpenSubject ?? undefined}
          hitSlop={6}
          className="self-start active:opacity-60"
        >
          <Text
            className={cn(
              "text-xs",
              props.onOpenSubject === null ? "text-foreground-secondary" : "text-primary-text",
            )}
            numberOfLines={1}
          >
            {workflowSubjectLine(run.subject)}
          </Text>
        </Pressable>
      )}
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {workflowRunNow(props.node, m)}
        </Text>
        <Text className="text-xs text-foreground-muted">
          <RelativeTime timestamp={run.updatedAt} />
        </Text>
      </View>
    </Pressable>
  );
}

/** One environment's workflows, each with Start: at a tap after a confirm, or in the payload sheet. */
function WorkflowStartList(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly workflows: ReadonlyArray<WorkflowSummary>;
}) {
  const { environmentId } = props;
  const navigation = useNavigation();
  const gt = useGT();
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const start = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "workflow start",
    reportFailure: false,
  });
  const [starting, setStarting] = useState<string | null>(null);
  // Tab panes stay mounted when hidden: a start settling after a switch away leaves it be.
  const tab = use(NativeWorkspaceTabActivityContext);
  const run = async (workflow: string, idempotencyKey: string) => {
    setStarting(workflow);
    const result = await start({ environmentId, input: { workflow, idempotencyKey } });
    setStarting(null);
    if (result._tag !== "Success") return reportFailure(gt`Could not start the run`, result);
    startDrafts.started(environmentId, workflow, idempotencyKey);
    if (navigation.isFocused() && (tab === null || tab.isActive())) {
      navigation.navigate("WorkflowRun", { environmentId, runId: result.value.runId });
    }
  };
  const ask = (workflow: WorkflowSummary) => {
    if (workflowStartStep(workflow) === "payload") {
      // Not a push: a second tap before the sheet is up finds it rather than stacking another.
      return navigation.navigate("WorkflowStart", { environmentId, workflow: workflow.name });
    }
    // Taken as the confirm opens, not as it's answered: two confirms open at once send one key.
    const { key } = startDrafts.read(environmentId, workflow.name);
    Dialog.alert(gt`Start ${{ name: workflowLabel(workflow) }}?`, gt`A new run of it starts now.`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt({ context: "verb, starts a workflow run" })`Start`,
        onPress: () => void run(workflow.name, key),
      },
    ]);
  };
  const groups = workflowStartGroups(props.workflows);
  const row = (workflow: WorkflowSummary, automatic: boolean) => (
    <View
      key={workflow.name}
      className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3"
    >
      <WorkflowChip name={workflow.name} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
          {workflowLabel(workflow)}
        </Text>
        {workflow.description === undefined ? null : (
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {workflow.description}
          </Text>
        )}
        {automatic ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {gt`Automatic · ${{ triggers: workflow.triggers.join(", ") }}`}
          </Text>
        ) : null}
      </View>
      {canStart ? (
        <Button
          label={gt({ context: "verb, starts a workflow run" })`Start`}
          accessibilityLabel={gt`Start ${{ name: workflowLabel(workflow) }}`}
          size="compact"
          loading={starting === workflow.name}
          disabled={starting !== null}
          onPress={() => ask(workflow)}
        />
      ) : null}
    </View>
  );
  return (
    <View>
      <Text className="px-5 pb-1 pt-5 font-t3-medium text-xs text-foreground-muted">
        {props.label === null
          ? gt`Start a run`
          : gt`Start a run on ${{ environment: props.label }}`}
      </Text>
      {groups.byHand.map((workflow) => row(workflow, false))}
      {groups.automatic.length === 0 ? null : (
        <>
          <Text className="px-5 pb-1 pt-4 font-t3-medium text-xs text-foreground-muted">
            {gt({
              context: "heading over workflows that start on their own triggers",
            })`Run by themselves`}
          </Text>
          {groups.automatic.map((workflow) => row(workflow, true))}
        </>
      )}
    </View>
  );
}

/** One environment's runs in the picked list. */
function EnvironmentRuns(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly snapshot: WorkflowRunsSnapshot;
  readonly tab: WorkflowListTab;
  /** The kind of question to narrow Needs you to; null for every run in it. */
  readonly kind: string | null;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const subjectOpener = useWorkflowSubjectOpener(props.environmentId);
  const [showSkipped, setShowSkipped] = useState(false);
  const { snapshot, tab } = props;
  const visible = listedWorkflowRuns(snapshot.runs, showSkipped);
  const inTab = workflowRunLists(
    groupWorkflowRuns(snapshot.workflows, visible.runs, snapshot.questions),
  )[tab];
  const kind = tab === "needs-you" ? props.kind : null;
  const locale = useFormattingLocale();
  const labelOf = (name: string) => workflowNameLabel(name, snapshot.workflows);
  const listed =
    kind === null
      ? inTab
      : inTab.filter((node) => workflowRunAsksKind(snapshot.workflows, node, kind));
  return (
    <View>
      {props.label === null ? null : (
        <Text className="px-5 pb-1 pt-3 font-t3-medium text-xs text-foreground-muted">
          {props.label}
        </Text>
      )}
      {listed.length === 0 ? (
        <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
          {kind === null ? m(NOTHING[tab]) : gt`No questions of this kind wait on you.`}
        </Text>
      ) : (
        listed.map((node) => (
          <RunRow
            key={node.run.runId}
            node={node}
            workflow={labelOf(node.run.workflow)}
            title={workflowRunTitle(node.run, snapshot.workflows, locale)}
            onOpenSubject={node.run.subject === undefined ? null : subjectOpener(node.run.subject)}
            onOpen={() =>
              navigation.navigate("WorkflowRun", {
                environmentId: props.environmentId,
                runId: node.run.runId,
              })
            }
          />
        ))
      )}
      {tab === "all" && visible.skipped > 0 ? (
        <Pressable
          accessibilityRole="button"
          className="items-center px-5 py-4"
          onPress={() => setShowSkipped(!showSkipped)}
        >
          <Text className="text-xs text-foreground-muted">
            {showSkipped
              ? gt`Hide runs with nothing to do`
              : gt`Show ${{ count: visible.skipped }} with nothing to do`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const TAB_ORDER: ReadonlyArray<WorkflowListTab> = ["needs-you", "running", "all"];

/** What waits on a person in each environment, as the kinds of question are counted from. */
const needsYouSources = (snapshots: ReadonlyArray<WorkflowRunsSnapshot>) =>
  snapshots.map((snapshot) => ({
    workflows: snapshot.workflows,
    nodes: workflowRunLists(
      groupWorkflowRuns(
        snapshot.workflows,
        listedWorkflowRuns(snapshot.runs, false).runs,
        snapshot.questions,
      ),
    )["needs-you"],
  }));

/** The Workflows tab: its header, with the settings, over the runs. */
export function WorkflowsScreen(props: { readonly headerTrailing?: ReactNode }) {
  const gt = useGT();
  const navigation = useNavigation();
  // The native tab bar draws a tab's header before the tab is opened, and none of its body.
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const openSettings = useWorkflowSettingsOpener((environmentId) =>
    navigation.navigate("WorkflowSettings", { environmentId }),
  );
  return (
    <View collapsable={false} className="flex-1">
      <AppBar
        title={gt`Workflows`}
        actions={
          openSettings === null
            ? undefined
            : [
                {
                  accessibilityLabel: gt`Workflow settings`,
                  icon: "slider.horizontal.3",
                  onPress: openSettings,
                },
              ]
        }
        trailing={props.headerTrailing}
        hideBottomBorder
      />
      <ScreenContent surface="screen">{headerOnly ? null : <WorkflowRuns />}</ScreenContent>
    </View>
  );
}

/** What waits on you first, in every environment this device is connected to. */
function WorkflowRuns() {
  const { environments, isReady } = useEnvironments();
  const configs = useServerConfigs();
  const [tab, setTab] = useState<WorkflowListTab | null>(null);
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const live = useAtomValue(
    serverEnvironment.workflowsLiveAcross(
      JSON.stringify(environments.map((environment) => environment.environmentId)),
    ),
  );
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (isReady && environments.length === 0) {
    return (
      <ScreenNotice>
        <EmptyState
          variant="plain"
          title={gt`No environment connected`}
          detail={gt`Connect an environment to see its workflow runs.`}
        />
      </ScreenNotice>
    );
  }
  const sections = environments.map((environment) => {
    const result = live.find((entry) => entry.environmentId === environment.environmentId)?.result;
    return {
      environment,
      // A server with workflows off sends empty lists, not an error; one without them at all fails.
      off:
        result?._tag !== "Failure" &&
        configs.get(environment.environmentId)?.settings.workflowsEnabled === false,
      snapshot: result === undefined ? null : Option.getOrNull(AsyncResult.value(result)),
      error: result?._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null,
    };
  });
  if (sections.length > 0 && sections.every(({ off }) => off)) {
    return (
      <ScreenNotice>
        <EmptyState
          variant="plain"
          title={gt`Workflows are off`}
          detail={gt`Turn them on in the server's Settings → Labs, on the desktop or web app.`}
        />
      </ScreenNotice>
    );
  }
  const withRuns = sections.flatMap(({ environment, snapshot }) =>
    snapshot !== null && snapshot.runs.length > 0 ? [{ environment, snapshot }] : [],
  );
  const startable = workflowStartSections(sections);
  const starts = startable.map(({ environment, workflows }) => (
    <WorkflowStartList
      key={`start:${environment.environmentId}`}
      environmentId={environment.environmentId}
      label={environments.length > 1 ? environment.label : null}
      workflows={workflows}
    />
  ));
  const settled = sections.every(({ snapshot, error }) => snapshot !== null || error !== null);
  // Open on the most pressing list any environment has.
  const opening =
    TAB_ORDER.find((candidate) =>
      withRuns.some(
        ({ snapshot }) =>
          defaultWorkflowListTab(
            groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
          ) === candidate,
      ),
    ) ?? "all";
  const shown = tab ?? opening;
  // The pick stays when its last question is answered: the rest must not appear in its place.
  const kind =
    shown === "needs-you" && AsyncResult.isSuccess(preferences)
      ? (preferences.value.workflowQuestionKind ?? null)
      : null;
  const kinds =
    shown === "needs-you"
      ? workflowQuestionKinds(needsYouSources(withRuns.map(({ snapshot }) => snapshot)), kind)
      : [];
  const pickKind = (next: string | undefined) => {
    // Held here, so answering the kind's last question does not move the list on.
    setTab("needs-you");
    void savePreferences({ workflowQuestionKind: next });
  };
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      {sections.flatMap(({ environment, snapshot, error, off }) =>
        off
          ? [
              <Text
                key={`off:${environment.environmentId}`}
                className="px-5 py-3 text-sm text-foreground-muted"
              >
                {gt`Workflows are off on ${{ name: environment.label }}. Turn them on in its Settings → Labs, on the desktop or web app.`}
              </Text>,
            ]
          : snapshot === null && error !== null
            ? [
                <Text
                  key={`error:${environment.environmentId}`}
                  className="px-5 py-3 text-sm text-danger-foreground"
                >
                  {environments.length > 1 ? `${environment.label}: ${error}` : error}
                </Text>,
              ]
            : [],
      )}
      {withRuns.length === 0 ? (
        starts.length > 0 ? null : settled ? (
          <EmptyState
            variant="plain"
            title={gt`No workflow runs yet`}
            detail={gt`A workflow ties agents, code, schedules and questions to you into one run that survives restarts. Write one on your computer, under Workflows, then Definitions.`}
          />
        ) : null
      ) : (
        <>
          <View className="px-5 pb-2 pt-3">
            <SegmentedControl
              options={TABS.map((option) => ({ ...option, label: m(option.label) }))}
              selected={shown}
              onSelect={setTab}
              role="tab"
            />
          </View>
          {kinds.length === 0 ? null : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="gap-2 px-5 pb-2"
            >
              <Chip
                label={gt({ context: "filter, every kind of workflow question" })`All kinds`}
                selected={kind === null}
                onPress={() => pickKind(undefined)}
              />
              {kinds.map((candidate) => (
                <Chip
                  key={candidate.kind}
                  label={`${
                    candidate.label ??
                    gt({ context: "workflow questions that have no kind" })`Other`
                  } ${candidate.count}`}
                  selected={kind === candidate.kind}
                  onPress={() => pickKind(candidate.kind)}
                />
              ))}
            </ScrollView>
          )}
          {withRuns.map(({ environment, snapshot }) => (
            <EnvironmentRuns
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environments.length > 1 ? environment.label : null}
              snapshot={snapshot}
              tab={shown}
              kind={kind}
            />
          ))}
        </>
      )}
      {/* Here whether or not there are runs: the first run must not remount it mid-start. */}
      {starts}
    </ScreenScrollView>
  );
}
