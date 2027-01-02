// Every key the loop's workflows keep things under: run keys and store keys. Each ends with a
// separator, so one ticket's prefix never matches another's.
import * as NodeCrypto from "node:crypto";

import type { PROOF_TURNS as ProofTurns } from "@t3tools/contracts/workflow";

/**
 * The run of the ticket workflow for an issue of a project entry. One started again after it ended
 * adds its number, in a form no tracker's scope or key has, so every run of a ticket starts with
 * its first one's key.
 */
export const ticketRun = (
  project: string,
  issue: { readonly scope: string; readonly key: string },
  attempt = 1,
) => `${ticketRuns(project)}${issue.scope}/${issue.key}/${attempt === 1 ? "" : `try:${attempt}/`}`;

/** Which ticket a `ticketRun` key is for, by its first run's key, and which of its runs it is. */
export const ticketTry = (key: string) => {
  const again = /^(.*\/)try:(\d+)\/$/.exec(key);
  return again === null
    ? { ticket: key, attempt: 1 }
    : { ticket: again[1]!, attempt: Number(again[2]) };
};

/**
 * The checkouts the server made for a run's agents, which its cleanup removes. Its own prefix:
 * entries under the old `loop/worktrees/` were paths the agents named, and nothing reads them.
 */
export const worktrees = (runId: string) => `loop/server-worktrees/${runId}/`;

/**
 * What a dispatcher told a run's builder while none was at work, which the server writes under
 * the same key (`runMessagesKey` in `WorkflowEngine.ts`).
 */
export const RUN_MESSAGES = "run-messages/";
export const runMessages = (runId: string) => `${RUN_MESSAGES}${runId}/`;

/** Marks a run that takes the owner's changes to its ticket while it goes. */
export const followsTicket = (runId: string) => `loop/follows-ticket/${runId}/`;

/** A ticket's text, short enough for an id. */
export const textDigest = (text: { readonly title: string; readonly body: string }) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([text.title, text.body]))
    .digest("hex")
    .slice(0, 16);

/** The ticket comments a run has posted, or is posting, by step. */
export const commented = (runId: string) => `loop/commented/${runId}/`;

/** Marks a comment a step posted, so the step run again finds it and posts nothing. */
export const commentMarker = (runId: string, step: string) => `<!-- loop ${runId} ${step} -->`;

/** What the builder's summary for the owner stands between in a pull request's description. */
export const SUMMARY_START = "<!-- loop summary -->";
export const SUMMARY_END = "<!-- loop summary/end -->";
/** The most characters a merge card shows of each part of it. */
export const SUMMARY_LIMITS = { changes: 700, unsure: 400 } as const;

/** The proof starts a run has sent, or is sending, by step, so one run again never sends twice. */
export const proofStarts = (runId: string) => `loop/proof-starts/${runId}/`;

/** How long, in milliseconds, each of a run's checks of a proof's files has looked, by step. */
export const proofLooks = (runId: string) => `loop/proof-looks/${runId}/`;

/** Every project's `proofRecords`. */
export const PROOF_RECORDS = "loop/proofs/";
/**
 * What the runs of V3 Studio project `projectId` keep of their proofs, by run, for its dispatcher
 * to read. Kept once a run ended, as the dispatcher asks about those too.
 */
export const proofRecords = (projectId: string) => `${PROOF_RECORDS}${projectId}/`;
export const proofRecordsOf = (projectId: string, runId: string) =>
  `${proofRecords(projectId)}${runId}/`;

/**
 * The pool the proofs in one Aristotle project take turns in, whatever ticket each is for. The apps
 * tell by its start what a run waits for (`PROOF_TURNS` in the contracts).
 */
const PROOF_TURNS: typeof ProofTurns = "aristotle-project/";
export const proofTurns = (aristotleProject: string) => `${PROOF_TURNS}${aristotleProject}`;

/** Who has the turn in an Aristotle project, then who waits for it: a waiting run says for whom. */
export const proofTurn = (aristotleProject: string) => `loop/proof-turn/${aristotleProject}/`;

