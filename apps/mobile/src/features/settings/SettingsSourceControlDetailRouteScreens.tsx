import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  hasIssueTrackerTeams,
  issueTrackerAccounts,
  issueTrackerBindings,
  issueTrackerScopeNounPlural,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import {
  sourceControlClients,
  sourceControlHostSetup,
  sourceControlHostStatus,
  sourceControlToolVersion,
} from "@t3tools/client-runtime/source-control-clients";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { KeyboardScrollView } from "../../components/ui/KeyboardScrollView";
import { useEnvironments } from "../../state/environments";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import {
  IssueTrackerCredentialForm,
  IssueTrackerProjectRows,
} from "./components/IssueTrackerSection";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  SourceControlHostFieldsForm,
  SourceControlTokenForm,
} from "./components/SourceControlProvidersSection";
import { AppSignInRow } from "./components/SourceControlSignInSection";
import type { SettingsTarget } from "./settings-environment-filter";

/** The environment a detail page edits, once it is connected, and whether this session may. */
export function useDetailEnvironment(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry): entry is SettingsTarget =>
      entry.environmentId === environmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const writable = useEnvironmentsWithScope(
    environment ? [environment] : [],
    AuthSettingsWriteScope,
  );
  return { environment, canWrite: writable.has(environmentId) };
}

export function DetailPage(props: { readonly title: string; readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title}>
      <KeyboardScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </KeyboardScrollView>
    </SettingsScreen>
  );
}

export const Unavailable = () => (
  <Text className="px-2 text-base text-foreground-muted">
    <T>Connect this environment to change its settings.</T>
  </Text>
);

export function SettingsSourceControlProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly kind: SourceControlProviderKind;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, kind } = route.params;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const definition = sourceControlClients.find(kind);
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === kind);
  const credentials = definition?.credentials;
  const appSignIn = item?.appSignIn === true ? credentials?.appSignIn : undefined;
  const disabled = !canWrite || !canUpdate;
  const setup = item ? sourceControlHostSetup(item, messages) : null;
  return (
    <DetailPage
      title={
        definition?.label ??
        item?.label ??
        gt({ context: "settings page of one source control provider" })`Provider`
      }
    >
      {!environment || (!definition && !item) ? (
        <Unavailable />
      ) : (
        <>
          {item ? (
            <Text selectable className="px-2 text-sm text-foreground-muted">
              {[sourceControlToolVersion(item), sourceControlHostStatus(item, messages)]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
          {setup === null ? null : (
            <Text selectable className="px-2 text-sm text-foreground-muted">
              {setup}
            </Text>
          )}
          {definition && appSignIn ? (
            <SettingsSection
              title={gt({ context: "settings section title" })`Sign in`}
              footer={gt`A far higher API rate limit than a personal token or CLI login.`}
            >
              <AppSignInRow
                environment={environment}
                label={appSignIn.appName}
                definition={definition}
                appSignIn={appSignIn}
                disabled={disabled}
              />
            </SettingsSection>
          ) : null}
          {!credentials && definition?.settings ? (
            <SettingsSection title={gt`Credentials`}>
              <SourceControlHostFieldsForm
                environment={environment}
                definition={definition}
                settings={definition.settings}
                disabled={disabled}
                onSaved={discovery.refresh}
              />
            </SettingsSection>
          ) : null}
          {definition && credentials ? (
            <SettingsSection
              title={
                appSignIn
                  ? gt`Or use your own credentials`
                  : gt({ context: "access token field" })`Token`
              }
            >
              <SourceControlTokenForm
                environment={environment}
                definition={definition}
                credentials={credentials}
                disabled={disabled}
                onSaved={discovery.refresh}
              />
            </SettingsSection>
          ) : null}
        </>
      )}
    </DetailPage>
  );
}

export function SettingsIssueTrackerRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly tracker: string;
  readonly accountId?: string;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const tracker = [...(query.data?.trackers ?? []), ...(query.data?.accounts ?? [])].find(
    (entry) => entry.tracker === route.params.tracker && entry.accountId === route.params.accountId,
  );
  const disabled = !canWrite || !canEdit;
  const usable = tracker?.connected === true && tracker.account !== null;
  const canAddAccount =
    tracker !== undefined &&
    tracker.builtIn !== true &&
    route.params.accountId === undefined &&
    (tracker.connected ||
      (query.data?.accounts ?? []).some((account) => account.tracker === tracker.tracker)) &&
    environment?.serverConfig.environment.capabilities.issueTrackerAccounts === true;
  return (
    <DetailPage title={tracker?.displayName ?? gt`Issue tracker`}>
      {!environment || !tracker ? (
        <Unavailable />
      ) : (
        <>
          <Text selectable className="px-2 text-sm text-foreground-muted">
            {issueTrackerSummary(tracker, issueTrackerBindings(query.data), messages)}
          </Text>
          {tracker.builtIn === true ? null : (
            <SettingsSection title={tracker.credential.label}>
              <IssueTrackerCredentialForm
                environmentId={environmentId}
                tracker={tracker}
                disabled={disabled}
              />
            </SettingsSection>
          )}
          {usable && hasIssueTrackerTeams(tracker, issueTrackerBindings(query.data)) ? (
            <SettingsSection
              title={gt`Projects`}
              footer={
                tracker.builtIn === true
                  ? gt`Choose which projects keep their tickets in ${{ tracker: tracker.displayName }}. The prefix starts each ticket's number, such as GEN-1000.`
                  : gt`Pick one or more ${{ tracker: tracker.displayName }} ${{ scopes: issueTrackerScopeNounPlural(tracker) }} for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`
              }
            >
              <IssueTrackerProjectRows
                environmentId={environmentId}
                tracker={tracker}
                bindings={issueTrackerBindings(query.data)}
                accounts={issueTrackerAccounts(query.data)}
                refreshing={query.isPending}
                refreshFailed={query.error !== null}
                disabled={disabled}
              />
            </SettingsSection>
          ) : null}
          {tracker.builtIn === true &&
          environment.serverConfig.environment.capabilities.ticketImport === true ? (
            <SettingsSection
              footer={gt`Copies a Linear project's tickets here with their numbers, comments and files. Nothing in Linear changes.`}
            >
              <SettingsRow
                icon="tray.and.arrow.down"
                label={gt`Bring tickets over from Linear`}
                disabled={disabled}
                onPress={() => navigation.navigate("SettingsTicketImport", { environmentId })}
              />
            </SettingsSection>
          ) : null}
          {canAddAccount ? (
            <SettingsSection
              title={gt`Another account`}
              footer={gt`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`}
            >
              <IssueTrackerCredentialForm
                environmentId={environmentId}
                tracker={tracker}
                disabled={disabled}
                addAccount
              />
            </SettingsSection>
          ) : null}
        </>
      )}
    </DetailPage>
  );
}
