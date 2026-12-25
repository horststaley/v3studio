import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PushRegisterInput } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { useEffect } from "react";
import { Platform } from "react-native";

import { useAppActive } from "../../lib/appState";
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
async function workflowPushTarget(): Promise<PushRegisterInput | null> {
  const topic = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  const token = await Notifications.getDevicePushTokenAsync();
  if (typeof token.data !== "string" || !topic) return null;
  const sandbox = resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant) === "sandbox";
  return { token: token.data, topic, environment: sandbox ? "development" : "production" };
}

// Servers told to forget this phone's token since the switch went off, in this run of the app.
const unregistered = new Set<EnvironmentId>();

/**
 * While workflow notifications are on, gives this phone's token to every connected server, and,
 * with the app open, sets the badge to the whole count and clears notifications of questions
 * no longer open. Once turned off, has each server forget the token as it connects.
 */
export function WorkflowPushCoordinator() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    workflowPushSupported() &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.workflowPushEnabled === true;
  // Only after it was on: a phone that never turned it on gave no server its token.
  const off =
    workflowPushSupported() &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.workflowPushEnabled === false;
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
    unregistered.clear();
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a server offline when the switch went off can only forget the token once it is connected again
  useEffect(() => {
    if (!off || !active || connectedKey === "") return;
    const waiting = (connectedKey.split(" ") as EnvironmentId[]).filter(
      (environmentId) => !unregistered.has(environmentId),
    );
    if (waiting.length === 0) return;
    let cancelled = false;
    void (async () => {
      const target = await workflowPushTarget();
      if (target === null || cancelled) return;
      for (const environmentId of waiting) {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.unregisterPush,
          { environmentId, input: { token: target.token } },
          { label: serverEnvironment.unregisterPush.label, reportFailure: false },
        );
        if (cancelled) return;
        if (result._tag === "Success") unregistered.add(environmentId);
      }
      await Notifications.setBadgeCountAsync(0);
    })().catch((error: unknown) => console.warn("[notifications] unregistering failed", error));
    return () => {
      cancelled = true;
    };
  }, [off, connectedKey, active]);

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
