import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  readWorkflowQuestion,
  workflowReferenceIssue,
  workflowReferenceThreadId,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowRunTitle,
} from "../workflows.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/** What a run is about, as a line naming its ticket or pull request. */
export interface NeedsYouSubject {
  readonly label: string;
  readonly title: string;
  readonly url: string | null;
}

interface NeedsYouBase {
  /** Stable while the item waits; a question asked again is a new item. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** When it started waiting, for the oldest-first order. */
  readonly since: string;
  readonly projectId: ProjectId | null;
  /** In the environment the project is in, which for a question's thread may be a linked one. */
  readonly projectEnvironmentId: EnvironmentId;
}

export interface NeedsYouQuestion extends NeedsYouBase {
  readonly kind: "question";
  readonly question: WorkflowQuestion;
  readonly title: string;
  /** Null when the list left the run out. */
  readonly run: WorkflowRun | null;
  readonly subject: NeedsYouSubject | null;
}

export interface NeedsYouThread extends NeedsYouBase {
  readonly kind: "thread";
  readonly request: "approval" | "input";
  readonly thread: EnvironmentThreadShell;
}

export type NeedsYouItem = NeedsYouQuestion | NeedsYouThread;

export interface NeedsYouWorkflows {
  readonly environmentId: EnvironmentId;
  readonly snapshot: WorkflowRunsSnapshot | undefined;
}

export function needsYouQuestionKey(environmentId: string, question: WorkflowQuestion): string {
  return JSON.stringify([
    "question",
    environmentId,
    question.runId,
    question.name,
    question.asking,
  ]);
}

export function needsYouThreadKey(environmentId: string, threadId: string): string {
  return JSON.stringify(["thread", environmentId, threadId]);
}

/**
 * What a question's run is about, saying it once: a ticket's run is most often titled by its
 * ticket, and a subject with no name but its kind, as a thread without a title, says nothing.
 */
export function needsYouAbout(
  { run, subject }: NeedsYouQuestion,
  locale: string | undefined,
): ReadonlyArray<string> {
  // Compared as it is shown: a run with no title of its own can hold its ticket in its key.
  const title = run === null ? "" : workflowRunTitle(run, undefined, locale);
  const about =
    subject === null ||
    subject.label === run?.subject?.kind ||
    title.includes(subject.label) ||
    (subject.title !== "" && title.includes(subject.title))
      ? ""
      : [...new Set([subject.label, subject.title])].join(" ").trim();
  return [about, title].filter(Boolean);
}

/** The project an item names. The Studio chat is in none: the one the server keeps it in isn't named. */
const threadProjectId = (thread: EnvironmentThreadShell | undefined): ProjectId | null =>
  thread === undefined || thread.workflowRun?.role === "studio" ? null : thread.projectId;

function runSubject(run: WorkflowRun | null): {
  readonly subject: NeedsYouSubject | null;
  readonly projectId: ProjectId | null;
} {
  const reference = run?.subject;
  if (reference === undefined) return { subject: null, projectId: null };
  // A dispatcher's proposal is about its thread and names the project it was made for, which
  // stays when the thread moves; its thread is no chip of its own. Other thread subjects keep theirs.
  if (workflowReferenceThreadId(reference) !== null) {
    const address = reference.address as { readonly projectId?: unknown };
    if (typeof address.projectId === "string") {
      return { subject: null, projectId: address.projectId as ProjectId };
    }
  }
  const address = workflowReferenceIssue(reference) ?? workflowReferencePullRequest(reference);
  return {
    subject: {
      label: workflowReferenceLabel(reference),
      title: reference.title,
      url: reference.url,
    },
    projectId: address?.projectId ?? null,
  };
}

/** A thread's own request: one a child asked shows as the child's, not again on its parent. */
function ownRequest(thread: EnvironmentThreadShell): NeedsYouThread["request"] | null {
  if (thread.archivedAt !== null) return null;
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return "input";
  return null;
}

/**
 * One open question as the list shows it. A question the list left out, looked up on its own,
 * has no run and no threads to look in.
 */
export function needsYouQuestionItem(
  environmentId: EnvironmentId,
  question: WorkflowQuestion,
  run: WorkflowRun | null = null,
  threadOf: (
    environmentId: EnvironmentId,
    threadId: string,
  ) => EnvironmentThreadShell | undefined = () => undefined,
): NeedsYouQuestion {
  const { subject, projectId } = runSubject(run);
  const threadEnvironmentId = (question.thread?.environmentId ?? environmentId) as EnvironmentId;
  const thread =
    question.thread === null ? undefined : threadOf(threadEnvironmentId, question.thread.threadId);
  return {
    kind: "question",
    key: needsYouQuestionKey(environmentId, question),
    environmentId,
    since: question.askedAt,
    question,
    title: readWorkflowQuestion(question).title,
    run,
    subject,
    projectId: projectId ?? threadProjectId(thread),
    projectEnvironmentId:
      projectId === null && thread !== undefined ? threadEnvironmentId : environmentId,
  };
}

