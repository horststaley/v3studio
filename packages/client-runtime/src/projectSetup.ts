import {
  PROJECT_PROPOSAL_WORKFLOW,
  PROJECT_SETUP_WORKFLOW,
  ProjectProposal,
  ProjectSetupResult,
  type ProjectSetupChoices,
  type ProjectSetupImage,
  type PackageSearchResult,
  type ProjectSetupModel,
  type ProjectSetupNote,
  type ProjectSetupTickets,
} from "@t3tools/contracts/projectSetup";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowRunStartInput,
} from "@t3tools/contracts/workflow";
import type {
  WorkflowSettingsField,
  WorkflowSettingsGroup,
  WorkflowSettingsSaveInput,
} from "@t3tools/contracts/workflowSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatConjunctionList } from "./listFormat.ts";
import {
  atomCommandFailureMessage,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
} from "./state/runtime.ts";
import { modelSlots, withEntry, type WorkflowSettingsJson } from "./workflowSettings.ts";

/** The settings that hold every project set up, one entry each. */
export const PROJECT_SETTINGS = "loop";

export type ProjectSetupChoice = keyof ProjectSetupChoices;

/** The choices as a page shows them: null where only the owner can choose. */
export type ProjectSetupValues = {
  readonly [K in keyof ProjectSetupChoices]: ProjectSetupChoices[K] | null;
};

/** Whether this server can set up a project: an older one, or one without the loop, can't. */
export const canSetUpProjects = ({ workflows }: Pick<WorkflowRunsSnapshot, "workflows">) =>
  [PROJECT_PROPOSAL_WORKFLOW, PROJECT_SETUP_WORKFLOW].every((name) =>
    workflows.some((workflow) => workflow.name === name),
  );

const PROJECT_TAG = "project:";

/** The project a proposal's or a setup's run is for; null for a run of anything else. */
export const setupProjectOf = (run: Pick<WorkflowRun, "workflow" | "tags">): string | null =>
  run.workflow === PROJECT_SETUP_WORKFLOW || run.workflow === PROJECT_PROPOSAL_WORKFLOW
    ? run.tags?.find((tag) => tag.startsWith(PROJECT_TAG))?.slice(PROJECT_TAG.length) || null
    : null;

const latest = (runs: ReadonlyArray<WorkflowRun>, workflow: string, project: string) =>
  runs
    .filter((run) => run.workflow === workflow && setupProjectOf(run) === project)
    .reduce<WorkflowRun | null>(
      (last, run) => (last === null || run.startedAt > last.startedAt ? run : last),
      null,
    );

/** A project's latest proposal and latest setup. */
export interface ProjectSetupRuns {
  readonly proposal: WorkflowRun | null;
  readonly setup: WorkflowRun | null;
}

export const projectSetupRuns = (
  { runs }: Pick<WorkflowRunsSnapshot, "runs">,
  project: string,
): ProjectSetupRuns => ({
  proposal: latest(runs, PROJECT_PROPOSAL_WORKFLOW, project),
  setup: latest(runs, PROJECT_SETUP_WORKFLOW, project),
});

const decodeProposal = Schema.decodeUnknownOption(ProjectProposal);
const decodeResult = Schema.decodeUnknownOption(ProjectSetupResult);
const decodeState = Schema.decodeUnknownOption(
  Schema.Struct({ state: Schema.Literals(["ready", "incomplete", "refused", "declined"]) }),
);

/** What the server proposes for a project; null while its run has no result, or one unreadable. */
export const readProposal = (run: Pick<WorkflowRun, "result">): ProjectProposal | null =>
  Option.getOrNull(decodeProposal(run.result));

/** What a setup's run came to; null while it has no result, or for one the list cut short. */
const readSetupResult = (run: Pick<WorkflowRun, "result">): ProjectSetupResult | null =>
  Option.getOrNull(decodeResult(run.result));

/**
 * What the page of a setup's run that ended says it came to: null for one that stopped before that,
 * undefined while only its shortened result is here. `own` is the run read by itself.
 */
export function setupRunResult(
  run: Pick<WorkflowRun, "status" | "result" | "endedAt">,
  own: { readonly data: WorkflowRunDetail | null; readonly problem: string | null },
): ProjectSetupResult | null | undefined {
  if (run.status !== "completed") return null;
  const listed = readSetupResult(run);
  if (listed !== null) return listed;
  // Read again when the run ends, so for a moment it is there as it was under way.
  if (own.data?.run.endedAt === run.endedAt) return readSetupResult(own.data.run);
  return own.problem === null ? undefined : null;
}

export type ProjectSetupState = ProjectSetupResult["state"] | "running" | "stopped";

/**
 * Where a setup's run stands; `stopped` for one that ended before it came to a result. A list of
 * runs has only the state of a long result.
 */
export function projectSetupState(
  run: Pick<WorkflowRun, "status" | "result">,
): ProjectSetupState | null {
  if (run.status === "running" || run.status === "waiting" || run.status === "paused") {
    return "running";
  }
  if (run.status !== "completed") return "stopped";
  return Option.getOrNull(decodeState(run.result))?.state ?? null;
}

