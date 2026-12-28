import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  issueProjectChoiceKey,
  issueProjectChoices,
  issueSearchQuery,
  issueTrackerName,
} from "@t3tools/client-runtime/issue-list";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import {
  newTicketTargets,
  type TicketGroupView,
} from "@t3tools/client-runtime/state/project-tickets";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { NO_PROJECT_ID } from "@t3tools/contracts/issue";
import type { ProjectTicket } from "@t3tools/contracts/projectTickets";
import { formatCount } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Platform, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar, listSearchMode } from "../../components/ui/AppBar";
import type { AppBarSearch } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useSearchToolbarInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects } from "../../state/entities";
import { issueEnvironment, refreshIssueLists, useProjectTickets } from "../../state/issues";
import { environmentPresentations } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useProjectsInSidebarOrder } from "../home/projects-in-sidebar-order";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { usePullRequestConnected } from "../pull-requests/usePullRequestConnected";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ticketFiltersFamily, ticketFiltersKey } from "./issueListFilters";
import { issueCommandError } from "./issuePresentation";
import { ProjectTicketRow, TicketGroupHeading } from "./ProjectTicketRow";
import { useRememberTicketsProject, type ProjectTicketsParams } from "./projectTicketsNavigation";

type TicketListItem =
  | { readonly kind: "group"; readonly key: string; readonly group: TicketGroupView }
  | { readonly kind: "ticket"; readonly key: string; readonly ticket: ProjectTicket }
  | { readonly kind: "more"; readonly key: string; readonly group: TicketGroupView };

function ticketListItems(groups: ReadonlyArray<TicketGroupView>): ReadonlyArray<TicketListItem> {
  return groups.flatMap((group): ReadonlyArray<TicketListItem> => {
    const name = group.state.name;
    const heading = { kind: "group", key: `group ${name}`, group } as const;
    if (!group.open) return [heading];
    return [
      heading,
      ...group.tickets.map((ticket) => ({
        kind: "ticket" as const,
        key: `${name} ${issueEntryKey(ticket)}`,
        ticket,
      })),
      ...(group.more === null && !group.loading
        ? []
        : [{ kind: "more" as const, key: `more ${name}`, group }]),
    ];
  });
}

