import { describe, expect, it } from "vite-plus/test";

import { filterSettingsSections, NAMED_SETTINGS } from "./settings-search";

const SECTIONS = [
  { rows: [{ id: "usage", label: "Usage" }] },
  {
    title: "Connections",
    rows: [
      { id: "account", label: "T3 Account" },
      { id: "SettingsEnvironments", label: "Environments" },
      { id: "SettingsNotifications", label: "Notifications" },
    ],
  },
  {
    title: "Interface",
    rows: [
      { id: "SettingsAppearance", label: "Appearance" },
      { id: "SettingsFollowUp", label: "Chat" },
      { id: "SettingsKeyboard", label: "Keyboard" },
      { id: "SettingsVoice", label: "Voice" },
    ],
  },
  { title: "Code", rows: [{ id: "SettingsProjectOverview", label: "Projects" }] },
  {
    title: "Server settings",
    rows: [
      { id: "SettingsProviderAccounts", label: "Provider accounts" },
      { id: "SettingsEnvironmentSourceControl", label: "Source control & issues" },
    ],
  },
];

function visible(query: string) {
  return filterSettingsSections(SECTIONS, query).map((section) => [
    section.title ?? null,
    section.rows.map((row) => row.label),
  ]);
}

describe("filterSettingsSections", () => {
  it.each([
    {
      query: "",
      expected: SECTIONS.map((section) => [
        section.title ?? null,
        section.rows.map((row) => row.label),
      ]),
    },
    { query: "appear", expected: [["Interface", ["Appearance"]]] },
    { query: "dark mode", expected: [["Interface", ["Appearance"]]] },
    { query: "workflow", expected: [["Connections", ["Notifications"]]] },
    { query: "vibration", expected: [["Interface", ["Chat"]]] },
    { query: "haptics", expected: [["Interface", ["Chat"]]] },
    { query: "opening threads", expected: [["Interface", ["Chat"]]] },
    { query: "read aloud", expected: [["Interface", ["Voice"]]] },
    { query: "automatic updates", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "status checks", expected: [["Server settings", ["Provider accounts"]]] },
    { query: "compact idle threads", expected: [["Server settings", ["Provider accounts"]]] },
    {
      query: "server settings",
      expected: [["Server settings", ["Provider accounts", "Source control & issues"]]],
    },
  ])("$query", ({ query, expected }) => {
    expect(visible(query)).toEqual(expected);
  });
});

describe("NAMED_SETTINGS", () => {
  const found = (query: string) =>
    filterSettingsSections([{ rows: NAMED_SETTINGS }], query).flatMap(({ rows }) =>
      rows.map(({ page, find }) => ({ page, find })),
    );

  it.each(NAMED_SETTINGS)("finds $label by name", ({ label, page, find }) => {
    expect(found(label)).toContainEqual({ page, find });
  });

  it.each(NAMED_SETTINGS.filter(({ page }) => page === "SettingsProviderAccounts"))(
    "finds $label by what Settings calls it inside: $find",
    ({ page, find }) => {
      expect(found(find)).toContainEqual({ page, find });
    },
  );

  it("leads to the page and what to open there", () => {
    expect(found("gitlab")).toEqual([{ page: "SettingsEnvironmentSourceControl", find: "gitlab" }]);
    expect(found("opencode")).toEqual([{ page: "SettingsProviderAccounts", find: "opencode" }]);
  });
});

describe("settings that got a new name", () => {
  it.each([
    ["Pull request routing", "SettingsEnvironments"],
    ["Preview tunnel", "SettingsAccess"],
    ["Open local servers elsewhere", "SettingsAccess"],
    ["Connect from any network", "SettingsAccess"],
    ["Hold webhooks", "SettingsAccess"],
    ["Static prefix", "SettingsWorktrees"],
    ["Semantic prefix", "SettingsWorktrees"],
    ["Check provider updates", "SettingsEnvironmentMaintenance"],
    ["Provider update checks", "SettingsEnvironmentMaintenance"],
    ["Read and act", "SettingsEnvironments"],
    ["Connect from anywhere", "SettingsAccess"],
    ["Open its local sites from other devices", "SettingsAccess"],
    ["Keep webhooks while it's off", "SettingsAccess"],
    ["Pull request sharing", "SettingsEnvironments"],
    ["See pull requests", "SettingsEnvironments"],
    ["See and change them", "SettingsEnvironments"],
    ["Always the same prefix", "SettingsWorktrees"],
    ["A prefix that fits the work", "SettingsWorktrees"],
    ["As the repository says", "SettingsWorktrees"],
    ["Only the repository's own", "SettingsWorktrees"],
    ["Look for new agent versions", "SettingsEnvironmentMaintenance"],
    ["All", "SettingsWorktrees"],
    ["None", "SettingsWorktrees"],
    ["Inherit", "SettingsWorktrees"],
    ["Recursive", "SettingsWorktrees"],
    ["Top level only", "SettingsWorktrees"],
    ["Skip", "SettingsWorktrees"],
    ["Read PRs", "SettingsEnvironments"],
    ["Managed tunnel", "SettingsAccess"],
  ])("finds the page by %s, an old name or the words on it", (query, id) => {
    const rows = [{ id, label: "Its page" }];
    expect(filterSettingsSections([{ rows }], query)).toEqual([{ rows }]);
  });
});