/** Whether a run is a setup that came to its end with something still missing. */
export const projectSetupUnfinished = ({
  workflow,
  status,
  result = null,
}: Pick<WorkflowRun, "status"> & Partial<Pick<WorkflowRun, "workflow" | "result">>): boolean =>
  workflow === PROJECT_SETUP_WORKFLOW && projectSetupState({ status, result }) === "incomplete";

/** The project whose setup this run left unfinished, unless a later one took over. */
export function unfinishedSetupOf(
  run: WorkflowRun,
  runs: ReadonlyArray<WorkflowRun>,
): string | null {
  if (run.workflow !== PROJECT_SETUP_WORKFLOW) return null;
  const state = projectSetupState(run);
  if (state !== "incomplete" && state !== "stopped") return null;
  const project = setupProjectOf(run);
  return project !== null && latest(runs, PROJECT_SETUP_WORKFLOW, project)?.runId === run.runId
    ? project
    : null;
}

/**
 * Whether a server with no project set up should offer the first one above all else: it can set
 * projects up, and its list has no setup to go on with instead.
 */
export const offersFirstSetup = (
  snapshot: Pick<WorkflowRunsSnapshot, "workflows" | "runs">,
): boolean =>
  canSetUpProjects(snapshot) &&
  !snapshot.runs.some(
    (run) =>
      run.workflow === PROJECT_SETUP_WORKFLOW &&
      (run.endedAt === null || unfinishedSetupOf(run, snapshot.runs) !== null),
  );

/** A project's entry in the settings, and whether its dispatcher starts work by itself. */
export interface ProjectInSettings {
  readonly entry: string;
  readonly on: boolean;
}

/** Each project the settings have, by its id: its setup may still miss something. */
export function projectsSetUp(
  groups: ReadonlyArray<Pick<WorkflowSettingsGroup, "declaration" | "values">>,
): ReadonlyMap<string, ProjectInSettings> {
  const group = groups.find(({ declaration }) => declaration.name === PROJECT_SETTINGS);
  const key = group?.declaration.fields.find((field) => field.from === "projects")?.key;
  if (group === undefined || key === undefined) return new Map();
  return new Map(
    Object.entries(group.values.entries).flatMap(([entry, { on, values }]) => {
      const project = values[key];
      return typeof project === "string" && project !== ""
        ? [[project, { entry, on: on && values.dispatcher === true }]]
        : [];
    }),
  );
}

/** The save that has a project start runs and turns its dispatcher on; null when it isn't there. */
export function projectTurnedOn(
  groups: ReadonlyArray<Pick<WorkflowSettingsGroup, "declaration" | "values" | "version">>,
  project: string,
): WorkflowSettingsSaveInput | null {
  const group = groups.find(({ declaration }) => declaration.name === PROJECT_SETTINGS);
  const found = projectsSetUp(groups).get(project);
  return group === undefined || found === undefined
    ? null
    : {
        name: PROJECT_SETTINGS,
        baseVersion: group.version,
        values: withEntry(group.values, found.entry, (entry) => ({
          on: true,
          values: { ...entry.values, dispatcher: true },
        })),
      };
}

/** A start sent and not yet seen among the runs. */
interface ProjectSetupSent {
  readonly key: string;
  /** The latest run of its workflow for the project when it was sent: any other is this one. */
  readonly before: string | null;
}

/** What the owner has done on a project's page and the server doesn't show yet. */
export interface ProjectSetupDraft {
  /** What the owner changed; null for one they are still choosing. */
  readonly edits: Partial<ProjectSetupValues>;
  /** The choices changed since the last setup, so what it said is wrong with them no longer holds. */
  readonly changed: ReadonlyArray<ProjectSetupChoice>;
  /** `lost` once its reply was: it may have started, so it can only be sent again as it was. */
  readonly setup:
    | (ProjectSetupSent & { readonly choices: ProjectSetupChoices; readonly lost: boolean })
    | null;
  readonly setupProblem: string | null;
  readonly proposal: ProjectSetupSent | null;
  /** Why a proposal didn't start, for as long as the latest is still the one `before` it. */
  readonly proposalProblem: { readonly text: string; readonly before: string | null } | null;
}

const EMPTY_DRAFT: ProjectSetupDraft = {
  edits: {},
  changed: [],
  setup: null,
  setupProblem: null,
  proposal: null,
  proposalProblem: null,
};

/**
 * The draft of the project a scoped project key names, kept while the app is open: the phone's
 * pickers are pages of their own, and a start whose reply was lost must be sent again as it was.
 */
export const projectSetupDraftAtom = Atom.family((key: string) =>
  Atom.make(EMPTY_DRAFT).pipe(Atom.keepAlive, Atom.withLabel(`project-setup-draft:${key}`)),
);

export const withSetupEdit = (
  draft: ProjectSetupDraft,
  edit: Partial<ProjectSetupValues>,
): ProjectSetupDraft => ({
  ...draft,
  edits: { ...draft.edits, ...edit },
  changed: [...new Set([...draft.changed, ...(Object.keys(edit) as ProjectSetupChoice[])])],
});

