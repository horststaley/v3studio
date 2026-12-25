import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { workflowPushReadyAtom, workflowPushTarget } from "./WorkflowPushCoordinator";

/** The phone's switch for workflow question notifications, sent by each server through Apple. */
export function WorkflowPushSettings() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workflowPushEnabled === true;
  const ready = useAtomValue(workflowPushReadyAtom);
  const { environments } = useEnvironments();
  const save = useAtomCommand(saveMobilePreferences);
  const unregister = useAtomCommand(serverEnvironment.unregisterPush, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const turnOn = async () => {
    const permission = await runtime
      .runPromise(requestAgentNotificationPermission)
      .catch(() => null);
    if (permission?.type !== "granted") {
      Dialog.alert(
        gt`Notifications disabled`,
        gt`Notifications were denied for this app. Open Settings to enable them.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
      return;
    }
    await save({ workflowPushEnabled: true });
  };

  const turnOff = async () => {
    await save({ workflowPushEnabled: false });
    // Each server it reached forgets the token; one that is offline drops it when it next fails.
    const target = await workflowPushTarget().catch(() => null);
    if (target !== null) {
      for (const environmentId of ready.keys()) {
        await unregister({ environmentId, input: { token: target.token } });
      }
    }
    appAtomRegistry.set(workflowPushReadyAtom, new Map<EnvironmentId, boolean>());
  };

  const withoutKey = environments.filter(
    (environment) => ready.get(environment.environmentId) === false,
  );
  return (
    <SettingsSection title={gt`Workflows`}>
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt`Notify me when a workflow needs my answer`}
        subtitle={gt`Each paired server sends it through Apple: "Needs your answer" and the project's name.`}
        disabled={busy || !AsyncResult.isSuccess(preferences)}
        value={enabled}
        onValueChange={(value) => {
          setBusy(true);
          void (value ? turnOn() : turnOff()).finally(() => setBusy(false));
        }}
      />
      {enabled
        ? withoutKey.map((environment) => (
            <Text
              key={environment.environmentId}
              className="px-4 py-2 text-sm text-foreground-muted"
            >
              {gt`${{ server: environment.label }} can't send notifications yet: no push key is set up on it.`}
            </Text>
          ))
        : null}
    </SettingsSection>
  );
}
