import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import {
  newTicketTargets,
  ticketRunNode,
  type TicketGroupView,
} from "@t3tools/client-runtime/state/project-tickets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { NO_PROJECT_ID, type IssueState } from "@t3tools/contracts/issue";
import type { ProjectTicket } from "@t3tools/contracts/projectTickets";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, FolderIcon, Plug2Icon, PlusIcon, TagIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { issueEnvironment, refreshIssueLists, useProjectTickets } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { formatCount } from "@t3tools/shared/usageFormat";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { PullRequestListGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestSearchInput } from "../pullRequest/PullRequestListFilters";
import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestLabelChip } from "../pullRequest/pullRequestPresentation";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { WorkflowStateWord } from "../workflows/WorkflowRunFeed";
import { LabelChoices, PROJECT_SEARCH_THRESHOLD } from "./IssueListFilterPickers";
import { matchesIssueFilterQuery } from "./IssueListFilterPickers.logic";
import { IssueGlyph, issueStatePresentation, issueTrackerPresentation } from "./issuePresentation";
import type { IssueRowTarget } from "./IssueRow";
import { NewIssueDialog } from "./NewIssueDialog";
import { rememberTicketsProject, type TicketsProject } from "./projectTicketsLink";

interface TicketPullRequestTarget {
  readonly projectId: ProjectId;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

type TicketsMenuProject = ProjectFaviconProject & {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
};

/** Every project's issues in one list, or one project's by state. */
export function IssuesModeSwitch(props: {
  readonly byProject: boolean;
  readonly onChange: (byProject: boolean) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt`Show issues`}
      value={[props.byProject ? "project" : "all"]}
      onValueChange={(next) => {
        if (next[0] !== undefined) props.onChange(next[0] === "project");
      }}
    >
      <Toggle value="all">
        <T context="issues of every project">All projects</T>
      </Toggle>
      <Toggle value="project">
        <T context="issues of one project at a time">By project</T>
      </Toggle>
    </ToggleGroup>
  );
}

function ProjectMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly projects: ReadonlyArray<TicketsMenuProject>;
  /** How many tickets belong to no project; with none, that choice is left out. */
  readonly withoutProject: number;
  readonly onChange: (project: TicketsProject) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [query, setQuery] = useState("");
  const keyOf = (environmentId: string, projectId: string) => `${environmentId} ${projectId}`;
  const needle = query.trim().toLowerCase();
  const none = keyOf(props.environmentId, NO_PROJECT_ID);
  const current = props.projects.find(
    ({ environmentId, id }) => environmentId === props.environmentId && id === props.projectId,
  );
  const searchable = props.projects.length > PROJECT_SEARCH_THRESHOLD;
  const choices = (
    <MenuRadioGroup
      value={keyOf(props.environmentId, props.projectId)}
      onValueChange={(next) => {
        if (next === none) {
          props.onChange({ environmentId: props.environmentId, projectId: NO_PROJECT_ID });
          return;
        }
        const project = props.projects.find(
          ({ environmentId, id }) => keyOf(environmentId, id) === next,
        );
        if (project)
          props.onChange({ environmentId: project.environmentId, projectId: project.id });
      }}
    >
      {props.projects
        .filter((project) => !searchable || matchesIssueFilterQuery(needle, project.title))
        .map((project) => {
          const key = keyOf(project.environmentId, project.id);
          return (
            <MenuRadioItem key={key} value={key} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <ProjectFavicon project={project} className="size-4" />
                <span className="min-w-0 flex-1 truncate" dir={textDirection(project.title)}>
                  {project.title}
                </span>
              </span>
            </MenuRadioItem>
          );
        })}
      {props.withoutProject > 0 || props.projectId === NO_PROJECT_ID ? (
        <MenuRadioItem value={none} closeOnClick>
          <span className="flex min-w-0 items-center gap-2">
            <FolderIcon aria-hidden className="size-4" />
            <span className="min-w-0 flex-1 truncate">
              <T>No project</T>
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {formatCount(props.withoutProject, locale)}
            </span>
          </span>
        </MenuRadioItem>
      ) : null}
    </MenuRadioGroup>
  );
  const menu = (
    <Menu>
      <MenuTrigger
        aria-label={gt`Project: ${{ project: props.title }}`}
        render={<Button variant="outline" className="min-w-0 max-w-full" />}
      >
        {current === undefined ? (
          <FolderIcon aria-hidden className="size-4" />
        ) : (
          <ProjectFavicon project={current} className="size-4" />
        )}
        <span className="min-w-0 truncate" dir={textDirection(props.title)}>
          {props.title}
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="start">
        {searchable ? (
          <>
            <MenuSearchInput
              autoFocus
              render={<MenuPrimitive.Input />}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={gt`Search projects`}
              aria-label={gt`Search projects`}
            />
            <MenuPrimitive.List>{choices}</MenuPrimitive.List>
          </>
        ) : (
          choices
        )}
      </MenuPopup>
    </Menu>
  );
  return searchable ? (
    <MenuPrimitive.FilterProvider filter={null}>{menu}</MenuPrimitive.FilterProvider>
  ) : (
    menu
  );
}

