import { offersFirstSetup } from "@t3tools/client-runtime/project-setup";
import { needsYouQuestionKey } from "@t3tools/client-runtime/state/needs-you";
import {
  workflowList,
  workflowListOpensOn,
  workflowListWords,
  type WorkflowList,
  type WorkflowListRow,
  type WorkflowListTab,
} from "@t3tools/client-runtime/workflow-list";
import {
  workflowFirstQuestion,
  workflowLabel,
  workflowNeedsPerson,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowSummary } from "@t3tools/contracts/workflow";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, use, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useEnvironments } from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppBar } from "../../components/ui/AppBar";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenNotice } from "../../components/ui/ScreenNotice";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { reportFailure } from "./WorkflowStepCard";
import { useProjectsSetUp } from "./setup/useProjectSetup";
import { useStudioChat } from "../studio/useStudioChat";
import { useWorkflowSettingsOpener } from "./useWorkflowSettingsOpener";
import { useWorkflowThreadOpener } from "./useWorkflowThreadOpener";
import { workflowStartSections } from "./workflowStart.logic";
import { startDrafts } from "./workflowStartDrafts";

const TABS = [
  { value: "running", label: msg({ context: "tab, workflow runs under way" })`Running` },
  { value: "all", label: msg({ context: "tab, all workflow runs" })`All` },
] as const satisfies ReadonlyArray<{
  readonly value: WorkflowListTab;
  readonly label: string | Msg;
}>;

export const WORKFLOW_TONE_CLASS: Record<WorkflowRunTone, string> = {
  input: "text-warning-foreground",
  failed: "text-danger-foreground",
  working: "text-primary-text",
  quiet: "text-foreground-muted",
  done: "text-foreground-muted",
};

function RunRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: WorkflowListRow;
  readonly workflows: ReadonlyArray<WorkflowSummary>;
  /** The project's name, on a row that stands under no heading of it. */
  readonly project?: string | null;
}) {
  const { environmentId, row } = props;
  const { node } = row;
  const { run } = node;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useNowMinuteMs(run.endedAt === null);
  const threadOpener = useWorkflowThreadOpener(environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  const words = workflowListWords(row, props.workflows, m, { locale, nowMs });
  const openRun = () => navigation.navigate("WorkflowRun", { environmentId, runId: run.runId });
  const question = workflowFirstQuestion(node);
  const { unfinishedSetup } = row;
  const openChat =
    row.kind === "dispatcher" && !workflowNeedsPerson(node) && run.thread !== undefined
      ? threadOpener(run.thread)
      : null;
  const open =
    question !== undefined
      ? () =>
          navigation.navigate("NeedsYouItem", {
            item: needsYouQuestionKey(environmentId, question),
          })
      : (openChat ?? openRun);
  return (
    <View className="flex-row items-center border-b border-border-subtle">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[words.title, props.project, words.state?.word, words.line]
          .filter(Boolean)
          .join(", ")}
        className="min-w-0 flex-1 gap-0.5 px-5 py-3 active:bg-subtle"
        onPress={open}
      >
        <View className="flex-row items-baseline gap-3">
          <Text
            className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
            numberOfLines={2}
          >
            {words.title}
          </Text>
          {words.since === null ? null : (
            <Text className="text-xs text-foreground-muted">
              <RelativeTime timestamp={words.since} />
            </Text>
          )}
        </View>
        <Text className="text-sm text-foreground-muted" numberOfLines={2}>
          {words.state === null ? null : (
            <Text className={cn("font-t3-medium text-sm", WORKFLOW_TONE_CLASS[words.state.tone])}>
              {`${words.state.word}  `}
            </Text>
          )}
          {words.line}
        </Text>
        {props.project == null ? null : (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {props.project}
          </Text>
        )}
      </Pressable>
      {unfinishedSetup === undefined ? null : (
        <View className="pr-4">
          <Button
            size="compact"
            label={gt({ context: "continue a project's setup that isn't finished" })`Go on`}
            accessibilityLabel={gt`${{ run: words.title }}: go on`}
            onPress={() =>
              navigation.navigate("WorkflowSettingsSetup", {
                environmentId,
                projectId: unfinishedSetup,
              })
            }
          />
        </View>
      )}
      {openChat === null ? null : (
        <View className="pr-4">
          <Button
            size="compact"
            tone="text"
            label={gt({ context: "opens the log of what a project's dispatcher did" })`Its log`}
            accessibilityLabel={gt`${{ dispatcher: words.title }}: its log`}
            onPress={openRun}
          />
        </View>
      )}
    </View>
  );
}