/** The draft once the runs show what it sent. */
export function settledSetupDraft(
  draft: ProjectSetupDraft,
  runs: ProjectSetupRuns,
): ProjectSetupDraft {
  const seen = (sent: ProjectSetupSent | null, run: WorkflowRun | null) =>
    sent !== null && run !== null && run.runId !== sent.before;
  const setup = seen(draft.setup, runs.setup);
  const proposal = seen(draft.proposal, runs.proposal);
  const { proposalProblem } = draft;
  const over =
    proposalProblem !== null && proposalProblem.before !== (runs.proposal?.runId ?? null);
  return setup || proposal || over
    ? {
        ...draft,
        ...(setup ? { setup: null, setupProblem: null, changed: [] } : {}),
        ...(proposal ? { proposal: null } : {}),
        ...(over ? { proposalProblem: null } : {}),
      }
    : draft;
}

/** What a project's page starts its runs with. */
export interface ProjectSetupStarter {
  readonly registry: Pick<AtomRegistry.AtomRegistry, "get" | "set">;
  readonly draft: ReturnType<typeof projectSetupDraftAtom>;
  readonly project: string;
  readonly runs: ProjectSetupRuns;
  readonly newKey: () => string;
  readonly start: (
    input: WorkflowRunStartInput,
  ) => Promise<AtomCommandResult<{ readonly runId: string }, unknown>>;
  /** Ends a run that waits for its person, so one replaced by another isn't left waiting. */
  readonly cancel: (runId: string) => Promise<unknown>;
  readonly resolve: M;
}

/** Asks for a proposal, unless one was asked for already. */
export async function startProposal(starter: ProjectSetupStarter): Promise<void> {
  const { registry, draft, project, runs } = starter;
  const was = settledSetupDraft(registry.get(draft), runs);
  if (was.proposal !== null) return;
  const { setup, proposal } = runs;
  const state = setup === null ? null : projectSetupState(setup);
  // Changes made to a proposal after that setup are the owner's since.
  const covered =
    (state === "ready" || state === "incomplete") &&
    (proposal === null || (setup !== null && proposal.startedAt < setup.startedAt));
  const sent = { key: starter.newKey(), before: runs.proposal?.runId ?? null };
  registry.set(draft, {
    ...was,
    // What a Yes covered comes back in the proposal, but for what can't be any more.
    ...(covered ? { edits: {}, changed: [] } : {}),
    ...(was.setup === null ? { setupProblem: null } : {}),
    proposal: sent,
    proposalProblem: null,
  });
  if (runs.proposal?.status === "paused") await starter.cancel(runs.proposal.runId);
  const result = await starter.start({
    workflow: PROJECT_PROPOSAL_WORKFLOW,
    payload: { project },
    idempotencyKey: sent.key,
  });
  if (result._tag === "Success") return;
  const now = registry.get(draft);
  if (now.proposal?.key !== sent.key) return;
  registry.set(draft, {
    ...now,
    proposal: null,
    proposalProblem: {
      text: isAtomCommandInterrupted(result)
        ? starter.resolve(msg("V3 Studio couldn't reach the server."))
        : atomCommandFailureMessage(result, starter.resolve),
      before: sent.before,
    },
  });
}

/**
 * Starts the setup with these choices, and gives its run; null when it isn't known to have started.
 * A second call while the first is under way does nothing. After a lost reply it sends the first
 * again, whatever `choices` are now, so the server gives the run it started then.
 */
export async function startProjectSetup(
  starter: ProjectSetupStarter,
  choices: ProjectSetupChoices,
): Promise<string | null> {
  const { registry, draft, project, runs } = starter;
  const was = settledSetupDraft(registry.get(draft), runs);
  if (was.setup !== null && !was.setup.lost) return null;
  const sent = {
    ...(was.setup ?? { key: starter.newKey(), before: runs.setup?.runId ?? null, choices }),
    lost: false,
  };
  registry.set(draft, {
    ...was,
    setup: sent,
    setupProblem: null,
    proposalProblem: null,
  });
  const result = await starter.start({
    workflow: PROJECT_SETUP_WORKFLOW,
    payload: { project, choices: sent.choices as unknown as Schema.Json },
    idempotencyKey: sent.key,
  });
  if (result._tag === "Success") return result.value.runId;
  const now = registry.get(draft);
  if (now.setup?.key === sent.key) {
    const lost = isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result);
    registry.set(draft, {
      ...now,
      setup: lost ? { ...sent, lost } : null,
      setupProblem: lost
        ? starter.resolve(
            msg(
              "The server didn't answer, so it may have started. Try again: it never starts twice.",
            ),
          )
        : atomCommandFailureMessage(result, starter.resolve),
    });
  }
  return null;
}

// A project changes: its branches and checks are read again after this long.
const PROPOSAL_KEPT_MS = 60 * 60_000;

/**
 * The proposal a page opened at `openedMs` builds on: the latest, unless it is old, or a setup has
 * changed things since. Null when a new one is needed.
 */
function usableProposal(
  { proposal, setup }: ProjectSetupRuns,
  openedMs: number,
): WorkflowRun | null {
  if (proposal === null || Date.parse(proposal.startedAt) < openedMs - PROPOSAL_KEPT_MS) {
    return null;
  }
  if (setup === null || setup.startedAt < proposal.startedAt) return proposal;
  const state = projectSetupState(setup);
  return state === "refused" || state === "declined" ? proposal : null;
}

