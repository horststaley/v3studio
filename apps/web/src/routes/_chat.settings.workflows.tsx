import { createFileRoute, redirect } from "@tanstack/react-router";

import { readWorkflowsTurnedOff } from "../components/workflows/useWorkflowEnvironmentIds";

// The one settings page of the workflows is on the Workflows page; Settings lists it and opens it.
export const Route = createFileRoute("/_chat/settings/workflows")({
  // The project whose settings to open at, as `settingsPageHref` names it.
  validateSearch: (raw: Record<string, unknown>): { readonly entry?: string } =>
    typeof raw.entry === "string" ? { entry: raw.entry } : {},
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
