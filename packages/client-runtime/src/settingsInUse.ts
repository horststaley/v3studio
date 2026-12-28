import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import type { SourceControlProviderDiscoveryItem } from "@t3tools/contracts/sourceControl";

import { isSourceControlProviderOffered } from "./operations/projects.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

/** A Settings list in two parts: what is in use, and the rest, which goes behind "More". */
export interface ListByUse<T> {
  readonly shown: ReadonlyArray<T>;
  readonly more: ReadonlyArray<T>;
}

/** Splits a list by use. With nothing in use it stays whole, since "More" alone would help nobody. */
export function splitByUse<T>(
  items: ReadonlyArray<T>,
  isInUse: (item: T) => boolean,
): ListByUse<T> {
  const shown = items.filter(isInUse);
  return shown.length === 0
    ? { shown: items, more: [] }
    : { shown, more: items.filter((item) => !shown.includes(item)) };
}

const holdsAValue = (value: unknown): boolean =>
  typeof value === "object" && value !== null
    ? Object.values(value).some(holdsAValue)
    : value !== undefined && value !== null && value !== "";

/**
 * Whether someone set a code host up on a server or turned it on there. It goes by what the server
 * reports and what was saved, so a host this build has never heard of counts too.
 */
export function isSourceControlHostInUse(
  item: SourceControlProviderDiscoveryItem,
  settings:
    | Pick<ServerSettings, "offeredSourceControlProviders" | "sourceControlHosts">
    | undefined,
  /** The host of each of the server's projects. */
  projectHosts: ReadonlySet<string | undefined>,
): boolean {
  const { auth } = item;
  return (
    (item.status === "available" && auth.status !== "unauthenticated") ||
    (auth.accounts?.length ?? 0) > 0 ||
    holdsAValue(settings?.sourceControlHosts[item.kind]) ||
    isSourceControlProviderOffered(settings?.offeredSourceControlProviders, item.kind) ||
    projectHosts.has(item.kind)
  );
}

/**
 * Whether an agent is signed in, or someone turned it on. One that is on only because T3 Code
 * starts with it on counts once it is installed.
 */
export function isAgentInUse(input: {
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly provider: ServerProvider | undefined;
  readonly enabled: boolean;
}): boolean {
  const { settings, instanceId, driver, provider } = input;
  if (provider?.auth.status === "authenticated") return true;
  const isOnForAProject = Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides.providerInstances?.[instanceId]?.enabled === true,
  );
  if (isOnForAProject) return true;
  if (!input.enabled) return false;
  const saved = settings.providerInstances[instanceId];
  const isOnByDefault =
    saved?.enabled !== true &&
    providerInstanceConfigEnabledFlag(saved?.config) !== true &&
    instanceId === defaultInstanceIdForDriver(driver) &&
    resolveProviderInstanceEnabled({ driver });
  return (
    !isOnByDefault ||
    provider === undefined ||
    provider.installed ||
    isProviderCheckPending(provider)
  );
}
