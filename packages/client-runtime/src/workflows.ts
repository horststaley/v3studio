import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  type IssueRef,
  type PullRequestRef,
  WorkflowIssueAddress,
  WorkflowPullRequestAddress,
  WorkflowReferenceKind,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunReference,
  type WorkflowRunStartInput,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
  type WorkflowRunSubject,
  type WorkflowStep,
  type WorkflowStepPicture,
  type WorkflowSummary,
  readableWorkflowStepName,
  workflowPausedBy,
  workflowResultCut,
  workflowStepShown,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { graphemeCutIndex, plainLine } from "@t3tools/shared/String";
import { parseUrl } from "@t3tools/shared/url";

import { oldGateRefusal, oldGateWords } from "./workflowGate.ts";

export interface WorkflowQuestionChoice {
  readonly value: string;
  /** What picking it does. */
  readonly description: string | null;
  /** The server refuses it without a reason. */
  readonly requireReason: boolean;
}

export interface WorkflowQuestionLink {
  readonly label: string;
  readonly url: string;
}

export interface WorkflowQuestionView {
  readonly title: string;
  readonly choices: ReadonlyArray<WorkflowQuestionChoice>;
  readonly body: string | null;
  readonly links: ReadonlyArray<WorkflowQuestionLink>;
  /**
   * The run's pictures shown with it, each marked when taken at a commit other than `at`: the
   * workflow asked for them with `data.pictures`. Null when it didn't.
   */
  readonly pictures: { readonly at: string | null } | null;
  /**
   * The choice a dispatcher's advice under it can be sent as the reason of: the workflow named it
   * with `data.advice`. Null when it named none.
   */
  readonly adviceChoice: string | null;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const isWebUrl = (url: string) => {
  const protocol = parseUrl(url)?.protocol;
  return protocol === "https:" || protocol === "http:";
};

/**
 * What a question shows. `request` is whatever the workflow handed `ask`, so a part that is
 * missing or of another shape is left out instead of failing the whole list.
 */
export function readWorkflowQuestion(question: WorkflowQuestion): WorkflowQuestionView {
  const choices = field(question.request, "choices");
  const details = field(question.request, "choiceDetails");
  const links = field(question.request, "links");
  const pictures = field(field(question.request, "data"), "pictures");
  const adviceChoice = field(field(field(question.request, "data"), "advice"), "choice");
  const detailOf = (value: string) =>
    Array.isArray(details) ? details.find((detail) => field(detail, "value") === value) : undefined;
  return {
    title: text(field(question.request, "title")) ?? question.name,
    choices: Array.isArray(choices)
      ? choices
          .filter((choice): choice is string => typeof choice === "string")
          .map((value) => {
            const detail = detailOf(value);
            return {
              value,
              description: text(field(detail, "description")),
              requireReason: field(detail, "requireReason") === true,
            };
          })
      : [],
    body: (() => {
      const body = text(field(field(question.request, "data"), "body"));
      const head = text(field(field(question.request, "data"), "head"));
      if (body === null) return null;
      // The loop's warden takes a merge only with its whole commit in the text, so it's cut here.
      return head !== null && body.endsWith(` at ${head}`)
        ? `${body.slice(0, -head.length)}${workflowShortCommit(head)}`
        : oldGateRefusal(body);
    })(),
    links: Array.isArray(links)
      ? links.flatMap((link) => {
          const label = text(field(link, "label"));
          const url = field(link, "url");
          return label !== null && typeof url === "string" && isWebUrl(url) ? [{ label, url }] : [];
        })
      : [],
    pictures:
      typeof pictures === "object" && pictures !== null && !Array.isArray(pictures)
        ? { at: text(field(pictures, "at")) }
        : null,
    adviceChoice:
      Array.isArray(choices) && choices.includes(adviceChoice) ? text(adviceChoice) : null,
  };
}

/** A step's pictures as a question shows them. */
export interface WorkflowPicturedStep {
  readonly name: string;
  readonly label: string;
  readonly pictures: ReadonlyArray<WorkflowStepPicture>;
  readonly picturesRefused: string | null;
}

/**
 * The steps with pictures, or with a line on those refused, newest first, as a question shows
 * them. Null until the run's steps are read: none read yet is not a run without pictures.
 */
export function workflowPicturedSteps(
  steps: ReadonlyArray<WorkflowStep> | null | undefined,
): ReadonlyArray<WorkflowPicturedStep> | null {
  if (steps == null) return null;
  return steps
    .flatMap((step) => {
      const pictures = step.pictures ?? [];
      const picturesRefused = step.picturesRefused ?? null;
      return pictures.length === 0 && picturesRefused === null
        ? []
        : [{ name: step.name, label: workflowStepLabel(step), pictures, picturesRefused }];
    })
    .reverse();
}

/** What a question says of a picture not taken at the commit it asks about. */
export type WorkflowPictureMark =
  | { readonly kind: "built" }
  | { readonly kind: "fixing"; readonly round: number }
  | { readonly kind: "older"; readonly commit: string }
  | { readonly kind: "unknown" };

/**
 * How a picture on a question that asks about `at` is marked, or null when taken at `at`. A
 * builder's picture carries the commit its checkout started from, never the one it made, so the
 * loop's builder steps, `build` and `fix/<round>`, are told by what was being done instead.
 */
export function workflowPictureMark(
  picture: Pick<WorkflowStepPicture, "role" | "commit">,
  step: string,
  at: string | null,
): WorkflowPictureMark | null {
  if (picture.commit === at) return null;
  if (picture.role === "builder") {
    if (step === "build") return { kind: "built" };
    const fix = /^fix\/(\d+)$/.exec(step);
    if (fix !== null) return { kind: "fixing", round: Number(fix[1]) };
  }
  return picture.commit === null ? { kind: "unknown" } : { kind: "older", commit: picture.commit };
}

/**
 * What answers `question` with `choice`, and `reason` unless it is empty. It names the question's
 * asking, so an asking opened since under the same name refuses it. An older server names none.
 */
export function workflowAnswerInput(question: WorkflowQuestion, choice: string, reason: string) {
  return {
    runId: question.runId,
    name: question.name,
    asking: question.asking ?? "",
    choice,
    ...(reason === "" ? {} : { reason }),
  };
}

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** How a person starts a run of `workflow`: after a confirm, or by first typing what it takes. */
export function workflowStartStep(workflow: WorkflowSummary): "confirm" | "payload" {
  return workflow.payload === undefined ? "confirm" : "payload";
}

/**
 * What starts a run of `workflow` with the JSON a person typed, sent under `idempotencyKey` so a
 * retry is the same run. Blank text sends no payload, which the server takes as `{}`; the server
 * checks the rest against the workflow.
 */
export function workflowStartInput(
  workflow: string,
  text: string,
  idempotencyKey: string,
  resolve: M = mSource,
): { readonly input: WorkflowRunStartInput } | { readonly problem: string } {
  if (text.trim() === "") return { input: { workflow, idempotencyKey } };
  const payload = decodeJsonText(text);
  return Option.isSome(payload)
    ? { input: { workflow, payload: payload.value, idempotencyKey } }
    : { problem: resolve(msg("This is not valid JSON.")) };
}

/** A start being made: what was typed, and the key each try of it is sent under. */
export interface WorkflowStartDraft {
  readonly text: string;
  readonly key: string;
}

/**
 * The starts by hand not yet settled, per environment and workflow, kept past the sheet, dialog or
 * confirm they began in: the same text goes under the same key, so a retry is the same run. New
 * text, or a start that went through, takes a new key; a failure keeps it, since a refusal can
 * follow an earlier try that went through. One per app.
 */
export function workflowStartDrafts(newKey: () => string) {
  const drafts = new Map<string, Map<string, WorkflowStartDraft>>();
  const of = (environmentId: string) => {
    const held = drafts.get(environmentId) ?? new Map<string, WorkflowStartDraft>();
    drafts.set(environmentId, held);
    return held;
  };
  const read = (environmentId: string, workflow: string): WorkflowStartDraft => {
    const held = of(environmentId).get(workflow) ?? { text: "", key: newKey() };
    of(environmentId).set(workflow, held);
    return held;
  };
  return {
    read,
    edit: (environmentId: string, workflow: string, text: string) => {
      const held = read(environmentId, workflow);
      if (text === held.text) return held;
      const draft = { text, key: newKey() };
      of(environmentId).set(workflow, draft);
      return draft;
    },
    /**
     * The start sent under `key` went through: the next is a new one. One settling after its draft
     * moved on to new text leaves the newer draft be.
     */
    started: (environmentId: string, workflow: string, key: string) => {
      if (drafts.get(environmentId)?.get(workflow)?.key === key) {
        drafts.get(environmentId)?.delete(workflow);
      }
    },
    /** The environment was removed: what was typed for it goes with it. */
    forget: (environmentId: string) => {
      drafts.delete(environmentId);
    },
  };
}

/**
 * What a run's detail is read again on, out of the live list: the run's last change once it has
 * ended. Steps do not move a run's `updatedAt`, so one under way is read again on any change.
 */
export function workflowRunRefreshKey(
  snapshot: WorkflowRunsSnapshot | undefined,
  runId: string,
): unknown {
  const run = snapshot?.runs.find((candidate) => candidate.runId === runId);
  return run === undefined || run.endedAt === null ? snapshot : run.updatedAt;
}

/**
 * The list with a run it leaves out, as read on its own, so a link to an old run still opens on
 * it and its questions can be answered.
 */
export function withWorkflowRun(
  snapshot: WorkflowRunsSnapshot,
  detail: WorkflowRunDetail | null,
): WorkflowRunsSnapshot {
  if (detail === null || snapshot.runs.some((run) => run.runId === detail.run.runId)) {
    return snapshot;
  }
  return {
    ...snapshot,
    runs: [...snapshot.runs, detail.run],
    questions: [...snapshot.questions, ...(detail.questions ?? [])],
  };
}

/** The runs `node` invoked: the detail reaches past the list's window, and the list's copies are live. */
export function workflowRunChildren(
  node: WorkflowRunNode,
  detail: Pick<WorkflowRunDetail, "children"> | null | undefined,
): ReadonlyArray<WorkflowRun> {
  const children = new Map((detail?.children ?? []).map((child) => [child.runId, child]));
  for (const { run } of node.children) children.set(run.runId, run);
  return [...children.values()];
}

export interface WorkflowRunNode {
  readonly run: WorkflowRun;
  /** The runs it invoked, in the order they started. */
  readonly children: ReadonlyArray<WorkflowRunNode>;
  /** Questions open on this run. */
  readonly questions: ReadonlyArray<WorkflowQuestion>;
}

/** One workflow and the runs of it that nobody has to act on. */
export interface WorkflowSection {
  readonly name: string;
  /** Its name in plain words, from its definition; null when it gives none. */
  readonly title: string | null;
  /** What starts it, in words. Null for a workflow this server no longer has registered. */
  readonly triggers: ReadonlyArray<string> | null;
  readonly active: ReadonlyArray<WorkflowRunNode>;
  readonly finished: ReadonlyArray<WorkflowRunNode>;
  /** It has runs, and every one was invoked by a run of another workflow. */
  readonly invokedOnly: boolean;
  /** It has never run here, as far as the list goes back. */
  readonly neverRan: boolean;
}

export interface WorkflowRunGroups {
  /** Runs a person has to act on: one has a question open or is paused, itself or below it. */
  readonly needsYou: ReadonlyArray<WorkflowRunNode>;
  /** Every workflow there is, busiest first, each with its other runs. */
  readonly workflows: ReadonlyArray<WorkflowSection>;
}

const needsPerson = (node: WorkflowRunNode): boolean =>
  node.questions.length > 0 || node.run.status === "paused" || node.children.some(needsPerson);

/**
 * The list a person reads: what waits on them first, then each workflow with its runs. A run
 * that another invoked sits under that one, so a piece of work is one entry, and a workflow that
 * has not run yet is still listed, since the list is also how one learns what exists. `runs` is
 * newest first and that order is kept.
 */
/**
 * The runs a list shows: without those a workflow skipped as not its to do, unless asked for
 * them. A skipped run that another run invoked stays, as a step of that one.
 */
export function listedWorkflowRuns(
  runs: ReadonlyArray<WorkflowRun>,
  showSkipped: boolean,
): { readonly runs: ReadonlyArray<WorkflowRun>; readonly skipped: number } {
  const hidden = (run: WorkflowRun) => run.status === "skipped" && run.parentRunId === null;
  const skipped = runs.filter(hidden).length;
  return { runs: showSkipped ? runs : runs.filter((run) => !hidden(run)), skipped };
}

export function groupWorkflowRuns(
  workflows: ReadonlyArray<WorkflowSummary>,
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
): WorkflowRunGroups {
  const listed = new Set(runs.map((run) => run.runId));
  const childrenOf = new Map<string, WorkflowRun[]>();
  const roots: WorkflowRun[] = [];
  for (const run of runs) {
    if (run.parentRunId === null || !listed.has(run.parentRunId)) {
      roots.push(run);
      continue;
    }
    const siblings = childrenOf.get(run.parentRunId);
    if (siblings) siblings.push(run);
    else childrenOf.set(run.parentRunId, [run]);
  }
  const node = (run: WorkflowRun): WorkflowRunNode => ({
    run,
    questions: questions.filter((question) => question.runId === run.runId),
    children: (childrenOf.get(run.runId) ?? [])
      .slice()
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
      .map(node),
  });
  const needsYou: WorkflowRunNode[] = [];
  const sections = new Map<string, { active: WorkflowRunNode[]; finished: WorkflowRunNode[] }>();
  const sectionOf = (name: string) => {
    const known = sections.get(name);
    if (known) return known;
    const made = { active: [], finished: [] };
    sections.set(name, made);
    return made;
  };
  for (const root of roots.map(node)) {
    if (needsPerson(root)) needsYou.push(root);
    else if (root.run.endedAt === null) sectionOf(root.run.workflow).active.push(root);
    else sectionOf(root.run.workflow).finished.push(root);
  }
  const registered = new Map(workflows.map((workflow) => [workflow.name, workflow] as const));
  const hasRuns = new Set(runs.map((run) => run.workflow));
  const hasRootRuns = new Set(roots.map((run) => run.workflow));
  const names = [...new Set([...sections.keys(), ...registered.keys(), ...hasRuns])];
  const rank = (name: string) => {
    const section = sections.get(name);
    if (section !== undefined && section.active.length > 0) return 0;
    return section !== undefined && section.finished.length > 0 ? 1 : 2;
  };
  return {
    needsYou,
    workflows: names
      .map((name) => ({
        name,
        title: workflowTitleOf(registered.get(name)),
        triggers: registered.get(name)?.triggers ?? null,
        active: sections.get(name)?.active ?? [],
        finished: sections.get(name)?.finished ?? [],
        invokedOnly: hasRuns.has(name) && !hasRootRuns.has(name),
        neverRan: !hasRuns.has(name),
      }))
      .slice()
      .sort(
        (left, right) => rank(left.name) - rank(right.name) || left.name.localeCompare(right.name),
      ),
  };
}

/** Every run of these, parents before the runs they invoked. */
function flattenWorkflowRunNodes(
  nodes: ReadonlyArray<WorkflowRunNode>,
): ReadonlyArray<WorkflowRunNode> {
  return nodes.flatMap((node) => [node, ...flattenWorkflowRunNodes(node.children)]);
}

/** Every run in the list, in the order it is listed. */
export function allWorkflowRunNodes(groups: WorkflowRunGroups): ReadonlyArray<WorkflowRunNode> {
  return flattenWorkflowRunNodes([
    ...groups.needsYou,
    ...groups.workflows.flatMap((section) => [...section.active, ...section.finished]),
  ]);
}

/** The run to show when none was picked: the first that waits on a person, else one under way. */
export function defaultWorkflowRunId(groups: WorkflowRunGroups): string | null {
  const waiting = flattenWorkflowRunNodes(groups.needsYou).find(
    (node) => node.questions.length > 0 || node.run.status === "paused",
  );
  const rest = groups.workflows;
  return (
    waiting?.run.runId ??
    rest.find((section) => section.active.length > 0)?.active[0]?.run.runId ??
    rest
      .flatMap((section) => section.finished)
      .slice()
      .sort((left, right) => right.run.updatedAt.localeCompare(left.run.updatedAt))[0]?.run.runId ??
    null
  );
}

/** What starts a workflow, in words. */
export function workflowTriggerLine(section: WorkflowSection, resolve: M = mSource): string {
  if (section.triggers === null) return resolve(msg("No longer registered on this server"));
  if (section.invokedOnly) return resolve(msg("Runs as part of other workflows"));
  return section.triggers.length === 0
    ? resolve(msg("Started by hand"))
    : resolve(msg`Starts on ${{ triggers: section.triggers.join(", ") }}`);
}

// A workflow's words are its own and can hold an agent's: kept to one plain line, this long.
const TITLE_SHOWN = 120;
const GROUP_SHOWN = 60;
const OUTCOME_SHOWN = 200;
const POINT_SHOWN = 2_000;
const POINTS_SHOWN = 12;

/** Text a workflow gave, as one plain line, or null when nothing is left of it. */
const workflowText = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const line = plainLine(shortCommits(value), max);
  return line === "" ? null : line;
};

