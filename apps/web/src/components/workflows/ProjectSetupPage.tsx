import { useAtomValue } from "@effect/atom-react";
import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import {
  dailyAmounts,
  completeSetupChoices,
  type ProjectSetupChoice,
  type ProjectSetupChoosing,
  type ProjectSetupDraft,
  projectSetupForm,
  type ProjectSetupRow,
  type ProjectSetupValues,
  setupChoicesLeft,
  setupLeftText,
  setupEdit,
  setupModelsText,
  setupNotesAt,
  setupProblemsAt,
  typedUsdMicros,
  usdText,
} from "@t3tools/client-runtime/project-setup";
import { workflowStepText } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSetupChoices } from "@t3tools/contracts/projectSetup";
import { type WorkflowStep, workflowStepShown } from "@t3tools/contracts/workflow";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { CheckIcon, FolderGit2Icon, FolderPlusIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useProjects, useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { toolSearch } from "../../state/toolSearch";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/settingsLayout";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { ProjectSetupNext, ProjectSetupNotes, ProjectSetupParts } from "./ProjectSetupOutcome";
import { ProjectSetupTools } from "./ProjectSetupTools";
import { useIsTooOldToSetUp, useProjectSetup, useProjectsSetUp } from "./useProjectSetup";
import { WorkflowSettingsMore } from "./WorkflowSettingsMore";
import { FieldControl, FieldRow } from "./WorkflowSettingsPage";

const CUSTOM = "\u0000custom";

/** Sets a project up for the workflows: V3 Studio proposes every choice, and the owner says yes. */
export function ProjectSetupPage({
  environmentId,
  projectId,
  onPick,
  onOpenRun,
}: {
  readonly environmentId: EnvironmentId;
  /** Null until one is picked. */
  readonly projectId: ProjectId | null;
  readonly onPick: (projectId: ProjectId) => void;
  readonly onOpenRun: (runId: string) => void;
}) {
  const project = useProjects().find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const tooOld = useIsTooOldToSetUp(environmentId);
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
      <WorkspacePageContainer>
        <div className="space-y-1 px-1">
          <h2 className="text-lg font-semibold">
            <T>Set up a project</T>
          </h2>
          <p className="text-sm text-muted-foreground">
            <T>
              V3 Studio looks at the project and fills everything in. Change what you want, then say
              yes: nothing is set up before that.
            </T>
          </p>
        </div>
        {tooOld ? (
          <TooOld />
        ) : (
          <SettingsSection title={<T context="heading: the project to set up">The project</T>}>
            <ProjectRow environmentId={environmentId} projectId={projectId} onPick={onPick} />
          </SettingsSection>
        )}
        {tooOld || project === undefined ? null : (
          <PickedProject
            key={project.id}
            environmentId={environmentId}
            projectId={project.id}
            title={project.title}
            onOpenRun={onOpenRun}
          />
        )}
      </WorkspacePageContainer>
    </div>
  );
}

