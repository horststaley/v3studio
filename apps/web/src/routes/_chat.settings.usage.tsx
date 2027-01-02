import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute, redirect } from "@tanstack/react-router";

// Usage is a page of its own; an address that the Studio chat wrote names it with the settings.
export const Route = createFileRoute("/_chat/settings/usage")({
  beforeLoad: ({ search: { machine } }) => {
    throw redirect({
      to: "/usage",
      // The page drops a name that is no server's.
      search: machine === undefined ? {} : { machine: machine as EnvironmentId },
      replace: true,
    });
  },
});
