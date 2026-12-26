import { createFileRoute, redirect } from "@tanstack/react-router";

import { readWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";

// The one settings page of the workflows is on the Workflows page; Settings lists it and opens it.
export const Route = createFileRoute("/_chat/settings/workflows")({
  beforeLoad: ({ search }) => {
    const env = readWorkflowEnvironmentIds().find((id) => id === search.machine);
    throw redirect({
      to: "/workflows",
      search: { settings: true, ...(env === undefined ? {} : { env }) },
      replace: true,
    });
  },
});
