import { createFileRoute, redirect } from "@tanstack/react-router";

import { readWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";

// The one settings page of the workflows is on the Workflows page; Settings lists it and opens it.
export const Route = createFileRoute("/_chat/settings/workflows")({
  // The project whose settings to open at, as `settingsPageHref` names it.
  validateSearch: (raw: Record<string, unknown>): { readonly entry?: string } =>
    typeof raw.entry === "string" ? { entry: raw.entry } : {},
  beforeLoad: ({ search }) => {
    const env = readWorkflowEnvironmentIds().find((id) => id === search.machine);
    throw redirect({
      to: "/workflows",
      search: {
        settings: true,
        ...(env === undefined ? {} : { env }),
        ...(search.entry === undefined ? {} : { entry: search.entry }),
      },
      replace: true,
    });
  },
});
