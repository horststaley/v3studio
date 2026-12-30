import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeSentence, loginUsedAgo } from "@t3tools/client-runtime/relative-time";
import {
  LOGIN_FILE_NAME,
  LOGIN_STORE_INSTALL_COMMAND,
  loginFailureText,
  loginLine,
  loginYesRow,
} from "@t3tools/client-runtime/state/logins";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { LoginSummary } from "@t3tools/contracts/login";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { loginEnvironment } from "../../state/logins";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { LoginSheet } from "./LoginSheet";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** Settings → Logins: what each server's own store keeps for its agents to sign in with. */
export function SettingsLoginsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  return (
    <SettingsScreen
      title={gt({ context: "noun, settings page of saved logins" })`Logins`}
      menus={[environmentMenu]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          selectedTargets.map((target) =>
            target.serverConfig.environment.capabilities.logins === true ? (
              <EnvironmentLogins
                key={target.environmentId}
                target={target}
                titled={selectedTargets.length > 1}
              />
            ) : (
              <SettingsSection key={target.environmentId} title={target.label}>
                <Note
                  text={gt`Update V3 Studio on ${{ environment: target.label }} to keep logins there.`}
                />
              </SettingsSection>
            ),
          )
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

const Note = ({ text }: { readonly text: string }) => (
  <Text textRole="body" className="px-4 py-3 text-foreground-muted">
    {text}
  </Text>
);

function EnvironmentLogins({
  target,
  titled,
}: {
  readonly target: SettingsTarget;
  readonly titled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = target;
  const query = useEnvironmentQuery(loginEnvironment.list({ environmentId, input: {} }));
  const canChange = useAtomValue(loginEnvironment.save.permissionAtom(environmentId));
  const readFile = useAtomCommand(loginEnvironment.file, { reportFailure: false });
  const endYeses = useAtomCommand(loginEnvironment.endYeses, { reportFailure: false });
  const now = useNowMinuteMs();
  const [ending, setEnding] = useState(false);
  const [sharing, setSharing] = useState(false);
  // `null` is the form for a new login.
  const [editing, setEditing] = useState<LoginSummary | null | undefined>(undefined);
  const title = titled ? { title: label } : {};

  const share = async () => {
    setSharing(true);
    const result = await readFile({ environmentId, input: {} });
    const failure =
      result._tag === "Failure"
        ? loginFailureText(squashAtomCommandFailure(result), m)
        : await shareFile(result.value.file).then(
            () => null,
            () => gt`The file could not be shared.`,
          );
    setSharing(false);
    if (failure !== null) Dialog.alert(gt`Could not save the logins`, failure);
  };

  const endAll = async () => {
    setEnding(true);
    const result = await endYeses({ environmentId, input: {} });
    setEnding(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not end your Yeses`,
        loginFailureText(squashAtomCommandFailure(result), m) ?? undefined,
      );
    }
  };

  const list = query.data;
  if (list === null) {
    return (
      <SettingsSection {...title}>
        {query.error === null ? (
          <Note text={gt`Reading the logins…`} />
        ) : (
          <>
            <ListRowLayout
              label={gt`The logins could not be read`}
              problem={loginFailureText(query.failure, m) ?? query.error}
            />
            <ListActionRow icon="arrow.clockwise" label={gt`Try again`} onPress={query.refresh} />
          </>
        )}
      </SettingsSection>
    );
  }
  if (list.store === "unsupported") {
    return (
      <SettingsSection {...title}>
        <ListRowLayout
          icon="key"
          label={gt`Logins need a Linux server`}
          description={gt`${{ environment: label }} runs another system, where the login store can't be installed.`}
        />
      </SettingsSection>
    );
  }
  if (list.store === "missing") {
    return (
      <SettingsSection
        {...title}
        footer={gt`The store keeps logins for your agents, encrypted and out of their reach. To install it, run this on the server in a checkout of V3 Studio, then restart V3 Studio there.`}
      >
        <ListRowLayout icon="key" label={gt`No login store on ${{ environment: label }}`} />
        <ListActionRow
          icon="doc.on.doc"
          label={gt`Copy the install command`}
          description={LOGIN_STORE_INSTALL_COMMAND}
          onPress={() => copyTextWithHaptic(LOGIN_STORE_INSTALL_COMMAND)}
        />
      </SettingsSection>
    );
  }
  const yeses = (list.yeses ?? []).filter(({ until }) => Date.parse(until) > now);
  const describe = (login: LoginSummary) =>
    login.lastUse === undefined
      ? loginLine(login)
      : `${loginLine(login)}\n${formatRelativeTimeSentence(
          login.lastUse.at,
          loginUsedAgo(login.lastUse.thread, login.lastUse.project),
          m,
          now,
        )}`;
  return (
    <>
      <SettingsSection
        {...title}
        footer={gt`Kept encrypted on the server for your agents. A saved password can be replaced, never shown.`}
      >
        {list.logins.length === 0 ? <Note text={gt`No logins yet`} /> : null}
        {list.logins.map((login) =>
          canChange ? (
            <ListRow
              key={login.id}
              icon="key"
              label={login.name}
              description={describe(login)}
              {...(login.hasCode ? { detail: gt`2-factor` } : {})}
              onPress={() => setEditing(login)}
            />
          ) : (
            <ListRowLayout
              key={login.id}
              icon="key"
              label={login.name}
              description={describe(login)}
              {...(login.hasCode ? { detail: gt`2-factor` } : {})}
            />
          ),
        )}
        {canChange ? (
          <ListActionRow icon="plus" label={gt`Add login`} onPress={() => setEditing(null)} />
        ) : null}
      </SettingsSection>
      {yeses.length === 0 ? null : (
        <SettingsSection title={gt`Your Yeses that still hold`}>
          {yeses.map((yes) => (
            <ListRowLayout
              key={[yes.loginId, yes.site, yes.thread, yes.until].join(" ")}
              {...loginYesRow(yes, list.logins, m, now)}
            />
          ))}
          {canChange ? (
            <ListActionRow
              icon="xmark"
              tone="danger"
              label={gt`End them all`}
              loading={ending}
              onPress={() => void endAll()}
            />
          ) : null}
        </SettingsSection>
      )}
      <SettingsSection
        footer={gt`Keep a copy elsewhere. Only the recovery key shown when the store was made can open it.`}
      >
        <ListActionRow
          icon="square.and.arrow.up"
          label={gt`Save the encrypted file`}
          loading={sharing}
          onPress={() => void share()}
        />
      </SettingsSection>
      {editing === undefined ? null : (
        <LoginSheet
          environmentId={environmentId}
          login={editing}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}

async function shareFile(text: string): Promise<void> {
  const file = new File(Paths.cache, LOGIN_FILE_NAME);
  file.create({ overwrite: true });
  await file.write(text);
  await Sharing.shareAsync(file.uri, { mimeType: "application/octet-stream" });
}
