import { mSource, type Msg } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import germanTexts from "../../i18n/translations/de.json";
import englishTexts from "../../i18n/translations/en.json";
import type { MessageResolver } from "../../i18n/messages";
import { filterSettingsSections, NAMED_SETTINGS } from "./settings-search";

const german = new Map(
  Object.entries(englishTexts).map(([key, text]) => [
    text,
    (germanTexts as Record<string, unknown>)[key],
  ]),
);
const inGerman = ((message: string | Msg) => {
  const text = german.get(mSource(message));
  return typeof text === "string" ? text : mSource(message);
}) as MessageResolver;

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

// Every setting and choice that got a new name, by the old one and the new one.
describe("settings that got a new name", () => {
  it.each(
    Object.entries({
      SettingsEnvironments: [
        "Pull request routing",
        "Pull request sharing",
        "Read PRs",
        "See pull requests",
        "Read and act",
        "See and change them",
      ],
      SettingsAccess: [
        "Managed tunnel",
        "Connect from any network",
        "Connect from anywhere",
        "From any network, through T3 Connect",
        "Preview tunnel",
        "Open local servers elsewhere",
        "Open its local sites from other devices",
        "Such as a page an agent is building",
        "Hold webhooks",
        "Keep webhooks while it's off",
      ],
      SettingsThreads: ["Inherit", "As the repository says"],
      SettingsWorktrees: [
        "Static prefix",
        "Always the same prefix",
        "Semantic prefix",
        "A prefix that fits the work",
        "Inherit",
        "As the repository says",
        "Recursive",
        "All",
        "Top level only",
        "Only the repository's own",
        "Skip",
        "None",
      ],
      SettingsEnvironmentMaintenance: [
        "Check provider updates",
        "Provider update checks",
        "Look for new agent versions",
      ],
      SettingsEnvironmentSourceControl: ["More code hosts"],
      SettingsProviderAccounts: ["More agents"],
    }).flatMap(([id, names]) => names.map((name) => ({ id, name }))),
  )("finds $id by $name", ({ id, name }) => {
    const rows = [{ id, label: "Its page" }];
    expect(filterSettingsSections([{ rows }], name)).toEqual([{ rows }]);
    expect(filterSettingsSections([{ rows }], inGerman(name), inGerman)).toEqual([{ rows }]);
  });
});
