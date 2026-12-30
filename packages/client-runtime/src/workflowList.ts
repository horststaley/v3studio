import { EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PACKAGE_SEARCH_WORKFLOW,
  PROJECT_PROPOSAL_WORKFLOW,
} from "@t3tools/contracts/projectSetup";
import type {
  WorkflowRun,
  WorkflowRunsSnapshot,
  WorkflowStep,
  WorkflowSummary,
} from "@t3tools/contracts/workflow";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { setupProjectOf, unfinishedSetupOf } from "./projectSetup.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  workflowAgentSummary,
  type WorkflowClock,
  workflowFirstQuestion,
  workflowNeedsPerson,
  workflowOneLine,
  type WorkflowRunNode,
  workflowReferenceThreadId,
  workflowRunNow,
  workflowRunState,
  type WorkflowRunTone,
  workflowRunTitle,
  workflowStepOutcomeAmong,
  workflowStepTitle,
  workflowDay,
  workflowWakes,
} from "./workflows.ts";

export type WorkflowListTab = "running" | "all";

/** One row: a piece of work, or a project's dispatcher, whose row opens its chat. */
export interface WorkflowListRow {
  readonly node: WorkflowRunNode;
  readonly kind: "run" | "dispatcher";
  /** The project it is in, when this app knows it. */
  readonly project: string | null;
  /** The thread of its latest agent step, where this app has it. */
  readonly thread: EnvironmentThreadShell | null;
  /** The id of the project whose setup this run left unfinished: its page goes on with it. */
  readonly unfinishedSetup?: string;
}

export interface WorkflowListProject {
  readonly key: string;
  /** Null for the runs in no project this app knows. */
  readonly title: string | null;
  readonly rows: ReadonlyArray<WorkflowListRow>;
}

export interface WorkflowList {
  /** Those with something that needs a person first, then by name. */
  readonly projects: ReadonlyArray<WorkflowListProject>;
  /** Runs that keep other work going, or found nothing to do, which a list keeps behind one line. */
  readonly background: ReadonlyArray<WorkflowListRow>;
}

export interface WorkflowListSources {
  readonly environmentId: EnvironmentId;
  readonly threadOf: (
    environmentId: EnvironmentId,
    threadId: string,
  ) => EnvironmentThreadShell | undefined;
  readonly projectTitle: (environmentId: EnvironmentId, projectId: ProjectId) => string | null;
}

/**
 * The project a run is in, when this app knows it, and the thread of its latest agent step: the
 * project its subject names, else that thread's, else the one of the thread it is about.
 */
export function workflowProjectOf(
  run: Pick<WorkflowRun, "subject" | "thread" | "workflow" | "tags">,
  { environmentId, threadOf, projectTitle }: WorkflowListSources,
): {
  readonly key: string | null;
  readonly title: string | null;
  readonly thread: EnvironmentThreadShell | null;
} {
  const threadAt = (run.thread?.environmentId ?? environmentId) as EnvironmentId;
  const thread =
    run.thread === undefined ? null : (threadOf(threadAt, run.thread.threadId) ?? null);
  const address = run.subject?.address as { readonly projectId?: unknown } | null | undefined;
  const about = run.subject === undefined ? null : workflowReferenceThreadId(run.subject);
  const setup = setupProjectOf(run);
  const [at, projectId] =
    setup !== null
      ? [environmentId, setup as ProjectId]
      : typeof address?.projectId === "string"
        ? [environmentId, address.projectId as ProjectId]
        : thread !== null
          ? [threadAt, thread.projectId]
          : [environmentId, about === null ? null : threadOf(environmentId, about)?.projectId];
  const title = projectId == null ? null : projectTitle(at, projectId);
  return { key: title === null ? null : JSON.stringify([at, projectId]), title, thread };
}