/** Points a workflow gave under a line: a few, each one plain line. */
const workflowPoints = (points: ReadonlyArray<string> | undefined): ReadonlyArray<string> =>
  (points ?? []).slice(0, POINTS_SHOWN).flatMap((point) => workflowText(point, POINT_SHOWN) ?? []);

/** A workflow's plain name from its definition, or null when it gives none. */
const workflowTitleOf = (workflow: Pick<WorkflowSummary, "title"> | undefined) =>
  workflowText(workflow?.title, TITLE_SHOWN);

/** A workflow's name made readable, for one that gives no plain name: `my-flow` reads "My flow". */
const readableWorkflowName = (name: string) => {
  const line = words(name).trim();
  return line === "" ? name : `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
};

/** What a person calls a workflow: its plain name, else its name made readable. */
export const workflowLabel = (workflow: Pick<WorkflowSummary, "name" | "title">) =>
  workflowTitleOf(workflow) ?? readableWorkflowName(workflow.name);

/** What a person calls the workflow named `name`, by its summary among `workflows` if listed. */
export const workflowNameLabel = (
  name: string,
  workflows: ReadonlyArray<Pick<WorkflowSummary, "name" | "title">> | undefined,
) => workflowLabel(workflows?.find((workflow) => workflow.name === name) ?? { name });

const runTimeFormats = new Map<string | undefined, Intl.DateTimeFormat>();

/**
 * What a run is called: the name it gave itself, or, for one that gave none, its workflow's name
 * and when it started. A run with no name of its own is titled its workflow and its key, as a
 * trigger's `trigger:<id>:<time>`, which no one should read.
 */
export function workflowRunTitle(
  run: Pick<WorkflowRun, "workflow" | "title" | "startedAt">,
  workflows: ReadonlyArray<Pick<WorkflowSummary, "name" | "title">> | undefined,
  locale?: string,
): string {
  // A run started by hand is titled by the server: "<workflow>, started by hand at <time> UTC".
  if (run.title.startsWith(`${run.workflow}, started by hand at `)) {
    return `${workflowNameLabel(run.workflow, workflows)}${run.title.slice(run.workflow.length)}`;
  }
  const key = run.title.startsWith(`${run.workflow} `)
    ? run.title.slice(run.workflow.length + 1)
    : null;
  if (key === null || key === "" || /\s/.test(key)) return run.title;
  let format = runTimeFormats.get(locale);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    runTimeFormats.set(locale, format);
  }
  const started = Date.parse(run.startedAt);
  const name = workflowNameLabel(run.workflow, workflows);
  return Number.isFinite(started) ? `${name} · ${format.format(started)}` : name;
}

/**
 * The workflows a person can start, split as a start list shows them: those started by hand, and
 * those that run by themselves on a trigger, kept apart. Each keeps the order it came in.
 */
export function workflowStartGroups<W extends Pick<WorkflowSummary, "triggers">>(
  workflows: ReadonlyArray<W>,
): { readonly byHand: ReadonlyArray<W>; readonly automatic: ReadonlyArray<W> } {
  return {
    byHand: workflows.filter((workflow) => workflow.triggers.length === 0),
    automatic: workflows.filter((workflow) => workflow.triggers.length > 0),
  };
}

/** A step's title as its workflow gave it, kept plain and short, or null when it gave none. */
export const workflowStepTitle = (step: Pick<WorkflowStep, "title">) =>
  workflowText(step.title, TITLE_SHOWN);

/** What a step came to, as its workflow put it, kept plain and short; null when it gave nothing. */
const workflowStepOutcome = (step: Pick<WorkflowStep, "outcome">) =>
  workflowText(step.outcome, OUTCOME_SHOWN);

/**
 * What a step its workflow didn't title reads as, as the loop's untitled steps did before it
 * titled them: a step that saves the run's place, or a wait, in words; else its name made readable.
 */
const untitledStepLabel = (step: Pick<WorkflowStep, "name"> & { readonly kind?: string }) =>
  step.name.split("/").includes("kept")
    ? "Saved its place"
    : step.kind === "sleep" && step.name.endsWith("/wait")
      ? "Waiting"
      : readableWorkflowStepName(step.name);

/** What a step reads as on its own row: its title, else its name made readable. */
export const workflowStepLabel = (
  step: Pick<WorkflowStep, "name" | "title"> & { readonly kind?: string },
) => workflowStepTitle(step) ?? untitledStepLabel(step);

/**
 * What a step among its run's `steps` came to once it ended, and the points under it: an old
 * loop gate's in the words its workflow uses now, else as its workflow put it.
 */
export function workflowStepOutcomeAmong(
  step: WorkflowStep,
  steps: ReadonlyArray<WorkflowStep>,
): { readonly outcome: string | null; readonly points: ReadonlyArray<string> } {
  const old = step.status === "completed" ? oldGateWords(step, steps) : null;
  if (old !== null) return old;
  const outcome = step.status === "running" ? null : workflowStepOutcome(step);
  return { outcome, points: outcome === null ? [] : workflowPoints(step.points) };
}

/** What a step reads as in a line: what it came to once it ended, else its row's words. */
export const workflowStepText = (
  step: Pick<WorkflowStep, "name" | "title" | "status" | "outcome"> & { readonly kind?: string },
) => (step.status === "running" ? null : workflowStepOutcome(step)) ?? workflowStepLabel(step);

export type WorkflowListTab = "needs-you" | "running" | "all";

/**
 * The three lists a person switches between. Each is whole pieces of work, newest change first: a
 * run that another invoked is reached through that one.
 */
export function workflowRunLists(
  groups: WorkflowRunGroups,
): Readonly<Record<WorkflowListTab, ReadonlyArray<WorkflowRunNode>>> {
  const byChange = (nodes: ReadonlyArray<WorkflowRunNode>) =>
    [...nodes].sort((left, right) => right.run.updatedAt.localeCompare(left.run.updatedAt));
  const running = groups.workflows.flatMap((section) => section.active);
  const finished = groups.workflows.flatMap((section) => section.finished);
  return {
    "needs-you": byChange(groups.needsYou),
    running: byChange(running),
    all: [...byChange(groups.needsYou), ...byChange(running), ...byChange(finished)],
  };
}

/** Whether a run is of this workflow or invoked one, so a workflow that only runs inside others is found. */
export function workflowRunInvolves(node: WorkflowRunNode, workflow: string): boolean {
  return (
    node.run.workflow === workflow ||
    node.children.some((child) => workflowRunInvolves(child, workflow))
  );
}

/**
 * The filter value for the questions listed as Other: asked with no kind, or with one their
 * workflow does not declare. A workflow cannot declare a blank kind.
 */
const WORKFLOW_OTHER_KIND = "";

export interface WorkflowQuestionKind {
  /** The kind as its workflow declares it, or `WORKFLOW_OTHER_KIND`. */
  readonly kind: string;
  /** What its workflow calls it. Null for Other, which the caller words. */
  readonly label: string | null;
  /** How many open questions in these runs are listed under it. */
  readonly count: number;
}

/**
 * The kind a question of this run is listed under: its own when the run's workflow declares it,
 * else `WORKFLOW_OTHER_KIND`. The question keeps the kind it was asked with either way.
 */
function workflowListedKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  node: WorkflowRunNode,
  question: WorkflowQuestion,
): string {
  const declared = workflows.find((workflow) => workflow.name === node.run.workflow)?.asks ?? [];
  return question.kind !== undefined && declared.some(({ kind }) => kind === question.kind)
    ? question.kind
    : WORKFLOW_OTHER_KIND;
}

/** The first run among these, or the runs they invoked, that itself asks a question listed under this kind. */
function workflowRunAskingKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  nodes: ReadonlyArray<WorkflowRunNode>,
  kind: string,
): WorkflowRunNode | null {
  return (
    flattenWorkflowRunNodes(nodes).find((node) =>
      node.questions.some((question) => workflowListedKind(workflows, node, question) === kind),
    ) ?? null
  );
}

/**
 * The declared kinds of the open questions, in declared order, then Other. `sources` is one per
 * environment, counted together. `picked` stays listed at zero, so a filter with nothing left
 * can be undone. Empty when no question is of a declared kind and none is picked.
 */
export function workflowQuestionKinds(
  sources: ReadonlyArray<{
    readonly workflows: ReadonlyArray<WorkflowSummary>;
    readonly nodes: ReadonlyArray<WorkflowRunNode>;
  }>,
  picked: string | null = null,
): ReadonlyArray<WorkflowQuestionKind> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const { workflows, nodes } of sources) {
    for (const node of flattenWorkflowRunNodes(nodes)) {
      for (const question of node.questions) {
        const kind = workflowListedKind(workflows, node, question);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
    }
    for (const workflow of workflows) {
      for (const { kind, label } of workflow.asks ?? []) {
        if (!labels.has(kind)) labels.set(kind, label);
      }
    }
  }
  if (picked !== null && !counts.has(picked)) counts.set(picked, 0);
  const other = counts.get(WORKFLOW_OTHER_KIND);
  counts.delete(WORKFLOW_OTHER_KIND);
  if (counts.size === 0 && picked === null) return [];
  const order = [...new Set([...labels.keys(), ...counts.keys()])];
  return [
    ...order.flatMap((kind) => {
      const count = counts.get(kind);
      return count === undefined ? [] : [{ kind, label: labels.get(kind) ?? kind, count }];
    }),
    ...(other === undefined ? [] : [{ kind: WORKFLOW_OTHER_KIND, label: null, count: other }]),
  ];
}

/** Whether a run, or one it invoked, has an open question listed under this kind. */
export function workflowRunAsksKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  node: WorkflowRunNode,
  kind: string,
): boolean {
  return workflowRunAskingKind(workflows, [node], kind) !== null;
}

/** The list to open on: what waits on a person, else what is under way, else everything. */
export function defaultWorkflowListTab(groups: WorkflowRunGroups): WorkflowListTab {
  if (groups.needsYou.length > 0) return "needs-you";
  return groups.workflows.some((section) => section.active.length > 0) ? "running" : "all";
}

const CHIP_TONES = 5;
const CHIP_WORDS = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

// graphemeCutIndex walks back over a cluster on every call, so scan a bounded prefix: a chip shows at
// most two graphemes, and real ones (ZWJ families with skin tones) stay well under this many code points.
const CHIP_SCAN_CODE_POINTS = 32;

function firstGraphemes(value: string, count: number): string {
  const characters = [...value].slice(0, CHIP_SCAN_CODE_POINTS);
  let end = 0;
  for (let taken = 0; taken < count && end < characters.length; taken += 1) {
    end += 1;
    while (end < characters.length && graphemeCutIndex(characters, end) !== end) {
      end += 1;
    }
  }
  return characters.slice(0, end).join("");
}

/** A workflow's mark in the list: two letters and one of a few colours, the same every time. */
export function workflowChip(name: string): { readonly letters: string; readonly tone: number } {
  const parts = name.match(CHIP_WORDS) ?? [];
  const letters =
    parts.length > 1
      ? `${firstGraphemes(parts[0]!, 1)}${firstGraphemes(parts[1]!, 1)}`
      : firstGraphemes(parts[0] ?? name, 2);
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) % 9973;
  return { letters: letters.toUpperCase(), tone: hash % CHIP_TONES };
}

export type WorkflowRunTone = "input" | "failed" | "working" | "quiet" | "done";

/** A run's state as the one word the thread list would use for it. */
export function workflowRunState(
  node: {
    readonly run: Pick<WorkflowRun, "status" | "detail">;
    readonly questions: ReadonlyArray<unknown>;
    readonly children: ReadonlyArray<WorkflowRunNode>;
  },
  resolve: M = mSource,
): {
  readonly word: string;
  readonly tone: WorkflowRunTone;
} {
  const { run } = node;
  const input = {
    word: resolve(msg({ context: "workflow run status: it waits on a person" })`Needs you`),
    tone: "input",
  } as const;
  const working = {
    word: resolve(msg({ context: "workflow run status" })`Working`),
    tone: "working",
  } as const;
  if (node.questions.length > 0) return input;
  switch (run.status) {
    case "paused":
      return {
        word: resolve(msg({ context: "workflow run status" })`Paused`),
        tone: "failed",
      };
    case "running":
    case "waiting": {
      // Something below it holds it up; say that over what it does meanwhile.
      if (node.children.some(needsPerson)) return input;
      if (run.status === "running") return working;
      const detail = run.detail ?? "";
      if (detail.startsWith("agent ")) return working;
      if (detail.startsWith("sleep ")) {
        return {
          word: resolve(msg({ context: "workflow run status" })`Sleeping`),
          tone: "quiet",
        };
      }
      if (detail.startsWith("queue ")) {
        return {
          word: resolve(msg({ context: "workflow run status: it waits for a free place" })`Queued`),
          tone: "quiet",
        };
      }
      return { word: resolve(msg({ context: "workflow run status" })`Waiting`), tone: "quiet" };
    }
    case "completed":
      return { word: resolve(msg({ context: "workflow run status" })`Done`), tone: "done" };
    case "stopped":
      return { word: resolve(msg({ context: "workflow run status" })`Stopped`), tone: "quiet" };
    case "skipped":
      return { word: resolve(msg({ context: "workflow run status" })`Skipped`), tone: "quiet" };
    case "cancelled":
      return {
        word: resolve(msg({ context: "workflow run status" })`Cancelled`),
        tone: "quiet",
      };
  }
}

const firstLine = (text: string) => text.trim().split("\n", 1)[0]!.trim();

/**
 * Why a run is where it is, in its workflow's words: its detail, with the warden's raw lines an
 * old run was stopped on read as words.
 */
export const workflowRunDetail = (run: Pick<WorkflowRun, "detail">): string | null =>
  run.detail === null ? null : oldGateRefusal(run.detail);

/** What a completed run came to, in its workflow's words, kept plain and short; else null. */
export const workflowRunOutcome = (run: Pick<WorkflowRun, "status" | "detail">) =>
  run.status === "completed" ? workflowText(run.detail, OUTCOME_SHOWN) : null;

/** The time a run is read at: now while it goes on; once it ended, when it ended. */
export const workflowRunNowMs = (run: Pick<WorkflowRun, "endedAt">, clockMs: number): number =>
  run.endedAt === null ? clockMs : Date.parse(run.endedAt);

/**
 * The reply an agent at work gave last in its thread: its own, at the top level, after the last
 * message the thread was sent. An earlier turn's reply or a helper agent's is not it.
 */
export function workflowLatestReplyId<Id extends string>(
  items: ReadonlyArray<{
    readonly visibility: string;
    readonly item: { readonly type: string; readonly id: Id; readonly parentItemId: string | null };
  }>,
): Id | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const { visibility, item } = items[index]!;
    if (item.parentItemId !== null) continue;
    if (item.type === "user_message") return null;
    if (item.type === "assistant_message" && visibility === "local") return item.id;
  }
  return null;
}

/** The title of the step `name`, when the run's progress names that step and it has one. */
const progressTitle = (run: WorkflowRun, name: string): string | null =>
  run.progress?.step?.name === name ? workflowStepTitle(run.progress.step) : null;

// The services a step's failure can name, by what their tools and addresses say in it.
const FAILING_SERVICES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgithub\b|\bgh\b/i, "GitHub"],
  [/\blinear\b/i, "Linear"],
];
const NOT_ANSWERING =
  /timed? ?out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|could not resolve host|connection (?:refused|reset)/i;

/**
 * What a step's failure comes to, in words, when it is a kind a person knows: a service that had a
 * problem or did not answer, a limit reached, or no permission. Null for any other failure, which
 * reads as it is.
 */
export function workflowFailureCause(detail: string | null, resolve: M = mSource): string | null {
  if (detail === null) return null;
  const service = FAILING_SERVICES.find(([pattern]) => pattern.test(detail))?.[1];
  if (service === undefined) return null;
  const code =
    /\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/i.exec(detail)?.[1] ??
    /\b(?:status(?: code)?:?\s*)(\d{3})\b/i.exec(detail)?.[1] ??
    /\b(\d{3})\s+(?:Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error|Too Many Requests|Forbidden|Unauthorized)\b/i.exec(
      detail,
    )?.[1];
  const status = code === undefined ? null : Number(code);
  if (status === 429 || /rate.?limit|too many requests/i.test(detail)) {
    return resolve(msg`${{ service }}'s rate limit was reached`);
  }
  if (
    status === 401 ||
    status === 403 ||
    /bad credentials|permission denied|not authori[sz]ed|forbidden/i.test(detail)
  ) {
    return status === null
      ? resolve(msg`${{ service }} refused it: no permission`)
      : resolve(msg`${{ service }} refused it: no permission (${{ status }})`);
  }
  if (status !== null && status >= 500 && status <= 599) {
    return resolve(msg`${{ service }} had a problem (${{ status }})`);
  }
  if (NOT_ANSWERING.test(detail)) return resolve(msg`${{ service }} didn't answer`);
  return null;
}

