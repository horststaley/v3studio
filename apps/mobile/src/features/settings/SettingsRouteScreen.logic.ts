import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function resolveAgentAwarenessPlatformPresentation(
  platform: string,
  resolve: MessageResolver = mSource,
): {
  readonly supported: boolean;
  readonly subtitle: string | undefined;
} {
  return platform === "ios" || platform === "android"
    ? { supported: true, subtitle: undefined }
    : { supported: false, subtitle: resolve(msg("Unavailable on this platform")) };
}

/**
 * The rows under Connections, in order. Notifications holds T3 Connect's settings and the
 * workflow notifications switch, so a build with neither has no row for it.
 */
export function settingsConnections(build: {
  readonly cloudConfigured: boolean;
  readonly workflowPush: boolean;
}) {
  return [
    ...(build.cloudConfigured ? (["account"] as const) : []),
    "SettingsEnvironments" as const,
    "SettingsAccess" as const,
    ...(build.cloudConfigured || build.workflowPush ? (["SettingsNotifications"] as const) : []),
  ];
}
