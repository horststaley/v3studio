import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import {
  completeSetupChoices,
  dailyAmounts,
  type ProjectSetupChoice,
  type ProjectSetupChoosing,
  type ProjectSetupDraft,
  projectSetupForm,
  type ProjectSetupRow,
  type ProjectSetupValues,
  setupChoicesLeft,
  setupEdit,
  setupModelsText,
  setupProblemsAt,
  typedUsdMicros,
  usdText,
} from "@t3tools/client-runtime/project-setup";
import { workflowStepText } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSetupChoices } from "@t3tools/contracts/projectSetup";
import { type WorkflowStep, workflowStepShown } from "@t3tools/contracts/workflow";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { useEnvironmentServerConfig, useProjects } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { FormField, SelectRow } from "../../settings/components/SettingsRows";
import { SettingsScreen } from "../../settings/components/SettingsScreen";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { FieldControl, PROJECT_SETUP_FORM } from "../settings/WorkflowSettingsFields";
import { MoreSettings } from "../settings/WorkflowSettingsMore";
import { FieldBlock } from "../settings/WorkflowSettingsRouteScreen";
import { workflowSettingsServers } from "../settings/workflowSettingsServer.logic";
import { ProjectSetupNext, ProjectSetupNotes, ProjectSetupParts } from "./ProjectSetupOutcome";
import { useIsTooOldToSetUp, useProjectSetup, useProjectsSetUp } from "./useProjectSetup";

export type ProjectSetupParams = {
  readonly environmentId: string;
  /** Absent until one is picked. */
  readonly projectId?: string;
};

