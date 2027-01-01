import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { parseSettingsPageHref, settingsPageHref } from "./settingsPageLinks.ts";

const environmentId = EnvironmentId.make("env-1");

describe("settings page links", () => {
  it("opens the page and the project it was written for", () => {
    for (const link of [
      { environmentId, page: "appearance" as const },
      { environmentId, page: "general" as const, section: "notifications" as const },
      { environmentId, page: "workflows" as const, project: "Tail (spin) & co" },
    ]) {
      const href = settingsPageHref(link);
      expect(href).not.toMatch(/[()\s]/);
      expect(parseSettingsPageHref(href)).toEqual(link);
    }
  });

  it("leaves a path that only looks like one alone", () => {
    expect(parseSettingsPageHref("/settings/appearance")).toBeNull();
    expect(parseSettingsPageHref("/settings/nowhere?machine=env-1")).toBeNull();
    expect(parseSettingsPageHref("https://example.com/settings/general?machine=env-1")).toBeNull();
  });
});
