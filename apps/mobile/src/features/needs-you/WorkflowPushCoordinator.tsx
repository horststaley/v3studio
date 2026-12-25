import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PushRegisterInput } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { needsYou } from "../../state/needs-you";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { supportsAgentAwarenessPush } from "../agent-awareness/capabilities";
import { resolveApsEnvironment } from "../agent-awareness/registrationPayload";

/** Each server this phone gave its token to, and whether that server has a push key to send with. */
export const workflowPushReadyAtom = Atom.make<ReadonlyMap<EnvironmentId, boolean>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("needs-you:push-ready"),
);

/** Only an iPhone build that can hold the push entitlement; Android gets no pushes. */
export const workflowPushSupported = () => Platform.OS === "ios" && supportsAgentAwarenessPush();

/** What a server needs to reach this phone through Apple: the token, the app and its service. */
export async function workflowPushTarget(): Promise<PushRegisterInput | null> {
  const topic = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  const token = await Notifications.getDevicePushTokenAsync();
  if (typeof token.data !== "string" || !topic) return null;
  const sandbox = resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant) === "sandbox";
  return { token: token.data, topic, environment: sandbox ? "development" : "production" };
}

function useAppActive() {
  const [active, setActive] = useState(AppState.currentState === "active");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the app moving to and from the foreground, which only AppState reports
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  return active;
}

/**
 * While workflow notifications are on, gives this phone's token to every connected server, and,
 * with the app open, sets the badge to the whole count and clears notifications of questions
 * no longer open.
 */
export function WorkflowPushCoordinator() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    workflowPushSupported() &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.workflowPushEnabled === true;
  const { environments } = useEnvironments();
  const connected = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId)
    .sort();
  const connectedKey = connected.join(" ");
  const items = useAtomValue(needsYou.itemsAtom);
  const count = useAtomValue(needsYou.countAtom);
  const pending = useAtomValue(needsYou.pendingAtom);
  const active = useAppActive();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a server can only keep the token once it is connected, and one that restarted asks again
  useEffect(() => {
    if (!enabled || !active || connectedKey === "") return;
    let cancelled = false;
    void (async () => {
      const permission = await Notifications.getPermissionsAsync();
      if (!permission.granted) return;
      const target = await workflowPushTarget();
      if (target === null || cancelled) return;
      for (const environmentId of connectedKey.split(" ") as EnvironmentId[]) {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.registerPush,
          { environmentId, input: target },
          { label: serverEnvironment.registerPush.label, reportFailure: false },
        );
        if (cancelled) return;
        if (result._tag !== "Success") continue;
        const ready = new Map(appAtomRegistry.get(workflowPushReadyAtom));
        appAtomRegistry.set(workflowPushReadyAtom, ready.set(environmentId, result.value.ready));
      }
    })().catch((error: unknown) => console.warn("[notifications] registration failed", error));
    return () => {
      cancelled = true;
    };
  }, [enabled, connectedKey, active]);

  const openAskings = items
    .flatMap((item) =>
      item.kind === "question" && item.question.asking ? [item.question.asking] : [],
    )
    .join(" ");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- iOS keeps the badge and delivered notifications outside the app; only the app can bring them in line with the list
  useEffect(() => {
    if (!enabled || !active || pending) return;
    const open = new Set(openAskings.split(" "));
    void (async () => {
      await Notifications.setBadgeCountAsync(count);
      for (const notification of await Notifications.getPresentedNotificationsAsync()) {
        const asking = notification.request.content.data?.asking;
        if (typeof asking === "string" && !open.has(asking)) {
          await Notifications.dismissNotificationAsync(notification.request.identifier);
        }
      }
    })().catch((error: unknown) => console.warn("[notifications] could not clear", error));
  }, [enabled, active, pending, count, openAskings]);

  return null;
}
