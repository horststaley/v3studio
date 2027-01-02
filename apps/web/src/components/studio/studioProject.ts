import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

const withStudioIcon = new WeakMap<EnvironmentProject, EnvironmentProject>();

/** The chat about settings, which is in no project: the one the server keeps it in isn't shown. */
export const isStudioChat = (
  thread: Partial<Pick<EnvironmentThreadShell, "workflowRun">> | null | undefined,
) => thread?.workflowRun?.role === "studio";

/** What a list shows as a thread's project. The Studio chat has an icon of its own, and no name. */
export function threadRowProject(
  thread: Pick<EnvironmentThreadShell, "workflowRun">,
  project: EnvironmentProject | null,
  name: string | null,
) {
  return isStudioChat(thread)
    ? { project: project && studioProject(project), name: null }
    : { project, name };
}

function studioProject(project: EnvironmentProject): EnvironmentProject {
  const known = withStudioIcon.get(project);
  if (known !== undefined) return known;
  // The same object for the same project, so the row isn't drawn again for nothing.
  const shown: EnvironmentProject = {
    ...project,
    projectIcon: { kind: "lucide", name: "bot-message-square", color: "gray" },
  };
  withStudioIcon.set(project, shown);
  return shown;
}