/** What a project's page is made from, as the server and the app have it now. */
export interface ProjectSetupSources {
  readonly project: string;
  /** Undefined until the server's runs have come. */
  readonly snapshot: Pick<WorkflowRunsSnapshot, "workflows" | "runs"> | undefined;
  /** The projects set up: undefined until the settings have come, null when they can't be read. */
  readonly settings: ReadonlyMap<string, ProjectInSettings> | null | undefined;
  readonly draft: ProjectSetupDraft;
  /** The project's latest proposal and setup, each read on its own; `problem` when it can't be. */
  readonly details: {
    readonly [K in "proposal" | "setup"]: {
      readonly data: WorkflowRunDetail | null;
      readonly problem: string | null;
    };
  };
  /** `pending` until the server has said what it is copying. */
  readonly clone: ProjectCloneSnapshot | "pending" | null;
  readonly canStart: boolean;
  /** When the page was opened, by the server's clock. */
  readonly openedMs: number;
  /** The owner wants the choices of a project that is set up. */
  readonly again: boolean;
}

export interface ProjectSetupChoosing {
  readonly kind: "choose";
  readonly proposal: ProjectProposal;
  readonly values: ProjectSetupValues;
  /** What the setup before this came to, when it didn't get through. */
  readonly before: ProjectSetupResult | null;
  /** Why the setup before this stopped with no result. */
  readonly stopped: string | null;
  /** A setup was sent and may have started: the choices stay as they were sent. */
  readonly locked: boolean;
}

export type ProjectSetupView =
  | { readonly kind: "loading" | "old-server" | "no-rights" }
  | { readonly kind: "cloning"; readonly clone: ProjectCloneSnapshot }
  /** Sent, or under way: its run, once listed, shows the rest. */
  | { readonly kind: "running"; readonly run: WorkflowRun | null }
  /** `seen` when its setup is there and came to its end; else all that is known is that it is on. */
  | { readonly kind: "ready"; readonly settings: ProjectInSettings | null; readonly seen: boolean }
  /** `ask` when no proposal was asked for yet. */
  | { readonly kind: "looking"; readonly ask: boolean }
  | { readonly kind: "no-proposal"; readonly why: string | null }
  | ProjectSetupChoosing;

/** What a project's page shows. */
export function projectSetupView(sources: ProjectSetupSources): ProjectSetupView {
  const { project, snapshot, details, clone } = sources;
  if (snapshot === undefined) return { kind: "loading" };
  if (!canSetUpProjects(snapshot)) return { kind: "old-server" };
  if (clone === "pending") return { kind: "loading" };
  if (clone !== null && clone.phase !== "done") return { kind: "cloning", clone };
  const listed = projectSetupRuns(snapshot, project);
  // Read again on each change, so for a moment a run just ended is there as it was under way.
  const read = (data: WorkflowRunDetail | null, run: WorkflowRun | null) =>
    data?.run.runId === run?.runId && data?.run.endedAt === run?.endedAt ? data?.run : undefined;
  const own = read(details.setup.data, listed.setup);
  const setup =
    listed.setup !== null && own !== undefined
      ? { ...listed.setup, result: own.result }
      : listed.setup;
  const runs = { ...listed, setup };
  const draft = settledSetupDraft(sources.draft, runs);
  if (setup !== null && setup.endedAt === null) return { kind: "running", run: setup };
  if (draft.setup !== null && !draft.setup.lost) return { kind: "running", run: null };
  const state = setup === null ? null : projectSetupState(setup);
  const short = setup?.status === "completed" && readSetupResult(setup) === null;
  if (sources.settings === undefined || (short && own === undefined)) {
    if (details.setup.problem === null) return { kind: "loading" };
  }
  const settings = sources.settings?.get(project) ?? null;
  const setUp = settings !== null || sources.settings == null;
  const isReady = state === "ready" && setUp;
  // Settings alone don't say that all else is there: one that is off is looked at before it is on.
  const isOn = setup === null && settings?.on === true;
  // A setup whose reply was lost may have started: only sending it again says.
  if ((isReady || isOn) && !sources.again && draft.setup === null) {
    return { kind: "ready", settings, seen: isReady };
  }
  if (!sources.canStart) return { kind: "no-rights" };
  if (draft.proposal !== null) return { kind: "looking", ask: false };
  const asked = usableProposal(runs, sources.openedMs);
  // Why the last try didn't start, before what the proposal it was to replace says.
  const failed = draft.proposalProblem?.text ?? null;
  if (asked === null) {
    return failed === null ? { kind: "looking", ask: true } : { kind: "no-proposal", why: failed };
  }
  if (asked.endedAt === null && asked.status !== "paused") return { kind: "looking", ask: false };
  if (asked.status !== "completed") return { kind: "no-proposal", why: failed ?? asked.detail };
  const answer = read(details.proposal.data, asked);
  if (answer === undefined) {
    const { problem } = details.proposal;
    return problem === null ? { kind: "loading" } : { kind: "no-proposal", why: failed ?? problem };
  }
  const proposal = readProposal(answer);
  if (proposal === null) return { kind: "no-proposal", why: failed };
  return {
    kind: "choose",
    proposal,
    values: draft.setup?.choices ?? setupValues(proposal, draft),
    before: setup === null || state === "ready" ? null : stillRefused(setup, asked, draft),
    stopped: setup !== null && state === "stopped" ? (setup.detail ?? "") : null,
    locked: draft.setup !== null,
  };
}

