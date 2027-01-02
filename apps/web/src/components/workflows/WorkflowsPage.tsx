import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import { workflowListOpensOn, type WorkflowListTab } from "@t3tools/client-runtime/workflow-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";
import { Link, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BotMessageSquareIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";
import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useFileCopy } from "../files/useFileCopy";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useWorkflowEnvironmentIds, useWorkflowsStarting } from "./useWorkflowEnvironmentIds";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectSetupPage } from "./ProjectSetupPage";
import { WorkflowsEmpty } from "./WorkflowsEmpty";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";
import { useStudioChat } from "../studio/useStudioChat";
import { WorkflowSettingsPage } from "./WorkflowSettingsPage";
import { WorkflowStartMenu } from "./WorkflowStartMenu";

const COPY_PATH = "copy-path";
const COPY_FILE = "copy-file";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** The list to return to from a file, which always opens on its own server. */
  readonly definitions?: boolean | "all";
  readonly file?: string | undefined;
  /** Show the workflows' settings instead of the runs, at `entry` when it names one. */
  readonly settings?: boolean;
  readonly entry?: string | undefined;
  /** Set up a project instead: the one `project` names, or one to pick. */
  readonly setup?: boolean;
  readonly project?: string | undefined;
  /** One of the settings' long texts, open on a page of its own. */
  readonly brief?: string | undefined;
  /** The work under way, or every run; without it, the first while there is any. */
  readonly view?: WorkflowListTab;
  /** The picked question's run shows in place of the question. */
  readonly detail?: "run";
}

