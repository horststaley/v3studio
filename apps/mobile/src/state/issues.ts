import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
} from "@t3tools/client-runtime/state/issues";
import {
  createProjectTicketsAtoms,
  type ProjectTicketsTarget,
  type TicketGroupView,
} from "@t3tools/client-runtime/state/project-tickets";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueState } from "@t3tools/contracts/issue";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { formatEnvironmentQueryError } from "./query";

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment);

/** One listing read across every environment asked. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>) {
  const list = mergedIssueLists.atom(targets);
  const { failure, ...view } = useAtomValue(list);
  const m = useMessages();
  return {
    ...view,
    error: failure === null ? null : formatEnvironmentQueryError(failure, m),
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
  };
}

/** After a write the list cannot see, such as a new issue filed from a sheet. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
  projectTicketsAtoms.refreshEnvironment(appAtomRegistry, environmentId);
}

const projectTicketsAtoms = createProjectTicketsAtoms(issueEnvironment);

/** One project's tickets by state, with the pages opened below each. */
export function useProjectTickets(target: ProjectTicketsTarget) {
  const { failure, ...view } = useAtomValue(projectTicketsAtoms.view(target));
  const m = useMessages();
  return {
    ...view,
    error: failure === null ? null : formatEnvironmentQueryError(failure, m),
    groupError: (group: TicketGroupView) =>
      group.failure === null ? null : formatEnvironmentQueryError(group.failure, m),
    setOpen: (state: IssueState, open: boolean) =>
      projectTicketsAtoms.setOpen(appAtomRegistry, target, state, open),
    showMore: (group: TicketGroupView) =>
      projectTicketsAtoms.showMore(appAtomRegistry, target, group),
    refresh: (mode: "manual" | "background") =>
      projectTicketsAtoms.refreshEnvironment(appAtomRegistry, target.environmentId, mode),
  };
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(issueEnvironment.candidates);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  const { failure, ...view } = useAtomValue(mergedIssueCandidates.atom(targets));
  const m = useMessages();
  return { ...view, error: failure === null ? null : formatEnvironmentQueryError(failure, m) };
}

/** Asks again only the scopes that failed; the ones that answered keep their answer. */
export function refreshIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  mergedIssueCandidates.retry(appAtomRegistry, targets);
}