/** What a run is called: a project's dispatcher by its project's name, any other by its title. */
export const workflowListTitle = (
  run: WorkflowRun,
  project: string | null,
  workflows: ReadonlyArray<Pick<WorkflowSummary, "name" | "title" | "listed">> | undefined,
  resolve: M,
  locale: string | undefined,
): string =>
  project !== null &&
  workflows?.find((workflow) => workflow.name === run.workflow)?.listed === "dispatcher"
    ? resolve(msg`${{ project }} dispatcher`)
    : workflowRunTitle(run, workflows, locale);

/** What orders rows of one project: its dispatcher, what waits on a person, what goes on, the rest. */
const rank = ({ kind, node }: WorkflowListRow) =>
  kind === "dispatcher" ? 0 : workflowNeedsPerson(node) ? 1 : node.run.endedAt === null ? 2 : 3;

/** Whether a run, or one it invoked, hasn't ended: a cancelled run's own can still go on or ask. */
const underWay = (node: WorkflowRunNode): boolean =>
  node.run.endedAt === null || node.children.some(underWay);

/**
 * One server's runs as a list a person reads: pieces of work by project, newest change first. A
 * run another invoked is reached through that one. What counts as background is each workflow's
 * own word, `listed`; a run a person started, or one that asks or paused, always shows.
 */
export function workflowList(
  snapshot: WorkflowRunsSnapshot,
  tab: WorkflowListTab,
  sources: WorkflowListSources,
): WorkflowList {
  const listedAs = new Map(
    snapshot.workflows.map((workflow) => [workflow.name, workflow.listed] as const),
  );
  const listed = new Set(snapshot.runs.map((run) => run.runId));
  const roots = allWorkflowRunNodes(
    groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
  )
    .filter(({ run }) => run.parentRunId === null || !listed.has(run.parentRunId))
    .sort((left, right) => right.run.updatedAt.localeCompare(left.run.updatedAt));
  const rowOf = (node: WorkflowRunNode) => {
    const { key, title, thread } = workflowProjectOf(node.run, sources);
    const unfinished = unfinishedSetupOf(node.run, snapshot.runs);
    const row: WorkflowListRow = {
      node,
      kind: "run",
      project: title,
      thread,
      ...(unfinished === null ? {} : { unfinishedSetup: unfinished }),
    };
    return { row, projectKey: key };
  };
  const projects = new Map<string | null, WorkflowListRow[]>();
  const background: WorkflowListRow[] = [];
  // A dispatcher's row is the run that keeps its chat now, else its latest; the rest are history.
  const current = ({ run }: WorkflowRunNode) =>
    (run.endedAt === null ? 2 : 0) + (run.thread === undefined ? 0 : 1);
  const dispatchers = new Map<WorkflowRunNode, string | null>();
  for (const node of [...roots].sort(
    (left, right) =>
      current(right) - current(left) || right.run.startedAt.localeCompare(left.run.startedAt),
  )) {
    if (listedAs.get(node.run.workflow) !== "dispatcher") continue;
    const { projectKey } = rowOf(node);
    // The same dispatcher is the one of the same project; by its title while a run's isn't known.
    const same = [...dispatchers].some(
      ([{ run }, project]) =>
        run.workflow === node.run.workflow &&
        (project === null || projectKey === null
          ? run.title === node.run.title
          : project === projectKey),
    );
    if (!same) dispatchers.set(node, projectKey);
  }
  for (const node of roots) {
    const { run } = node;
    // The page that asked for a proposal or a search shows it, and one that failed.
    const asked =
      run.workflow === PROJECT_PROPOSAL_WORKFLOW || run.workflow === PACKAGE_SEARCH_WORKFLOW;
    if (asked && run.status !== "paused") continue;
    const { row, projectKey } = rowOf(node);
    // One its owner cancelled can go on, but isn't work under way.
    const goesOn = row.unfinishedSetup !== undefined && run.status !== "cancelled";
    if (tab === "running" && !underWay(node) && !goesOn) continue;
    const as = listedAs.get(run.workflow);
    if (dispatchers.has(node) && (run.endedAt === null || row.project !== null)) {
      put(projects, projectKey, { ...row, kind: "dispatcher" });
    } else if (
      !workflowNeedsPerson(node) &&
      // A dispatcher's runs before are its history; one a person started for no project isn't.
      ((as === "dispatcher" && (run.byHand !== true || projectKey !== null)) ||
        (run.byHand !== true && (as === "background" || run.status === "skipped")))
    ) {
      background.push(row);
    } else {
      put(projects, projectKey, row);
    }
  }
  const groups = [...projects].map(([key, rows]) => ({
    key: key ?? "",
    title: rows[0]!.project,
    rows: [...rows].sort((left, right) => rank(left) - rank(right)),
  }));
  const place = (group: WorkflowListProject) =>
    (group.rows.some((row) => workflowNeedsPerson(row.node)) ? 0 : 2) +
    (group.title === null ? 1 : 0);
  return {
    projects: groups.sort(
      (left, right) =>
        place(left) - place(right) || (left.title ?? "").localeCompare(right.title ?? ""),
    ),
    background,
  };
}