/** One project's tickets, a section per state. */
export function ProjectTicketsRouteScreen({ route }: StaticScreenProps<ProjectTicketsParams>) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const { params } = route;
  const environmentId = EnvironmentId.make(params.environmentId);
  const projectId = ProjectId.make(params.projectId);
  const projectKey = ticketFiltersKey(params);
  const { themeAppearance } = useAppearancePreferences();
  const [typed, setTyped] = useState("");
  const query = useDebouncedValue(issueSearchQuery(typed), 300);
  const { labels } = useAtomValue(ticketFiltersFamily(projectKey));
  const view = useProjectTickets({
    environmentId,
    input: {
      projectId,
      ...(params.host === undefined ? {} : { host: params.host }),
      ...(query === "" ? {} : { query }),
      ...(labels.length === 0 ? {} : { labels }),
    },
  });
  const { answer } = view;
  const [pulled, setPulled] = useState(false);
  if (pulled && !view.isPending) setPulled(false);
  useRememberTicketsProject(params);
  const refreshShown = useEffectEvent(() => {
    if (answer !== null && !view.isPending) view.refresh("background");
  });
  const focused = useIsFocused();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the tickets again on the server when the page comes back into view
  useEffect(() => {
    if (focused) refreshShown();
  }, [focused]);

  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const environments = useWorkspaceEnvironments();
  const projects = useProjects();
  const choices = useProjectsInSidebarOrder(
    issueProjectChoices(projects, {
      environmentLabels: new Map(
        environments.map((environment) => [
          environment.environmentId,
          environment.environmentLabel,
        ]),
      ),
      servesIssues: (id) => configs.get(id)?.environment.capabilities.projectTickets === true,
    }),
  );
  const project = projects.find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const title =
    projectId === NO_PROJECT_ID
      ? gt`No project`
      : (project?.title ?? answer?.projectTitle ?? gt`Unknown project`);
  const projectHost = project?.repositoryIdentity?.canonicalKey.split("/")[0]?.toLowerCase();
  const showsRuns = configs.get(environmentId)?.settings.workflowsEnabled === true;

  const connected = usePullRequestConnected(params.environmentId);
  const allowed = useAtomValue(issueEnvironment.setState.permissionAtom(environmentId));
  const canWrite = connected && allowed;
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const moveTo = async (ticket: ProjectTicket, state: string) => {
    const failure = issueCommandError(
      await setState({
        environmentId,
        input: {
          projectId: ticket.projectId,
          tracker: ticket.tracker,
          host: ticket.host,
          scope: ticket.scope,
          key: ticket.key,
          state,
        },
      }),
      m,
    );
    if (failure === null) refreshIssueLists(environmentId);
    else Dialog.alert(gt`The state could not be changed`, failure);
  };
  const openTicket = (ticket: ProjectTicket) =>
    navigation.dispatch(
      StackActions.push("Issue", {
        environmentId: params.environmentId,
        projectId: ticket.projectId,
        tracker: ticket.tracker,
        host: ticket.host,
        scope: ticket.scope,
        issueKey: ticket.key,
        initialSummary: ticket,
      }),
    );
  /** The project's own git host opens in the app; a pull request elsewhere opens on the web. */
  const opensInApp = ({ pullRequest }: ProjectTicket) =>
    pullRequest !== null && pullRequest.host.toLowerCase() === projectHost;
  const openPullRequest = (ticket: ProjectTicket) => {
    const { pullRequest } = ticket;
    if (pullRequest === null) return;
    if (opensInApp(ticket))
      navigation.dispatch(
        StackActions.push("PullRequest", {
          environmentId: params.environmentId,
          projectId: ticket.projectId,
          repository: pullRequest.repository,
          number: pullRequest.number,
          host: pullRequest.host,
        }),
      );
    else if (pullRequest.url !== null) void tryOpenWebLink(pullRequest.url);
  };

  const targets = answer === null || !canWrite ? [] : newTicketTargets(environmentId, answer);
  const newTicket = () => navigation.navigate("IssueNew", { targets });
  const filtered = query !== "" || labels.length > 0;
  const hasTickets = view.groups.some((group) => group.count > 0 || group.more !== null);
  // A state the filter leaves empty says nothing; without one, it says the state is there.
  const groups = filtered
    ? view.groups.filter((group) => group.count > 0 || group.more !== null)
    : view.groups;
  const states = canWrite ? view.groups.map((group) => group.state) : [];
  const items = hasTickets || (answer?.errors.length ?? 0) > 0 ? ticketListItems(groups) : [];
  const withoutProject = answer?.withoutProject ?? 0;
  const none = issueProjectChoiceKey(environmentId, NO_PROJECT_ID);
  const selected = issueProjectChoiceKey(environmentId, projectId);
  const search: AppBarSearch = {
    value: typed,
    onChangeText: setTyped,
    placeholder: gt`Search tickets`,
    compactPlaceholder: gt({ context: "search field placeholder" })`Search`,
    mode: listSearchMode,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const bottomInset = useUnadjustedBottomInset();

  const empty =
    answer === null ? (
      view.isPending || (view.error === null && connected) ? (
        <View className="items-center py-12">
          <AppActivityIndicator colorClassName="accent-icon" />
        </View>
      ) : (
        <EmptyState
          variant="plain"
          title={connected ? gt`Could not load the tickets` : gt`Environment offline`}
          detail={(connected ? view.error : null) ?? gt`Reconnect to load tickets.`}
          actionLabel={gt`Try again`}
          onAction={() => view.refresh("background")}
        />
      )
    ) : answer.trackers.length === 0 ? (
      <EmptyState
        variant="plain"
        title={gt`This project has no issue tracker`}
        detail={gt`Choose V3 Studio or another tracker in the project’s settings.`}
      />
    ) : answer.errors.length > 0 ? null : filtered ? (
      <EmptyState
        variant="plain"
        title={gt`Nothing matches that.`}
        detail={gt`Try another search or label.`}
      />
    ) : (
      <EmptyState
        variant="plain"
        title={gt`No tickets yet`}
        detail={gt`Tickets made for this project show here.`}
        actionLabel={targets.length === 0 ? undefined : gt`New ticket`}
        onAction={newTicket}
      />
    );

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Tickets`}
        subtitle={title}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        search={search}
        actions={
          targets.length === 0
            ? []
            : [{ accessibilityLabel: gt`New ticket`, icon: "plus", onPress: newTicket }]
        }
      />
      <ScreenContent surface="screen" avoidsKeyboard>
        <LegendList
          // Another project starts from its top.
          key={projectKey}
          className="flex-1"
          renderScrollComponent={NativeScrollView}
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          data={items}
          // What a row shows beside its own ticket.
          extraData={[states.length, showsRuns, projectHost]}
          keyExtractor={(item) => item.key}
          getItemType={(item) => item.kind}
          estimatedItemSize={84}
          recycleItems
          contentContainerStyle={{ paddingBottom: bottomInset + searchToolbarInset + 16 }}
          refreshControl={
            <RefreshControl
              refreshing={pulled}
              onRefresh={() => {
                setPulled(true);
                view.refresh("manual");
              }}
            />
          }
          ListHeaderComponentStyle={{ zIndex: 1 }}
          ListHeaderComponent={
            <>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ overflow: "visible" }}
                contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 8, gap: 8 }}
              >
                <ListFilterMenu
                  label={title}
                  accessibilityLabel={gt`Project: ${{ project: title }}`}
                  actions={[
                    ...choices.map((candidate) => {
                      const id = issueProjectChoiceKey(candidate.environmentId, candidate.id);
                      return {
                        id,
                        title: candidate.title,
                        state: id === selected ? ("on" as const) : ("off" as const),
                      };
                    }),
                    ...(withoutProject > 0 || projectId === NO_PROJECT_ID
                      ? [
                          {
                            id: none,
                            title: gt`No project`,
                            subtitle: formatCount(withoutProject, locale),
                            state: selected === none ? ("on" as const) : ("off" as const),
                          },
                        ]
                      : []),
                  ]}
                  onSelect={(id) => {
                    const chosen = choices.find(
                      (candidate) =>
                        issueProjectChoiceKey(candidate.environmentId, candidate.id) === id,
                    );
                    if (id === none || chosen)
                      navigation.setParams({
                        environmentId: chosen?.environmentId ?? environmentId,
                        projectId: chosen?.id ?? NO_PROJECT_ID,
                        host: undefined,
                      });
                  }}
                />
                {answer?.capabilities?.labels === true && answer.scopes.length > 0 ? (
                  <Chip
                    label={
                      labels.length === 0
                        ? gt`Labels`
                        : labels.length === 1
                          ? labels[0]!
                          : gt`Labels ${{ count: labels.length }}`
                    }
                    selected={labels.length > 0}
                    trailingIcon="chevron.down"
                    glass
                    colorScheme={themeAppearance}
                    accessibilityLabel={gt`Filter by label`}
                    onPress={() =>
                      navigation.navigate("IssueFilterSearch", {
                        kind: "labels",
                        scopes: answer.scopes.map((input) => ({ environmentId, input })),
                        ticketsOf: projectKey,
                      })
                    }
                  />
                ) : null}
                {answer !== null && view.trackers.length > 1 ? (
                  <ListFilterMenu
                    label={issueTrackerName(
                      answer.trackers.find(({ host }) => host === answer.host)?.tracker ?? "",
                    )}
                    accessibilityLabel={gt`Tracker`}
                    actions={view.trackers.map(({ tracker, host }) => ({
                      id: host,
                      title: issueTrackerName(tracker),
                      state: host === answer.host ? ("on" as const) : ("off" as const),
                    }))}
                    onSelect={(host) => navigation.setParams({ host })}
                  />
                ) : null}
              </ScrollView>
              {[
                ...(answer !== null && view.error ? [view.error] : []),
                ...(answer?.errors ?? []),
              ].map((notice) => (
                <Text key={notice} selectable className="px-4 py-1.5 text-sm text-foreground-muted">
                  {notice}
                </Text>
              ))}
            </>
          }
          ListEmptyComponent={empty}
          renderItem={({ item }) =>
            item.kind === "group" ? (
              <TicketGroupHeading
                group={item.group}
                onToggle={() => view.setOpen(item.group.state, !item.group.open)}
              />
            ) : item.kind === "ticket" ? (
              <ProjectTicketRow
                ticket={item.ticket}
                states={states}
                showsRun={showsRuns}
                canOpenPullRequest={opensInApp(item.ticket) || item.ticket.pullRequest?.url != null}
                onOpen={openTicket}
                onState={(ticket, state) => void moveTo(ticket, state)}
                onOpenRun={(runId) =>
                  navigation.dispatch(StackActions.push("WorkflowRun", { environmentId, runId }))
                }
                onOpenPullRequest={openPullRequest}
              />
            ) : (
              <View className="items-start gap-1 px-4 py-2">
                {view.groupError(item.group) === null ? null : (
                  <Text className="text-xs text-danger-foreground">
                    {view.groupError(item.group)}
                  </Text>
                )}
                <Button
                  tone="text"
                  label={
                    item.group.loading
                      ? gt`Loading…`
                      : item.group.failure === null
                        ? gt`Show more`
                        : gt`Try again`
                  }
                  disabled={item.group.loading}
                  onPress={() => view.showMore(item.group)}
                />
              </View>
            )
          }
        />
      </ScreenContent>
    </View>
  );
}