/** The Aristotle projects whose turn a run took, for its cleanup. */
export const proofTurnsOf = (runId: string) => `loop/proof-turns/${runId}/`;

/** The trainer jobs an experiment run recorded before submitting them, which its cleanup ends. */
export const experimentJobs = (runId: string) => `archimedes/jobs/${runId}/`;

/**
 * What a restart mustn't cut into though no agent works: `v3studio-update` waits while there is an
 * entry, as it does for agents. Its value's `run` is the run it names.
 */
const AT_WORK = "at-work/";
/** The paid experiment that is going, from before its program is asked anything until it stopped. */
export const PAID_AT_WORK = `${AT_WORK}paid-experiment/`;
export const paidAtWork = (runId: string) => `${PAID_AT_WORK}${runId}`;

/** What a paid experiment had cost once its program had stopped, by its run. */
export const paidCharged = (runId: string) => `paid-experiment/charged/${runId}/`;

/** What the last looks at the bill of a project entry's training provider came to. */
export const paidBill = (project: string) => `paid-experiment/bill/${project}/`;

/** The notices to the owner of paid experiments, each once by what it is about. */
export const paidNotice = (about: string) => `paid-experiment/notices/${about}/`;

/** A project's dispatcher runs, one per generation: `<prefix><generation>/`. */
export const dispatcherRuns = (project: string) => `loop/dispatcher/${project}/runs/`;

/** What the watcher keeps for a project's dispatcher: the events told, queued and sent. */
export const dispatcherWatched = (project: string) => `loop/dispatcher/${project}/watched/`;

/**
 * The threads a project's dispatcher runs made in V3 Studio project `projectId`, and the last,
 * which its next run goes on in: an entry moved to another project starts a thread there.
 */
export const dispatcherThread = (project: string, projectId: string) =>
  `loop/dispatcher/${project}/thread/${projectId}/`;

/** Where a project's dispatcher kept its project file before it had a home folder to keep it in. */
export const dispatcherNotes = (projectId: string) => `dispatcher/${projectId}/notes`;

/**
 * The proposals a dispatcher made in V3 Studio project `projectId`, which the server's
 * `t3_dispatch` starts: the watcher tells the dispatcher when one ends.
 */
export const dispatcherProposals = (projectId: string) => `loop/dispatcher-proposals/${projectId}/`;

/**
 * The questions of its own a dispatcher asked in V3 Studio project `projectId`, which the server's
 * `t3_dispatch` starts: the watcher tells the dispatcher how each ends.
 */
export const dispatcherQuestions = (projectId: string) => `loop/dispatcher-questions/${projectId}/`;

/** The owner's answer to a dispatcher's question, whole, by the run that asked it. */
export const dispatcherAnswer = (runId: string) => `loop/dispatcher-answers/${runId}/`;

/**
 * The dispatcher's advice under one asking of a run's question. The engine writes it, and keeps it
 * once the question closed (`ADVICE` in `WorkflowEngine.ts`).
 */
export const questionAdvice = (
  runId: string,
  { name, asking }: { readonly name: string; readonly asking: string },
) => `engine/question-advice/${JSON.stringify([runId, name, asking])}`;

/** The cards a dispatcher asked for internet sites on: the watcher tells it how each ends. */
export const dispatcherSites = (projectId: string) => `loop/dispatcher-sites/${projectId}/`;

/** The cards a dispatcher asked to close a ticket on: the watcher tells it how each ends. */
export const dispatcherCloses = (projectId: string) => `loop/dispatcher-closes/${projectId}/`;

/** The pool a project's starts and closes take turns in, so no run starts of a ticket being closed. */
export const dispatcherTurns = (projectId: string) => `loop-dispatcher-start/${projectId}`;

/** The pool a project's setups take turns in, so two at once don't both add what neither found. */
export const projectSetupTurns = (projectId: string) => `loop-project-setup/${projectId}`;