/**
 * The step a paused run stopped at, by its progress: the failed step the run's reason is about,
 * which with steps in parallel need not be the latest one. A server that sends none names none.
 */
const pausedStepOf = (run: Pick<WorkflowRun, "progress">) => run.progress?.failedStep ?? null;

/** The step a paused run stopped at, in its workflow's words; null when its progress names none. */
export const workflowPausedStepLabel = (run: Pick<WorkflowRun, "progress">): string | null => {
  const step = pausedStepOf(run);
  return step === null ? null : workflowStepLabel(step);
};

/**
 * Why a paused run's step failed, as the step said it: the run's own detail names the step first,
 * which a person reads in its words instead. Null when nothing says.
 */
export function workflowPauseDetail(
  run: Pick<WorkflowRun, "detail" | "progress">,
  failed?: Pick<WorkflowBeat, "name" | "detail"> | null,
): string | null {
  if (failed?.detail != null && failed.detail.trim() !== "") return failed.detail;
  const detail = run.detail;
  const name = failed?.name ?? pausedStepOf(run)?.name;
  return detail !== null && name !== undefined && detail.startsWith(`${name}: `)
    ? detail.slice(name.length + 2)
    : detail;
}

/**
 * What stopped a paused run, in a line: the step that failed, in its workflow's words, and why.
 * The step is `failed` when the run's steps say which, else the one its progress names as failed.
 */
