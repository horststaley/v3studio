import { hasCloudPublicConfig } from "../cloud/connectStart";
import { overflowNavigationTabs } from "../layout/workspace/navigation-tab-order";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "../layout/workspace/navigation-tabs";
import { currentWorkspaceSelections } from "../layout/workspace/workspace-selection-store";
import { rememberedSettingsPage } from "../layout/workspace/workspace-tab-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { EmptyState } from "../../components/ui/EmptyState";
import { useAuth, useUser } from "@clerk/expo";
import { useNavigationState, useNavigation } from "@react-navigation/native";
import { use, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection, SettingsSidebarContext } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";
import type { SettingsPageTarget } from "./components/settings-page-targets";
import {
  useSettingsEnvironmentMenu,
  SettingsEnvironmentFilterPills,
} from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { NAMED_SETTINGS, filterSettingsSections, type SettingsSearchRow } from "./settings-search";
import { usePaneRole } from "../../components/ui/Pane";
import { useGT, useMessages } from "gt-react-native";
import { openAccount } from "../layout/account-presentation";
import { useCloseFloatingSidebar } from "../layout/useSidebarToggle";
import { useWorkspaceMenusInPage } from "../layout/workspace/useSystemWorkspaceTabBar";
import { useAndroidFloatingTabs } from "./appearance/AppearancePreferencesProvider";
import { openSettings } from "./settings-navigation";
import { settingsConnections } from "./SettingsRouteScreen.logic";
import { workflowPushSupported } from "../needs-you/WorkflowPushCoordinator";
import { useStudioChat } from "../studio/useStudioChat";
import { useWorkflowSettingsOpener } from "../workflows/useWorkflowSettingsOpener";

export function SettingsRouteScreen() {
  const list = useSettingsListPlacement();
  return <SettingsListScreen sidebar={list.sidebar} selected={list.selected} />;
}