const ROW_CHIP_CLASS =
  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none pointer-coarse:h-8";

function TicketRow({
  ticket,
  environmentId,
  states,
  selected,
  showsRun,
  projectHost,
  onSelect,
  onIntent,
  onState,
  onSelectPullRequest,
}: {
  readonly ticket: ProjectTicket;
  readonly environmentId: EnvironmentId;
  /** What the ticket can move to; empty when it cannot be moved from here. */
  readonly states: ReadonlyArray<IssueState>;
  readonly selected: boolean;
  readonly showsRun: boolean;
  /** The git host of the project's own repository, whose pull requests open beside the list. */
  readonly projectHost: string | undefined;
  readonly onSelect: (ticket: EnvironmentIssueEntry) => void;
  readonly onIntent: (ticket: IssueRowTarget | null) => void;
  readonly onState: (ticket: ProjectTicket, state: IssueState) => void;
  readonly onSelectPullRequest: (reference: TicketPullRequestTarget) => void;
}) {
  const gt = useGT();
  const openLink = useOpenLink(null);
  const { run, pullRequest } = ticket;
  const state = issueStatePresentation(ticket.state);
  const others = states.filter(({ name }) => name !== ticket.state.name);
  const glyph = <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />;
  const pullRequestWords = pullRequest === null ? "" : `#${pullRequest.number}`;
  const opensHere = pullRequest !== null && pullRequest.host.toLowerCase() === projectHost;
  return (
    <li
      className={cn(
        "flex flex-wrap items-center rounded-md [content-visibility:auto] [contain-intrinsic-block-size:auto_52px]",
        selected ? "bg-accent [overflow-anchor:none]" : "hover:bg-accent/60",
      )}
    >
      {others.length === 0 ? (
        <span className="grid size-9 shrink-0 place-items-center">{glyph}</span>
      ) : (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon"
                variant="ghost-muted"
                className="shrink-0"
                aria-label={gt`Change the state of ${{ ticket: ticket.displayKey }}, now ${{ state: ticket.state.name }}`}
              />
            }
          >
            {glyph}
          </MenuTrigger>
          <MenuPopup align="start">
            {others.map((other) => {
              const presentation = issueStatePresentation(other);
              return (
                <MenuItem key={other.name} onClick={() => onState(ticket, other)}>
                  <presentation.Icon
                    aria-hidden
                    className={cn("size-3.5 shrink-0", presentation.toneClassName)}
                  />
                  {other.name}
                </MenuItem>
              );
            })}
          </MenuPopup>
        </Menu>
      )}
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect({ ...ticket, environmentId })}
        onPointerEnter={() => onIntent({ ...ticket, environmentId })}
        onPointerLeave={(event) => {
          if (event.currentTarget !== document.activeElement) onIntent(null);
        }}
        onFocus={() => onIntent({ ...ticket, environmentId })}
        onBlur={(event) => {
          if (!event.currentTarget.matches(":hover")) onIntent(null);
        }}
        className={cn(PULL_REQUEST_ROW_CLASS, PULL_REQUEST_PAGE_ROW_CLASS, "ps-1")}
      >
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{ticket.displayKey}</span>}
          title={ticket.title}
          meta={
            ticket.labels.length === 0 ? null : (
              <span className="flex min-w-0 items-center gap-1">
                {ticket.labels.slice(0, 3).map((label, index) => (
                  <PullRequestLabelChip key={label.name} label={label}>
                    {index === 2 && ticket.labels.length > 3 ? (
                      <span className="shrink-0">+{ticket.labels.length - 3}</span>
                    ) : null}
                  </PullRequestLabelChip>
                ))}
              </span>
            )
          }
          updatedAt={ticket.updatedAt}
          layout="page"
        />
      </button>
      {(run === null || !showsRun) && pullRequest === null ? null : (
        <span className="flex shrink-0 items-center gap-1 pe-2 @max-md/issue-list:basis-full @max-md/issue-list:ps-9 @max-md/issue-list:pb-1.5">
          {run === null || !showsRun ? null : (
            <SharedTooltipTrigger
              render={
                <Link
                  to="/workflows"
                  search={{ env: environmentId, run: run.runId }}
                  aria-label={gt`Workflow run: ${{ run: run.title }}`}
                  className={ROW_CHIP_CLASS}
                />
              }
              label={run.title}
            >
              <WorkflowStateWord node={ticketRunNode(run)} />
            </SharedTooltipTrigger>
          )}
          {pullRequest === null ? null : opensHere || pullRequest.url !== null ? (
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Pull request ${{ number: pullRequest.number }} in ${{ repository: pullRequest.repository }}`}
                  className={cn(ROW_CHIP_CLASS, "tabular-nums")}
                  onClick={(event) => {
                    if (opensHere) {
                      onSelectPullRequest({
                        projectId: ticket.projectId,
                        host: pullRequest.host,
                        repository: pullRequest.repository,
                        number: pullRequest.number,
                      });
                    } else if (pullRequest.url !== null) {
                      void openLink(pullRequest.url, { event }).catch(console.error);
                    }
                  }}
                />
              }
              label={`${pullRequest.repository}#${pullRequest.number}`}
            >
              <PullRequestGlyph.pullRequest aria-hidden className="size-3.5" />
              {pullRequestWords}
            </SharedTooltipTrigger>
          ) : (
            <span className="px-1.5 text-xs text-muted-foreground tabular-nums">
              {pullRequestWords}
            </span>
          )}
        </span>
      )}
    </li>
  );
}

