// What the Studio chat may read and change: every setting of the app on this server, and every
// workflow setting of a project. The server holds the chat to this list whatever its agent asks,
// so what isn't on it is only linked to, and its value isn't shown.
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { STUDIO_PROJECT_FIELDS, type StudioPage } from "@t3tools/contracts/studio";
import type { SettingsPageLink } from "@t3tools/shared/settingsPageLinks";

/**
 * How the chat may change a setting: `now`, at once, with an Undo; `yes`, once the owner says yes
 * on a card; or `link`, not at all: it says where the setting is.
 */
export type StudioWay = "now" | "yes" | "link";

export interface AppSetting {
  /** As its settings page has it, or what it is where the page gives it no title. */
  readonly title: string;
  /** Null for one that no page of the apps has. */
  readonly page: StudioPage | null;
  readonly way: Exclude<StudioWay, "yes">;
  /** Its value can hold a key, an account or an address, so the chat only hears where it is. */
  readonly hidden?: true;
}

const linked = (page: AppSetting["page"], title: string): AppSetting => ({
  title,
  page,
  way: "link",
});
const hidden = (page: AppSetting["page"], title: string): AppSetting => ({
  ...linked(page, title),
  hidden: true,
});
const atOnce = (page: AppSetting["page"], title: string): AppSetting => ({
  title,
  page,
  way: "now",
});