/** What the list opens on: Running while it has a piece of work to show, else All. */
export const workflowListOpensOn = (snapshot: WorkflowRunsSnapshot): WorkflowListTab => {
  // Which project a run is in only says where its row goes, not whether it has one.
  const running = workflowList(snapshot, "running", {
    environmentId: EnvironmentId.make("any"),
    threadOf: () => undefined,
    projectTitle: () => null,
  });
  return running.projects.length > 0 ? "running" : "all";
};

function put<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const known = map.get(key);
  if (known === undefined) map.set(key, [value]);
  else known.push(value);
}

/** Since when a run is where it is: asked, stopped, begun its step, or ended. */
const since = (node: WorkflowRunNode): string => {
  const { run } = node;
  const step = run.progress?.step;
  return (
    workflowFirstQuestion(node)?.askedAt ??
    run.endedAt ??
    (run.status !== "paused" && step?.status === "running" ? step.startedAt : run.updatedAt)
  );
};

export interface WorkflowListWords {
  readonly title: string;
  /** Said before the line only where the line doesn't: it needs a person, paused, or ended early. */
  readonly state: { readonly word: string; readonly tone: WorkflowRunTone } | null;
  /** Where it stands, as a sentence. */
  readonly line: string;
  /** Since when it stands there; for a dispatcher, when it last wrote. */
  readonly since: string | null;
}

/** How a row reads. */
export function workflowListWords(
  { node, kind, project, thread, unfinishedSetup }: WorkflowListRow,
  workflows: ReadonlyArray<Pick<WorkflowSummary, "name" | "title" | "listed">>,
  resolve: M,
  clock: WorkflowClock,
): WorkflowListWords {
  const { run } = node;
  const { word, tone } = workflowRunState(node, resolve);
  const needsPerson = workflowNeedsPerson(node);
  const endedEarly = run.endedAt !== null && run.status !== "completed";
  const said = {
    state:
      unfinishedSetup !== undefined
        ? {
            word: resolve(
              msg({ context: "a project's setup that is still to go on" })`Not finished`,
            ),
            tone: "input" as const,
          }
        : needsPerson || endedEarly
          ? { word, tone }
          : null,
    line: workflowRunNow(node, resolve, clock),
    since: since(node),
  };
  const title = workflowListTitle(run, project, workflows, resolve, clock.locale);
  return kind === "run" || needsPerson
    ? { title, ...said }
    : {
        title,
        state: null,
        line: dispatcherLine(run, thread, resolve, clock),
        // Its last turn's end is when it last wrote; while one goes on, when the chat last changed.
        since: thread === null ? null : (thread.latestRun?.completedAt ?? thread.updatedAt),
      };
}

