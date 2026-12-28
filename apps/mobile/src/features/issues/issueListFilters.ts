import type { IssueListFilters, IssueProjectFilter } from "@t3tools/client-runtime/issue-list";
import * as Atom from "effect/reactivity/Atom";

export { issueSearchQuery, unofferedIssueFilters } from "@t3tools/client-runtime/issue-list";

/** Shared by the list and the sheets that search a tracker for a label or person. */
export const issueListFiltersAtom = Atom.make<IssueListFilters>({
  labels: [],
  assignee: null,
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:issues:list-filters"));

/** Shared across compact and split issue lists so workspace layout changes keep the selected project. */
export const issueProjectFilterAtom = Atom.make<IssueProjectFilter | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:issues:project-filter"),
);

/** The labels a project's Tickets page is narrowed to, by `ticketFiltersKey`: each tracker has its own. */
export const ticketFiltersFamily = Atom.family((_project: string) =>
  Atom.make<IssueListFilters>({ labels: [], assignee: null }).pipe(Atom.setIdleTTL("10 minutes")),
);

export const ticketFiltersKey = (project: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string;
}) => `${project.environmentId} ${project.projectId} ${project.host ?? ""}`;