/**
 * What is still wrong of what a setup was refused for: a newer proposal has read everything again,
 * so then only with what the owner had chosen instead.
 */
function stillRefused(
  setup: WorkflowRun,
  proposal: WorkflowRun,
  { edits }: ProjectSetupDraft,
): ProjectSetupResult | null {
  const result = readSetupResult(setup);
  if (result?.state !== "refused" || proposal.startedAt < setup.startedAt) return result;
  const problems = result.problems.filter(
    ({ choice }) => choice !== null && Object.hasOwn(edits, choice),
  );
  return problems.length === 0 ? null : { ...result, problems };
}

type TicketsPicked = ProjectSetupTickets | null | undefined;
const ticketList = ({ lists }: ProjectProposal, picked: TicketsPicked) =>
  lists.tickets?.find(
    ({ tracker, scope }) => tracker === picked?.tracker && scope === picked.scope,
  );
/** The proposal for a project whose tickets live there: labels and states are each list's own. */
const proposalAt = (proposal: ProjectProposal, tickets: TicketsPicked): ProjectProposal => {
  const list = ticketList(proposal, tickets);
  return list === undefined
    ? proposal
    : {
        ...proposal,
        choices: { ...proposal.choices, ...list.picks },
        lists: { ...proposal.lists, labels: list.labels, states: list.states },
      };
};

const imageKey = ({ path, commit }: ProjectSetupImage) => `${commit}/${path}`;
const imageIn = ({ lists }: ProjectProposal, picked: ProjectSetupImage) =>
  lists.images?.find((image) => imageKey(image) === imageKey(picked));
/** The value of the control that picks tools from Ubuntu, not an image file. */
const TOOLS = "tools";

/** The proposal's values with what the owner changed on top. */
export function setupValues(
  proposal: ProjectProposal,
  { edits: all }: Pick<ProjectSetupDraft, "edits">,
): ProjectSetupValues {
  const { tickets, labels: _labels, started: _started, done: _done, ...others } = all;
  // Labels and states picked for a list that this proposal doesn't have are of no other one.
  const { image, ...known }: ProjectSetupDraft["edits"] =
    tickets && !ticketList(proposal, tickets) ? others : all;
  // An image file picked before is at an older commit now, or gone.
  const edits =
    image === undefined || (image !== null && !imageIn(proposal, image))
      ? known
      : { ...known, image };
  const at = proposalAt(proposal, edits.tickets ?? proposal.choices.tickets?.value);
  const proposed = Object.fromEntries(
    Object.entries(at.choices).map(([key, { value }]) => [key, value]),
  ) as ProjectSetupValues;
  // A choice that this proposal doesn't have can't be sent, though an earlier one had it.
  const kept = Object.fromEntries(
    Object.entries(edits).filter(([key]) => Object.hasOwn(proposed, key)),
  );
  const values = { ...proposed, ...kept };
  // The owner files the first ticket or not. Which one it is, the latest proposal says.
  return values.firstTicket === null ? values : { ...values, firstTicket: proposed.firstTicket };
}

const MAY_BE_NULL: ReadonlyArray<string> = ["started", "firstTicket", "image"];

/** Whether a choice has nothing in it, or less than the server takes. */
function isEmptyChoice(
  { lists }: ProjectProposal,
  values: ProjectSetupValues,
  choice: ProjectSetupChoice,
): boolean {
  if (values[choice] === null) return !MAY_BE_NULL.includes(choice);
  switch (choice) {
    case "checks":
    case "labels":
      return values[choice]?.length === 0;
    case "instructions":
      return values.instructions?.trim() === "";
    case "reviewers":
      return !(
        values.reviewers !== null &&
        values.reviewers.length >= lists.fewestReviewers &&
        values.reviewers.every(isModelPicked)
      );
    default:
      return false;
  }
}

/** Whether two reviewers have one model: the server wants a different one for each. */
const isReviewedTwice = ({ reviewers }: ProjectSetupValues) => {
  const models = (reviewers ?? []).filter(isModelPicked).map(({ model }) => model);
  return new Set(models).size < models.length;
};

/** The choices still to be made. */
export const setupChoicesLeft = (
  proposal: ProjectProposal,
  values: ProjectSetupValues,
): ReadonlyArray<ProjectSetupChoice> =>
  (Object.keys(values) as ProjectSetupChoice[]).filter(
    (choice) =>
      isEmptyChoice(proposal, values, choice) ||
      (choice === "reviewers" && isReviewedTwice(values)),
  );

/** The values as a run takes them, or null while one is still to be chosen. */
export const completeSetupChoices = (
  proposal: ProjectProposal,
  values: ProjectSetupValues,
): ProjectSetupChoices | null =>
  setupChoicesLeft(proposal, values).length === 0 ? (values as ProjectSetupChoices) : null;

/** What to do before it can be set up, or null once every choice is made. */
export function setupLeftText(
  proposal: ProjectProposal,
  values: ProjectSetupValues,
  resolve: M,
): string | null {
  const left = setupChoicesLeft(proposal, values);
  if (left.length === 0) return null;
  return left.some((choice) => isEmptyChoice(proposal, values, choice))
    ? resolve(msg("Choose what is still empty first."))
    : resolve(msg("Pick a different model for each reviewer first."));
}