/** Sets a project up for the workflows: V3 Studio proposes every choice, and the owner says yes. */
export function ProjectSetupRouteScreen({ route }: StaticScreenProps<ProjectSetupParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const project = useProjects().find(
    (candidate) =>
      candidate.environmentId === environmentId && candidate.id === route.params.projectId,
  );
  const tooOld = useIsTooOldToSetUp(environmentId);
  return (
    <SettingsScreen title={gt`Set up a project`}>
      <ScreenScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-1 text-sm text-foreground-muted">
          <T>
            V3 Studio looks at the project and fills everything in. Change what you want, then say
            yes: nothing is set up before that.
          </T>
        </Text>
        <ProjectSection environmentId={environmentId} picked={project} tooOld={tooOld} />
        {tooOld ? (
          <TooOld />
        ) : project === undefined ? null : (
          <PickedProject
            key={`${environmentId}/${project.id}`}
            environmentId={environmentId}
            projectId={project.id}
            title={project.title}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** The projects on this server, or one to add with the app's own Add project. */
function ProjectSection({
  environmentId,
  picked,
  tooOld,
}: {
  readonly environmentId: EnvironmentId;
  /** Only another server helps then. */
  readonly tooOld: boolean;
  readonly picked: { readonly id: ProjectId; readonly title: string } | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const servers = workflowSettingsServers(useEnvironments().environments);
  const server = servers.find((entry) => entry.environmentId === environmentId);
  const projects = useProjects()
    .filter((project) => project.environmentId === environmentId && project.archivedAt == null)
    .sort((left, right) => left.title.localeCompare(right.title));
  const setUp = useProjectsSetUp(environmentId);
  const canCreate = useEnvironmentServerConfig(environmentId)?.newProjectsRoot !== undefined;
  const pick = (params: ProjectSetupParams) =>
    navigation.setParams({ projectId: undefined, ...params });
  const choosesServer = servers.length > 1 && server !== undefined;
  if (tooOld && !choosesServer) return null;
  return (
    <SettingsSection
      title={gt({ context: "heading: the project to set up" })`The project`}
      separated
    >
      {!choosesServer ? null : (
        <SelectRow
          label={gt`Environment`}
          value={server.label}
          actions={servers.map((entry) => ({
            id: entry.environmentId,
            title: entry.label,
            state: entry.environmentId === environmentId ? ("on" as const) : undefined,
          }))}
          onSelect={(id) => pick({ environmentId: id })}
        />
      )}
      {tooOld || projects.length === 0 ? null : (
        <SelectRow
          label={gt`Project`}
          value={picked?.title ?? gt`Choose a project`}
          actions={projects.map((project) => ({
            id: project.id,
            title: setUp?.get(project.id)?.on
              ? gt`${{ project: project.title }} (on)`
              : project.title,
            state: project.id === picked?.id ? ("on" as const) : undefined,
          }))}
          onSelect={(projectId) => pick({ environmentId, projectId })}
        />
      )}
      {tooOld ? null : (
        <AddRow
          icon="folder.badge.plus"
          label={gt`Another repository`}
          onPress={() => navigation.navigate("AddProject", { environmentId })}
        />
      )}
      {canCreate && !tooOld ? (
        <AddRow
          icon="plus"
          label={gt`New repository`}
          onPress={() => navigation.navigate("AddProjectNew", { environmentId })}
        />
      ) : null}
    </SettingsSection>
  );
}

function AddRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColorClassName="accent-primary-text"
        type="monochrome"
      />
      <Text textRole="body" className="min-w-0 flex-1 text-primary-text">
        {props.label}
      </Text>
    </Pressable>
  );
}

function PickedProject({
  environmentId,
  projectId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const setup = useProjectSetup(environmentId, projectId);
  const { view, draft } = setup;
  const retryClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    label: "project clone retry",
  });
  const openRun = (runId: string) => navigation.navigate("WorkflowRun", { environmentId, runId });
  const shown = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a start answered after the owner picked another project must not open its run over that one's page
  useLayoutEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const start = async (choices: ProjectSetupChoices) => {
    const runId = await setup.start(choices);
    // Nor over a page they moved on to, which leaves this one mounted below it.
    if (runId !== null && shown.current && navigation.isFocused()) openRun(runId);
  };
  switch (view.kind) {
    case "loading":
      return setup.problem === null ? (
        <Working text={gt`Loading…`} />
      ) : (
        <Message title={gt`This server's workflows can't be read now`} text={setup.problem} />
      );
    case "old-server":
      return <TooOld />;
    case "no-rights":
      return (
        <Message
          title={gt`You can't set up projects on this server`}
          text={gt`This connection may only look. Ask the server's owner for full access.`}
        />
      );
    case "cloning":
      return view.clone.phase === "running" ? (
        <Working
          text={gt`Copying the repository to the server. ${{ progress: projectCloneProgressSummary(view.clone, m) }}`}
        />
      ) : (
        <Message
          title={gt`The repository wasn't copied to the server`}
          text={view.clone.error ?? ""}
          action={
            <Button
              tone="primary"
              label={gt`Try again`}
              onPress={() => void retryClone({ environmentId, input: { projectId } })}
            />
          }
        />
      );
    case "running": {
      const { run } = view;
      return (
        <Message
          title={gt`${{ project: title }} is being set up`}
          text={gt`It asks for your Yes, then shows how far it is.`}
          action={
            <Button
              tone="primary"
              label={gt({ context: "button, opens a page" })`Open`}
              loading={run === null}
              onPress={() => (run === null ? undefined : openRun(run.runId))}
            />
          }
        />
      );
    }
    case "ready":
      return (
        <>
          <Message
            title={
              view.seen
                ? gt`${{ project: title }} is set up`
                : gt`This project is in the workflows already`
            }
            text={view.settings?.on === true ? gt`It is on.` : gt`It is off until you turn it on.`}
          />
          <ProjectSetupNext environmentId={environmentId} projectId={projectId} />
          <Button tone="text" label={gt`Check its setup again`} onPress={setup.lookAgain} />
        </>
      );
    case "looking":
      return (
        <View className="gap-3">
          <Working
            text={gt`V3 Studio is looking at ${{ project: title }}. This can take a few minutes.`}
          />
          <Steps steps={setup.steps} />
        </View>
      );
    case "no-proposal":
      return (
        <Message
          warning
          title={gt`V3 Studio couldn't look at ${{ project: title }}`}
          text={view.why ?? gt`Its answer couldn't be read.`}
          action={<Button tone="primary" label={gt`Try again`} onPress={setup.look} />}
        />
      );
    case "choose":
      return (
        <Choices
          environmentId={environmentId}
          projectId={projectId}
          view={view}
          draft={draft}
          onEdit={setup.edit}
          onLook={setup.look}
          onStart={(choices) => void start(choices)}
        />
      );
  }
}

function TooOld() {
  const gt = useGT();
  return (
    <Message
      title={gt`This server can't set up projects yet`}
      text={gt`Update V3 Studio on it, then come back here.`}
    />
  );
}

function Working({ text }: { readonly text: string }) {
  return (
    <View className="flex-row items-center gap-3 px-1" accessibilityLiveRegion="polite">
      <AppActivityIndicator size="small" />
      <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{text}</Text>
    </View>
  );
}

function Message({
  title,
  text,
  action = null,
  warning = false,
}: {
  readonly title: string;
  readonly text: string;
  readonly action?: ReactNode;
  readonly warning?: boolean;
}) {
  return (
    <View className="gap-3 px-1" accessibilityLiveRegion="polite">
      <View className="gap-1">
        <Text
          textRole="headline"
          className={warning ? "text-warning-foreground" : "text-foreground"}
        >
          {title}
        </Text>
        {text === "" ? null : <Text className="text-sm text-foreground-muted">{text}</Text>}
      </View>
      {action}
    </View>
  );
}

/** What the server is doing to look at a project, as its run tells it. */
function Steps({ steps }: { readonly steps: ReadonlyArray<WorkflowStep> }) {
  const m = useMessages();
  return steps
    .filter((step) => workflowStepShown(step, Date.parse(step.startedAt)))
    .map((step) => (
      <View key={step.name} className="flex-row items-center gap-3 px-1">
        {step.status === "running" ? (
          <AppActivityIndicator size="small" />
        ) : (
          <SymbolView
            name="checkmark"
            size={16}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        )}
        <Text className="min-w-0 flex-1 text-sm text-foreground">{workflowStepText(step, m)}</Text>
      </View>
    ));
}

function Problems({ problems }: { readonly problems: ReadonlyArray<string> }) {
  return problems.map((problem) => (
    <Text
      key={problem}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="text-sm text-danger-foreground"
    >
      {problem}
    </Text>
  ));
}

function Choices({
  environmentId,
  projectId,
  view,
  draft,
  onEdit,
  onLook,
  onStart,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly view: ProjectSetupChoosing;
  readonly draft: ProjectSetupDraft;
  readonly onEdit: (change: Partial<ProjectSetupValues>) => void;
  readonly onLook: () => void;
  readonly onStart: (choices: ProjectSetupChoices) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { proposal, values, before, stopped, locked } = view;
  const [more, setMore] = useState(false);
  const providers = useEnvironmentServerConfig(environmentId)?.providers ?? [];
  const form = projectSetupForm(proposal, values, m);
  const left = setupChoicesLeft(values);
  const problemsOf = (choice: ProjectSetupChoice | null) =>
    setupProblemsAt(view, choice, draft.changed);
  const marked =
    before?.state === "refused" &&
    before.problems.some(
      ({ choice }) => choice !== null && problemsOf(choice as ProjectSetupChoice).length > 0,
    );
  // Why "Look again" did nothing.
  const notLooked = draft.proposalProblem === null ? [] : [draft.proposalProblem.text];
  const asksOwner = ({ choice }: ProjectSetupRow) =>
    left.includes(choice) || problemsOf(choice).length > 0;
  const moreOpen = more || [...form.models, ...form.more].some(asksOwner);
  const models = gt({ context: "heading: the AI models a project's agents use" })`Models`;
  // How to add a workspace belongs beside that choice, which is empty for want of one.
  const noWorkspace = proposal.choices.workspace.value === null;
  const aboutWorkspace = noWorkspace
    ? proposal.notYet.filter((note) => note.todo !== undefined)
    : [];
  const notYet = proposal.notYet.filter((note) => !aboutWorkspace.includes(note));
  const row = ({ choice, field, value }: ProjectSetupRow, first: boolean) => {
    const change = (next: Parameters<typeof setupEdit>[2]) =>
      onEdit(setupEdit(proposal, choice, next));
    return (
      <View key={choice}>
        <FieldBlock
          first={first}
          field={field}
          value={value}
          saved={value}
          zone={null}
          problems={problemsOf(choice)}
        >
          {field.kind === "long-text" ? (
            <FormField
              label={field.title}
              value={typeof value === "string" ? value : ""}
              multiline
              disabled={locked}
              onChange={change}
            />
          ) : (
            <FieldControl
              target={{
                environmentId,
                name: PROJECT_SETUP_FORM,
                entry: projectId,
                field: choice,
              }}
              field={field}
              value={value}
              project={projectId}
              asksPictures={false}
              disabled={locked}
              onChange={change}
            />
          )}
        </FieldBlock>
        {choice === "workspace" ? <ProjectSetupNotes notes={aboutWorkspace} /> : null}
      </View>
    );
  };
  const [repo, base, ...others] = form.first;
  const choices = completeSetupChoices(values);
  return (
    <>
      {before?.state === "incomplete" ? (
        <SettingsSection
          title={gt`Set up in part`}
          footer={gt`Set it up again to go on with what is missing. What is done stays.`}
        >
          <ProjectSetupParts parts={before.parts} />
        </SettingsSection>
      ) : before?.state === "declined" ? (
        <Message
          title={gt`Nothing was set up`}
          // It is the end of a sentence in the run's own line.
          text={`${before.text.charAt(0).toUpperCase()}${before.text.slice(1)}`}
        />
      ) : before?.state === "refused" ? (
        <Message
          warning
          title={gt`Nothing was set up`}
          // Nothing is marked for what isn't about one choice.
          text={
            marked
              ? gt`Not every choice fits. Change what is marked, then set it up again.`
              : problemsOf(null).join(" ")
          }
        />
      ) : stopped !== null ? (
        <Message warning title={gt`The last setup stopped before it was done`} text={stopped} />
      ) : proposal.already ? (
        <Message
          title={gt`This project is in the workflows already`}
          text={gt`Setting it up again puts in what is missing or changed.`}
        />
      ) : null}
      <SettingsSection title={gt`Your choices`}>
        {repo === undefined ? null : row(repo, true)}
        {base === undefined ? null : row(base, false)}
        <DailyRow
          proposal={proposal}
          value={values.dailyUsdMicros}
          problems={problemsOf("dailyUsdMicros")}
          disabled={locked}
          onChange={(dailyUsdMicros) => onEdit({ dailyUsdMicros })}
        />
        {others.map((one) => row(one, false))}
      </SettingsSection>
      <MoreSettings
        open={moreOpen}
        onToggle={() => setMore(!moreOpen)}
        groups={[setupModelsText(values, providers, locale, m) ?? models]}
        notes={[]}
        others={0}
        sharedTitle=""
        zoneOf={() => null}
        names={{ entry: (name) => name, value: () => undefined }}
      >
        <SettingsSection title={models}>
          {form.models.map((one, index) => row(one, index === 0))}
        </SettingsSection>
        <SettingsSection>{form.more.map((one, index) => row(one, index === 0))}</SettingsSection>
      </MoreSettings>
      {notYet.length === 0 ? null : (
        <SettingsSection title={gt`What it can't do yet`} separated>
          <ProjectSetupNotes notes={notYet} />
        </SettingsSection>
      )}
      {proposal.blocked.length > 0 ? (
        <>
          <SettingsSection title={gt`Before it can be set up`} separated>
            <ProjectSetupNotes notes={proposal.blocked} />
          </SettingsSection>
          <Problems problems={notLooked} />
          <Button tone="primary" fullWidth label={gt`Look again`} onPress={onLook} />
        </>
      ) : (
        <View className="gap-3">
          <Problems
            problems={[
              ...(marked ? problemsOf(null) : []),
              ...(draft.setupProblem === null ? [] : [draft.setupProblem]),
              ...notLooked,
            ]}
          />
          <Button
            tone="primary"
            fullWidth
            disabled={choices === null}
            label={locked ? gt`Try again` : gt({ context: "sets up a project" })`Set it up`}
            onPress={() => (choices === null ? undefined : onStart(choices))}
          />
          <Text className="px-1 text-center text-sm text-foreground-muted">
            {choices === null ? (
              <T>Choose what is still empty first.</T>
            ) : (
              <T>It first shows all it will do, and asks for your Yes.</T>
            )}
          </Text>
          {locked ? null : <Button tone="text" fullWidth label={gt`Look again`} onPress={onLook} />}
        </View>
      )}
    </>
  );
}

const CUSTOM = "custom";

/** What it may spend a day: a few amounts, or the owner's own. */
function DailyRow({
  proposal,
  value,
  problems,
  disabled,
  onChange,
}: {
  readonly proposal: ProjectSetupChoosing["proposal"];
  readonly value: number | null;
  readonly problems: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (micros: number | null) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const amounts = dailyAmounts(proposal);
  const { min, max } = proposal.lists.dailyUsdMicros;
  const [own, setOwn] = useState<string | null>(() =>
    value !== null && !amounts.includes(value) ? String(value / 1_000_000) : null,
  );
  const amountText = (micros: number) => usdText(micros, locale);
  const title = gt`The most it may spend a day`;
  return (
    <FieldBlock
      first={false}
      field={{
        key: "dailyUsdMicros",
        kind: "choice",
        title,
        help: proposal.choices.dailyUsdMicros.why,
        optional: false,
        confirm: false,
      }}
      value={undefined}
      saved={undefined}
      zone={null}
      problems={problems}
    >
      <SelectRow
        label={title}
        value={
          own !== null
            ? gt`Another amount`
            : value === null
              ? gt`Choose an amount`
              : amountText(value)
        }
        actions={
          disabled
            ? []
            : [
                ...amounts.map((amount) => ({
                  id: String(amount),
                  title: amountText(amount),
                  state: own === null && amount === value ? ("on" as const) : undefined,
                })),
                {
                  id: CUSTOM,
                  title: gt`Another amount`,
                  state: own === null ? undefined : ("on" as const),
                },
              ]
        }
        onSelect={(id) => {
          setOwn(id === CUSTOM ? "" : null);
          onChange(id === CUSTOM ? null : Number(id));
        }}
      />
      {own === null ? null : (
        <>
          <FormField
            label={gt`Dollars a day`}
            value={own}
            keyboardType="decimal-pad"
            disabled={disabled}
            borderTop
            onChange={(text) => {
              setOwn(text);
              const micros = typedUsdMicros(text);
              onChange(micros !== null && micros >= min && micros <= max ? micros : null);
            }}
          />
          <Text className="px-4 pb-2 text-sm text-foreground-muted">
            {gt`From ${{ least: amountText(min) }} to ${{ most: amountText(max) }}.`}
          </Text>
        </>
      )}
    </FieldBlock>
  );
}