/**
 * Everything that waits on the owner, on every server it comes from: each open workflow question,
 * and each thread waiting for an approval or an answer. The one that has waited longest is first.
 */
export function needsYouItems(input: {
  readonly workflows: ReadonlyArray<NeedsYouWorkflows>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}): ReadonlyArray<NeedsYouItem> {
  const threadsByKey = new Map(
    input.threads.map((thread) => [needsYouThreadKey(thread.environmentId, thread.id), thread]),
  );
  const questions = input.workflows.flatMap(({ environmentId, snapshot }) => {
    if (snapshot === undefined) return [];
    const runs = new Map(snapshot.runs.map((run) => [run.runId, run]));
    return snapshot.questions.map((question) =>
      needsYouQuestionItem(
        environmentId,
        question,
        runs.get(question.runId) ?? null,
        (threadEnvironmentId, threadId) =>
          threadsByKey.get(needsYouThreadKey(threadEnvironmentId, threadId)),
      ),
    );
  });
  const threads = input.threads.flatMap((thread): NeedsYouThread[] => {
    const request = ownRequest(thread);
    if (request === null) return [];
    return [
      {
        kind: "thread",
        key: needsYouThreadKey(thread.environmentId, thread.id),
        environmentId: thread.environmentId,
        since: (request === "input" ? thread.pendingUserInputAt : null) ?? thread.updatedAt,
        request,
        thread,
        projectId: threadProjectId(thread),
        projectEnvironmentId: thread.environmentId,
      },
    ];
  });
  return [...questions, ...threads].sort((left, right) =>
    left.since === right.since ? 0 : left.since < right.since ? -1 : 1,
  );
}

/** What the list asks of the owner: to decide, or to do something that only they can. */
export type NeedsYouGroup = "decide" | "onlyYou";

/** A question says so itself, with `onlyYou` in its data; anything that doesn't is a decision. */
function groupOf(item: NeedsYouItem): NeedsYouGroup {
  if (item.kind !== "question") return "decide";
  const { request } = item.question;
  const data =
    typeof request === "object" && request !== null && "data" in request ? request.data : null;
  return typeof data === "object" && data !== null && "onlyYou" in data && data.onlyYou === true
    ? "onlyYou"
    : "decide";
}

/** The list's groups in the order it shows them, each as the items come, without the empty ones. */
export function needsYouGroups(
  items: ReadonlyArray<NeedsYouItem>,
): ReadonlyArray<{ readonly group: NeedsYouGroup; readonly items: ReadonlyArray<NeedsYouItem> }> {
  return (["decide", "onlyYou"] as const)
    .map((group) => ({ group, items: items.filter((item) => groupOf(item) === group) }))
    .filter((group) => group.items.length > 0);
}

/** The items as the list shows them, group after group. */
export const needsYouInOrder = (items: ReadonlyArray<NeedsYouItem>) =>
  needsYouGroups(items).flatMap((group) => group.items);

/** Open workflow questions a server leaves out of its list, which only holds its newest waiting runs. */
export function needsYouUnlisted(workflows: ReadonlyArray<NeedsYouWorkflows>): number {
  return workflows.reduce((sum, { snapshot }) => sum + (snapshot?.unlisted?.questions ?? 0), 0);
}

function sameItem(left: NeedsYouItem, right: NeedsYouItem): boolean {
  if (
    left.key !== right.key ||
    left.since !== right.since ||
    left.projectId !== right.projectId ||
    left.projectEnvironmentId !== right.projectEnvironmentId
  ) {
    return false;
  }
  if (left.kind === "thread") return right.kind === "thread" && left.thread === right.thread;
  return right.kind === "question" && left.question === right.question && left.run === right.run;
}

function sameItems(left: ReadonlyArray<NeedsYouItem>, right: ReadonlyArray<NeedsYouItem>) {
  return left.length === right.length && left.every((item, index) => sameItem(item, right[index]!));
}

/**
 * The list and its count for one app. Questions come from every server the app follows whose
 * last known settings turn workflows on, connected or not: a reconnecting server's open questions
 * still wait, so its last list stays until it is back. Threads come from every server the app
 * follows, the ones the tag filter hides from lists among them.
 */