export function workflowPauseLine(
  run: WorkflowRun,
  resolve: M = mSource,
  failed?: Pick<WorkflowBeat, "label" | "name" | "detail"> | null,
): string {
  const detail = workflowPauseDetail(run, failed);
  const reason = workflowFailureCause(detail, resolve) ?? firstLine(detail ?? "");
  const label = failed?.label ?? workflowPausedStepLabel(run) ?? undefined;
  if (label === undefined) return reason === "" ? resolve(msg("A step failed")) : reason;
  return reason === ""
    ? resolve(msg`${{ step: label }} · failed`)
    : resolve(msg`${{ step: label }} · failed: ${{ reason }}`);
}

/** What a person can do about a paused run, in a line. */
export function workflowPauseAction(
  run: Pick<WorkflowRun, "retired" | "resumesAt">,
  resolve: M = mSource,
  /** A step failed; else the run stopped outside any step, and resuming goes on from there. */
  stepFailed = true,
): string {
  if (run.retired) {
    return resolve(msg("It can go on once its workflow's version is registered again."));
  }
  if (!stepFailed) {
    return run.resumesAt === null
      ? resolve(msg("Resume starts the run again from where it stopped; what finished is kept."))
      : resolve(msg("It tries again by itself, or Resume tries it now."));
  }
  return run.resumesAt === null
    ? resolve(msg("Resume runs the failed step again; what finished before it is kept."))
    : resolve(msg("It tries the failed step again by itself, or Resume tries it now."));
}

/** What a run is at right now, as the line under its title, in its workflow's words. */
export function workflowRunNow(node: WorkflowRunNode, resolve: M = mSource): string {
  const { run } = node;
  const detail = workflowRunDetail(run)?.trim() ?? "";
  const asked = node.questions[0];
  if (asked !== undefined) {
    const more = node.questions.length - 1;
    const question = readWorkflowQuestion(asked).title;
    return more > 0
      ? resolve(msg`Asks: ${{ question }} and ${{ more }} more`)
      : resolve(msg`Asks: ${{ question }}`);
  }
  const below = flattenWorkflowRunNodes(node.children);
  const holding = below.find(
    (child) => child.questions.length > 0 || child.run.status === "paused",
  );
  switch (run.status) {
    case "paused":
      return workflowPauseLine(run, resolve);
    case "running":
    case "waiting": {
      if (holding !== undefined) {
        return `${workflowRunTitle(holding.run, undefined)}: ${workflowRunNow(holding, resolve)}`;
      }
      const step = run.progress?.step;
      if (run.status === "running") {
        const title =
          step?.status === "running" && step.kind !== "queue" ? workflowStepTitle(step) : null;
        return title ?? resolve(msg("Running its own steps"));
      }
      if (detail.startsWith("agent ")) {
        const name = detail.slice(6);
        return (
          progressTitle(run, name) ??
          resolve(msg`${{ step: readableWorkflowStepName(name) }} is working`)
        );
      }
      if (detail.startsWith("sleep ")) {
        const name = detail.slice(6);
        return (
          progressTitle(run, name) ??
          resolve(msg`Sleeping at ${{ step: readableWorkflowStepName(name, false) }}`)
        );
      }
      if (detail.startsWith("queue ")) {
        return resolve(msg`Queued for ${{ pool: detail.slice(6) }}`);
      }
      if (below.some((child) => child.run.endedAt === null)) {
        const open = below.filter((child) => child.run.endedAt === null);
        return open.length === 1
          ? resolve(msg`Runs ${{ run: workflowRunTitle(open[0]!.run, undefined) }}`)
          : resolve(
              msg`${plural(
                { count: open.length },
                {
                  one: part`${{ count: open.length }} run under way`,
                  other: part`${{ count: open.length }} runs under way`,
                },
              )}`,
            );
      }
      if (detail === "") {
        return resolve(msg({ context: "what a workflow run is doing now" })`Waiting`);
      }
      return (
        progressTitle(run, detail) ??
        resolve(msg`Waiting for ${{ step: readableWorkflowStepName(detail, false) }}`)
      );
    }
    case "completed": {
      // A completed run's detail is what it came to, in its workflow's words; else a result that
      // is words, its first line kept plain.
      const said =
        workflowRunOutcome(run) ??
        workflowResultWords(typeof run.result === "string" ? firstLine(run.result) : run.result);
      if (said !== null) return said;
      return resolve(msg({ context: "what a workflow run is doing now" })`Finished`);
    }
    case "stopped":
    case "skipped":
    case "cancelled":
      return detail === "" ? resolve(msg("Ended early")) : firstLine(detail);
  }
}

// A result laid out as fields stops at this many and says how many it left out.
const FIELDS_SHOWN = 200;

/** A raw value as a field reads it: words for yes, no and nothing, else as it is. */
const fieldValue = (label: string, value: Schema.Json, resolve: M): string =>
  value === null
    ? resolve(msg("none"))
    : typeof value === "boolean"
      ? resolve(value ? msg("yes") : msg("no"))
      : typeof value === "string"
        ? fieldText(label, value)
        : String(value);

/**
 * A result as lines a person can read: a sentence, or a field for each value in it. A nested value
 * is named by the path to it, as "reviewers 1 › name", so nothing reads as JSON.
 */
