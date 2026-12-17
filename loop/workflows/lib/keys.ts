// Every key the loop's workflows keep things under: run keys and store keys. Each ends with a
// separator, so one ticket's prefix never matches another's.

/** The one run of the ticket workflow for an issue of a project entry. */
export const ticketRun = (
  project: string,
  issue: { readonly scope: string; readonly key: string },
) => `loop/ticket/${project}/${issue.scope}/${issue.key}/`;

/** The checkouts a run's agents worked in, which its cleanup removes. */
export const worktrees = (runId: string) => `loop/worktrees/${runId}/`;

/** The ticket comments a run has posted, or is posting, by step. */
export const commented = (runId: string) => `loop/commented/${runId}/`;

/** Marks a comment a step posted, so the step run again finds it and posts nothing. */
export const commentMarker = (runId: string, step: string) => `<!-- loop ${runId} ${step} -->`;
