import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StudioPage } from "@t3tools/contracts/studio";
import type { SettingsPageLink } from "@t3tools/shared/settingsPageLinks";

import type { RootStackNavigation } from "../../lib/root-stack-reset";
import { threadSelectionDeferral } from "../layout/deferred-navigation";
import { openSettings, type SettingsPageName } from "./settings-navigation";

/** Where this app has what the web app's settings page holds. */
const PAGES: Readonly<Record<Exclude<StudioPage, "workflows" | "usage">, SettingsPageName>> = {
  general: "SettingsOrganization",
  appearance: "SettingsAppearance",
  chat: "SettingsFollowUp",
  keybindings: "SettingsKeyboard",
  threads: "SettingsThreads",
  providers: "SettingsProviderAccounts",
  "source-control": "SettingsEnvironmentSourceControl",
  worktrees: "SettingsWorktrees",
  projects: "SettingsProjectOverview",
  connections: "SettingsEnvironments",
  access: "SettingsAccess",
  logins: "SettingsLogins",
  browser: "SettingsThreads",
  // Only the web app has these three; Environments is the nearest page to them here.
  secrets: "SettingsEnvironments",
  devices: "SettingsEnvironments",
  diagnostics: "SettingsEnvironments",
  // This one too, and General is the nearest page for a setting of the app itself.
  diffs: "SettingsOrganization",
  tools: "SettingsTools",
  maintenance: "SettingsEnvironmentMaintenance",
  labs: "SettingsLabs",
  about: "SettingsAbout",
  archived: "SettingsArchive",
  voice: "SettingsVoice",
  "scheduled-tasks": "SettingsScheduledTasks",
};

/** Opens the settings page a link in a message names, for the link's server alone. */
export function openSettingsPageLink(
  navigation: RootStackNavigation,
  link: SettingsPageLink,
  showOnly: (environmentId: EnvironmentId) => void,
) {
  if (link.page === "workflows") {
    openSettings(navigation, "WorkflowSettings", {
      environmentId: link.environmentId,
      ...(link.project === undefined ? {} : { entry: link.project }),
    });
  } else if (link.page === "usage") {
    openSettings(navigation, "SettingsUsage", { environmentId: link.environmentId });
  } else {
    const page = link.section === "notifications" ? "SettingsNotifications" : PAGES[link.page];
    // Both wait together for a Back that still runs: Settings forgets its server while it is closed.
    threadSelectionDeferral.run(() => {
      openSettings(navigation, page);
      showOnly(link.environmentId);
    });
  }
}