export function workflowResultLines(
  result: WorkflowRun["result"],
  resolve: M = mSource,
): ReadonlyArray<{ readonly label: string | null; readonly value: string }> {
  if (result === null) return [];
  if (typeof result !== "object") return [{ label: null, value: String(result) }];
  const lines: Array<{ label: string | null; value: string }> = [];
  let left = 0;
  const add = (label: string | null, value: Schema.Json) => {
    if (typeof value === "object" && value !== null) {
      // An item is named by its place after its list's name, a field by its key after a "›".
      const entries: ReadonlyArray<readonly [string, Schema.Json]> = Array.isArray(value)
        ? value.map((item, index) => [`${label ?? ""} ${index + 1}`.trim(), item] as const)
        : Object.entries(value).map(
            ([key, item]) => [label === null ? key : `${label} › ${key}`, item] as const,
          );
      if (entries.length === 0) {
        if (label !== null) lines.push({ label, value: resolve(msg("none")) });
        return;
      }
      for (const [name, item] of entries) add(name, item);
      return;
    }
    if (lines.length >= FIELDS_SHOWN) left += 1;
    else lines.push({ label, value: fieldValue(label ?? "", value, resolve) });
  };
  add(null, result);
  if (left > 0) lines.push({ label: "…", value: resolve(msg`${{ count: left }} more`) });
  return lines;
}

/**
 * A step's raw facts, as "Show details" lays them out: its name, kind, tries and what it failed
 * with, then its result as fields.
 */
export function workflowStepDetails(
  step: Pick<WorkflowStep, "name" | "attempts" | "detail" | "result"> & { readonly kind: string },
  resolve: M = mSource,
): ReadonlyArray<{ readonly label: string; readonly value: string }> {
  return [
    { label: resolve(msg("Step")), value: step.name },
    { label: resolve(msg("Kind")), value: step.kind },
    { label: resolve(msg("Tries")), value: String(step.attempts) },
    ...(step.detail === null ? [] : [{ label: resolve(msg("Detail")), value: step.detail }]),
    ...workflowResultLines(step.result, resolve).map((line) => ({
      label: line.label ?? resolve(msg("Result")),
      value: line.value,
    })),
  ];
}

/** A result with more to it than words: fields, items, or one cut short. */
export const workflowResultBeyondWords = (result: WorkflowRun["result"]): boolean =>
  result !== null && workflowResultWords(result) === null;

/**
 * A result that is words, as one plain line; null for one with fields or items, which only
 * "Show details" lays out.
 */
export const workflowResultWords = (result: WorkflowRun["result"]): string | null =>
  result === null || typeof result === "object" || workflowResultCut(result)
    ? null
    : workflowText(String(result), OUTCOME_SHOWN);

/** A result as the lines a person reads before "Show details": only a result that is words. */
export function workflowShownResult(
  result: WorkflowRun["result"],
): ReadonlyArray<{ readonly label: string | null; readonly value: string }> {
  const words = workflowResultWords(result);
  return words === null ? [] : [{ label: null, value: words }];
}

// A step this short is bookkeeping between the parts of a run that take time.
const QUICK_STEP_MS = 1_000;

export interface WorkflowBeat {
  readonly kind: WorkflowStep["kind"] | "run";
  readonly name: string;
  /** What its row reads as: its title, else its name made readable. */
  readonly label: string;
  /** Its workflow titled it, so `label` is in the workflow's words. */
  readonly titled: boolean;
  /** What it came to once it completed, in its workflow's words. */
  readonly outcome: string | null;
  /** The points under its outcome, such as a reviewer's findings. */
  readonly points: ReadonlyArray<string>;
  /** What it was asked to do, in its workflow's words, from its start. */
  readonly task: string | null;
  /** The points under its task, such as the findings a fix works on. */
  readonly taskPoints: ReadonlyArray<string>;
  /** The heading it sits under, such as a review round. */
  readonly group: string | null;
  /** What it and the steps that run at once with it are called together, such as "2 reviews". */
  readonly together: string | null;
  /** The section it is in, by that section's `name`; null outside one and among all steps. */
  readonly section: string | null;
  /** Its workflow marked it bookkeeping, shown only among all steps unless it went wrong. */
  readonly bookkeeping: boolean;
  readonly status: WorkflowStep["status"];
  readonly attempts: number;
  /** A failure's reason, or when a sleep wakes. */
  readonly detail: string | null;
  /** What it produced: a value, an agent's data or reply, the answer to a question. */
  readonly result: WorkflowStep["result"];
  /** What an agent said in closing, when its result is data. */
  readonly said: string | null;
  /** For a step queued for a place in a pool, how many are ahead of it. */
  readonly ahead: number | undefined;
  readonly startMs: number;
  /** When it ended, or `nowMs` while it is under way. */
  readonly endMs: number;
  readonly thread: { readonly threadId: string; readonly environmentId: string | null } | null;
  /** The run this step invoked and waited for. */
  readonly childRun: WorkflowRun | null;
  /** Another beat was under way at the same time. */
  readonly parallel: boolean;
  /** The pictures its agent took, oldest first. */
  readonly pictures: ReadonlyArray<WorkflowStepPicture>;
  /** One line on the pictures refused, or that never arrived whole. */
  readonly picturesRefused: string | null;
}

export interface WorkflowQuickSteps {
  readonly kind: "quick";
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly startMs: number;
  readonly endMs: number;
}

export type WorkflowTimelineRow = WorkflowBeat | WorkflowQuickSteps;

export interface WorkflowTimeline {
  readonly rows: ReadonlyArray<WorkflowTimelineRow>;
  readonly startMs: number;
  readonly endMs: number;
  /** How many bookkeeping steps it leaves out; all steps show them. */
  readonly hidden: number;
  /** Its sections, by name: what their steps say together, those it leaves out included. */
  readonly sections: ReadonlyMap<string, SectionSpan>;
}

interface SectionSpan {
  readonly label: string;
  readonly stopped: string | null;
  readonly now: string | null;
  readonly startMs: number;
  readonly endMs: number;
  /** Its step that ended last, the later one of two at once. */
  readonly last: string;
  /** A step of it was under way when the run ended, by a stop or a cancel. */
  readonly cut: boolean;
  /** Its step that the run is paused on, whatever is under way beside it. */
  readonly pausedOn: string | null;
}

/**
 * A run's steps as its story: what was titled, took time or involved someone is a beat; quick steps
 * between beats fold into one row; bookkeeping is left out unless it failed or is stuck; an invoked
 * run stands for the steps that started and awaited it. Steps in a row under the same section are
 * in one, which only a step shown between them ends. With `all`, every step is a beat in none.
 */
export function buildWorkflowTimeline(input: {
  readonly run: Pick<WorkflowRun, "runId" | "startedAt" | "endedAt" | "status" | "detail">;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly children: ReadonlyArray<WorkflowRun>;
  readonly nowMs: number;
  readonly all?: boolean;
}): WorkflowTimeline {
  const all = input.all === true;
  const childByStep = new Map(
    input.children
      .filter((child) => child.parentRunId === input.run.runId && child.parentStep !== null)
      .map((child) => [child.parentStep, child] as const),
  );
  const startMs = Date.parse(input.run.startedAt);
  // A caller's clock can be a minute old. Now is never before anything the run has done.
  const nowMs = Math.max(
    input.nowMs,
    startMs,
    ...input.steps.map((step) => Date.parse(step.endedAt ?? step.startedAt)),
  );
  const endMs = input.run.endedAt === null ? nowMs : Date.parse(input.run.endedAt);
  const rows: WorkflowTimelineRow[] = [];
  const beats: WorkflowBeat[] = [];
  let hidden = 0;
  const sections = new Map<string, SectionSpan>();
  // The section the last step shown is in, and those that only steps left out have started since:
  // one begins with them once a step shown is in it too, and else they end nothing.
  let section: SectionStart = NO_SECTION;
  let ahead: ReadonlyArray<SectionStart> = [];
  let quick: WorkflowStep[] = [];
  const flush = () => {
    if (quick.length === 0) return;
    rows.push({
      kind: "quick",
      steps: quick,
      startMs: Date.parse(quick[0]!.startedAt),
      endMs: Date.parse(quick.at(-1)!.endedAt ?? quick.at(-1)!.startedAt),
    });
    quick = [];
  };
  for (const step of input.steps) {
    // The step that started an invoked run is told by the wait that follows it.
    if (!all && step.kind === "step" && step.name.endsWith("/start")) {
      if (childByStep.has(step.name.slice(0, -"/start".length))) continue;
    }
    const stepStart = Date.parse(step.startedAt);
    const stepEnd = step.endedAt === null ? nowMs : Date.parse(step.endedAt);
    const childRun = step.kind === "wait" ? (childByStep.get(step.name) ?? null) : null;
    const title = workflowStepTitle(step);
    const bookkeeping = step.bookkeeping === true;
    const shows = all || workflowStepShown(step, nowMs);
    const group = workflowText(step.group, GROUP_SHOWN);
    const label = all ? null : workflowText(step.section, TITLE_SHOWN);
    if (label !== null) {
      const own =
        [section, ...ahead].find((one) => one.label === label && one.group === group) ??
        ({ name: step.name, label, group } satisfies SectionStart);
      if (shows) [section, ahead] = [own, []];
      else if (own !== section && !ahead.includes(own)) ahead = [...ahead, own];
      const before = sections.get(own.name);
      // One still marked under way in a run that ended went on until then at most.
      const until = Math.max(stepStart, step.endedAt === null ? endMs : stepEnd);
      sections.set(own.name, {
        label,
        stopped: workflowText(step.sectionStopped, TITLE_SHOWN) ?? before?.stopped ?? null,
        // What the step under way that started last says; nothing is once the run has ended.
        now:
          step.status === "running" && input.run.endedAt === null
            ? (title ?? untitledStepLabel(step))
            : (before?.now ?? null),
        startMs: Math.min(stepStart, before?.startMs ?? stepStart),
        endMs: Math.max(until, before?.endMs ?? until),
        last: before === undefined || until >= before.endMs ? step.name : before.last,
        cut:
          before?.cut === true ||
          (step.status === "running" &&
            input.run.endedAt !== null &&
            input.run.status !== "completed"),
        pausedOn:
          input.run.status === "paused" &&
          step.status === "failed" &&
          workflowPausedBy(input.run.detail, step.name, step.detail)
            ? step.name
            : (before?.pausedOn ?? null),
      });
    } else if (shows) {
      [section, ahead] = [NO_SECTION, []];
    }
    if (!shows) {
      hidden += 1;
      continue;
    }
    // A place given at once is bookkeeping too; a wait for one is a beat.
    const isBeat =
      all ||
      title !== null ||
      // Words a quick row has no room for: what it was asked, the points under its outcome, and
      // the heading or the name it shares with steps beside it.
      typeof step.task === "string" ||
      group !== null ||
      label !== null ||
      workflowText(step.together, GROUP_SHOWN) !== null ||
      (step.status !== "running" && (step.points?.length ?? 0) > 0) ||
      (step.kind !== "step" && step.kind !== "queue") ||
      step.status !== "completed" ||
      step.attempts > 1 ||
      stepEnd - stepStart >= QUICK_STEP_MS;
    if (!isBeat) {
      quick.push(step);
      continue;
    }
    flush();
    // What it came to once ended: a failure the workflow took as an answer can say so too.
    const { outcome, points } = workflowStepOutcomeAmong(step, input.steps);
    const task = workflowText(step.task, OUTCOME_SHOWN);
    const beat: WorkflowBeat = {
      kind: childRun === null ? step.kind : "run",
      name: step.name,
      label:
        title ??
        (childRun === null ? untitledStepLabel(step) : workflowRunTitle(childRun, undefined)),
      titled: title !== null,
      outcome,
      points,
      task,
      taskPoints: task === null ? [] : workflowPoints(step.taskPoints),
      group,
      together: workflowText(step.together, GROUP_SHOWN),
      section: label === null ? null : section.name,
      bookkeeping,
      status: step.status,
      attempts: step.attempts,
      detail: step.detail,
      result: step.result,
      said: step.said,
      ahead: step.ahead,
      startMs: stepStart,
      endMs: Math.max(stepStart, stepEnd),
      thread:
        step.threadId === null
          ? null
          : { threadId: step.threadId, environmentId: step.environmentId },
      childRun,
      parallel: false,
      pictures: step.pictures ?? [],
      picturesRefused: step.picturesRefused ?? null,
    };
    beats.push(beat);
    rows.push(beat);
  }
  flush();
  const overlaps = (left: WorkflowBeat, right: WorkflowBeat) =>
    left !== right && left.startMs < openEnd(right) && right.startMs < openEnd(left);
  return {
    rows: rows.map((row) =>
      row.kind === "quick"
        ? row
        : { ...row, parallel: beats.some((other) => overlaps(row, other)) },
    ),
    startMs,
    endMs: Math.max(endMs, ...beats.map((beat) => beat.endMs), startMs + 1),
    hidden,
    sections,
  };
}

