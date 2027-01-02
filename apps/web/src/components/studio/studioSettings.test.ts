// The Studio chat speaks of each setting as its page does. The server can't read the pages' own
// words, which are translated, so it has a list of its own; this holds the two equal.
import { idleCompactionModeLabel } from "@t3tools/client-runtime/contract-labels";
import { IdleCompactionMode, ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import { mSource, type Msg } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { APP_SETTINGS } from "../../../../server/src/studio/settingsList.ts";
import { appWords } from "../../../../server/src/studio/settingsWords.ts";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { APPEARANCE_OPTIONS } from "../CommandPaletteThemeItems";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "../EnvironmentMachineIcon";
import { BRANCH_NAMING_MODE_LABELS } from "../settings/BranchNamingSettings";
import { formatValue } from "../settings/SettingInheritance";
import { RESPONSE_STREAMING_MODE_LABELS } from "../settings/SettingsPanels";
import { searchSettings } from "../settings/settingsSearch";
import { UNLOAD_LABELS } from "../settings/VoiceSettingsPanel";

type Key = keyof ServerSettings;
const shown = Object.entries(APP_SETTINGS).flatMap(([key, setting]) =>
  setting === null ? [] : [{ key: key as Key, ...setting }],
);

/** Settings with a page that the settings' index doesn't have by their title, and why. */
const NOT_IN_THE_INDEX: Partial<Record<Key, string>> = {
  branchNamePrefix: "a row under Worktree branch naming",
  branchNameInstructions: "a row under Worktree branch naming",
  environmentName: "a dialog of the environment, with no title for the setting",
  favorites: "a star beside each model",
  providerModelPreferences: "the list of an account's models",
  usagePriceOverrides: "the Usage page isn't in the index",
  usageModelAliases: "a column of Model prices on the Usage page",
  projectAutoPullOverrides: "the projects' own values of Automatically pull",
  projectAgentBrowserAccessOverrides: "the projects' own values of Agent browser access",
  projectScriptOverrides: "the projects' own Actions",
  offeredSourceControlProviders: "the hosts that Source control offers",
  codexMcpToolApprovals: "a list under MCP servers",
  eagerMcpServers: "a switch of each MCP server",
  disabledAgentMcpServers: "a switch of each MCP server",
  cloudSpeechCredentials: "a row of each speech provider",
  speechModelId: "its row says Model, under Transcription",
  speechAcceleration: "its row says Hardware, under Transcription",
  speechModelUnloadTimeout: "its row shares the index's entry of Hardware",
  speechProjectCustomWords: "the index has it under the project's dictionary",
};

/** What the pages call each choice of a setting. */
const CHOICES: Partial<Record<Key, Readonly<Record<string, string | Msg>>>> = {
  defaultRuntimeMode: Object.fromEntries(
    Object.entries(runtimeModeConfig).map(([mode, { label }]) => [mode, label]),
  ),
  responseStreamingMode: RESPONSE_STREAMING_MODE_LABELS,
  branchNamingMode: BRANCH_NAMING_MODE_LABELS,
  idleCompaction: Object.fromEntries(
    IdleCompactionMode.literals.map((mode) => [mode, idleCompactionModeLabel(mode)]),
  ),
  environmentIcon: ENVIRONMENT_MACHINE_KIND_LABELS,
  defaultAppearance: Object.fromEntries(APPEARANCE_OPTIONS.map(({ mode, label }) => [mode, label])),
  speechModelUnloadTimeout: UNLOAD_LABELS,
  // Written in the row itself.
  speechAcceleration: { auto: "Auto", cpu: "CPU" },
};

/** The fixed values a setting can have. */
const choicesOf = (ast: SchemaAST.AST): ReadonlyArray<string | null> =>
  ast._tag === "Union"
    ? ast.types.flatMap(choicesOf)
    : ast._tag === "Literal" && typeof ast.literal === "string"
      ? [ast.literal]
      : ast._tag === "Null"
        ? [null]
        : [];

describe("the settings the Studio chat speaks of", () => {
  it("have the title and the page that the settings' own index gives them", () => {
    const missing = shown.flatMap(({ key, title, page }) =>
      page === null ||
      searchSettings(title).some(
        (row) => mSource(row.title) === title && row.to === `/settings/${page}`,
      )
        ? []
        : [key],
    );
    expect(missing.toSorted()).toEqual(Object.keys(NOT_IN_THE_INDEX).toSorted());
  });

  it("have each of their choices, and the lack of one, in the words of their pages", () => {
    for (const { key, page: path, hidden } of shown) {
      if (path === null || hidden) continue;
      for (const choice of choicesOf(Schema.toType(ServerSettings.fields[key]).ast)) {
        if (choice === "") continue;
        const label = choice === null ? undefined : CHOICES[key]?.[choice];
        const page = label === undefined ? formatValue(key, choice) : mSource(label);
        // The pages say of most only that they aren't set, where the chat says what holds then.
        if (page === "Not set") continue;
        // A choice that the pages have no words for comes back as it is kept.
        expect(page, `${key}: ${choice}`).not.toBe(choice);
        expect(appWords([], key, choice), `${key}: ${choice}`).toBe(page);
      }
    }
    for (const profile of ["balanced", "performance", "battery-saver", "custom"]) {
      const value = { schemaVersion: 1, profile, overrides: {} };
      expect(appWords([], "backgroundActivity", value)).toBe(
        formatValue("backgroundActivity", value),
      );
    }
    for (const mode of ["repo_conventions", "conventional_commits", "custom"]) {
      const value = { mode, customInstructions: "", followChangeRequestTemplates: true };
      expect(appWords([], "sourceControlWritingStyle", value)).toBe(
        `${formatValue("sourceControlWritingStyle", value)}. Follow pull request templates: On`,
      );
    }
    for (const value of [true, false]) {
      expect(appWords([], "defaultAutoPull", value)).toBe(formatValue("defaultAutoPull", value));
    }
    for (const days of [1, 7, null]) {
      expect(appWords([], "sidebarAutoSettleAfterDays", days)).toBe(
        formatValue("sidebarAutoSettleAfterDays", days),
      );
    }
  });
});