/** The choice something is about; null for none, and for one this app or the proposal doesn't have. */
const choiceAt = (
  { choices }: ProjectProposal,
  choice: string | null | undefined,
): ProjectSetupChoice | null =>
  choice != null && Object.hasOwn(choices, choice) ? (choice as ProjectSetupChoice) : null;

/**
 * What the last setup said is wrong with a choice, or with none in particular for null: no change
 * of a choice puts that right.
 */
export function setupProblemsAt(
  { before, proposal }: Pick<ProjectSetupChoosing, "before" | "proposal">,
  choice: ProjectSetupChoice | null,
  changed: ReadonlyArray<ProjectSetupChoice>,
): ReadonlyArray<string> {
  const problems =
    before?.state === "refused"
      ? before.problems
      : before?.state === "incomplete"
        ? before.parts.filter((part) => part.state === "missing" && part.choice !== undefined)
        : [];
  return problems.flatMap((problem) => {
    // One about a choice this app doesn't know is said for all of them, so it isn't lost.
    const at = choiceAt(proposal, problem.choice);
    return at === choice && (at === null || !changed.includes(at)) ? [problem.text] : [];
  });
}

/** Whether a setup can only go on once a choice is another one. */
export const setupNeedsChange = (result: ProjectSetupResult | null | undefined): boolean =>
  result?.state === "refused" ||
  (result?.state === "incomplete" &&
    result.parts.some((part) => part.state === "missing" && part.choice !== undefined));

/** What a project can't do yet because of a choice, or for null what isn't about one. */
export const setupNotesAt = (
  proposal: ProjectProposal,
  choice: ProjectSetupChoice | null,
): ReadonlyArray<ProjectSetupNote> =>
  proposal.notYet.filter((note) => choiceAt(proposal, note.choice) === choice);

const MICROS = 1_000_000;
const AMOUNTS = [5, 10, 20, 50, 100, 200].map((dollars) => dollars * MICROS);

/** A few amounts a day to pick from, with the proposed one among them. */
export const dailyAmounts = ({
  lists: {
    dailyUsdMicros: { min, max },
  },
  choices: {
    dailyUsdMicros: { value },
  },
}: ProjectProposal): ReadonlyArray<number> =>
  [...new Set([...AMOUNTS, ...(value === null ? [] : [value])])]
    .filter((amount) => amount >= min && amount <= max)
    .sort((left, right) => left - right);

export const usdText = (micros: number, locale: string | undefined): string =>
  new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: micros % MICROS === 0 ? 0 : 2,
  }).format(micros / MICROS);

