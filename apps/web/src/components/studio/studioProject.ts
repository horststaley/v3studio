import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

const withStudioIcon = new WeakMap<EnvironmentProject, EnvironmentProject>();

/** The project a row of the Studio chat is given: the chat is in none, and has Settings' icon for it. */
export function studioProject(project: EnvironmentProject): EnvironmentProject {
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