function dispatcherLine(
  run: WorkflowRun,
  thread: EnvironmentThreadShell | null,
  resolve: M,
  clock: WorkflowClock,
): string {
  if (run.endedAt !== null) {
    return resolve(msg({ context: "a project's dispatcher that is turned off" })`Off`);
  }
  // Its chat can be at work on what the owner typed, whatever its run waits for.
  if (threadRuntimeIsActive(thread?.runtime)) {
    return resolve(msg({ context: "what a project's dispatcher is doing now" })`Working`);
  }
  const detail = run.detail ?? "";
  if (run.status === "running" || detail.startsWith("agent ")) {
    return resolve(msg({ context: "what a project's dispatcher is doing now" })`Working`);
  }
  if (detail.startsWith("queue ")) return resolve(msg("Waiting for its turn"));
  return detail.startsWith("sleep ")
    ? workflowWakes(run.progress?.step?.wakesAt, resolve, clock)
    : resolve(msg("Waiting for news"));
}

/**
 * The chat a run's page opens: the one a dispatcher keeps, its latest agent step's thread or, before
 * its first, the one it goes on with; and for any other run the one it is about.
 */
export const workflowChatOf = (
  run: Pick<WorkflowRun, "thread" | "subject">,
  dispatcher: boolean,
  steps: ReadonlyArray<WorkflowStep> = [],
): NonNullable<WorkflowRun["thread"]> | null => {
  const threadId = run.subject === undefined ? null : workflowReferenceThreadId(run.subject);
  const about = threadId === null ? null : { threadId, environmentId: null };
  if (!dispatcher) return about;
  const latest = steps.findLast((step) => step.kind === "agent" && step.threadId !== null);
  return latest?.threadId == null
    ? (run.thread ?? about)
    : { threadId: latest.threadId, environmentId: latest.environmentId };
};

/** One time a dispatcher was woken: when, why, and the first line of its answer. */
export interface WorkflowWakeLine {
  readonly step: string;
  readonly time: string;
  readonly why: string;
  /** What it answered; what went wrong when `failed`; null while it works or when it said nothing. */
  readonly answer: string | null;
  readonly status: WorkflowStep["status"];
}

export interface WorkflowWakeDay {
  readonly day: string;
  readonly lines: ReadonlyArray<WorkflowWakeLine>;
}

/** What a step's workflow says it came to; with no words of its own, how the agent's reply starts. */
function answerOf(step: WorkflowStep, steps: ReadonlyArray<WorkflowStep>): string | null {
  const said =
    workflowStepOutcomeAmong(step, steps).outcome ??
    workflowOneLine(workflowAgentSummary(step).said ?? "");
  return said || null;
}

/** A dispatcher's run as the times it was woken, newest first, by day; and any step that failed. */
export function workflowWakeDays(
  steps: ReadonlyArray<WorkflowStep>,
  resolve: M,
  clock: WorkflowClock,
): ReadonlyArray<WorkflowWakeDay> {
  const dayOf = (at: number) => workflowDay(at, clock);
  const timeOf = new Intl.DateTimeFormat(clock.locale, { hour: "numeric", minute: "2-digit" });
  const today = dayOf(clock.nowMs);
  // Back by the hour: a day the clocks change on isn't 24 hours long.
  let before = clock.nowMs;
  while (dayOf(before) === today) before -= 3_600_000;
  const named = new Map([
    [dayOf(before), resolve(msg({ context: "the day before today" })`Yesterday`)],
    [today, resolve(msg({ context: "this day" })`Today`)],
  ]);
  const days = new Map<string, WorkflowWakeLine[]>();
  const shown = steps.filter((step) =>
    step.kind === "agent" ? step.bookkeeping !== true : step.status === "failed",
  );
  for (const step of [...shown].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt),
  )) {
    const started = Date.parse(step.startedAt);
    const day = dayOf(started);
    put(days, named.get(day) ?? day, {
      step: step.name,
      time: timeOf.format(started),
      why: workflowStepTitle(step) ?? resolve(msg("News for it")),
      answer: step.status === "failed" ? step.detail : answerOf(step, steps),
      status: step.status,
    });
  }
  return [...days].map(([day, lines]) => ({ day, lines }));
}