/** One environment's workflows a person can start, each with Start, which asks to confirm. */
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
  const row = (workflow: WorkflowSummary) => (
    <View
      key={workflow.name}
      className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
          {workflowLabel(workflow)}
        </Text>
        {workflow.description === undefined ? null : (
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {workflow.description}
          </Text>
        )}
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
      {props.workflows.map(row)}
    </View>
  );
}

/** One environment's runs in the picked list, by project, with the background ones at its end. */
function EnvironmentRuns(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly workflows: ReadonlyArray<WorkflowSummary>;
  readonly list: WorkflowList;
}) {
  const gt = useGT();
  const [showBackground, setShowBackground] = useState(false);
  const { projects, background } = props.list;
  const row = (one: WorkflowListRow, project?: string | null) => (
    <RunRow
      key={one.node.run.runId}
      environmentId={props.environmentId}
      row={one}
      workflows={props.workflows}
      project={project}
    />
  );
  return (
    <View>
      {props.label === null ? null : (
        <Text className="px-5 pt-5 font-t3-medium text-xs text-foreground-muted">
          {props.label}
        </Text>
      )}
      {projects.map(({ key, title, rows }) => (
        <View key={key}>
          {title === null && projects.length === 1 ? null : (
            <Text
              accessibilityRole="header"
              className="px-5 pb-1 pt-5 font-t3-bold text-sm text-foreground"
              numberOfLines={1}
            >
              {title ?? gt({ context: "heading over workflow runs in no project" })`Other runs`}
            </Text>
          )}
          {rows.map((one) => row(one))}
        </View>
      ))}
      {background.length === 0 ? null : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showBackground }}
            className="items-center px-5 py-4 active:opacity-60"
            onPress={() => setShowBackground(!showBackground)}
          >
            <Text className="text-sm text-foreground-muted">
              {showBackground
                ? gt`Hide background runs`
                : gt`${plural(
                    { count: background.length },
                    {
                      one: part`Show ${{ count: background.length }} background run`,
                      other: part`Show ${{ count: background.length }} background runs`,
                    },
                  )}`}
            </Text>
          </Pressable>
          {showBackground ? background.map((one) => row(one, one.project)) : null}
        </>
      )}
    </View>
  );
}