/** A section by its first step, and the words and heading that make it one. */
interface SectionStart {
  readonly name: string;
  readonly label: string;
  readonly group: string | null;
}
const NO_SECTION: SectionStart = { name: "", label: "", group: null };

/** When a beat stops overlapping what starts after it: one still under way never does. */
const openEnd = (beat: WorkflowBeat) =>
  beat.status === "running" ? Number.POSITIVE_INFINITY : beat.endMs;

/** What a person answered a question with, when a step's result is such an answer. */
export function workflowAnswer(result: WorkflowStep["result"]): {
  readonly choice: string;
  readonly reason: string | null;
  /** The client, tool or agent thread that answered, by name; null on an answer kept before this. */
  readonly answeredBy: string | null;
  /** The client session that answered; null for a tool, an agent, or an answer kept before this. */
  readonly answeredBySession: string | null;
  readonly answeredAt: string | null;
} | null {
  const choice = field(result, "choice");
  return typeof choice === "string"
    ? {
        choice,
        reason: text(field(result, "reason")),
        answeredBy: text(field(result, "answeredBy")),
        answeredBySession: text(field(result, "answeredBySession")),
        answeredAt: text(field(result, "answeredAt")),
      }
    : null;
}

/** Who withdrew a question unanswered, and why, when a step's result says so. */
export function workflowWithdrawal(
  result: WorkflowStep["result"],
): { readonly by: string; readonly reason: string | null } | null {
  const withdrawn = field(result, "withdrawn");
  const by = field(withdrawn, "by");
  const reason = field(withdrawn, "reason");
  return typeof by === "string"
    ? { by, reason: typeof reason === "string" && reason.trim() !== "" ? reason : null }
    : null;
}

/**
 * Whether the client whose session on the run's environment is `sessionId` gave `answer`. Decided
 * by session, never by name: two browsers share "Chrome on Linux" and every phone its app's name.
 */
export const isOwnWorkflowAnswer = (
  answer: { readonly answeredBySession: string | null },
  sessionId: string | null | undefined,
): boolean => answer.answeredBySession !== null && answer.answeredBySession === sessionId;

/** Steps that were under way at the same time, shown side by side. */
export interface WorkflowTogether {
  readonly kind: "together";
  readonly beats: ReadonlyArray<WorkflowBeat>;
}

/** Steps in a row that are one part of the run: one row, folded until someone opens it. */
export interface WorkflowFeedSection {
  readonly kind: "section";
  /** Its first step's name, which stays the same as it grows. */
  readonly name: string;
  /** What its workflow calls it, such as "Checking the release". */
  readonly label: string;
  /** What its workflow calls it now that it failed or was cut short, when it says; else null. */
  readonly stopped: string | null;
  /** The heading it sits under, as its steps do. */
  readonly group: string | null;
  /** What it shows once opened. */
  readonly rows: ReadonlyArray<WorkflowBeat | WorkflowTogether>;
  /**
   * `asks` while a question in it waits on a person, whatever else goes on; `failed` when its last
   * step failed and nothing in it is under way, or the run is paused on one.
   */
  readonly state: "asks" | "working" | "failed" | "done";
  /** What its latest step under way says, bookkeeping included; null once none is or it failed. */
  readonly now: string | null;
  /** What it came to, in the words of the last step shown; null until then or without any. */
  readonly outcome: string | null;
  /** The step it failed at. */
  readonly failed: WorkflowBeat | null;
  /** From its first step's start to its last one's end or its failure, or now while under way. */
  readonly startMs: number;
  readonly endMs: number;
}

export type WorkflowFeedRow = WorkflowTimelineRow | WorkflowTogether | WorkflowFeedSection;

/**
 * The timeline as it is read: beats that overlapped become one row, so two reviewers at once look
 * like two reviewers at once and not like one after the other, and each section becomes one too.
 */
export function buildWorkflowFeed(timeline: WorkflowTimeline): ReadonlyArray<WorkflowFeedRow> {
  const rows: Array<WorkflowTimelineRow | WorkflowTogether> = [];
  let together: WorkflowBeat[] = [];
  let until = 0;
  const flush = () => {
    if (together.length === 1) rows.push(together[0]!);
    else if (together.length > 1) rows.push({ kind: "together", beats: together });
    together = [];
  };
  for (const row of timeline.rows) {
    if (row.kind === "quick") {
      flush();
      rows.push(row);
      continue;
    }
    // Steps at once share a row only under the same heading and section, so each keeps its own.
    if (
      together.length > 0 &&
      row.parallel &&
      row.startMs < until &&
      together.every((beat) => beat.group === row.group && beat.section === row.section)
    ) {
      together.push(row);
      until = Math.max(until, openEnd(row));
      continue;
    }
    flush();
    together = [row];
    until = openEnd(row);
  }
  flush();
  return folded(rows, timeline.sections);
}

/** `rows` with the rows of each section as one. */
function folded(
  rows: ReadonlyArray<WorkflowTimelineRow | WorkflowTogether>,
  sections: WorkflowTimeline["sections"],
): ReadonlyArray<WorkflowFeedRow> {
  const made: WorkflowFeedRow[] = [];
  let inside: Array<WorkflowBeat | WorkflowTogether> = [];
  const nameOf = (row: WorkflowTimelineRow | WorkflowTogether | undefined) =>
    row === undefined || row.kind === "quick"
      ? null
      : row.kind === "together"
        ? (row.beats[0]?.section ?? null)
        : row.section;
  for (const [index, row] of rows.entries()) {
    const name = nameOf(row);
    const span = name === null ? undefined : sections.get(name);
    if (row.kind === "quick" || name === null || span === undefined) {
      made.push(row);
      continue;
    }
    inside.push(row);
    if (nameOf(rows[index + 1]) === name) continue;
    made.push(sectionOf(name, span, inside));
    inside = [];
  }
  return made;
}

function sectionOf(
  name: string,
  span: SectionSpan,
  rows: ReadonlyArray<WorkflowBeat | WorkflowTogether>,
): WorkflowFeedSection {
  const { label, stopped, startMs, endMs, cut, pausedOn } = span;
  const beats = workflowFeedBeats(rows);
  const last = beats.at(-1);
  const asks =
    span.now !== null && beats.some((beat) => beat.kind === "ask" && beat.status === "running");
  // A failure the workflow caught, with the section going on after it, is not how it ended.
  const failed = asks
    ? undefined
    : (beats.find((beat) => beat.name === pausedOn) ??
      (span.now === null
        ? beats.find((beat) => beat.status === "failed" && beat.name === span.last)
        : undefined));
  const now = failed === undefined ? span.now : null;
  return {
    kind: "section",
    name,
    label,
    stopped: cut || failed !== undefined ? stopped : null,
    group: last?.group ?? null,
    rows,
    state: asks ? "asks" : now !== null ? "working" : failed !== undefined ? "failed" : "done",
    now,
    outcome: now === null && failed === undefined && !cut ? (last?.outcome ?? null) : null,
    failed: failed ?? null,
    startMs,
    // A paused run goes on no more from its failure, whatever beside it is or was under way.
    endMs: failed !== undefined && failed.name === pausedOn ? failed.endMs : endMs,
  };
}

/** "Kimi: 3 of 8 read" as "3 of 8 read" under a line that starts with "Kimi " already. */
const withoutLead = (text: string | null, above: string) => {
  const end = text?.indexOf(": ") ?? -1;
  return text !== null && end > 0 && above.startsWith(`${text.slice(0, end)} `)
    ? text.slice(end + 2)
    : text;
};

