import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { environmentPresentations } from "~/state/presentation";

import { readIssueListPreferences } from "./issueListPreferences";

const STORAGE_KEY = "t3.issues.ticketsProject";

export const TicketsProject = Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId });
export type TicketsProject = typeof TicketsProject.Type;
const decodeProject = Schema.decodeUnknownOption(Schema.fromJsonString(TicketsProject));

interface ProjectMember {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}

/** The project whose tickets were looked at last. */
function readTicketsProject(): TicketsProject | null {
  try {
    const kept = decodeProject(window.localStorage.getItem(STORAGE_KEY));
    return kept._tag === "Some" ? kept.value : null;
  } catch {
    return null;
  }
}

export function rememberTicketsProject({ environmentId, projectId }: TicketsProject): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ environmentId, projectId }));
  } catch {
    // Storage can be full or forbidden; the view then opens on the first project.
  }
}

/** The project "By project" opens on: the one looked at last while it is still here, or the first. */
export function ticketsProjectToOpen(
  projects: ReadonlyArray<ProjectMember>,
): TicketsProject | null {
  const last = readTicketsProject();
  const project =
    projects.find(
      ({ environmentId, id }) => environmentId === last?.environmentId && id === last.projectId,
    ) ?? projects[0];
  return project === undefined
    ? null
    : { environmentId: project.environmentId, projectId: project.id };
}

/**
 * Which of a sidebar project's checkouts has a Tickets view: its own first, or null when no server
 * of it is new enough.
 */
export function useProjectWithTickets() {
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  return (group: ProjectMember & { readonly memberProjects: ReadonlyArray<ProjectMember> }) => {
    const member = [group, ...group.memberProjects].find(
      ({ environmentId }) =>
        configs.get(environmentId)?.environment.capabilities.projectTickets === true,
    );
    return member === undefined
      ? null
      : { environmentId: member.environmentId, projectId: member.id };
  };
}

/** Opens a project's tickets on the Issues page, from anywhere the project shows. */
export function useOpenProjectTickets() {
  const navigate = useNavigate();
  return ({ environmentId, projectId }: TicketsProject) =>
    navigate({
      to: "/issues",
      search: {
        ...readIssueListPreferences(),
        ticketsEnvironmentId: environmentId,
        ticketsProjectId: projectId,
      },
    });
}
