import { msg } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import type { NeedsYouQuestion } from "@t3tools/client-runtime/state/needs-you";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";
import { MessageCircleQuestionIcon } from "lucide-react";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { needsYou } from "~/state/needsYou";
import { environmentPresentations } from "~/state/presentation";
import { environmentProjects } from "~/state/projects";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";

import { toastManager } from "../ui/toast";
import { takeUnannounced } from "./needsYouNotifications.logic";

/** The question keys this computer has announced, oldest first. */
const ANNOUNCED_KEY = "t3code:needs-you:announced:v1";
const Announced = Schema.Array(Schema.String);

type ToastId = ReturnType<typeof toastManager.add>;

// Tabs of one browser take turns, so only one of them announces a question.
function withAnnouncedLock<T>(run: () => T): Promise<T> {
  if (!("locks" in navigator)) return Promise.resolve().then(run);
  return navigator.locks.request(ANNOUNCED_KEY, run).catch(run);
}

/**
 * Tells of each new workflow question once per computer, as threads are told of: a sound, an
 * in-app toast while the app is in front, else a system notification. It says only "Needs your
 * answer" and the project, and closes once the question is answered anywhere. App-lifetime.
 */
export function startNeedsYouNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const shown = new Map<string, { notification?: Notification; toastId?: ToastId }>();
  // Claimed in this tab, so storage that can't be written still announces each question once.
  const claimed = new Set<string>();
  let stopped = false;
  let queue = Promise.resolve();

  const openQuestions = () =>
    registry
      .get(needsYou.itemsAtom)
      .filter((item): item is NeedsYouQuestion => item.kind === "question");

  const close = (key: string) => {
    const entry = shown.get(key);
    if (entry === undefined) return;
    shown.delete(key);
    entry.notification?.close();
    if (entry.toastId !== undefined) toastManager.close(entry.toastId);
  };

  const claim = (keys: ReadonlyArray<string>) =>
    withAnnouncedLock(() => {
      const { fresh, remembered } = takeUnannounced(
        readLocalStorageValue(ANNOUNCED_KEY, [], Announced),
        keys,
      );
      if (fresh.length > 0) writeLocalStorageValue(ANNOUNCED_KEY, remembered, [], Announced);
      return fresh;
    });

  const announce = (item: NeedsYouQuestion) => {
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const title = m(msg("Needs your answer"));
    const project =
      item.projectId === null
        ? undefined
        : registry
            .get(environmentProjects.environmentProjectIndexAtom(item.projectEnvironmentId))
            .get(item.projectId)?.title;
    const body =
      project ??
      registry.get(environmentPresentations.presentationAtom(item.environmentId))?.entry.target
        .label ??
      "";
    const open = () => {
      close(item.key);
      void router.navigate({ to: "/needs-you", search: { item: item.key } });
    };
    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (document.visibilityState === "visible" && document.hasFocus()) {
      // The list on screen already shows it.
      if (!inAppNotificationsEnabled || router.state.location.pathname === "/needs-you") return;
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => {
          if (shown.get(item.key)?.toastId === toastId) shown.delete(item.key);
        },
        type: "warning",
        title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
          ),
        },
        actionProps: { children: m(msg("Answer")), onClick: open },
      });
      shown.set(item.key, { toastId });
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, {
        body,
        tag: `needs-you:${item.key}`,
        silent: true,
      });
      shown.set(item.key, { notification });
      notification.addEventListener("close", () => {
        if (shown.get(item.key)?.notification === notification) shown.delete(item.key);
      });
      notification.addEventListener("click", () => {
        open();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const sync = async () => {
    if (stopped) return;
    const open = openQuestions();
    // A server that reconnects keeps its last list, so a question that leaves it was answered.
    const openKeys = new Set(open.map((item) => item.key));
    for (const key of shown.keys()) if (!openKeys.has(key)) close(key);
    const unclaimed = [...openKeys].filter((key) => !claimed.has(key));
    if (unclaimed.length === 0) return;
    for (const key of unclaimed) claimed.add(key);
    const fresh = new Set(await claim(unclaimed));
    if (stopped) return;
    // One answered while waiting for the lock needs no notice.
    for (const item of openQuestions()) if (fresh.has(item.key)) announce(item);
  };

  const unsubscribe = registry.subscribe(
    needsYou.itemsAtom,
    () => {
      queue = queue.then(sync).catch((error: unknown) => {
        console.error("[NEEDS-YOU] Could not announce questions.", error);
      });
    },
    { immediate: true },
  );
  return () => {
    stopped = true;
    unsubscribe();
    for (const key of shown.keys()) close(key);
  };
}