/**
 * The lines a section's row says: what it came to once it ended, else what it is, with its latest
 * step or why it failed under that.
 */
export const workflowSectionText = (
  section: Pick<WorkflowFeedSection, "label" | "stopped" | "now" | "outcome" | "failed">,
  resolve: M = mSource,
): { readonly name: string; readonly under: string | null } => ({
  name: section.outcome ?? section.stopped ?? section.label,
  under:
    section.failed === null
      ? withoutLead(section.now, section.label)
      : (workflowFailureCause(section.failed.detail, resolve) ??
        workflowOneLine(section.failed.detail ?? workflowBeatText(section.failed))),
});

/**
 * What steps that ran at the same time are called on their row: what their workflow calls them
 * together when they all agree, else how many they are.
 */
export function workflowTogetherName(
  beats: ReadonlyArray<Pick<WorkflowBeat, "together">>,
  resolve: M = mSource,
): string {
  const named = beats[0]?.together ?? null;
  return named !== null && beats.every((beat) => beat.together === named)
    ? named
    : resolve(msg`${{ count: beats.length }} steps at once`);
}

/** What a beat's row says: what it came to once it completed, else what it is. */
export const workflowBeatText = (beat: Pick<WorkflowBeat, "label" | "outcome">) =>
  beat.outcome ?? beat.label;

/**
 * The headings a feed shows, by the row each goes above: one wherever a row starts a stretch of
 * rows under a group other than the one before it. Quick steps sit inside whatever stretch they
 * are in.
 */
export function workflowFeedHeadings(
  rows: ReadonlyArray<WorkflowFeedRow>,
): ReadonlyMap<WorkflowFeedRow, string> {
  const headings = new Map<WorkflowFeedRow, string>();
  let current: string | null = null;
  for (const row of rows) {
    if (row.kind === "quick") continue;
    const group =
      row.kind === "together"
        ? (row.beats.find((beat) => beat.group !== null)?.group ?? null)
        : row.group;
    if (group !== null && group !== current) headings.set(row, group);
    current = group;
  }
  return headings;
}

/** The steps of a feed that take a place in the run's flow: every beat, in order, folded or not. */
export const workflowFeedBeats = (
  rows: ReadonlyArray<WorkflowFeedRow>,
): ReadonlyArray<WorkflowBeat> =>
  rows.flatMap((row) =>
    row.kind === "quick"
      ? []
      : row.kind === "together"
        ? row.beats
        : row.kind === "section"
          ? workflowFeedBeats(row.rows)
          : [row],
  );

/**
 * The step a paused run stopped at: the last that failed, unless the run went on after it, since
 * then the workflow caught that failure. Null when the run is not paused at a step.
 */
export function workflowPausedBeat(
  rows: ReadonlyArray<WorkflowFeedRow>,
  status: WorkflowRun["status"],
  /**
   * The run's reason, which is the failure of the step it is about, when steps failed at once too.
   * Given, only a failed step whose failure it is is where the run paused; a body that broke, even
   * with a step's name in front, is none.
   */
  detail?: string | null,
): WorkflowBeat | null {
  if (status !== "paused") return null;
  const beats = workflowFeedBeats(rows);
  const failures = beats.filter((beat) => beat.status === "failed");
  const failed =
    detail === undefined
      ? failures.at(-1)
      : // The one started last, should two names read alike, as the server picks.
        failures.findLast((beat) => workflowPausedBy(detail, beat.name, beat.detail));
  if (failed === undefined) return null;
  // The reason names it: that is where the run paused, whatever started beside it.
  if (detail !== undefined) return failed;
  const wentOn = [...beats, ...rows.filter((row) => row.kind === "quick")].some(
    (row) => row !== failed && row.startMs >= failed.endMs,
  );
  return wentOn ? null : failed;
}

/**
 * Which part of a run's flow to open on: what waits on a person, then where it failed, then how
 * it ended, then what is under way. Keys are `step:<name>`, `question:<name>`, `pause` and `end`.
 */
export function workflowFlowFocus(input: {
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly status: WorkflowRun["status"];
  readonly ended: boolean;
  /** The names of the questions that wait on a person. */
  readonly questions: ReadonlyArray<string>;
  /** The run's own detail: a paused run's reason, which names its step. */
  readonly detail?: string | null;
}): string | null {
  const beats = workflowFeedBeats(input.rows);
  const asked = input.questions[0];
  if (asked !== undefined) {
    const at = beats.find(
      (beat) =>
        beat.kind === "ask" && beat.status === "running" && input.questions.includes(beat.name),
    );
    return at === undefined ? `question:${asked}` : `step:${at.name}`;
  }
  if (input.status === "paused") {
    const failed = workflowPausedBeat(input.rows, input.status, input.detail);
    return failed === null ? "pause" : `step:${failed.name}`;
  }
  if (input.ended) return "end";
  const last = beats.findLast((beat) => beat.status === "running") ?? beats.at(-1);
  return last === undefined ? null : `step:${last.name}`;
}

// A string this long is the agent talking, not a fact about its work.
const PROSE_LENGTH = 80;

const words = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();

const COMMIT = /^[0-9a-f]{40}$/;
// A field that holds a commit says so in its name, such as `head`, `sha` or `mergeCommit`.
const COMMIT_FIELD = /(?:^| )(?:sha|commit|head|base|rev|revision|oid)$/;

// A full commit id said among other words.
const COMMIT_WORD = /\b([0-9a-f]{7})[0-9a-f]{33}\b/g;

/** Words with each full commit id in them as its first seven characters. */
function shortCommits(text: string): string;
function shortCommits(text: string | null): string | null;
function shortCommits(text: string | null) {
  return text?.replace(COMMIT_WORD, "$1") ?? null;
}

/** A full commit id as its first seven characters, as a person reads one; anything else as it is. */
export const workflowShortCommit = (value: string) =>
  COMMIT.test(value) ? value.slice(0, 7) : value;

/** A result's field as it reads: a commit, in a field named for one, by its first seven characters. */
const fieldText = (key: string, value: string) =>
  COMMIT_FIELD.test(words(key)) ? workflowShortCommit(value) : value;

/** The full commit ids a step's result names at its top level, in fields named for them, each once. */
export function workflowStepCommits(result: WorkflowStep["result"]): ReadonlyArray<string> {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return [];
  return [
    ...new Set(
      Object.entries(result).flatMap(([key, value]) =>
        typeof value === "string" && COMMIT.test(value) && COMMIT_FIELD.test(words(key))
          ? [value]
          : [],
      ),
    ),
  ];
}

const PULL_PATH = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/\d+\/?$/;

/**
 * Where a commit opens: in the one repository, on the one host, every pull request the run touched
 * is in by its recorded address, at the one web address `https://<host>/<owner>/<repo>/pull/<n>`
 * they have that agrees with it. Null otherwise, so no link goes where the commit may not be.
 */
export function workflowCommitUrl(
  commit: string,
  references: ReadonlyArray<WorkflowRunSubject>,
): string | null {
  if (!COMMIT.test(commit)) return null;
  const repositories = new Set<string>();
  const hosts = new Set<string>();
  const webs = new Set<string>();
  for (const reference of references) {
    if (reference.kind !== WorkflowReferenceKind.pullRequest) continue;
    const pullRequest = workflowReferencePullRequest(reference);
    if (pullRequest === null) return null;
    const repository = pullRequest.repository.toLowerCase();
    const host = pullRequest.host?.toLowerCase();
    repositories.add(repository);
    if (host !== undefined) hosts.add(host);
    const url = reference.url === null ? null : parseUrl(reference.url);
    const path = url?.protocol === "https:" ? PULL_PATH.exec(url.pathname) : null;
    if (url == null || path == null) continue;
    const at = `${url.host}/${path[1]}/${path[2]}`.toLowerCase();
    if (at === `${host ?? url.host.toLowerCase()}/${repository}`) webs.add(at);
  }
  const [web] = webs;
  const [host] = hosts;
  return repositories.size === 1 &&
    hosts.size <= 1 &&
    webs.size === 1 &&
    (host === undefined || web!.startsWith(`${host}/`))
    ? `https://${web}/commit/${commit}`
    : null;
}

/**
 * What an agent step has to say for itself: its words. With no closing words kept, the longest
 * piece of prose in the result stands in for them. Full commit ids in them read short.
 */
export function workflowAgentSummary(beat: Pick<WorkflowBeat, "result" | "said">): {
  readonly said: string | null;
} {
  const { result } = beat;
  const kept = beat.said?.trim() ?? "";
  if (typeof result === "string" && !workflowResultCut(result)) {
    return { said: shortCommits(kept !== "" ? kept : result.trim() === "" ? null : result.trim()) };
  }
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return { said: shortCommits(kept === "" ? null : kept) };
  }
  const entries = Object.entries(result);
  const prose =
    kept !== ""
      ? null
      : (entries
          .filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string" && entry[1].trim().length >= PROSE_LENGTH,
          )
          .slice()
          .sort((left, right) => right[1].length - left[1].length)[0] ?? null);
  return { said: shortCommits(kept !== "" ? kept : (prose?.[1].trim() ?? null)) };
}

/**
 * The start of what an agent said, cut where a paragraph ends so no markup is left half open.
 * Null when all of it fits.
 */