function TicketGroup(props: {
  readonly group: TicketGroupView;
  readonly error: string | null;
  readonly onToggle: () => void;
  readonly onMore: () => void;
  readonly children: ReactNode;
}) {
  const { group } = props;
  const locale = useFormattingLocale();
  const state = issueStatePresentation(group.state);
  const empty = group.count === 0 && group.more === null;
  const heading = (
    <>
      <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
      <span className="min-w-0 truncate">{group.state.name}</span>
      <span className="font-normal text-muted-foreground tabular-nums">
        {formatCount(group.count, locale)}
        {group.counted ? null : "+"}
      </span>
    </>
  );
  return (
    <section className="flex flex-col">
      <h2 className="text-sm font-medium">
        {empty ? (
          <span className="flex h-9 items-center gap-2 px-2.5 text-muted-foreground">
            {heading}
          </span>
        ) : (
          <button
            type="button"
            aria-expanded={group.open}
            onClick={props.onToggle}
            className="flex h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          >
            {heading}
            <span className="flex-1" />
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                !group.open && "-rotate-90",
              )}
            />
          </button>
        )}
      </h2>
      {empty || !group.open ? null : (
        <>
          <ul className="flex flex-col divide-y divide-border/60">{props.children}</ul>
          {props.error === null ? null : (
            <p role="alert" className="px-2.5 py-1 text-xs text-destructive">
              {props.error}
            </p>
          )}
          {group.more === null && !group.loading ? null : (
            <Button
              size="sm"
              variant="ghost-muted"
              className="self-start"
              disabled={group.loading}
              onClick={props.onMore}
            >
              {group.loading ? (
                <T>Loading…</T>
              ) : props.error === null ? (
                <T>Show more</T>
              ) : (
                <T>Retry</T>
              )}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

/** One project's tickets, a section per state. Lives on the Issues page, whose panel opens them. */
export function ProjectTickets(props: {
  readonly modeSwitch: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly host: string | undefined;
  readonly projects: ReadonlyArray<TicketsMenuProject>;
  /** The issue the panel beside the list shows. */
  readonly selected: { readonly tracker: string; readonly key: string } | null;
  readonly onShow: (project: TicketsProject, host?: string) => void;
  readonly onSelect: (ticket: EnvironmentIssueEntry) => void;
  readonly onCreated: (ticket: Omit<IssueRowTarget, "host"> & { readonly host?: string }) => void;
  readonly onIntent: (ticket: IssueRowTarget | null) => void;
  readonly onSelectPullRequest: (
    environmentId: EnvironmentId,
    reference: TicketPullRequestTarget,
  ) => void;
}) {
  const { environmentId, projectId, host } = props;
  const gt = useGT();
  const [typed, setTyped] = useState("");
  const [labels, setLabels] = useState<ReadonlyArray<string>>([]);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const wanted = typed.trim().slice(0, 200).trim();
  const query = useDebouncedValue(wanted, 300);
  const target = {
    environmentId,
    input: {
      projectId,
      ...(host === undefined ? {} : { host }),
      ...(query === "" ? {} : { query }),
      ...(labels.length === 0 ? {} : { labels }),
    },
  };
  const view = useProjectTickets(target);
  const { answer } = view;
  useLiveRefresh(
    () => {
      if (!view.isPending) view.refresh("background");
    },
    { key: `project-tickets ${JSON.stringify(target)}` },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the project looked at last, whichever link opened it
  useEffect(() => {
    rememberTicketsProject({ environmentId, projectId });
  }, [environmentId, projectId]);

  const project = useProjects().find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const showsRuns = useWorkflowEnvironmentIds().includes(environmentId);
  const canWrite = useAtomValue(issueEnvironment.setState.permissionAtom(environmentId));
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const moveTo = async (ticket: ProjectTicket, state: IssueState) => {
    const result = await setState({
      environmentId,
      input: {
        projectId: ticket.projectId,
        tracker: ticket.tracker,
        host: ticket.host,
        scope: ticket.scope,
        key: ticket.key,
        state: state.name,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`The state could not be changed`,
        description: readableFailure(squashAtomCommandFailure(result), gt`The tracker refused it.`),
      });
      return;
    }
    refreshIssueLists(environmentId);
  };

  const targets = answer === null || !canWrite ? [] : newTicketTargets(environmentId, answer);
  const title =
    projectId === NO_PROJECT_ID
      ? gt`No project`
      : (project?.title ?? answer?.projectTitle ?? gt`Unknown project`);
  const filtered = query !== "" || labels.length > 0;
  const total = view.groups.reduce((sum, group) => sum + group.count, 0);
  const empty = total === 0 && view.groups.every((group) => group.more === null);
  // A state the filter leaves empty says nothing; without one, it says the state is there.
  const groups = filtered
    ? view.groups.filter((group) => group.count > 0 || group.more !== null)
    : view.groups;
  const states = canWrite ? view.groups.map((group) => group.state) : [];
  const scopes = (answer?.scopes ?? []).map((input) => ({ environmentId, input }));

  const newTicket = (labelClassName?: string) =>
    targets.length === 0 ? null : (
      <Button variant="outline" onClick={() => setComposing(true)}>
        <PlusIcon aria-hidden className="size-4" />
        <span className={labelClassName}>
          <T>New ticket</T>
        </span>
      </Button>
    );

  const body: ReactNode =
    answer === null ? (
      view.error === null || view.isPending ? (
        <PullRequestListGhost ariaLabel={gt`Loading tickets`} />
      ) : (
        <PullRequestsUnavailableState
          icon={<IssueGlyph.issue />}
          title={gt`Could not load the tickets`}
          error={view.error}
          onRetry={() => view.refresh("background")}
          refreshing={view.isPending}
        />
      )
    ) : answer.trackers.length === 0 ? (
      <Empty>
        <EmptyMedia variant="icon">
          <IssueGlyph.issue />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>This project has no issue tracker</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Choose V3 Studio or another tracker in the project’s settings.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : empty && answer.errors.length === 0 ? (
      <Empty>
        <EmptyMedia variant="icon">
          <IssueGlyph.issue />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>{filtered ? <T>Nothing matches that.</T> : <T>No tickets yet</T>}</EmptyTitle>
        </EmptyHeader>
        {filtered || targets.length === 0 ? null : <EmptyContent>{newTicket()}</EmptyContent>}
      </Empty>
    ) : (
      <div className="flex flex-col gap-2">
        {groups.map((group) => (
          <TicketGroup
            key={group.state.name}
            group={group}
            error={view.groupError(group)}
            onToggle={() => view.setOpen(group.state, !group.open)}
            onMore={() => view.showMore(group)}
          >
            {group.tickets.map((ticket) => (
              <TicketRow
                key={issueEntryKey(ticket)}
                ticket={ticket}
                environmentId={environmentId}
                states={states}
                selected={
                  props.selected?.key === ticket.key && props.selected.tracker === ticket.tracker
                }
                showsRun={showsRuns}
                projectHost={project?.repositoryIdentity?.canonicalKey.split("/")[0]?.toLowerCase()}
                onSelect={props.onSelect}
                onIntent={props.onIntent}
                onState={(row, state) => void moveTo(row, state)}
                onSelectPullRequest={(reference) =>
                  props.onSelectPullRequest(environmentId, reference)
                }
              />
            ))}
          </TicketGroup>
        ))}
      </div>
    );

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {props.modeSwitch}
        <ProjectMenu
          environmentId={environmentId}
          projectId={projectId}
          title={title}
          projects={props.projects}
          withoutProject={answer?.withoutProject ?? 0}
          onChange={props.onShow}
        />
        <div className="min-w-0 basis-full @2xl/issue-list:min-w-48 @2xl/issue-list:basis-0 @2xl/issue-list:flex-1">
          <PullRequestSearchInput
            value={typed}
            label={gt`Search tickets`}
            placeholder={gt`Search tickets`}
            busy={wanted !== query || (query !== "" && view.isPending)}
            onChange={setTyped}
            onSubmit={setTyped}
          />
        </div>
        {answer?.capabilities?.labels === true && scopes.length > 0 ? (
          <MenuPrimitive.FilterProvider filter={null}>
            <Menu onOpenChange={setLabelsOpen}>
              <MenuTrigger render={<Button variant="outline" />}>
                <TagIcon aria-hidden className="size-4" />
                <T>Labels</T>
                {labels.length === 0 ? null : (
                  <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
                    {labels.length}
                  </span>
                )}
              </MenuTrigger>
              <MenuPopup align="end">
                <LabelChoices
                  scopes={labelsOpen ? scopes : []}
                  value={labels}
                  onChange={setLabels}
                />
              </MenuPopup>
            </Menu>
          </MenuPrimitive.FilterProvider>
        ) : null}
        {answer !== null && view.trackers.length > 1 ? (
          <Menu>
            <MenuTrigger aria-label={gt`Tracker`} render={<Button variant="outline" />}>
              <Plug2Icon aria-hidden className="size-4" />
              {
                issueTrackerPresentation(
                  answer.trackers.find((tracker) => tracker.host === answer.host)?.tracker ?? "",
                ).providerName
              }
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuRadioGroup
                value={answer.host ?? ""}
                onValueChange={(next: string) => {
                  // Another tracker has labels of its own.
                  setLabels([]);
                  props.onShow({ environmentId, projectId }, next);
                }}
              >
                {view.trackers.map((tracker) => (
                  <MenuRadioItem key={tracker.host} value={tracker.host} closeOnClick>
                    {issueTrackerPresentation(tracker.tracker).providerName}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        {newTicket("@max-2xl/issue-list:sr-only")}
        <Button
          size="icon"
          variant="outline"
          aria-label={gt`Refresh tickets`}
          onClick={() => view.refresh("manual")}
          disabled={view.isPending}
        >
          <RefreshIcon size="md" refreshing={view.isPending} />
        </Button>
      </div>
      {answer !== null && view.error !== null ? (
        <p role="alert" className="px-2.5 text-xs text-destructive">
          <T>
            <Var>{view.error}</Var> Showing the tickets that loaded.
          </T>
        </p>
      ) : null}
      {answer?.errors.map((error) => (
        <p key={error} className="px-2.5 text-xs text-destructive">
          {error}
        </p>
      ))}
      {body}
      {composing ? (
        <NewIssueDialog
          targets={targets}
          close={() => setComposing(false)}
          onCreated={({ host: createdHost, ...ticket }) => {
            refreshIssueLists(environmentId);
            props.onCreated(createdHost === undefined ? ticket : { ...ticket, host: createdHost });
          }}
        />
      ) : null}
    </>
  );
}
