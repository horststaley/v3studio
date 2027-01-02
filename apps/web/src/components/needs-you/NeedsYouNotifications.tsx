import { msg } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import type { NeedsYouQuestion } from "@t3tools/client-runtime/state/needs-you";
import * as Schema from "effect/Schema";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { MessageCircleQuestionIcon } from "lucide-react";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { needsYou } from "~/state/needsYou";
import { environmentPresentations } from "~/state/presentation";
import { environmentProjects } from "~/state/projects";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  notificationTag,
  playNotificationSound,
} from "~/threadNotifications";

import { toastManager } from "../ui/toast";
import { takeUnannounced } from "./needsYouNotifications.logic";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The Needs you card whose notification opened this page, so its answer goes back. */
    notifiedCard?: string;
  }
}

/** The askings this computer has announced, oldest first. */
const ANNOUNCED_KEY = "t3code:needs-you:announced:v1";
const Announced = Schema.Array(Schema.String);
/** How long a tab that isn't in front leaves a tab that is to claim a question first. */
const BACKGROUND_CLAIM_MS = 1_000;

type ToastId = ReturnType<typeof toastManager.add>;

// When the step began waiting tells its askings apart, on an older server without asking ids too,
// and stays the same when an upgraded server gives an open question its asking.
const askingId = ({ environmentId, question }: NeedsYouQuestion) =>
  JSON.stringify([environmentId, question.runId, question.name, question.askedAt]);

const isLooking = () => document.visibilityState === "visible" && document.hasFocus();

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
  m: MessageResolver,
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
    const id = askingId(item);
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
      close(id);
      void router.navigate({
        to: "/needs-you",
        search: { item: item.key },
        state: { notifiedCard: item.key },
      });
    };
    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (isLooking()) {
      if (!inAppNotificationsEnabled) return;
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => {
          if (shown.get(id)?.toastId === toastId) shown.delete(id);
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
      shown.set(id, { toastId });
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
        tag: notificationTag(id),
        silent: true,
      });
      shown.set(id, { notification });
      notification.addEventListener("close", () => {
        if (shown.get(id)?.notification === notification) shown.delete(id);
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
    // Until saved settings load they read as off, and a question claimed then would go untold.
    if (stopped || !getClientSettingsHydratedSnapshot()) return;
    // A server that reconnects keeps its last list, so a question that leaves it was answered.
    const openKeys = new Set(openQuestions().map(askingId));
    for (const key of shown.keys()) if (!openKeys.has(key)) close(key);
    const unclaimed = [...openKeys].filter((key) => !claimed.has(key));
    if (unclaimed.length === 0) return;
    for (const key of unclaimed) claimed.add(key);
    // A tab in front shows a toast where one behind would not, so it claims first.
    if (!isLooking()) await new Promise((resolve) => setTimeout(resolve, BACKGROUND_CLAIM_MS));
    if (stopped) return;
    const fresh = new Set(await claim(unclaimed));
    if (stopped) return;
    // One answered while waiting needs no notice.
    for (const item of openQuestions()) if (fresh.has(askingId(item))) announce(item);
  };

  const schedule = () => {
    queue = queue.then(sync).catch((error: unknown) => {
      console.error("[NEEDS-YOU] Could not announce questions.", error);
    });
  };
  const unsubscribe = registry.subscribe(needsYou.itemsAtom, schedule, { immediate: true });
  const unsubscribeHydration = subscribeClientSettingsHydration(schedule);
  return () => {
    stopped = true;
    unsubscribe();
    unsubscribeHydration();
    for (const key of shown.keys()) close(key);
  };
}