/** The app's settings on this server. Null for what the server notes for itself. */
export const APP_SETTINGS: Readonly<Record<keyof ServerSettings, AppSetting | null>> = {
  // Changed at once.
  defaultModelSelection: atOnce("threads", "Default model"),
  defaultSidebarRowLayout: atOnce("appearance", "Sidebar thread rows"),
  hideTaggedThreads: atOnce(null, "Hide threads with certain tags"),
  hiddenThreadTags: atOnce(null, "Tags of the threads to hide"),

  // Only linked to.
  fallbackModelSelection: linked("threads", "Fallback model"),
  defaultRuntimeMode: linked("threads", "Permissions"),
  sidebarAutoSettleAfterDays: linked("threads", "Auto-settle inactive threads"),
  sidebarAutoSettleKeepPullRequests: linked("threads", "Keep threads with a PR"),
  sidebarAutoSettleOnMerge: linked("threads", "Auto-settle merged threads"),
  snoozeLimitedThreads: linked("threads", "Snooze until limits reset"),
  autoResumeLimitedThreads: linked("threads", "Resume after usage limits"),
  snoozePresets: linked("threads", "Snooze options"),
  responseStreamingMode: linked("threads", "Response streaming"),
  defaultThreadEnvMode: linked("threads", "New threads"),
  addProjectBaseDirectory: linked("threads", "Add project starts in"),
  ghqCloneLayout: linked("threads", "Clone into host folders"),
  textGenerationModelSelection: linked("threads", "Text generation model"),
  threadTitleInstructions: linked("threads", "Thread title instructions"),
  promptSuggestionsEnabled: linked("threads", "Suggest next prompt"),
  projectSettingsOverrides: hidden("threads", "Project defaults and overrides"),

  worktreeCleanup: linked("worktrees", "Worktree cleanup"),
  worktreesDirectory: linked("worktrees", "Worktree location"),
  newWorktreesStartFromOrigin: linked("worktrees", "Start from remote"),
  worktreeSubmodules: linked("worktrees", "Submodules"),
  branchNamingMode: linked("worktrees", "Worktree branch naming"),
  branchNamePrefix: linked("worktrees", "Branch prefix"),
  branchNameInstructions: linked("worktrees", "Branch naming instructions"),

  storageCleanup: linked("maintenance", "Artifacts and logs"),
  enableProviderUpdateChecks: linked("maintenance", "Look for new agent versions"),
  continueThreadsAfterServerUpdate: linked("maintenance", "Continue threads after restarts"),
  keepAwakeWhileAgentsWork: linked("maintenance", "Keep awake while agents work"),
  backgroundActivity: linked("maintenance", "Background activity"),
  automaticGitFetchInterval: linked("maintenance", "Git fetch interval"),
  observability: hidden("diagnostics", "OpenTelemetry export"),

  providerInstances: hidden("providers", "Providers"),
  autoUpdateProviders: linked("providers", "Automatically update provider CLIs"),
  providerHealthRefreshInterval: linked("providers", "Health check interval"),
  idleCompaction: linked("providers", "Compact idle threads"),
  textGenerators: hidden("providers", "Text generators"),
  usageLimitSources: hidden("providers", "Usage sources"),
  usageHistoryRetentionDays: linked(null, "Usage history kept"),
  usagePriceOverrides: linked("usage", "Model prices"),
  usageModelAliases: linked("usage", "Model names in Usage"),
  usageModelFilter: linked(null, "Models shown in Usage"),
  favorites: linked("providers", "Favorite models"),
  providerModelPreferences: linked("providers", "Model list"),

  defaultAutoPull: linked("source-control", "Automatically pull"),
  projectAutoPullOverrides: linked("source-control", "Automatically pull, by project"),
  removeAgentCreditsOnMerge: linked("source-control", "Remove agent credits when merging"),
  pullRequestMergeMethod: linked("source-control", "Default merge method"),
  sourceControlHosts: hidden("source-control", "Source control"),
  offeredSourceControlProviders: linked("source-control", "Source control hosts offered"),
  sourceControlWritingStyle: linked("source-control", "Commit and pull request writing"),
  sourceControlWriterModelSelection: linked("source-control", "Source control writer model"),
  reviewGuidesEnabled: linked("source-control", "Review guides (beta)"),
  reviewGuideModelSelection: linked("source-control", "Review guide model"),
  reviewGuideInstructions: linked("source-control", "Review guide instructions"),

  defaultProjectScripts: hidden("projects", "Actions"),
  projectScriptOverrides: hidden("projects", "Actions, by project"),

  requireConnectDeviceApproval: linked("access", "Require approval for new devices"),
  enablePreviewTunnel: linked("access", "Open its local sites from other devices"),
  environmentIcon: linked("access", "Environment icon"),
  environmentName: linked("access", "Environment name"),
  secretProviders: hidden("secrets", "Secret providers"),

  mcpServers: hidden("tools", "MCP servers"),
  codexMcpToolApprovals: hidden("tools", "MCP tool approvals"),
  eagerMcpServers: hidden("tools", "MCP servers that start with every session"),
  dismissedMcpSignIns: hidden(null, "MCP sign-in notices turned off with Don't ask again"),
  disabledAgentMcpServers: hidden("tools", "MCP servers turned off"),
  disabledSkills: linked(null, "Skills turned off"),

  enableAgentBrowserAccess: linked("browser", "Agent browser access"),
  projectAgentBrowserAccessOverrides: linked("browser", "Agent browser access, by project"),
  allowHeadlessBrowserDownload: linked("browser", "Download the headless browser when needed"),
  allowAgentHtmlRemoteContent: linked("browser", "Agent HTML may load remote content"),

  enableDeviceSupport: linked("devices", "Use devices"),
  enableAgentDeviceAccess: linked("devices", "Agents can use devices"),
  deviceHosts: hidden("devices", "Device sources"),
  easDeviceHosts: hidden("devices", "Device sources"),
  simlockDeviceHosts: hidden("devices", "Device sources"),

  cloudSpeechCredentials: hidden("voice", "Keys for transcription"),
  speechModelId: linked("voice", "Transcription model"),
  speechAcceleration: linked("voice", "Transcription hardware"),
  speechModelUnloadTimeout: linked("voice", "Unload model"),
  speechProjectCustomWords: linked("voice", "Shared dictionary"),
  speechPostProcessingModelSelection: linked("voice", "Cleanup model"),

  workflowsEnabled: linked("labs", "Workflows"),
  workflowSkippedRunsKept: linked("labs", "Skipped runs kept"),
  guestSharingEnabled: linked("labs", "Guest links"),
  threadGroupsEnabled: linked("labs", "Thread groups"),
  backgroundCompactionEnabled: linked("labs", "Background compaction"),
  mcpGatewayEnabled: linked("labs", "MCP gateway"),
  fastWorktreeCheckout: linked("labs", "Fast worktree checkout"),
  deleteOldToolCalls: linked("labs", "Delete old tool calls"),

  defaultTheme: linked("appearance", "Themes"),
  defaultAppearance: linked("appearance", "Color scheme"),

  // Older forms of two settings above, kept for older apps.
  compactIdleThreads: null,
  backgroundActivityProfile: null,

  // No one sets these by hand.
  previousWorktreesDirectories: null,
  agentFeedback: null,
  projectSettingsFolded: null,
  providerDisplayNamesMigrated: null,
  deviceOnboardingCompleted: null,
  githubStarPromptDismissed: null,
  defaultThemeSetAt: null,
  defaultAppearanceSetAt: null,
  defaultSidebarRowLayoutSetAt: null,
};