/** The projects on this server, or one to add with the app's own Add project. */
function ProjectRow({
  environmentId,
  projectId,
  onPick,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly onPick: (projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const projects = useProjects()
    .filter((project) => project.environmentId === environmentId && project.archivedAt == null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const setUp = useProjectsSetUp(environmentId);
  const canCreate = useServerConfigs().get(environmentId)?.newProjectsRoot !== undefined;
  const picked = projects.find((project) => project.id === projectId);
  const add = (create: boolean) =>
    openCommandPalette({ open: "add-project", setup: { environmentId, create } });
  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      {projects.length === 0 ? null : (
        <Select
          value={picked?.id ?? null}
          onValueChange={(next) => (next === null ? undefined : onPick(next as ProjectId))}
        >
          <SelectTrigger size="sm" aria-label={gt`Project`}>
            <SelectValue>{picked?.title ?? gt`Choose a project`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {setUp?.get(project.id)?.on
                  ? gt`${{ project: project.title }} (on)`
                  : project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => add(false)}>
          <FolderPlusIcon />
          <T>Another repository</T>
        </Button>
        {canCreate ? (
          <Button size="sm" variant="outline" onClick={() => add(true)}>
            <FolderGit2Icon />
            <T>New repository</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PickedProject({
  environmentId,
  projectId,
  title,
  onOpenRun,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly onOpenRun: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setup = useProjectSetup(environmentId, projectId);
  const { view, draft } = setup;
  const retryClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    label: "project clone retry",
  });
  const shown = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a start answered after the owner left the page must not open its run over what they moved to
  useLayoutEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const start = async (choices: ProjectSetupChoices) => {
    const runId = await setup.start(choices);
    if (runId !== null && shown.current) onOpenRun(runId);
  };
  switch (view.kind) {
    case "loading":
      return setup.problem === null ? (
        <Working>
          <T>Loading…</T>
        </Working>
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
        <Working>
          <T>
            Copying the repository to the server.{" "}
            <Var>{projectCloneProgressSummary(view.clone, m)}</Var>
          </T>
        </Working>
      ) : (
        <Message
          title={gt`The repository wasn't copied to the server`}
          text={view.clone.error ?? ""}
          action={
            <Button
              size="sm"
              onClick={() => void retryClone({ environmentId, input: { projectId } })}
            >
              <T>Try again</T>
            </Button>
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
            run === null ? (
              <Spinner className="size-4" />
            ) : (
              <Button size="sm" onClick={() => onOpenRun(run.runId)}>
                <T context="button, opens a page">Open</T>
              </Button>
            )
          }
        />
      );
    }
    case "ready":
      return (
        <>
          <Message
            variant={view.seen ? "success" : "default"}
            title={
              view.seen
                ? gt`${{ project: title }} is set up`
                : gt`This project is in the workflows already`
            }
            text={view.settings?.on === true ? gt`It is on.` : gt`It is off until you turn it on.`}
          />
          <ProjectSetupNext environmentId={environmentId} projectId={projectId} />
          <div>
            <Button size="sm" variant="ghost" onClick={setup.lookAgain}>
              <T>Check its setup again</T>
            </Button>
          </div>
        </>
      );
    case "looking":
      return (
        <div className="space-y-3">
          <Working>
            <T>
              V3 Studio is looking at <Var>{title}</Var>. This can take a few minutes.
            </T>
          </Working>
          <Steps steps={setup.steps} />
        </div>
      );
    case "no-proposal":
      return (
        <Message
          variant="warning"
          title={gt`V3 Studio couldn't look at ${{ project: title }}`}
          text={view.why ?? gt`Its answer couldn't be read.`}
          action={
            <Button size="sm" onClick={setup.look}>
              <T>Try again</T>
            </Button>
          }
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

function Working({ children }: { readonly children: ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
      <Spinner className="size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function Message({
  title,
  text,
  action = null,
  variant = "default",
}: {
  readonly title: string;
  readonly text: string;
  readonly action?: ReactNode;
  readonly variant?: "default" | "warning" | "success";
}) {
  return (
    <Alert role="status" variant={variant}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        {text === "" ? null : <p>{text}</p>}
        {action === null ? null : <div>{action}</div>}
      </AlertDescription>
    </Alert>
  );
}

/** What the server is doing to look at a project, as its run tells it. */
function Steps({ steps }: { readonly steps: ReadonlyArray<WorkflowStep> }) {
  const m = useMessages();
  const shown = steps.filter((step) => workflowStepShown(step, Date.parse(step.startedAt)));
  return shown.length === 0 ? null : (
    <ul className="space-y-1.5 px-1 text-sm">
      {shown.map((step) => (
        <li key={step.name} className="flex items-center gap-2">
          {step.status === "running" ? (
            <Spinner className="size-4 shrink-0" />
          ) : (
            <CheckIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          {workflowStepText(step, m)}
        </li>
      ))}
    </ul>
  );
}

function Problems({ problems }: { readonly problems: ReadonlyArray<string> }) {
  return problems.map((problem) => (
    <p key={problem} className="text-xs text-destructive-foreground" role="alert">
      {problem}
    </p>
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
  const { proposal, values, before, stopped, locked } = view;
  const [more, setMore] = useState(false);
  const form = projectSetupForm(proposal, values, m);
  const left = setupChoicesLeft(proposal, values);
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
  const notYet = setupNotesAt(proposal, null);
  const row = (one: ProjectSetupRow) => {
    const { choice, field, value } = one;
    const notes = setupNotesAt(proposal, choice);
    const change = (next: Parameters<typeof setupEdit>[2]) =>
      onEdit(setupEdit(proposal, choice, next));
    if (choice === "packages") {
      return (
        <ProjectSetupTools
          key={choice}
          environmentId={environmentId}
          search={toolSearch}
          field={field}
          proposal={proposal}
          values={values}
          disabled={locked}
          onEdit={onEdit}
        >
          <Problems problems={problemsOf(choice)} />
          {notes.length === 0 ? null : <ProjectSetupNotes notes={notes} />}
        </ProjectSetupTools>
      );
    }
    if (field.kind === "long-text") {
      return (
        <div key={choice} className="space-y-2 px-3 py-3 sm:px-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium">{field.title}</p>
            <p className="text-xs text-muted-foreground">{field.help}</p>
            <Problems problems={problemsOf(choice)} />
          </div>
          <Textarea
            aria-label={field.title}
            value={typeof value === "string" ? value : ""}
            disabled={locked}
            onChange={(event) => change(event.currentTarget.value)}
          />
        </div>
      );
    }
    return (
      <div key={choice}>
        <FieldRow
          field={field}
          value={value}
          saved={value}
          zone={null}
          problems={problemsOf(choice).map((message) => ({ entry: null, field: choice, message }))}
        >
          <FieldControl
            environmentId={environmentId}
            field={field}
            value={value}
            project={projectId}
            asksPictures={false}
            disabled={locked}
            onChange={change}
          />
        </FieldRow>
        {notes.length === 0 ? null : (
          <div className="px-3 pb-3 sm:px-4">
            <ProjectSetupNotes notes={notes} />
          </div>
        )}
      </div>
    );
  };
  const locale = useLocale();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const modelsText = setupModelsText(values, providers, locale, m);
  const models = gt({ context: "heading: the AI models a project's agents use" })`Models`;
  const [repo, base, ...others] = form.first;
  const choices = completeSetupChoices(proposal, values);
  const leftText = setupLeftText(proposal, values, m);
  return (
    <>
      {before?.state === "incomplete" ? (
        <Section title={gt`Set up in part`}>
          <ProjectSetupParts parts={before.parts} />
          <p className="text-sm text-muted-foreground">
            <T>Set it up again to go on with what is missing. What is done stays.</T>
          </p>
        </Section>
      ) : before?.state === "declined" ? (
        <Message
          title={gt`Nothing was set up`}
          // It is the end of a sentence in the run's own line.
          text={`${before.text.charAt(0).toUpperCase()}${before.text.slice(1)}`}
        />
      ) : before?.state === "refused" ? (
        <Message
          variant="warning"
          title={gt`Nothing was set up`}
          // Nothing is marked for what isn't about one choice.
          text={
            marked
              ? gt`Not every choice fits. Change what is marked, then set it up again.`
              : problemsOf(null).join(" ")
          }
        />
      ) : stopped !== null ? (
        <Message
          variant="warning"
          title={gt`The last setup stopped before it was done`}
          text={stopped}
        />
      ) : proposal.already ? (
        <Message
          title={gt`This project is in the workflows already`}
          text={gt`Setting it up again puts in what is missing or changed.`}
        />
      ) : null}
      <SettingsSection title={gt`Your choices`}>
        {repo === undefined ? null : row(repo)}
        {base === undefined ? null : row(base)}
        <DailyRow
          proposal={proposal}
          value={values.dailyUsdMicros}
          problems={problemsOf("dailyUsdMicros")}
          disabled={locked}
          onChange={(dailyUsdMicros) => onEdit({ dailyUsdMicros })}
        />
        {others.map(row)}
      </SettingsSection>
      <WorkflowSettingsMore
        open={moreOpen}
        onOpenChange={setMore}
        groups={modelsText === null ? [models] : [modelsText]}
        notes={[]}
        others={0}
        sharedTitle=""
        zoneOf={() => null}
        names={{ entry: (name) => name, value: () => undefined }}
      >
        <SettingsSection title={models}>{form.models.map(row)}</SettingsSection>
        <SettingsSection hideTitle title={gt`More settings`}>
          {form.more.map(row)}
        </SettingsSection>
      </WorkflowSettingsMore>
      {notYet.length === 0 ? null : (
        <Section title={gt`What it can't do yet`}>
          <ProjectSetupNotes notes={notYet} />
        </Section>
      )}
      {proposal.blocked.length > 0 ? (
        <Section title={gt`Before it can be set up`}>
          <ProjectSetupNotes notes={proposal.blocked} />
          <Problems problems={notLooked} />
          <Button onClick={onLook}>
            <T>Look again</T>
          </Button>
        </Section>
      ) : (
        <div className="space-y-3 px-1">
          <Problems
            problems={[
              ...(marked ? problemsOf(null) : []),
              ...(draft.setupProblem === null ? [] : [draft.setupProblem]),
              ...notLooked,
            ]}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              size="lg"
              disabled={choices === null}
              onClick={() => (choices === null ? undefined : onStart(choices))}
            >
              {locked ? <T>Try again</T> : <T context="sets up a project">Set it up</T>}
            </Button>
            {locked ? null : (
              <Button variant="ghost" onClick={onLook}>
                <T>Look again</T>
              </Button>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {leftText ?? <T>It first shows all it will do, and asks for your Yes.</T>}
          </p>
        </div>
      )}
    </>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <SettingsSection title={title}>
      <div className="space-y-3 px-3 py-3 sm:px-4">{children}</div>
    </SettingsSection>
  );
}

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
  const title = gt`The most it may spend a day`;
  const amountText = (micros: number) => usdText(micros, locale);
  return (
    <FieldRow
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
      problems={problems.map((message) => ({ entry: null, field: null, message }))}
    >
      <Select
        value={own !== null ? CUSTOM : value === null ? null : String(value)}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === null) return;
          setOwn(next === CUSTOM ? "" : null);
          onChange(next === CUSTOM ? null : Number(next));
        }}
      >
        <SelectTrigger size="sm" aria-label={title}>
          <SelectValue>
            {own !== null
              ? gt`Another amount`
              : value === null
                ? gt`Choose an amount`
                : amountText(value)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {amounts.map((amount) => (
            <SelectItem key={amount} value={String(amount)}>
              {amountText(amount)}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM}>
            <T>Another amount</T>
          </SelectItem>
        </SelectPopup>
      </Select>
      {own === null ? null : (
        <>
          <Input
            size="sm"
            autoFocus
            inputMode="decimal"
            value={own}
            disabled={disabled}
            aria-label={gt`Dollars a day`}
            placeholder={gt`Dollars a day`}
            onChange={(event) => {
              setOwn(event.currentTarget.value);
              const micros = typedUsdMicros(event.currentTarget.value);
              onChange(micros !== null && micros >= min && micros <= max ? micros : null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            {gt`From ${{ least: amountText(min) }} to ${{ most: amountText(max) }}.`}
          </p>
        </>
      )}
    </FieldRow>
  );
}