/** The Workflows tab: its header, with the settings, over the runs. */
export function WorkflowsScreen(props: { readonly headerTrailing?: ReactNode }) {
  const gt = useGT();
  const navigation = useNavigation();
  // The native tab bar draws a tab's header before the tab is opened, and none of its body.
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const openSettings = useWorkflowSettingsOpener((environmentId) =>
    navigation.navigate("WorkflowSettings", { environmentId }),
  );
  const openSetup = useWorkflowSettingsOpener((environmentId) =>
    navigation.navigate("WorkflowSettingsSetup", { environmentId }),
  );
  return (
    <View collapsable={false} className="flex-1">
      <AppBar
        title={gt`Workflows`}
        actions={
          openSettings === null || openSetup === null
            ? undefined
            : [
                {
                  accessibilityLabel: gt`Set up a project`,
                  icon: "plus",
                  onPress: openSetup,
                },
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

/** The one big button of a server that can set projects up and has none; else what else there is. */
function FirstSetup(props: {
  readonly environmentId: EnvironmentId;
  /** The server's name, when there are several. */
  readonly label: string | null;
  readonly children?: ReactNode;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const setUp = useProjectsSetUp(environmentId);
  if (setUp === undefined) return null;
  if (setUp?.size !== 0) return props.children;
  return (
    <EmptyState
      variant="plain"
      title={gt`Set up a project`}
      detail={gt`Agents work on its tickets while you decide what matters.`}
      actionLabel={
        props.label === null
          ? gt`Set up a project`
          : gt`Set up a project on ${{ environment: props.label }}`
      }
      onAction={() => navigation.navigate("WorkflowSettingsSetup", { environmentId })}
    />
  );
}

/** The way into the Studio chat of each server that has one. */
function StudioRows() {
  const gt = useGT();
  const { servers, opening, open } = useStudioChat();
  return servers.map(({ environmentId, label }) => (
    <Pressable
      key={environmentId}
      accessibilityRole="button"
      accessibilityState={{ busy: opening === environmentId, disabled: opening !== null }}
      disabled={opening !== null}
      className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3 active:bg-subtle"
      onPress={() => void open(environmentId)}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-base text-foreground">
          {servers.length > 1
            ? gt`Studio on ${{ environment: label }}`
            : gt({ context: "name of the chat that changes settings" })`Studio`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {opening === environmentId
            ? gt`Opening…`
            : gt`Ask about your settings, or have them changed.`}
        </Text>
      </View>
      <SymbolView
        name="chevron.right"
        size={16}
        tintColorClassName="accent-chevron"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  ));
}

/** The runs of every environment this device is connected to, and what can be started there. */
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
  const threads = useThreadShells();
  const projects = useProjects();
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
  const firstSetups = sections.flatMap(({ environment, snapshot }) =>
    snapshot !== null && offersFirstSetup(snapshot) ? [environment] : [],
  );
  const settled = sections.every(({ snapshot, error }) => snapshot !== null || error !== null);
  const opening = withRuns.some(({ snapshot }) => workflowListOpensOn(snapshot) === "running")
    ? "running"
    : "all";
  const shown = tab ?? opening;
  // Chosen once, so a run that starts or ends never swaps the list being read.
  if (tab === null && settled && withRuns.length > 0) setTab(opening);
  const threadByKey = new Map(
    threads.map((thread) => [JSON.stringify([thread.environmentId, thread.id]), thread]),
  );
  const projectByKey = new Map(
    projects.map((project) => [JSON.stringify([project.environmentId, project.id]), project]),
  );
  const lists = withRuns.flatMap(({ environment, snapshot }) => {
    const list = workflowList(snapshot, shown, {
      environmentId: environment.environmentId,
      threadOf: (...key) => threadByKey.get(JSON.stringify(key)),
      projectTitle: (...key) => projectByKey.get(JSON.stringify(key))?.title ?? null,
    });
    return list.projects.length === 0 && list.background.length === 0
      ? []
      : [{ environment, snapshot, list }];
  });
  const noRuns =
    withRuns.length === 0 && starts.length === 0 && settled ? (
      <EmptyState
        variant="plain"
        title={gt`No workflow runs yet`}
        detail={gt`A workflow ties agents, code, schedules and questions to you into one run that survives restarts. Write one on your computer, under Workflows, then Edit workflow code.`}
      />
    ) : null;
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      <StudioRows />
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
      {firstSetups.map(({ environmentId, label }, index) => (
        <FirstSetup
          key={`setup:${environmentId}`}
          environmentId={environmentId}
          label={environments.length > 1 ? label : null}
        >
          {index === 0 ? noRuns : null}
        </FirstSetup>
      ))}
      {withRuns.length === 0 ? (
        firstSetups.length > 0 ? null : (
          noRuns
        )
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
          {lists.length === 0 ? (
            <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
              {shown === "running" ? gt`No work is under way.` : gt`No work yet.`}
            </Text>
          ) : null}
          {lists.map(({ environment, snapshot, list }) => (
            <EnvironmentRuns
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environments.length > 1 ? environment.label : null}
              workflows={snapshot.workflows}
              list={list}
            />
          ))}
        </>
      )}
      {/* Here whether or not there are runs: the first run must not remount it mid-start. */}
      {starts}
    </ScreenScrollView>
  );
}