export function WorkflowsPage() {
  const search = useSearch({ from: "/_chat/workflows" });
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const workflowIds = useWorkflowEnvironmentIds();
  // Only servers with workflows on in Labs can be picked; a connected one with them off says so.
  const connected = environments.filter((environment) =>
    workflowIds.includes(environment.environmentId),
  );
  const allServers = search.definitions === "all" && search.file === undefined;
  const asked = allServers || search.env === undefined ? null : EnvironmentId.make(search.env);
  const starting = useWorkflowsStarting(asked);
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  // An environment the address names is kept while it is away: its run and file mean nothing on
  // another server.
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  // Opening a run or file pins the environment it is on, so the same address never means another.
  const pinned = environmentId ?? search.env;
  const env = pinned === undefined ? {} : { env: pinned };
  const away =
    asked !== null && environmentId === null && !turnedOff && !starting
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const run = search.run === undefined || allServers ? {} : { run: search.run };
  const settingsOpen = search.settings === true && !search.definitions;
  const setupOpen = search.setup === true && !search.definitions && !settingsOpen;
  const editing =
    Boolean(search.definitions) || search.file !== undefined || settingsOpen || setupOpen;
  const live = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.workflowsLive({ environmentId, input: {} }),
  );
  // Chosen once for each server, so a run that starts or ends never swaps the list being read.
  const [opened, setOpened] = useState<{ on: EnvironmentId; view: WorkflowListTab } | null>(null);
  const opening = live.data == null ? null : workflowListOpensOn(live.data);
  if (environmentId !== null && opening !== null && opened?.on !== environmentId) {
    setOpened({ on: environmentId, view: opening });
  }
  const scope = search.view ?? (opened?.on === environmentId ? opened.view : (opening ?? "all"));
  const scopeView = search.view === undefined ? {} : { view: search.view };
  const runOpen = search.detail === "run";
  // Opening or closing what is in place of a question keeps the list, with its place, under it.
  const stay = { ...scopeView, ...(runOpen ? { detail: "run" as const } : {}) };
  // The two views are one list in two scopes; the list keeps its own pick across the switch.
  const switchView = (next: WorkflowListTab) => {
    if (next !== scope) go({ ...env, view: next });
  };
  // A run opened in place of its question is a step Browser Back undoes; closing it does the same.
  const router = useRouter();
  // The history entry the run was opened from: Back returns there only from the entry it pushed,
  // not from an older one reached by Back or a saved link.
  const runDetailFrom = useRef<number | null>(null);
  const openRunDetail = (runId: string) => {
    runDetailFrom.current = router.state.location.state.__TSR_index;
    // The entry under it names this run first: a pick in the list does not reach the address,
    // and Back would otherwise land on whatever run the address named before.
    void navigate({
      to: "/workflows",
      search: { ...env, ...scopeView, run: runId },
      replace: true,
    }).then(() => go({ ...env, ...scopeView, run: runId, detail: "run" }));
  };
  const closeRunDetail = () => {
    const from = runDetailFrom.current;
    runDetailFrom.current = null;
    if (from !== null && router.state.location.state.__TSR_index === from + 1) {
      router.history.back();
    } else select({ ...env, ...scopeView, ...run });
  };
  const studio = useStudioChat();
  const sidebar = useSidebar();
  // Workflows wants the width the threads sidebar takes, in either view; leaving gives it back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the app sidebar while Workflows is open and restores it after
  useEffect(() => {
    const wasOpen = sidebar.open && !sidebar.isMobile;
    if (wasOpen) sidebar.setOpen(false);
    return () => {
      if (wasOpen) sidebar.setOpen(true);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per visit to Workflows
  }, []);
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  // So does a brief, whose edited text is not lost while its server is away.
  const settingsEnvironmentId =
    environmentId ?? (search.brief === undefined || turnedOff ? null : asked);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null || search.file === undefined
      ? null
      : serverEnvironment.workflowDefinition({ environmentId: fileEnvironmentId, input: {} }),
  );
  const fileMenu = useFileContextMenu(fileEnvironmentId);
  const copyFile = useFileCopy(fileEnvironmentId);
  /** What a right click on the open file's name offers: its path, and the editors on that machine. */
  const showFileMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    const directory = definitions.data?.directory;
    if (api === undefined || directory === undefined || search.file === undefined) return;
    event.preventDefault();
    const path = `${directory}/${search.file}`;
    const target = {
      environmentId: fileEnvironmentId,
      filePath: search.file,
      workspaceRoot: directory,
    };
    void api.contextMenu
      .show(
        [
          { id: COPY_PATH, label: gt`Copy path` },
          ...(copyFile ? [{ id: COPY_FILE, label: gt`Copy file` }] : []),
          ...fileMenu.buildItems(target),
        ],
        { x: event.clientX, y: event.clientY },
      )
      .then((picked) => {
        if (picked === null) return;
        if (picked === COPY_FILE) return copyFile?.(directory, path);
        if (picked === COPY_PATH) {
          return void writeTextToClipboard(path).catch((error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Failed to copy path`,
                description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
              }),
            );
          });
        }
        return fileMenu.activate(picked as FileContextMenuAction, target);
      });
  };
  // The run stays in the address, so the breadcrumb back to the runs reopens it.
  const openDefinitions = (file: string | null, owner = pinned) => {
    if (search.definitions === "all") {
      go({ definitions: "all", ...(file === null ? {} : { env: owner, file }) });
    } else {
      go({ ...env, ...run, definitions: true, ...(file === null ? {} : { file }) });
    }
  };
  const serverLabel = allServers
    ? gt`All servers`
    : (away ??
      environments.find((environment) => environment.environmentId === (environmentId ?? asked))
        ?.label ??
      environmentId);
  const openSetup = (project: string | null) =>
    (search.setup === true ? select : go)({
      ...env,
      setup: true,
      ...(project === null ? {} : { project }),
    });
  const openSettings = (entry: string | null) =>
    (search.settings === true ? select : go)({
      ...env,
      ...run,
      settings: true,
      ...(entry === null ? {} : { entry }),
    });
  const openBrief = (entry: string, brief: string | null) =>
    (brief === null ? select : go)({
      ...env,
      ...run,
      settings: true,
      entry,
      ...(brief === null ? {} : { brief }),
    });
  // The linked item open in place of the detail, which belongs to the run: picking another closes it.
  const pane: WorkflowPaneState =
    environmentId === null || editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const shownTab = activeWorkflowPaneTab(pane);
  const togglePane = (runId: string, tab: Parameters<typeof toggleWorkflowPaneTab>[1]) =>
    select({
      ...env,
      ...stay,
      run: runId,
      ...toggleWorkflowPaneTab(runId === search.run ? pane : {}, tab),
    });
  const openReference = (runId: string, reference: WorkflowRunSubject) => {
    // A thread opens as an agent's does, as its transcript.
    const threadId = workflowReferenceThreadId(reference);
    togglePane(
      runId,
      threadId === null ? { kind: reference.kind, key: reference.key } : { thread: threadId },
    );
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader electron={isElectron} className="gap-2 border-b sm:gap-3">
            <WorkspaceBreadcrumb ariaLabel={gt`Workflows breadcrumb`} className="flex-1">
              <WorkspaceBreadcrumbItem current={!editing}>
                {editing ? (
                  <button
                    type="button"
                    onClick={() => go({ ...env, ...run })}
                    className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <WorkspaceBreadcrumbText>
                      <T>Workflows</T>
                    </WorkspaceBreadcrumbText>
                  </button>
                ) : (
                  <h1 className="truncate">
                    <T>Workflows</T>
                  </h1>
                )}
              </WorkspaceBreadcrumbItem>
              {editing ? (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current={search.file === undefined}>
                    {settingsOpen && search.brief !== undefined ? (
                      <button
                        type="button"
                        onClick={() => openBrief(search.entry ?? "", null)}
                        className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <WorkspaceBreadcrumbText>
                          <T context="a workflow's settings">Settings</T>
                        </WorkspaceBreadcrumbText>
                      </button>
                    ) : setupOpen ? (
                      <h1 className="truncate">
                        <T>Set up a project</T>
                      </h1>
                    ) : settingsOpen ? (
                      <h1 className="truncate">
                        <T context="a workflow's settings">Settings</T>
                      </h1>
                    ) : search.file === undefined ? (
                      <h1 className="truncate">
                        <T>Workflow code</T>
                      </h1>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openDefinitions(null)}
                        className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <WorkspaceBreadcrumbText>
                          <T>Workflow code</T>
                        </WorkspaceBreadcrumbText>
                      </button>
                    )}
                  </WorkspaceBreadcrumbItem>
                </>
              ) : null}
              {search.file === undefined ? null : (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                    <h1 className="min-w-0" onContextMenu={showFileMenu}>
                      <WorkspaceBreadcrumbText className="font-mono">
                        {search.file}
                      </WorkspaceBreadcrumbText>
                    </h1>
                  </WorkspaceBreadcrumbItem>
                </>
              )}
            </WorkspaceBreadcrumb>
            {(allServers && connected.length > 0) ||
            (connected.length > 1 && environmentId !== null) ||
            ((away !== null || turnedOff) && connected.length > 0) ? (
              <Select
                value={allServers ? "" : (environmentId ?? asked)}
                itemToStringValue={(value) => value || "all"}
                onValueChange={(value) => {
                  if (value === null) return;
                  if (value === "") select({ definitions: "all" });
                  else if (settingsOpen) select({ env: value, settings: true });
                  else if (setupOpen) select({ env: value, setup: true });
                  else
                    select(
                      editing ? { env: value, definitions: true } : { env: value, ...scopeView },
                    );
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto max-w-72"
                  aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
                >
                  <SelectValue>{serverLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {editing &&
                  !settingsOpen &&
                  !setupOpen &&
                  (allServers || connected.length > 1) ? (
                    <SelectItem value="">{gt`All servers`}</SelectItem>
                  ) : null}
                  {connected.map((environment) => (
                    <SelectItem key={environment.environmentId} value={environment.environmentId}>
                      {environment.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {search.file === undefined ? null : (
              <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
            )}
            {environmentId === null || editing ? null : (
              <ToggleGroup
                aria-label={gt`How to show workflows`}
                size="sm"
                value={[scope]}
                onValueChange={(next) => {
                  if (next[0] === "running" || next[0] === "all") switchView(next[0]);
                }}
              >
                <Toggle value="running">
                  <T context="tab, workflow runs under way">Running</T>
                </Toggle>
                <Toggle value="all">
                  <T context="tab, all workflow runs">All</T>
                </Toggle>
              </ToggleGroup>
            )}
            {environmentId === null ||
            allServers ||
            settingsOpen ||
            setupOpen ||
            search.file !== undefined ? null : (
              <WorkflowStartMenu
                key={environmentId}
                environmentId={environmentId}
                every={editing}
                onStarted={(runId) => go({ ...env, run: runId })}
              />
            )}
            {environmentId === null ||
            editing ||
            !studio.environmentIds.includes(environmentId) ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt({ context: "name of the chat that changes settings" })`Studio`}
                disabled={studio.opening !== null}
                onClick={() => void studio.open(environmentId)}
              >
                <BotMessageSquareIcon />
                <span className="hidden lg:inline">
                  <T context="name of the chat that changes settings">Studio</T>
                </span>
              </Button>
            )}
            {environmentId === null || editing ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Set up a project`}
                onClick={() => openSetup(null)}
              >
                <PlusIcon />
                <span className="hidden lg:inline">
                  <T>Set up a project</T>
                </span>
              </Button>
            )}
            {environmentId === null || editing ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt({ context: "a workflow's settings" })`Settings`}
                onClick={() => openSettings(null)}
              >
                <SlidersHorizontalIcon />
                <span className="hidden sm:inline">
                  <T context="a workflow's settings">Settings</T>
                </span>
              </Button>
            )}
          </WorkspacePageHeader>
          {settingsOpen && settingsEnvironmentId !== null ? (
            <WorkflowSettingsPage
              key={settingsEnvironmentId}
              environmentId={settingsEnvironmentId}
              entry={search.entry ?? null}
              brief={search.brief ?? null}
              away={away}
              onPickEntry={openSettings}
              onOpenBrief={openBrief}
              onSetUpProject={() => openSetup(null)}
            />
          ) : setupOpen && environmentId !== null ? (
            <ProjectSetupPage
              key={environmentId}
              environmentId={environmentId}
              projectId={search.project === undefined ? null : ProjectId.make(search.project)}
              onPick={openSetup}
              onOpenRun={(runId) => go({ ...env, run: runId })}
            />
          ) : editing && !settingsOpen && !setupOpen && fileEnvironmentId !== null ? (
            <Suspense
              fallback={
                <p className="p-6 text-sm text-muted-foreground" role="status">
                  <T>Loading the editor…</T>
                </p>
              }
            >
              <div
                className={cn(
                  "scrollbar-gutter-both",
                  allServers ? "min-h-0 flex-1 overflow-auto" : "contents",
                )}
              >
                {(allServers ? connected : [{ environmentId: fileEnvironmentId, label: null }]).map(
                  ({ environmentId: owner, label }) => (
                    <section
                      key={owner}
                      className={
                        allServers ? "mx-auto w-full max-w-3xl space-y-1 p-4 sm:p-6" : "contents"
                      }
                    >
                      {label === null ? null : (
                        <h2 dir="auto" className="truncate text-sm font-medium">
                          {label}
                        </h2>
                      )}
                      <WorkflowDefinitionEditor
                        environmentId={owner}
                        file={search.file ?? null}
                        away={away}
                        onOpen={(file) => openDefinitions(file, owner)}
                        actions={fileActions}
                        grouped={allServers}
                      />
                    </section>
                  ),
                )}
              </div>
            </Suspense>
          ) : starting ? (
            <p className="p-6 text-sm text-muted-foreground" role="status">
              {editing ? <T>Loading the workflow files…</T> : <T>Loading workflow runs…</T>}
            </p>
          ) : away !== null ? (
            <WorkflowsEmpty
              title={gt`${{ name: away }} is not connected`}
              description={gt`Its workflows show again when it reconnects. Pick another environment to see its runs.`}
            />
          ) : turnedOff ? (
            <WorkflowsEmpty
              title={gt`Workflows are off`}
              description={
                <T>
                  Turn them on for this server in{" "}
                  <Link to="/settings/labs" className="underline underline-offset-2">
                    Settings → Labs
                  </Link>
                  .
                </T>
              }
            />
          ) : environmentId === null ? (
            <WorkflowsEmpty
              title={gt`No environment connected`}
              description={gt`Connect an environment to see its workflow runs.`}
            />
          ) : (
            <WorkflowInbox
              key={environmentId}
              environmentId={environmentId}
              scope={scope}
              selectedRunId={search.run ?? null}
              runOpen={runOpen}
              onOpenRunDetail={openRunDetail}
              onCloseRunDetail={closeRunDetail}
              onOpenRun={(runId) => go({ ...env, ...scopeView, run: runId })}
              shownTab={shownTab}
              onOpenReference={openReference}
              onCloseLinked={() => select({ ...env, ...stay, ...run })}
              onOpenThread={(runId, thread) =>
                togglePane(runId, {
                  thread: thread.threadId,
                  ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                })
              }
              onOpenDefinitions={() => openDefinitions(null)}
              onSetUpProject={openSetup}
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
