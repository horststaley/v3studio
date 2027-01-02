import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { UsagePage } from "../components/usage/UsagePage";

const isEnvironmentId = Schema.is(EnvironmentId);

function UsageRoute() {
  const { machine } = Route.useSearch();
  // A later address, such as the sidebar's, which names no server, starts the choice anew.
  return <UsagePage key={machine ?? ""} machine={machine} />;
}

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: (raw: Record<string, unknown>): { machine?: EnvironmentId | undefined } => ({
    // Always set, so a value that can't name a server doesn't fall through from the unvalidated search.
    machine: isEnvironmentId(raw.machine) ? raw.machine : undefined,
  }),
  component: UsageRoute,
});
