import {
  NEW_PROVIDER_DEFINITIONS,
  newProviderEnvironments,
  newProviderOptions,
} from "@t3tools/client-runtime/new-provider";
import { useMessages, T, useGT } from "gt-react-native";
import {
  type ProviderAccountRow,
  providerCellKey,
  providerRowNote,
  providerRowVersion,
  providersReadOnlyNote,
} from "@t3tools/client-runtime/providers-matrix";
import { splitByUse } from "@t3tools/client-runtime/settings-in-use";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { EnvironmentMatrix, MatrixListRow } from "./components/EnvironmentMatrix";
import { MoreSection } from "./components/MoreSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { AddProviderSheet } from "./AddProviderSheet";
import { TextGeneratorsSection } from "./TextGeneratorsSection";
import { ProvidersAdvancedSection } from "./ProvidersAdvancedSection";
import { UpdateAllProviders } from "./UpdateAllProviders";
import { UsageSourcesSection } from "./UsageSourcesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useProviderAccounts } from "./providers";
import { pushSettingsPage } from "./settings-navigation";

/** Settings → Providers: every account once, with its state on each environment. */
export function SettingsProviderAccountsRouteScreen({
  route,
}: StaticScreenProps<{ readonly find?: string } | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending, selectedIds, selectAll, selectProject } =
    useSettingsEnvironmentFilter();
  const { environments, online, rows, projectSelected } = useProviderAccounts();
  const { featured, more, agents } = newProviderOptions(
    newProviderEnvironments(online, projectSelected),
  );
  const canAdd = featured.length + more.length + agents.length > 0;
  const readOnly = providersReadOnlyNote(online);
  const [adding, setAdding] = useState(false);
  const listed = splitByUse(rows, (row) => row.cells.some((cell) => cell.inUse));
  // An agent a search led here for: one nobody set up has no row, so it can only be added.
  const find = route.params?.find;
  const unlisted = rows.some((row) => row.driver === find)
    ? undefined
    : NEW_PROVIDER_DEFINITIONS.find(({ driverKind }) => driverKind === find);
  // It may be set up on an environment the filter leaves out.
  const filtered = projectSelected || selectedIds !== null;
  const canAddUnlisted = [...featured, ...more, ...agents].some(
    ({ driverKind }) => driverKind === unlisted?.driverKind,
  );
  const insets = useSafeAreaInsets();
  const open = (row: ProviderAccountRow) => {
    const [cell, ...others] = row.cells;
    if (cell !== undefined && others.length === 0) {
      pushSettingsPage(navigation, "SettingsProvider", {
        environmentId: cell.environment.environmentId,
        instanceId: cell.instance.instanceId,
      });
    } else {
      pushSettingsPage(navigation, "SettingsProviderEnvironments", { accountKeys: row.keys });
    }
  };
  return (
    <SettingsScreen title={gt`Providers`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {online.length === 0 ? (
          <Text className="text-foreground-muted">
            {scopeConfigPending ? (
              <T>Loading…</T>
            ) : projectSelected ? (
              gt`Select a project with a checkout on a connected environment.`
            ) : (
              <T>Select a connected environment.</T>
            )}
          </Text>
        ) : (
          <>
            {projectSelected ? null : (
              <UpdateAllProviders
                // A failure belongs to the environments it ran on.
                key={environments.map(({ environmentId }) => environmentId).join()}
                environments={online}
              />
            )}
            <EnvironmentMatrix
              rows={listed.shown}
              environments={online}
              renderIcon={(row) => <ProviderAccountIcon row={row} />}
              aside={(row) => providerRowVersion(row, m)}
              note={(row) => providerRowNote(row, m)}
              onOpen={open}
              {...(readOnly === undefined ? {} : { footer: m(readOnly) })}
            >
              {rows.length > 0 ? null : (
                <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                  {online.some(({ config }) => config === null)
                    ? gt`Loading…`
                    : gt`No providers configured.`}
                </Text>
              )}
              {canAdd ? (
                <SettingsActionRow
                  icon="plus"
                  label={gt({ context: "verb, adds a provider" })`Add provider`}
                  onPress={() => setAdding(true)}
                />
              ) : null}
            </EnvironmentMatrix>
            {listed.more.length > 0 || unlisted ? (
              <MoreSection
                label={gt`More agents`}
                names={[...listed.more, ...(unlisted ? [{ name: unlisted.label }] : [])].map(
                  ({ name }) => name,
                )}
                startsOpen={
                  unlisted !== undefined || listed.more.some((row) => row.driver === find)
                }
              >
                <EnvironmentMatrix
                  rows={listed.more}
                  environments={online}
                  labelledColumns={false}
                  renderIcon={(row) => <ProviderAccountIcon row={row} />}
                  aside={(row) => providerRowVersion(row, m)}
                  note={(row) => providerRowNote(row, m)}
                  onOpen={open}
                >
                  {unlisted ? (
                    <MatrixListRow
                      leading={<ProviderIcon provider={unlisted.driverKind} size={22} />}
                      title={unlisted.label}
                      note={{
                        text: filtered ? gt`Not set up with this filter` : gt`Not set up`,
                      }}
                      {...(filtered
                        ? {
                            action: gt`Clear filter`,
                            onPress: () => {
                              selectAll();
                              selectProject(null);
                            },
                          }
                        : canAddUnlisted
                          ? {
                              action: gt({ context: "verb, adds a provider" })`Add`,
                              onPress: () => setAdding(true),
                            }
                          : {})}
                    />
                  ) : null}
                </EnvironmentMatrix>
              </MoreSection>
            ) : null}
          </>
        )}
        <UsageSourcesSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        <TextGeneratorsSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        {projectSelected ? null : <ProvidersAdvancedSection online={online} />}
      </ScreenScrollView>
      {adding ? (
        <AddProviderSheet
          environments={environments}
          // The sheet has left by now, so the new account's page can open.
          onClose={(added, environmentIds) => {
            setAdding(false);
            const [environmentId, ...others] = environmentIds;
            if (added === null || environmentId === undefined || !navigation.isFocused()) return;
            const { instanceId } = added;
            if (others.length === 0) {
              pushSettingsPage(navigation, "SettingsProvider", { environmentId, instanceId });
            } else {
              pushSettingsPage(navigation, "SettingsProviderEnvironments", {
                accountKeys: environmentIds.map((id) => providerCellKey(id, instanceId)),
              });
            }
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}

/** An account's provider logo, with a dot in its accent color. */
function ProviderAccountIcon({ row }: { readonly row: ProviderAccountRow }) {
  return (
    <View>
      <ProviderIcon provider={row.driver} iconUrl={row.iconUrl} size={22} />
      {row.accentColor === undefined ? null : (
        <View
          className="absolute -right-1 -bottom-1 size-2.5 rounded-full"
          style={{ backgroundColor: row.accentColor }}
        />
      )}
    </View>
  );
}