/**
 * What others than the owner wrote in the chat of V3 Studio project `projectId`'s dispatcher, by the
 * message's id. The server writes each with the message (`dispatcherMessages.ts`); it goes once sent.
 */
export const dispatcherMessages = (projectId: string) => `dispatcher-messages/${projectId}/`;

/** The wake-ups a dispatcher set itself: the watcher tells it when each comes. */
export const dispatcherWakes = (projectId: string) => `loop/dispatcher-wakes/${projectId}/`;

/**
 * A notice for the owner's phones, which the server sends once and removes (`PushNotifier.ts`):
 * the title it shows, and the thread it opens.
 */
export const phoneNotice = (id: string) => `phone-notices/${id}`;

/**
 * The experiments a dispatcher proposed in V3 Studio project `projectId`, which the server's
 * `t3_dispatch` starts: the watcher tells the dispatcher how each ends.
 */
export const dispatcherExperimentProposals = (projectId: string) =>
  `loop/dispatcher-experiment-proposals/${projectId}/`;

const EXPERIMENT_RUNS = "loop/dispatcher-experiments/";
/** The experiments the owner said yes to, by their proposals' runs: the watcher follows each. */
export const dispatcherExperiments = (projectId: string) => `${EXPERIMENT_RUNS}${projectId}/`;
/** Whether a run's `key` is one of those. */
export const isExperiment = (key: string) => key.startsWith(EXPERIMENT_RUNS);

/**
 * The input the owner's Yes to a proposal covered, by the key of the one run it starts, from just
 * before that. Under the engine's own prefix, where `t3_workflow` can't write: only a workflow can.
 */
export const experimentApproved = (key: string) => `engine/experiment-approved/${key}`;

/** The lines of an ended experiment's report, by its run, for the dispatcher that proposed it. */
export const experimentReport = (runId: string) => `loop/experiment-reports/${runId}/`;

/**
 * The updates of this server for V3 Studio project `projectId`, which its dispatcher proposed or its
 * switch started: the watcher tells the dispatcher how each ends.
 */
export const serverUpdates = (projectId: string) => `loop/server-updates/${projectId}/`;
/** The last version an update tried to put in, and what the last card about the password was for. */
export const serverUpdateTried = (projectId: string) => `loop/server-update-tried/${projectId}/`;
/** Marks that try `nth` of a run started root's command, from just before it did. */
export const serverUpdateBegun = (runId: string, nth: number) =>
  `loop/server-update-begun/${runId}/${nth}/`;
/** The cards a run that updates the server saw open, and those since answered, for after a restart. */
export const serverUpdateCards = (runId: string) => `loop/server-update-cards/${runId}/`;
/** Holds an update back for a moment, while an answer the owner just gave is being used. */
export const answerAtWork = (runId: string) => `${AT_WORK}answer/${runId}`;

/** The ticket runs of a project entry: every `ticketRun` of it starts with this. */
export const ticketRuns = (project: string) => `loop/ticket/${project}/`;

/**
 * The owner's Yes to a ticket's exact title and body, which a project's dispatcher proposed: its
 * run then starts without the pickup question, as long as the ticket still reads so.
 */
export const dispatcherApproval = (
  project: string,
  issue: { readonly scope: string; readonly key: string },
) => `loop/dispatcher/${project}/approved/${issue.scope}/${issue.key}`;

/** The runs that each read one of Aristotle's nights of a project entry. */
export const nights = (project: string) => `loop/night/${project}/`;
/** Which of its nights were read, and when the next one is late. */
export const nightWatch = (project: string) => `loop/night-watch/${project}/`;
/** The faults its nights found since one passed, each told to the dispatcher once. */
export const nightFaults = (project: string) => `loop/night-faults/${project}/`;

/** What a project's last setup was given its Yes for, until all of it is done. */
export const projectSetup = (project: string) => `loop/project-setup/${project}/`;

/** The first ticket a project's setup filed. */
export const projectFirstTicket = (project: string) => `loop/project-first-ticket/${project}/`;