export function createNeedsYouAtoms(input: {
  /** The enabled servers' last known configs. */
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, { readonly settings: { readonly workflowsEnabled: boolean } }>
  >;
  readonly workflowsLiveAcross: (environmentIdsKey: string) => Atom.Atom<
    ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly result: AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown>;
    }>
  >;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly connectionPhaseAtom: (environmentId: EnvironmentId) => Atom.Atom<string | undefined>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<string>;
}) {
  const workflowsAtom = Atom.make((get): ReadonlyArray<NeedsYouWorkflows> => {
    const environmentIds = Array.from(get(input.serverConfigsAtom)).flatMap(([id, config]) =>
      config.settings.workflowsEnabled ? [id] : [],
    );
    if (environmentIds.length === 0) return [];
    return get(input.workflowsLiveAcross(JSON.stringify(environmentIds))).map(
      ({ environmentId, result }) => ({
        environmentId,
        snapshot: Option.getOrUndefined(AsyncResult.value(result)),
      }),
    );
  }).pipe(Atom.withLabel("needs-you:workflows"));
  const itemsAtom = Atom.make((get) =>
    needsYouItems({ workflows: get(workflowsAtom), threads: get(input.threadShellsAtom) }),
  ).pipe(Atom.withEquality(sameItems), Atom.withLabel("needs-you:items"));
  const unlistedAtom = Atom.make((get) => needsYouUnlisted(get(workflowsAtom))).pipe(
    Atom.withLabel("needs-you:unlisted"),
  );
  const countAtom = Atom.make((get) => get(itemsAtom).length + get(unlistedAtom)).pipe(
    Atom.withLabel("needs-you:count"),
  );
  /** True while a server that asks questions hasn't sent its first list. */
  const pendingAtom = Atom.make((get) =>
    get(workflowsAtom).some((workflows) => workflows.snapshot === undefined),
  ).pipe(Atom.withLabel("needs-you:pending"));
  /**
   * Whether an item missing from the list no longer waits. A new connection starts from saved
   * threads, and a server lists only its newest waiting runs.
   */
  const listIsWholeAtom = Atom.family((itemKey: string) => {
    const [kind, environmentId] = JSON.parse(itemKey) as [NeedsYouItem["kind"], EnvironmentId];
    return Atom.make((get) => {
      if (kind === "thread") return get(input.shellStatusAtom(environmentId)) === "live";
      if (get(input.connectionPhaseAtom(environmentId)) !== "connected") return false;
      const snapshot = get(workflowsAtom).find(
        (workflows) => workflows.environmentId === environmentId,
      )?.snapshot;
      return snapshot !== undefined && (snapshot.unlisted?.questions ?? 0) === 0;
    });
  });
  return { itemsAtom, unlistedAtom, countAtom, pendingAtom, listIsWholeAtom };
}

/**
 * How a dispatcher thread's list of its project's questions folds: open at first, then as the
 * reader leaves it while the thread is open. Nothing about it is saved.
 */
export interface DispatcherQuestionsFold {
  readonly open: boolean;
  /** The keys of the questions open when the fold last looked. */
  readonly seen: ReadonlyArray<string>;
}

export const dispatcherQuestionsFold = (keys: ReadonlyArray<string>): DispatcherQuestionsFold => ({
  open: true,
  seen: keys,
});

/**
 * The fold once the open questions are `keys`: a question it hasn't seen opens it again, and one
 * that comes while the owner types waits unseen until they stop. Returns `fold` while nothing changed.
 */
export function dispatcherQuestionsFoldWith(
  fold: DispatcherQuestionsFold,
  keys: ReadonlyArray<string>,
  typing: boolean,
): DispatcherQuestionsFold {
  const fresh = keys.some((key) => !fold.seen.includes(key));
  if (fresh && !typing) return { open: true, seen: keys };
  const seen = fold.seen.filter((key) => keys.includes(key));
  return seen.length === fold.seen.length ? fold : { open: fold.open, seen };
}

/** Whether the cards show: the fold is open and the owner isn't typing on a phone. */
export const dispatcherQuestionsShown = (fold: DispatcherQuestionsFold, typing: boolean) =>
  fold.open && !typing;

interface AskedThread {
  readonly id: string;
  readonly environmentId: EnvironmentId;
}

/** Whether a question's run is about the thread itself. */
const asksAboutThread = (item: NeedsYouQuestion, thread: AskedThread): boolean =>
  item.environmentId === thread.environmentId &&
  item.run?.subject !== undefined &&
  workflowReferenceThreadId(item.run.subject) === thread.id;

/** The questions of runs about the thread itself, such as the cards the Studio chat put up. */
export function threadOwnQuestions(
  items: ReadonlyArray<NeedsYouItem>,
  thread: AskedThread,
): ReadonlyArray<NeedsYouQuestion> {
  return items.filter(
    (item): item is NeedsYouQuestion => item.kind === "question" && asksAboutThread(item, thread),
  );
}

/**
 * The questions a dispatcher thread shows: its project's, and those of runs about the thread
 * itself, such as its proposals after the thread moved to another project.
 */
export function dispatcherThreadQuestions(
  items: ReadonlyArray<NeedsYouItem>,
  thread: AskedThread & { readonly projectId: string },
): ReadonlyArray<NeedsYouQuestion> {
  return items.filter(
    (item): item is NeedsYouQuestion =>
      item.kind === "question" &&
      ((item.projectId === thread.projectId &&
        item.projectEnvironmentId === thread.environmentId) ||
        asksAboutThread(item, thread)),
  );
}

/** The questions any other thread shows: whether its own agent may use one of the owner's logins. */
export function threadLoginQuestions(
  items: ReadonlyArray<NeedsYouItem>,
  thread: AskedThread,
): ReadonlyArray<NeedsYouQuestion> {
  return threadOwnQuestions(items, thread).filter(({ question }) => question.kind === "login");
}
