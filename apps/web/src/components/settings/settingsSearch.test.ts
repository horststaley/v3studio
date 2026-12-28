import { describe, expect, it, afterEach, vi } from "vite-plus/test";
import { mSource, type Msg } from "gt-react";
import { NEW_PROVIDER_DEFINITIONS } from "@t3tools/client-runtime/new-provider";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  agentSearchId,
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
  searchSettings,
  settingsNavGroups,
  sourceControlHostSettingsSearchId,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

const env = vi.hoisted(() => ({ isElectron: false }));
afterEach(() => {
  env.isElectron = false;
});
vi.mock("~/env", async (original) => ({
  ...(await original<typeof import("~/env")>()),
  get isElectron() {
    return env.isElectron;
  },
}));

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mSource(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mSource(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
  });

  it("shows Workflows in nav and search only when an environment has workflows on", () => {
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(false, enabled).flatMap((group) => group.paths);
      const searchPaths = searchSettings(
        "workflows",
        filterAvailableSettingsSearchItems({
          hasCloudPublicConfig: false,
          hasEnvironment: true,
          hasProviderSettingsEnvironment: true,
          canManageLocalBackend: false,
          isWslSettingsRowVisible: false,
          hasThreadAutoSettlement: false,
          hasWorkflowEnvironment: enabled,
        }),
      ).map((item) => item.to);
      expect(navPaths.includes("/settings/workflows")).toBe(enabled);
      expect(searchPaths.includes("/settings/workflows")).toBe(enabled);
    }
  });
  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
    expect(ids("display")).toEqual(
      expect.arrayContaining(["usage-limits-show-used", "language", "time-format"]),
    );
    expect(ids("updates")).toEqual(
      expect.arrayContaining(["provider-update-checks", "continue-threads-after-server-update"]),
    );
    expect(ids("opening threads")).toEqual(["open-threads-at-last-user-message"]);
    expect(ids("checkouts")).toContain("project-overview");
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "t3-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds T3 Connect in a build with its config before the user starts it", () => {
    env.isElectron = true;
    const ids = (hasCloudBuildConfig: boolean) =>
      searchSettings(
        "t3 connect",
        filterAvailableSettingsSearchItems({
          hasCloudPublicConfig: false,
          hasCloudBuildConfig,
          hasEnvironment: true,
          hasProviderSettingsEnvironment: true,
          canManageLocalBackend: true,
          isWslSettingsRowVisible: false,
          hasThreadAutoSettlement: false,
        }),
      ).map((item) => item.id);
    for (const id of ["t3-connect", "host-request-notifications"]) {
      expect(ids(false)).not.toContain(id);
      expect(ids(true)).toContain(id);
    }
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
      hasPrimaryEnvironment: true,
      managedTunnelActive: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    expect(blockedInAllScope).toEqual(["worktree-fast-checkout"]);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });

  it("finds every agent and code host by name, also one its page keeps behind More", () => {
    for (const { driverKind, label } of NEW_PROVIDER_DEFINITIONS) {
      expect(searchSettings(label).map((item) => item.id)).toContain(agentSearchId(driverKind));
    }
    for (const { kind, label } of sourceControlClients.definitions) {
      expect(searchSettings(label).map((item) => item.id)).toContain(
        sourceControlHostSettingsSearchId(kind),
      );
    }
  });

  it.each([
    ["provider update checks", "provider-update-checks"],
    ["hold webhooks while offline", "hold-webhooks-while-offline"],
    ["preview tunnel", "preview-tunnel"],
    ["open local servers elsewhere", "preview-tunnel"],
    ["connect from any network", "t3-connect"],
    ["read and act", "pull-request-routing"],
    ["static prefix", "worktree-branch-naming"],
    ["Connect from anywhere", "t3-connect"],
    ["See pull requests", "pull-request-routing"],
    ["See and change them", "pull-request-routing"],
    ["Always the same prefix", "worktree-branch-naming"],
    ["A prefix that fits the work", "worktree-branch-naming"],
    ["As the repository says", "worktree-submodules"],
    ["Only the repository's own", "worktree-submodules"],
  ])("finds a renamed setting by its old name and by the words on it: %s", (query, id) => {
    // T3 Connect's own row is in the desktop app only.
    env.isElectron = true;
    expect(searchSettings(query)[0]?.id).toBe(id);
  });

  it.each([
    ["Same as other projects", "storage-worktrees"],
    ["Inherit", "storage-worktrees"],
    ["All", "worktree-submodules"],
    ["None", "worktree-submodules"],
    ["Inherit", "worktree-submodules"],
    ["Recursive", "worktree-submodules"],
    ["Top level only", "worktree-submodules"],
    ["Skip", "worktree-submodules"],
    ["Semantic prefix", "worktree-branch-naming"],
    ["Read PRs", "pull-request-routing"],
    ["Pull request routing", "pull-request-routing"],
    ["Managed tunnel", "t3-connect"],
    ["Delete old rotated logs", "storage-artifacts"],
  ])("finds a setting by the old and new names of its choices: %s", (query, id) => {
    env.isElectron = true;
    expect(searchSettings(query).map((item) => item.id)).toContain(id);
  });
});