/** An amount typed in dollars, as "25" or "7.50" (or "7,50"), in micros; null when it is none. */
export function typedUsdMicros(text: string): number | null {
  const match = /^\$?\s*(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (match === null) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents * (MICROS / 100);
}

/** One choice as the workflow settings' own controls show it: its reason is the field's help. */
export interface ProjectSetupRow {
  readonly choice: ProjectSetupChoice;
  readonly field: WorkflowSettingsField;
  readonly value: WorkflowSettingsJson | undefined;
}

export interface ProjectSetupForm {
  readonly first: ReadonlyArray<ProjectSetupRow>;
  readonly models: ReadonlyArray<ProjectSetupRow>;
  readonly more: ReadonlyArray<ProjectSetupRow>;
}

// A reviewer just added has no model until one is picked for it.
const NO_MODEL: ProjectSetupModel = { instanceId: "", model: "" };
const isModelPicked = ({ model }: ProjectSetupModel) => model !== "";
/** As many reviewers as the server wants at least, those still to be picked empty. */
const withFewest = (reviewers: ReadonlyArray<ProjectSetupModel>, fewest: number) => [
  ...reviewers,
  ...Array.from({ length: Math.max(0, fewest - reviewers.length) }, () => NO_MODEL),
];

const ticketsKey = ({ tracker, scope }: ProjectSetupTickets) => `${tracker}/${scope}`;
/** A list of tickets by its tracker's name and its own. */
const ticketsText = (
  { tracker, scope, isNew }: ProjectSetupTickets & { readonly isNew: boolean },
  resolve: M,
): string => {
  if (tracker === "github") return resolve(msg`GitHub issues, ${{ repository: scope }}`);
  if (tracker !== "v3studio") {
    return `${tracker.charAt(0).toUpperCase()}${tracker.slice(1)}, ${scope}`;
  }
  return isNew
    ? resolve(msg`V3 Studio, ${{ prefix: scope }} (new)`)
    : resolve(msg`V3 Studio, ${{ prefix: scope }}`);
};

/** What the image file picked means, with its whole path, which a phone's row may cut. */
const imageHelp = (
  proposal: ProjectProposal,
  picked: ProjectSetupImage | null | undefined,
  resolve: M,
): string => {
  const proposed = proposal.choices.image;
  const why =
    (picked ? imageKey(picked) : null) === (proposed?.value ? imageKey(proposed.value) : null)
      ? (proposed?.why ?? "")
      : "";
  if (!picked) return why === "" ? resolve(msg("Tools from Ubuntu, picked below.")) : why;
  const built = imageIn(proposal, picked)?.inUse
    ? resolve(msg`Built from ${{ file: picked.path }}, as it is in use now.`)
    : resolve(
        msg`Built from ${{ file: picked.path }}, with the files of the branch's newest commit.`,
      );
  return `${built} ${why}`.trim();
};

/** The choices as rows, but for the project and what it may spend, which have controls of their own. */
export function projectSetupForm(
  proposal: ProjectProposal,
  values: ProjectSetupValues,
  resolve: M,
): ProjectSetupForm {
  const { choices, lists } = proposalAt(proposal, values.tickets);
  const row = (
    choice: ProjectSetupChoice,
    title: string,
    more: Partial<WorkflowSettingsField> & Pick<WorkflowSettingsField, "kind">,
    value: unknown = values[choice] ?? undefined,
  ): ProjectSetupRow => ({
    choice,
    field: {
      key: choice,
      title,
      help: choices[choice]?.why ?? "",
      optional: false,
      confirm: false,
      ...more,
    },
    value: value as WorkflowSettingsJson | undefined,
  });
  /** What can be picked, with what is proposed or chosen though the server's list doesn't have it. */
  const options = (listed: ReadonlyArray<string>, ...others: ReadonlyArray<string | null>) =>
    [...new Set([...listed, ...others])]
      .filter((value) => value !== null)
      .map((value) => ({ value, label: value }));
  const models = ({ allowed }: { readonly allowed: ReadonlyArray<string> | null }) =>
    allowed === null ? {} : { models: allowed };
  const ticket = values.firstTicket ?? choices.firstTicket.value;
  return {
    first: [
      row("repo", resolve(msg("Repository")), {
        kind: "choice",
        options: options(lists.repos, choices.repo.value, values.repo),
        empty: resolve(msg("Choose a repository")),
      }),
      row("base", resolve(msg({ context: "a git branch" })`Branch`), {
        kind: "choice",
        options: options(lists.branches, choices.base.value, values.base),
        empty: resolve(msg("Choose a branch")),
      }),
      ...(choices.tickets === undefined || lists.tickets === undefined
        ? []
        : [
            row(
              "tickets",
              resolve(msg("Where its tickets live")),
              {
                kind: "choice",
                options: lists.tickets.map((list) => ({
                  value: ticketsKey(list),
                  label: ticketsText(list, resolve),
                })),
                empty: resolve(msg("Choose a list")),
              },
              values.tickets ? ticketsKey(values.tickets) : undefined,
            ),
          ]),
      row("checks", resolve(msg("Checks that must pass")), {
        kind: "choices",
        options: options(lists.checks, ...(choices.checks.value ?? []), ...(values.checks ?? [])),
      }),
      row("workspace", resolve(msg("Workspace")), {
        kind: "choice",
        options: options(
          lists.workspaces.map(({ name }) => name),
          choices.workspace.value,
          values.workspace,
        ),
        empty: resolve(msg("Choose a workspace")),
      }),
      ...(choices.image === undefined || lists.images === undefined
        ? []
        : [
            row(
              "image",
              resolve(msg("Added to it")),
              {
                kind: "choice",
                help: imageHelp(proposal, values.image, resolve),
                options: [
                  { value: TOOLS, label: resolve(msg("From Ubuntu")) },
                  ...lists.images.map(({ inUse, ...image }) => ({
                    value: imageKey(image),
                    label: inUse ? resolve(msg`${{ file: image.path }} (in use)`) : image.path,
                  })),
                ],
              },
              values.image ? imageKey(values.image) : TOOLS,
            ),
          ]),
      // Its control is its own: each tool has a reason, and others are found by a search. An image file
      // is in place of them.
      ...(choices.packages === undefined || values.image
        ? []
        : [
            row(
              "packages",
              resolve(msg({ context: "programs added to a project's workspace" })`Tools`),
              { kind: "choices" },
            ),
          ]),
    ],
    models: [
      row("planner", resolve(msg("Planner")), { kind: "model", ...models(lists.models.planner) }),
      row("builder", resolve(msg("Builder")), { kind: "model", ...models(lists.models.builder) }),
      row(
        "reviewers",
        resolve(msg("Reviewers")),
        { kind: "model-slots", min: lists.fewestReviewers, ...models(lists.models.reviewers) },
        withFewest(values.reviewers ?? [], lists.fewestReviewers).map((model, at) => ({
          name: String(at + 1),
          ...(isModelPicked(model) ? { model } : {}),
        })),
      ),
    ],
    more: [
      row("sites", resolve(msg("Internet access")), {
        kind: "choice",
        options: options(
          lists.sites.map(({ name }) => name),
          choices.sites.value,
          values.sites,
        ),
      }),
      row("labels", resolve(msg("Labels a ticket needs")), {
        kind: "choices",
        options: options(lists.labels, ...(choices.labels.value ?? []), ...(values.labels ?? [])),
      }),
      row("started", resolve(msg("Ticket state when work starts")), {
        kind: "choice",
        optional: true,
        options: options(lists.states, choices.started.value, values.started),
        empty: resolve(msg("Leave it as it is")),
      }),
      row("done", resolve(msg("Ticket state once merged")), {
        kind: "choice",
        options: options(lists.states, choices.done.value, values.done),
      }),
      row("buildersChangeChecks", resolve(msg("Builders may change the checks")), {
        kind: "switch",
      }),
      ...(ticket === null
        ? []
        : [
            row(
              "firstTicket",
              resolve(msg("File a first ticket")),
              {
                kind: "switch",
                help: resolve(
                  msg`“${{ title: ticket.title }}”. ${{ why: choices.firstTicket.why }}`,
                ),
              },
              values.firstTicket !== null,
            ),
          ]),
      row("instructions", resolve(msg("What every agent is told")), { kind: "long-text" }),
    ],
  };
}

/** Who builds and who reviews, for a form that has its models folded; null until all are picked. */
export function setupModelsText(
  { builder, reviewers }: Pick<ProjectSetupValues, "builder" | "reviewers">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "models">>,
  locale: string,
  resolve: M,
): string | null {
  if (builder === null || !reviewers?.length || !reviewers.every(isModelPicked)) return null;
  const nameOf = ({ instanceId, model }: ProjectSetupModel) => {
    const known = providers
      .find((provider) => provider.instanceId === instanceId)
      ?.models.find(({ slug }) => slug === model);
    return known?.shortName ?? known?.name ?? model;
  };
  return resolve(
    msg`${{ builder: nameOf(builder) }} builds. Reviewed by ${{ reviewers: formatConjunctionList(reviewers.map(nameOf), locale, resolve) }}.`,
  );
}

/** What a row's control was set to, as the choice it is. */
export function setupEdit(
  { choices, lists }: ProjectProposal,
  choice: ProjectSetupChoice,
  value: WorkflowSettingsJson | undefined,
): Partial<ProjectSetupValues> {
  switch (choice) {
    case "firstTicket":
      return { firstTicket: value === true ? choices.firstTicket.value : null };
    case "reviewers":
      return {
        reviewers: modelSlots(value).map(
          ({ model }) => (model as unknown as ProjectSetupModel | undefined) ?? NO_MODEL,
        ),
      };
    case "image": {
      const picked = lists.images?.find((image) => imageKey(image) === value);
      return { image: picked === undefined ? null : { path: picked.path, commit: picked.commit } };
    }
    case "tickets": {
      const list = lists.tickets?.find((one) => ticketsKey(one) === value);
      if (list === undefined) return { tickets: null };
      const { tracker, scope, picks } = list;
      return {
        tickets: { tracker, scope },
        labels: picks.labels.value,
        started: picks.started.value,
        done: picks.done.value,
      };
    }
    default:
      return { [choice]: value ?? null };
  }
}

/** A tool on a project's page: one that was proposed or picked, or one a search found. */
export interface SetupTool {
  readonly name: string;
  /** What it is for or what it is, in one line. */
  readonly why: string;
  readonly on: boolean;
}

/**
 * The tools of a project's page: those the proposal names, then the owner's own. One of theirs that
 * was turned off is in `off`, so it stays to be turned on again.
 */
export function setupTools(
  { lists }: ProjectProposal,
  { packages }: Pick<ProjectSetupValues, "packages">,
  off: ReadonlyArray<string>,
  resolve: M,
): ReadonlyArray<SetupTool> {
  const picked = packages ?? [];
  const listed = lists.packages ?? [];
  const own = [...new Set([...picked, ...off])].filter(
    (name) => !listed.some((tool) => tool.name === name),
  );
  return [
    ...listed.map(({ name, why }) => ({ name, why, on: picked.includes(name) })),
    ...own.map((name) => ({
      name,
      why: resolve(msg("You added it.")),
      on: picked.includes(name),
    })),
  ];
}

/** The change that turns a tool on or off. */
export const withTool = (
  { packages }: Pick<ProjectSetupValues, "packages">,
  name: string,
  on: boolean,
): Partial<ProjectSetupValues> => ({
  packages: [...(packages ?? []).filter((other) => other !== name), ...(on ? [name] : [])],
});

/** What is typed as a search for tools takes it; null while it is too short for one. */
export const toolQuery = (typed: string): string | null => {
  const query = typed.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 60).trim();
  return query.length < 2 ? null : query;
};

