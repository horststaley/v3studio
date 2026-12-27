import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { buildHasIosPush } from "./src/features/agent-awareness/iosPushEntitlement";
import { settingsConnections } from "./src/features/settings/SettingsRouteScreen.logic";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  // app.config.ts copies these into process.env, which would turn an undefined into "undefined".
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "T3CODE_ANDROID_VERSION_CODE",
        "T3CODE_APPLE_TEAM_ID",
        "T3CODE_IOS_BUILD_NUMBER",
        "T3CODE_IOS_PERSONAL_TEAM",
        "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
      ].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "io.github.horststaley.v3studio"],
  ["production", "io.github.horststaley.v3studio"],
])("uses the fork's iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Claiming upstream's hosted app would make the OS fetch its association files on install.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).not.toContain(`applinks:${host}`);
  expect(config.android?.intentFilters ?? []).toEqual([]);
});

it("leaves the Android versionCode to Expo unless a build sets one", async () => {
  expect((await loadConfig("production")).android?.versionCode).toBeUndefined();
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "29745360");
  expect((await loadConfig("production")).android?.versionCode).toBe(29745360);
});

it.each(["0", "1.5", "01", "abc", "2100000001"])(
  "rejects T3CODE_ANDROID_VERSION_CODE=%j",
  async (value) => {
    vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", value);
    await expect(loadConfig("production")).rejects.toThrow(
      "T3CODE_ANDROID_VERSION_CODE must be a whole number from 1 to 2100000000.",
    );
  },
);

it("leaves the iOS build number to Expo unless a build sets one", async () => {
  expect((await loadConfig("production")).ios?.buildNumber).toBeUndefined();
  vi.stubEnv("T3CODE_IOS_BUILD_NUMBER", "1766200000");
  expect((await loadConfig("production")).ios?.buildNumber).toBe("1766200000");
});

it.each(["0", "1.5", "01", "abc", "2147483648"])(
  "rejects T3CODE_IOS_BUILD_NUMBER=%j",
  async (value) => {
    vi.stubEnv("T3CODE_IOS_BUILD_NUMBER", value);
    await expect(loadConfig("production")).rejects.toThrow(
      "T3CODE_IOS_BUILD_NUMBER must be a whole number from 1 to 2147483647.",
    );
  },
);

it("names no upstream Apple team, EAS project or owner", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas).toBeUndefined();
});

it("uses the Apple team a build names, except in a Personal Team build", async () => {
  vi.stubEnv("T3CODE_APPLE_TEAM_ID", "ABCDE12345");
  expect((await loadConfig("production")).ios?.appleTeamId).toBe("ABCDE12345");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.v3studio");
  expect((await loadConfig("production")).ios?.appleTeamId).toBeUndefined();
});

it("lists Notifications in Settings only in builds that can get workflow notifications", async () => {
  const connections = async (platform: string) => {
    const extra = (await loadConfig("production")).extra;
    return settingsConnections({
      cloudConfigured: extra?.clerk.publishableKey !== null,
      workflowPush: buildHasIosPush(platform, extra),
    });
  };
  expect(await connections("ios")).toEqual([
    "SettingsEnvironments",
    "SettingsAccess",
    "SettingsNotifications",
  ]);
  expect(await connections("android")).toEqual(["SettingsEnvironments", "SettingsAccess"]);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.v3studio");
  expect(await connections("ios")).toEqual(["SettingsEnvironments", "SettingsAccess"]);
});

it.each(["abcde12345", "ABCDE1234", "ABCDE-1234"])(
  "rejects T3CODE_APPLE_TEAM_ID=%j",
  async (value) => {
    vi.stubEnv("T3CODE_APPLE_TEAM_ID", value);
    await expect(loadConfig("production")).rejects.toThrow(
      "T3CODE_APPLE_TEAM_ID must be a 10-character Apple team ID such as ABCDE12345.",
    );
  },
);

it.each(["development", "preview", "production"])(
  "discards ML Kit's usage log unsent for APP_VARIANT=%j",
  async (variant) => {
    const config = await loadConfig(variant);
    expect(config.plugins).toContain("./plugins/withAndroidNoDatatransportUpload.cjs");
  },
);

it.each(["development", "preview", "production"])(
  "lets Kotlin read ML Kit's speech library without Clerk for APP_VARIANT=%j",
  async (variant) => {
    const config = await loadConfig(variant);
    expect(config.plugins).toContain("./plugins/withAndroidKotlinMetadataCheck.cjs");
  },
);
