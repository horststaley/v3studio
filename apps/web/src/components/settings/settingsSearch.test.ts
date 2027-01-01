import { describe, expect, it, afterEach, vi } from "vite-plus/test";
import { mSource, type Msg } from "gt-react";
import { NEW_PROVIDER_DEFINITIONS } from "@t3tools/client-runtime/new-provider";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { StudioPage } from "@t3tools/contracts/studio";
import { SETTINGS_PAGE_NAMES } from "@t3tools/shared/settingsPageLinks";
import germanTexts from "../../i18n/translations/de.json";
import englishTexts from "../../i18n/translations/en.json";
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

const german = new Map(
  Object.entries(englishTexts).map(([key, text]) => [
    text,
    (germanTexts as Record<string, unknown>)[key],
  ]),
);
const inGerman = (message: string | Msg) => {
  const text = german.get(mSource(message));
  return typeof text === "string" ? text : mSource(message);
};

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

  // Every setting and choice that got a new name, by the old one and the new one.
  it.each(
    Object.entries({
      "provider-update-checks": ["Provider update checks", "Look for new agent versions"],
      "hold-webhooks-while-offline": [
        "Hold webhooks while offline",
        "Keep webhooks while it's off",
      ],
      "t3-connect": [
        "Managed tunnel",
        "Connect from any network",
        "Connect from anywhere",
        "From any network, through T3 Connect",
      ],
      "preview-tunnel": [
        "Preview tunnel",
        "Open local servers elsewhere",
        "Open its local sites from other devices",
        "Such as a page an agent is building",
      ],
      "storage-artifacts": ["Delete old rotated logs", "Delete old logs"],
      "storage-worktrees": ["Inherit", "Same as other projects"],
      "new-threads": ["Inherit", "As the repository says"],
      "worktree-submodules": [
        "Inherit",
        "As the repository says",
        "Recursive",
        "All",
        "Top level only",
        "Only the repository's own",
        "Skip",
        "None",
      ],
      "worktree-branch-naming": [
        "Static prefix",
        "Always the same prefix",
        "Semantic prefix",
        "A prefix that fits the work",
      ],
      "pull-request-routing": [
        "Pull request routing",
        "Pull request sharing",
        "Read PRs",
        "See pull requests",
        "Read and act",
        "See and change them",
      ],
      "source-control": ["Other hosts", "More code hosts"],
      providers: ["More agents"],
    }).flatMap(([id, names]) => names.map((name) => ({ id, name }))),
  )("finds $id by $name", ({ id, name }) => {
    // T3 Connect's own row is in the desktop app only.
    env.isElectron = true;
    expect(searchSettings(name).map((item) => item.id)).toContain(id);
    expect(searchSettings(inGerman(name), undefined, inGerman).map((item) => item.id)).toContain(
      id,
    );
  });
});

it("calls each page what the Studio chat's links to it do", () => {
  for (const page of StudioPage.literals) {
    if (page === "usage") continue;
    expect(mSource(SETTINGS_SECTION_LABELS[`/settings/${page}`]), page).toBe(
      SETTINGS_PAGE_NAMES[page],
    );
  }
});

it("has no page that the Studio chat can't link to, but the desktop app's own", () => {
  const linked: ReadonlyArray<string> = StudioPage.literals.map((page) => `/settings/${page}`);
  expect(Object.keys(SETTINGS_SECTION_LABELS).filter((path) => !linked.includes(path))).toEqual([
    "/settings/snap-shot",
  ]);
});