export interface ToolSearchView {
  readonly state: "waiting" | "searching" | "failed" | "found";
  /** What to say of it, null when the tools found say enough. */
  readonly text: string | null;
  readonly tools: ReadonlyArray<SetupTool>;
}

/** A search for tools as a page shows it. `asked` is the query `search` is for: it follows `typed`. */
export function toolSearchView(
  typed: string,
  asked: string | null,
  search: {
    readonly data: PackageSearchResult | null;
    readonly error: string | null;
    readonly isPending: boolean;
  },
  { packages }: Pick<ProjectSetupValues, "packages">,
  resolve: M,
): ToolSearchView {
  const query = toolQuery(typed);
  if (query === null) {
    return {
      state: "waiting",
      text: resolve(msg("Type a tool's name, or a word for what it does.")),
      tools: [],
    };
  }
  if (query !== asked || search.isPending || (search.data === null && search.error === null)) {
    return {
      state: "searching",
      text: resolve(msg("Searching. The first search can take half a minute.")),
      tools: [],
    };
  }
  if (search.data === null) return { state: "failed", text: search.error, tools: [] };
  const { packages: found, more } = search.data;
  return {
    state: "found",
    text:
      found.length === 0
        ? resolve(msg("Nothing found. Try another word."))
        : more
          ? resolve(msg("There are more. A longer word finds fewer."))
          : null,
    tools: found.map(({ name, summary }) => ({
      name,
      why: summary,
      on: (packages ?? []).includes(name),
    })),
  };
}