/** The Settings list inside a workspace shell that draws its bar, title and search itself. */
export function WorkspaceSettingsList() {
  const list = useSettingsListPlacement();
  return (
    <SettingsSidebarContext value={list.sidebar ? { selected: list.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsListContent />
      </View>
    </SettingsSidebarContext>
  );
}

function useSettingsListPlacement() {
  const sidebar = usePaneRole() === "sidebar";
  // The page open beside the list: the route right above the Settings tab's route. While
  // another tab is open this list stays mounted, hidden, and must keep showing the page Settings
  // reopens on; otherwise returning shows it unselected for a frame before the page arrives.
  const selected = useNavigationState((state) => {
    const list = state.routes.findIndex((route) => route.name === "Settings");
    return list < 0
      ? rememberedSettingsPage(currentWorkspaceSelections())
      : (state.routes[list + 1]?.name ?? null);
  });
  return { sidebar, selected };
}

function SettingsListContent() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsRouteScreen /> : <LocalSettingsRouteScreen />;
}

export function SettingsListScreen(props: {
  readonly sidebar: boolean;
  readonly selected: string | null;
}) {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const settingsQuery = useWorkspaceTabsSelector((state) => state.tabs.settings.query);
  const environmentMenu = useSettingsEnvironmentMenu();
  return (
    <SettingsSidebarContext value={props.sidebar ? { selected: props.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsScreen
          title={gt`Settings`}
          workspaceRoot={props.sidebar}
          menus={[environmentMenu]}
          search={
            workspace
              ? {
                  value: settingsQuery ?? "",
                  onChangeText: (query) =>
                    workspace.dispatch({ type: "query", tab: "settings", query }),
                  placeholder: gt`Search settings`,
                }
              : undefined
          }
        >
          <SettingsListContent />
        </SettingsScreen>
      </View>
    </SettingsSidebarContext>
  );
}

type SettingsListRow = ComponentProps<typeof SettingsRow> & SettingsSearchRow;

interface SettingsListSection {
  readonly title?: string;
  readonly rows: readonly SettingsListRow[];
}

function ConfiguredSettingsRouteScreen() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const accountLabel = !isLoaded
    ? gt`Checking`
    : !isSignedIn
      ? gt`Sign in`
      : (user?.primaryEmailAddress?.emailAddress ?? gt`Signed in`);
  const connections = useConnectionRows({
    id: "account",
    icon: "person.crop.circle",
    label: gt`T3 Account`,
    value: accountLabel,
    disabled: !isLoaded,
    onPress: openAccount,
  });

  return <SettingsList connections={connections} />;
}

function LocalSettingsRouteScreen() {
  return <SettingsList connections={useConnectionRows()} />;
}

/** `account` is T3 Connect's own row, so only a build with it configured passes one. */
function useConnectionRows(account?: SettingsListRow): SettingsListRow[] {
  const gt = useGT();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const rows = {
    account,
    SettingsEnvironments: {
      id: "SettingsEnvironments",
      icon: "desktopcomputer",
      label: gt`Environments`,
      value: `${Object.keys(savedConnectionsById).length}`,
      valuePosition: "trailing",
      target: "SettingsEnvironments",
    },
    SettingsAccess: {
      id: "SettingsAccess",
      icon: "person.2",
      label: gt`Sharing & access`,
      disabled: Object.keys(savedConnectionsById).length === 0,
      target: "SettingsAccess",
    },
    SettingsNotifications: {
      id: "SettingsNotifications",
      icon: "bell.badge",
      label: gt`Notifications`,
      target: "SettingsNotifications",
    },
  } satisfies Record<string, SettingsListRow | undefined>;
  return settingsConnections({
    cloudConfigured: account !== undefined,
    workflowPush: workflowPushSupported(),
  }).flatMap((id) => rows[id] ?? []);
}

function SettingsList(props: { readonly connections: readonly SettingsListRow[] }) {
  const gt = useGT();
  const m = useMessages();
  // UIKit's scroll-edge material takes the scroll view's own color; like the chat list, match
  // the sidebar's surface so the bar doesn't darken over content at rest.
  // Grouped cards only lift off the screen surface; the drawer is as dark as they are.
  const listSurface = use(SettingsSidebarContext) ? "bg-drawer" : "bg-screen";
  const insets = useSafeAreaInsets();
  // UIKit insets the scroll view by its column's safe area, which this context can report as 0.
  const bottomSafeArea = useNativeColumnLayoutMetrics()?.safeArea.bottom ?? insets.bottom;
  const workspace = useWorkspaceTabControls();
  const query = useWorkspaceTabsSelector((state) => state.tabs.settings.query) ?? "";
  const menusInPage = useWorkspaceMenusInPage();
  const overflowRows = useOverflowRows();
  const indexSections = useSettingsIndexSections(
    // The Workflows tab is listed above the pages then, so its settings need a name of their own.
    overflowRows.some(({ id }) => id === "workflows") ? gt`Workflow settings` : gt`Workflows`,
  );
  const namedRows = useNamedRows();
  const studioRows = useStudioRows();
  const sections = filterSettingsSections(
    [
      { rows: studioRows },
      { rows: overflowRows },
      { title: gt`Connections`, rows: props.connections },
      ...indexSections,
      ...(query.trim() ? [{ rows: namedRows }] : []),
    ],
    query,
    m,
  );

  return (
    <View collapsable={false} className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        className={`flex-1 ${listSurface}`}
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{
          // The workspace's clearance keeps the last row above its search field and keyboard.
          paddingBottom:
            Platform.OS === "ios"
              ? Math.max(Math.max(bottomSafeArea, 18) + 18, workspace?.bottomClearance ?? 0) -
                bottomSafeArea
              : Math.max(Math.max(insets.bottom, 18) + 18, workspace?.bottomClearance ?? 0),
        }}
      >
        {menusInPage ? <SettingsEnvironmentFilterPills /> : null}
        {sections.length ? (
          sections.map((section, index) => (
            <SettingsSection key={section.title ?? `untitled-${index}`} title={section.title}>
              {section.rows.map(({ id, ...row }) => (
                <SettingsRow key={id} {...row} />
              ))}
            </SettingsSection>
          ))
        ) : (
          <EmptyState
            variant="plain"
            title={gt`No results`}
            detail={gt`No settings match “${{ query: query.trim() }}”.`}
          />
        )}
      </ScrollView>
    </View>
  );
}

function useSettingsIndexSections(workflowSettingsLabel: string): SettingsListSection[] {
  const gt = useGT();
  const navigation = useNavigation();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const noServerTargets = selectedTargets.length === 0;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const scopedProjectMembers =
    selectedProject?.members
      .map((member) => member.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const projectLabel =
    selectedProject && scopedProjectMembers.length > 0
      ? deriveProjectGroupLabel({
          groupKey: selectedProject.key,
          representative: scopedProjectMembers[0]!,
          members: scopedProjectMembers,
        })
      : (selectedProject?.label ?? gt`Unavailable project`);
  const page = (
    target: SettingsPageTarget,
    icon: SettingsListRow["icon"],
    label: string,
    extra?: Pick<SettingsListRow, "disabled" | "value">,
  ): SettingsListRow => ({ id: target, icon, label, target, ...extra });
  const serverPage = (target: SettingsPageTarget, icon: SettingsListRow["icon"], label: string) =>
    page(target, icon, label, { disabled: noServerTargets });
  const openWorkflowSettings = useWorkflowSettingsOpener((environmentId) =>
    openSettings(navigation, "WorkflowSettings", { environmentId }),
  );
  // The same pages and groups as Settings on web, minus what mobile has no setting for.
  return [
    {
      rows: [
        page("SettingsOrganization", "gearshape", gt`General`),
        page("SettingsAppearance", "paintbrush", gt`Appearance`),
        page("SettingsThreadRows", "text.alignleft", gt`Thread rows`),
        page("SettingsFollowUp", "bubble.left.and.bubble.right", gt`Chat`),
        page("SettingsNavigation", "line.3.horizontal", gt`Navigation tabs`),
        page("SettingsKeyboard", "keyboard", gt`Keyboard`),
        page("SettingsVoice", "mic", gt`Voice`),
      ],
    },
    {
      title: gt`Agents`,
      rows: [
        serverPage("SettingsProviderAccounts", "person.crop.circle", gt`Providers`),
        serverPage("SettingsThreads", "text.bubble", gt`Threads`),
        page("SettingsScheduledTasks", "clock", gt`Scheduled tasks`),
        ...(openWorkflowSettings === null
          ? []
          : [
              {
                id: "WorkflowSettings",
                icon: NAVIGATION_TAB_ICONS.workflows,
                label: workflowSettingsLabel,
                opens: "WorkflowSettings" as const,
                onPress: openWorkflowSettings,
              },
            ]),
        serverPage("SettingsTools", "wrench.and.screwdriver", gt`Tools`),
        serverPage(
          "SettingsLogins",
          "key",
          gt({ context: "noun, settings page of saved logins" })`Logins`,
        ),
      ],
    },
    {
      title: gt`Code`,
      rows: [
        page(
          "SettingsProjectOverview",
          "folder",
          gt`Projects`,
          selectedProjectKey !== null ? { value: projectLabel } : undefined,
        ),
        serverPage(
          "SettingsEnvironmentSourceControl",
          "arrow.triangle.branch",
          gt`Source control & issues`,
        ),
        serverPage("SettingsWorktrees", "square.on.square", gt`Worktrees`),
      ],
    },
    {
      rows: [
        serverPage("SettingsEnvironmentMaintenance", "arrow.clockwise", gt`Maintenance`),
        page("SettingsLabs", "flask", gt`Labs`),
        page("SettingsAbout", "info.circle", gt`About`),
        page("SettingsArchive", "archivebox", gt`Archive`),
      ],
    },
  ];
}

/** The chat about settings, above them: one of each server that has it. */
function useStudioRows(): SettingsListRow[] {
  const gt = useGT();
  const closeFloatingSidebar = useCloseFloatingSidebar();
  const { servers, opening, open } = useStudioChat();
  return servers.map(({ environmentId, label }) => ({
    id: `studio:${environmentId}`,
    icon: "ellipsis.bubble",
    label: gt({ context: "name of the chat that changes settings" })`Studio`,
    value: opening === environmentId ? gt`Opening…` : servers.length > 1 ? label : undefined,
    disabled: opening !== null,
    onPress: () => {
      closeFloatingSidebar();
      void open(environmentId);
    },
  }));
}

function useNamedRows(): SettingsListRow[] {
  const gt = useGT();
  const navigation = useNavigation();
  const closeFloatingSidebar = useCloseFloatingSidebar();
  const { selectedTargets, selectedProjectKey, selectProject } = useSettingsEnvironmentFilter();
  return NAMED_SETTINGS.map(({ page, find, ...row }) => ({
    ...row,
    icon: page === "SettingsProviderAccounts" ? "person.crop.circle" : "arrow.triangle.branch",
    value: page === "SettingsProviderAccounts" ? gt`Providers` : gt`Source control & issues`,
    disabled: selectedTargets.length === 0,
    onPress: () => {
      // The page lists code hosts only while no project is chosen.
      if (page === "SettingsEnvironmentSourceControl" && selectedProjectKey !== null) {
        selectProject(null);
      }
      closeFloatingSidebar();
      openSettings(navigation, page, { find });
    },
  }));
}

function useOverflowRows(): SettingsListRow[] {
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const { layout } = useAdaptiveWorkspaceLayout();
  const floatingTabs = useAndroidFloatingTabs();
  // Android's side rail holds every section; its floating bar, like the phone's, holds four.
  const rail = Platform.OS === "android" && layout.usesSplitView && !floatingTabs;
  const tabs = rail ? [] : overflowNavigationTabs(order, hidden);
  const selectTab = useSelectWorkspaceTab();
  return tabs.map((tab) => ({
    id: tab,
    icon: NAVIGATION_TAB_ICONS[tab],
    label: m(WORKSPACE_TAB_LABELS[tab]),
    onPress: () => selectTab(tab),
  }));
}