/** Of the loop's two settings called "Reviewers", the one that says how they take turns. */
export const workflowTitle = ({ key, title }: WorkflowSettingsField) =>
  key === "review_order" ? "Order of the reviewers" : title;

/** Those of them that hold a value for each of some projects, by the projects' ids. */
export const BY_PROJECT: ReadonlySet<string> = new Set<keyof ServerSettings>([
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
]);

/** The app setting `key` names, or undefined for none the chat knows. */
export const appSetting = (key: string): AppSetting | undefined =>
  Object.hasOwn(APP_SETTINGS, key)
    ? (APP_SETTINGS[key as keyof ServerSettings] ?? undefined)
    : undefined;

/**
 * Settings each device keeps for itself, which no server can reach: the chat says so, and links
 * to the page. The title says what is there.
 */
export const DEVICE_SETTINGS: ReadonlyArray<{
  readonly title: string;
  readonly page: StudioPage;
  readonly section?: SettingsPageLink["section"];
}> = [
  {
    title: "Notifications on this device: which threads notify, when, and how they sound",
    page: "general",
    section: "notifications",
  },
  { title: "The look: theme, colors, fonts and text size", page: "appearance" },
  {
    title: "The chats: tool calls, follow-ups, the send shortcut, images, and where links open",
    page: "chat",
  },
  {
    title: "How diffs and pull requests look and open, in the web and desktop apps",
    page: "diffs",
  },
  { title: "How the sidebar sorts and groups threads and projects", page: "general" },
  { title: "Language, time format and confirmations", page: "general" },
  { title: "Microphone, dictation and read aloud", page: "voice" },
];

/** What the owner can ask about that is no setting above, and the page it is on. */
export const OTHER_PAGES: ReadonlyArray<{ readonly title: string; readonly page: StudioPage }> = [
  { title: "Updates of this server, and the servers the app is connected to", page: "connections" },
  { title: "Trusted devices and who else has access", page: "access" },
  { title: "Saved logins of websites", page: "logins" },
  { title: "Scheduled tasks", page: "scheduled-tasks" },
  { title: "The workflow settings of all projects", page: "workflows" },
  { title: "Keyboard shortcuts", page: "keybindings" },
  { title: "Archived threads", page: "archived" },
  { title: "The app's version, its updates and its licenses", page: "about" },
];

/** The workflow settings with fields the chat may change, as `T3.settings` names them. */
export const LOOP_SETTINGS = "loop";

/**
 * How the chat may change `field` of an entry of the settings `name`. A null field is the entry's
 * own on/off switch, which is never the chat's, and neither is a field that needs a confirmation.
 */
export const workflowWay = (
  name: string,
  field: { readonly key: string; readonly confirm: boolean } | null,
): StudioWay =>
  name === LOOP_SETTINGS &&
  field !== null &&
  !field.confirm &&
  Object.hasOwn(STUDIO_PROJECT_FIELDS, field.key)
    ? STUDIO_PROJECT_FIELDS[field.key]!
    : "link";