export function workflowSaidStart(said: string, limit: number): string | null {
  const normalized = said.replace(/\r\n?/g, "\n");
  if (normalized.length <= limit) return null;
  // A blank line inside a fenced code block does not end a paragraph.
  const parts = normalized.split(/(\n{2,})/);
  const paragraphs: string[] = [];
  let fence: string | null = null;
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index]!;
    if (fence === null) paragraphs.push(part);
    else paragraphs[paragraphs.length - 1] += `${parts[index - 1]}${part}`;
    for (const line of part.split("\n")) {
      const [, marker, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
      if (marker === undefined) continue;
      if (fence === null) {
        if (!(marker[0] === "`" && rest.includes("`"))) fence = marker;
      } else if (marker.startsWith(fence) && rest.trim() === "") {
        fence = null;
      }
    }
  }
  let kept = paragraphs[0]!;
  for (const paragraph of paragraphs.slice(1)) {
    if (kept.length + paragraph.length + 2 > limit) break;
    kept = `${kept}\n\n${paragraph}`;
  }
  // One paragraph that runs on is cut at a word, which can still split markup but not a word.
  // Text with no space before the limit, such as Chinese, is cut at the limit, never inside a
  // character such as a flag or joined emoji.
  if (kept.length > limit * 2) {
    const space = kept.lastIndexOf(" ", limit);
    if (space > 0) {
      kept = `${kept.slice(0, space)}…`;
    } else {
      const characters = Array.from(kept.slice(0, Math.max(0, Math.ceil(limit)) + 2));
      let end = 0;
      for (let units = 0; units + characters[end]!.length <= limit; end++) {
        units += characters[end]!.length;
      }
      kept = `${characters.slice(0, graphemeCutIndex(characters, end)).join("")}…`;
    }
  }
  return kept === normalized ? null : kept;
}

const decodeIssueAddress = Schema.decodeUnknownOption(WorkflowIssueAddress);
const decodePullRequestAddress = Schema.decodeUnknownOption(WorkflowPullRequestAddress);

/** A reference's issue, when it is one and its address reads as one. */
export function workflowReferenceIssue(reference: WorkflowRunSubject): IssueRef | null {
  return reference.kind === WorkflowReferenceKind.issue
    ? Option.getOrNull(decodeIssueAddress(reference.address))
    : null;
}

/** A reference's pull request, when it is one and its address reads as one. */
export function workflowReferencePullRequest(reference: WorkflowRunSubject): PullRequestRef | null {
  return reference.kind === WorkflowReferenceKind.pullRequest
    ? Option.getOrNull(decodePullRequestAddress(reference.address))
    : null;
}

/** A reference's thread, when it is one, in the run's own environment. */
export function workflowReferenceThreadId(reference: WorkflowRunSubject): string | null {
  const threadId = field(reference.address, "threadId");
  return reference.kind === WorkflowReferenceKind.thread && typeof threadId === "string"
    ? threadId
    : null;
}

/**
 * What a reference is called in a chip: `#412` for an issue or pull request on a git host, a
 * tracker's own key such as `ENG-12`, and otherwise the title, or the host of its web address.
 */
export function workflowReferenceLabel(reference: WorkflowRunSubject): string {
  const pullRequest = workflowReferencePullRequest(reference);
  if (pullRequest !== null) return `#${pullRequest.number}`;
  const issue = workflowReferenceIssue(reference);
  if (issue !== null) return /^\d+$/.test(issue.key) ? `#${issue.key}` : issue.key;
  if (reference.title !== "") return reference.title;
  const url = reference.url === null ? null : parseUrl(reference.url);
  return url?.host ?? reference.kind;
}

/** The references a step touched, in the order the run first touched them. */
export function workflowStepReferences(
  references: ReadonlyArray<WorkflowRunReference>,
  step: string,
): ReadonlyArray<WorkflowRunReference> {
  return references.filter((reference) => reference.steps.includes(step));
}

const tenthFormats = new Map<string | undefined, Intl.NumberFormat>();

/**
 * A step's time in one shape down a column: 0.3s, 9.7s, 12s, then minutes. `locale` is the app's
 * formatting locale; `undefined` follows the host's, like `Intl`.
 */
export function workflowStepTime(
  ms: number,
  resolve: M = mSource,
  locale: string | undefined,
): string {
  if (ms < 9_950 && ms % 1000 !== 0) {
    let format = tenthFormats.get(locale);
    if (!format) {
      format = new Intl.NumberFormat(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      });
      tenthFormats.set(locale, format);
    }
    // Round with toFixed first: Intl rounds 1.45 up to 1.5, where the column has always read 1.4.
    const seconds = format.format(Number((Math.max(ms, 100) / 1000).toFixed(1)));
    return resolve(msg`${{ seconds }}s`);
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return resolve(msg`${{ seconds }}s`);
  return formatDuration(ms, resolve);
}

function stripMarkdownLinks(text: string): string {
  const scan = markdownLinkDestinationScanner(text);
  const brackets = /\\[!\\[\]]|!\[|[[\]]/g;
  const openers: Array<{ index: number; image: boolean; linkGeneration: number }> = [];
  const matchedOpeners = new Set<number>();
  const destinationEnds = new Map<number, number>();
  let linkGeneration = 0;
  for (let match = brackets.exec(text); match; match = brackets.exec(text)) {
    if (match[0].endsWith("[") && !match[0].startsWith("\\")) {
      const image = match[0] === "![";
      openers.push({ index: match.index, image, linkGeneration });
      continue;
    }
    if (match[0] !== "]") continue;
    const opener = openers.pop();
    if (opener === undefined) continue;
    if (!opener.image && opener.linkGeneration !== linkGeneration) continue;
    const dest = scan(match.index + 1);
    if (dest === null) continue;
    // A link deactivates all earlier link openers, even across image boundaries.
    if (!opener.image) linkGeneration += 1;
    matchedOpeners.add(opener.index);
    destinationEnds.set(match.index, dest.end);
    brackets.lastIndex = dest.end;
  }
  if (matchedOpeners.size === 0) return text;

  let out = "";
  let cursor = 0;
  let labelDepth = 0;
  for (let match = brackets.exec(text); match; match = brackets.exec(text)) {
    const index = match.index;
    const end = destinationEnds.get(index);
    if (matchedOpeners.has(index)) {
      out += text.slice(cursor, index);
      cursor = brackets.lastIndex;
      labelDepth += 1;
    } else if (end !== undefined) {
      out += text.slice(cursor, index);
      cursor = end;
      brackets.lastIndex = end;
      labelDepth -= 1;
    } else if (labelDepth > 0 && match[0].startsWith("\\")) {
      out += text.slice(cursor, index) + match[0][1];
      cursor = brackets.lastIndex;
    }
  }
  return out + text.slice(cursor);
}

/**
 * The first prose sentence of a reply, as one line of plain text: headings, tables, and fenced
 * code blocks are skipped; indented text is a fallback. List marks, code, emphasis, and links read as words.
 * Code keeps its text, and an underscore inside a word, as in snake_case, is not emphasis.
 */
export function workflowOneLine(text: string): string {
  let fence: string | null = null;
  let fenceQuoteDepth = 0;
  let indented: string | undefined;
  const line =
    text
      .split(/\r\n?|\n/)
      .find((candidate) => {
        const quote = /^(?: {0,3}>[ \t]?)+/.exec(candidate)?.[0] ?? "";
        const quoteDepth = quote.replace(/[^>]/g, "").length;
        const content = candidate.slice(quote.length);
        const [, marker, rest] = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(content) ?? [];
        if (quoteDepth < fenceQuoteDepth) fence = null;
        if (fence !== null) {
          if (
            quoteDepth === fenceQuoteDepth &&
            marker?.startsWith(fence) &&
            /^[ \t]*$/.test(rest ?? "")
          ) {
            fence = null;
          }
          return false;
        }
        if (marker !== undefined && !(marker[0] === "`" && rest?.includes("`"))) {
          fence = marker;
          fenceQuoteDepth = quoteDepth;
          return false;
        }
        if (
          /^\s*$/.test(content) ||
          /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) ||
          /^[ \t]*\|/.test(candidate)
        )
          return false;
        if (!/^(?: {4}| {0,3}\t)/.test(content)) return true;
        indented ??= candidate;
        return false;
      })
      ?.trim() ??
    indented?.trim() ??
    "";
  const code: string[] = [];
  const stripped = line
    .replace(/^(?:>\s*)+/, "")
    .replace(/^([-*]|\d+\.)\s+/, "")
    .replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, inner: string) => `\0${code.push(inner) - 1}\0`);
  const plain = stripMarkdownLinks(stripped)
    .replace(/(?<![\p{L}\p{M}\p{N}_/])(__|_)(\S(?:.*?\S)?)\1(?![\p{L}\p{M}\p{N}_/])/gu, "$2")
    // A glob star is not an emphasis delimiter: none opens beside a path separator or as `*.ext`,
    // and none closes after a separator, so `src/**/*.ts` and `*.ts,*.tsx` stay as written.
    .replace(
      /(?<![/\\*])(?!\*\.[\p{L}\p{N}_{*])(\*{1,3})(?![*/])(\S(?:.*?\S)??)(?<![/\\*])\1(?!\*)/gu,
      "$2",
    );
  // CJK sentences end in full-width marks with no space after them, before any closing quote.
  // Code is still a placeholder here, so its punctuation never ends the sentence.
  const end = /(?<!(?:^|\s)["'“‘])[.!?]["'”’]?(?=\s|$)|[。！？]["'”’）」』]?/.exec(plain);
  const sentence = end === null ? plain : plain.slice(0, end.index + end[0].length);
  return sentence.replace(/\0(\d+)\0/g, (match, index: string) => code[Number(index)] ?? match);
}

/**
 * What asks a server for the runs about a pull request: its web address and its reference, with
 * the host that address names when the reference has none, as the server keeps subjects by host.
 */
export function workflowRunsAboutPullRequest(
  ref: Pick<PullRequestRef, "projectId" | "repository" | "number"> & {
    readonly host?: string | undefined;
  },
  url: string,
): WorkflowRunsAboutInput {
  const host = ref.host === undefined || ref.host === "" ? parseUrl(url)?.hostname : ref.host;
  return {
    subject: url,
    pullRequest: {
      projectId: ref.projectId,
      repository: ref.repository,
      number: ref.number,
      ...(host === undefined || host === "" ? {} : { host }),
    },
  };
}

/**
 * What asks a server for the runs about an issue: its web address and its reference, with the
 * host the issue was read from when the reference has none.
 */
export function workflowRunsAboutIssue(
  ref: Pick<IssueRef, "projectId" | "tracker" | "scope" | "key"> & {
    readonly host?: string | undefined;
  },
  detail: { readonly url: string; readonly host: string },
): WorkflowRunsAboutInput {
  const host = ref.host === undefined || ref.host === "" ? detail.host : ref.host;
  return {
    subject: detail.url,
    issue: {
      projectId: ref.projectId,
      tracker: ref.tracker,
      scope: ref.scope,
      key: ref.key,
      ...(host === "" ? {} : { host }),
    },
  };
}
