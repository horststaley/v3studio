import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { EnvironmentPresentation } from "../../../state/environments";

type Server = Pick<
  EnvironmentPresentation,
  "environmentId" | "entry" | "connection" | "serverConfig"
>;

/** The servers with workflows on: the connected ones, as on other Settings pages, or all when none is. */
export function workflowSettingsServers<T extends Server>(environments: readonly T[]) {
  const on = environments.filter(
    ({ entry, serverConfig }) => entry.enabled && serverConfig?.settings.workflowsEnabled === true,
  );
  const connected = on.filter(({ connection }) => connection.phase === "connected");
  return connected.length > 0 ? connected : on;
}

/** Where workflow settings open: a server chosen in the Settings filter, else the last used, else the first. */
export function pickWorkflowSettingsServer(
  servers: readonly { readonly environmentId: EnvironmentId }[],
  chosen: ReadonlySet<EnvironmentId> | null,
  lastUsed: string | undefined,
): EnvironmentId | undefined {
  const matching = servers.filter(({ environmentId }) => chosen?.has(environmentId));
  const candidates = matching.length > 0 ? matching : servers;
  const last = candidates.find(({ environmentId }) => environmentId === lastUsed);
  return (last ?? candidates[0])?.environmentId;
}
