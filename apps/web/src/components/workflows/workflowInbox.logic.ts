import type { WorkflowList, WorkflowListRow } from "@t3tools/client-runtime/workflow-list";
import {
  readWorkflowQuestion,
  workflowFirstQuestion,
  workflowNeedsPerson,
  type WorkflowRunNode,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowReferenceThreadId,
  type WorkflowQuestionView,
} from "@t3tools/client-runtime/workflows";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunSubject,
} from "@t3tools/contracts/workflow";
import { foldSearchText } from "@t3tools/shared/path";

/** A question open on a run: what a row is decided by. */
export interface WorkflowInboxAsk {
  /** The question's own key, which its draft, answer and progress are kept under. */
  readonly key: string;
  readonly question: WorkflowQuestion;
  readonly view: WorkflowQuestionView;
}

/** A piece of work or a dispatcher, decided where it stands when it has a question open. */
export interface WorkflowInboxRow extends WorkflowListRow {
  readonly key: string;
  readonly runId: string;
  readonly run: WorkflowRun;
  readonly ask: WorkflowInboxAsk | null;
}

export type WorkflowInboxItem =
  | { readonly kind: "heading"; readonly key: string; readonly title: string | null }
  | {
      readonly kind: "row";
      readonly row: WorkflowInboxRow;
      /** Its place among the rows alone. */
      readonly index: number;
      /** The project's name, on a row that stands under no heading of it. */
      readonly project: string | null;
    }
  | {
      readonly kind: "background";
      readonly key: string;
      readonly count: number;
      readonly shown: boolean;
    };

export const workflowInboxAsk = (question: WorkflowQuestion): WorkflowInboxAsk => ({
  // By asking, so an answer kept for one never shows on the next asked under its name.
  key: JSON.stringify([question.runId, question.name, question.asking ?? null]),
  question,
  view: readWorkflowQuestion(question),
});

/** A run as a row: as the list has it, or on its own when no list holds it. */
export function workflowInboxRow(
  node: WorkflowRunNode,
  listed: WorkflowListRow = { node, kind: "run", project: null, thread: null },
): WorkflowInboxRow {
  const question = workflowFirstQuestion(node);
  return {
    ...listed,
    key: `run:${node.run.runId}`,
    runId: node.run.runId,
    run: node.run,
    ask: question === undefined ? null : workflowInboxAsk(question),
  };
}

/** The chat a row opens: a dispatcher's, unless its run waits on a person. */
export const workflowInboxChat = (row: WorkflowInboxRow) =>
  row.kind === "dispatcher" && !workflowNeedsPerson(row.node) ? (row.run.thread ?? null) : null;

/**
 * The list as shown: each project's rows under its name, narrowed by the filter's words, and the
 * background runs behind a line at the end. A filter finds among those too, so it shows them.
 */
export function workflowInboxItems(
  list: WorkflowList,
  options: {
    readonly text: string;
    /** Whether a person showed or hid them; null for neither, when only a filter shows them. */
    readonly showBackground: boolean | null;
    /** What a run is called where it is listed. */
    readonly titleOf: (run: WorkflowRun) => string;
  },
): ReadonlyArray<WorkflowInboxItem> {
  const words = foldSearchText(options.text.trim()).split(/\s+/).filter(Boolean);
  const matches = (listed: WorkflowListRow) => {
    if (words.length === 0) return true;
    const { run } = listed.node;
    const question = workflowFirstQuestion(listed.node);
    const haystack = foldSearchText(
      [
        question === undefined ? "" : readWorkflowQuestion(question).title,
        run.title,
        options.titleOf(run),
        run.workflow,
        listed.project ?? "",
        ...(run.tags ?? []),
      ].join(" "),
    );
    return words.every((word) => haystack.includes(word));
  };
  const items: WorkflowInboxItem[] = [];
  let index = 0;
  const add = (listed: WorkflowListRow, project: string | null) => {
    items.push({ kind: "row", row: workflowInboxRow(listed.node, listed), index, project });
    index += 1;
  };
  for (const { key, title, rows } of list.projects) {
    const shown = rows.filter(matches);
    if (shown.length === 0) continue;
    if (title !== null || list.projects.length > 1) items.push({ kind: "heading", key, title });
    for (const row of shown) add(row, null);
  }
  const background = list.background.filter(matches);
  if (background.length > 0) {
    const shown = options.showBackground ?? words.length > 0;
    items.push({ kind: "background", key: "", count: background.length, shown });
    if (shown) for (const row of background) add(row, row.project);
  }
  return items;
}

/** The row `step` rows away from `from`; stays put at either end. */
export function workflowInboxStep(
  queue: ReadonlyArray<WorkflowInboxRow>,
  from: string | null,
  step: 1 | -1,
): string | null {
  const at = from === null ? -1 : queue.findIndex((row) => row.key === from);
  if (at === -1) return (step === 1 ? queue[0] : queue.at(-1))?.key ?? null;
  return queue[Math.min(queue.length - 1, Math.max(0, at + step))]?.key ?? null;
}

/** What a question links to: what opens beside the queue, and what only opens on the web. */
export interface WorkflowInboxLinks {
  /** Issues, pull requests and agent threads the app's own views open; the run's subject first. */
  readonly inApp: ReadonlyArray<WorkflowRunSubject>;
  readonly external: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

const opensInApp = (reference: WorkflowRunSubject) =>
  workflowReferenceIssue(reference) !== null ||
  workflowReferencePullRequest(reference) !== null ||
  workflowReferenceThreadId(reference) !== null;

/** Whether a link to it would say what it opens: a thread with no title reads only "thread". */
export const hasWorkflowLinkText = (reference: WorkflowRunSubject): boolean =>
  reference.title !== "" || workflowReferenceThreadId(reference) === null;

/** The subject, when the app can open it beside the queue: what a moved selection follows. */
export function workflowInboxPrimaryLink(row: WorkflowInboxRow): WorkflowRunSubject | null {
  const subject = row.run.subject;
  return subject !== undefined && opensInApp(subject) ? subject : null;
}

export function workflowInboxLinks(
  row: WorkflowInboxRow,
  references: ReadonlyArray<WorkflowRunSubject>,
): WorkflowInboxLinks {
  const seen = new Set<string>();
  const all = [...(row.run.subject === undefined ? [] : [row.run.subject]), ...references].filter(
    (reference) => {
      const key = `${reference.kind}:${reference.key}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  );
  const inApp = all.filter((reference) => opensInApp(reference) && hasWorkflowLinkText(reference));
  const covered = new Set(
    inApp.flatMap((reference) => (reference.url === null ? [] : [reference.url])),
  );
  const external: Array<{ readonly label: string; readonly url: string }> = [];
  const addExternal = (label: string, url: string) => {
    if (covered.has(url)) return;
    covered.add(url);
    external.push({ label, url });
  };
  for (const reference of all) {
    if (!opensInApp(reference) && reference.url !== null) {
      addExternal(workflowReferenceLabel(reference), reference.url);
    }
  }
  for (const link of row.ask?.view.links ?? []) addExternal(link.label, link.url);
  return { inApp, external };
}
