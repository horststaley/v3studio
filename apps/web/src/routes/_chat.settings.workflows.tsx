import { createFileRoute, redirect } from "@tanstack/react-router";

import { readWorkflowsTurnedOff } from "../components/workflows/useWorkflowEnvironmentIds";

// The one settings page of the workflows is on the Workflows page; Settings lists it and opens it.
export const Route = createFileRoute("/_chat/settings/workflows")({
  // The project whose settings to open at, as `settingsPageHref` names it.
  // Always set, so a blank one can't fall through from the unvalidated search.
  validateSearch: (raw: Record<string, unknown>): { readonly entry?: string | undefined } =>
    typeof raw.entry === "string" && raw.entry.trim() ? { entry: raw.entry } : { entry: undefined },
  beforeLoad: ({ search }) => {
    const { machine, entry } = search;
    // A project's settings are on its own server. Without a project, a server that has workflows
    // turned off gives way to one that has them.
    const env =
      machine !== undefined && entry === undefined && readWorkflowsTurnedOff(machine)
        ? undefined
        : machine;
    throw redirect({
      to: "/workflows",
      search: {
        settings: true,
        ...(env === undefined ? {} : { env }),
        ...(entry === undefined ? {} : { entry }),
      },
      replace: true,
    });
  },
});
