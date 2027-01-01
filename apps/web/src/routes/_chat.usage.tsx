import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { UsagePage } from "../components/usage/UsagePage";

const isEnvironmentId = Schema.is(EnvironmentId);

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: (raw: Record<string, unknown>): { machine?: EnvironmentId | undefined } => ({
    // Always set, so a value that is no server's can't fall through from the unvalidated search.
    machine: isEnvironmentId(raw.machine) ? raw.machine : undefined,
  }),
  component: () => <UsagePage machine={Route.useSearch().machine} />,
});
