// Every key the loop's workflows keep things under: run keys and store keys. Each ends with a
// separator, so one ticket's prefix never matches another's.

/** The one run of the ticket workflow for an issue of a project entry. */
export const ticketRun = (
  project: string,
  issue: { readonly scope: string; readonly key: string },
) => `loop/ticket/${project}/${issue.scope}/${issue.key}/`;

/**
 * The checkouts the server made for a run's agents, which its cleanup removes. Its own prefix:
 * entries under the old `loop/worktrees/` were paths the agents named, and nothing reads them.
 */
export const worktrees = (runId: string) => `loop/server-worktrees/${runId}/`;

/** The ticket comments a run has posted, or is posting, by step. */
export const commented = (runId: string) => `loop/commented/${runId}/`;

/** Marks a comment a step posted, so the step run again finds it and posts nothing. */
export const commentMarker = (runId: string, step: string) => `<!-- loop ${runId} ${step} -->`;

/** The proof starts a run has sent, or is sending, by step, so one run again never sends twice. */
export const proofStarts = (runId: string) => `loop/proof-starts/${runId}/`;

/** The trainer jobs an experiment run recorded before submitting them, which its cleanup ends. */
export const experimentJobs = (runId: string) => `archimedes/jobs/${runId}/`;
