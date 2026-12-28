import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import {
  canRetryStartupRecoveryCheck,
  listen,
  resolveStartupRecoveryOffer,
} from "./DesktopStartupRecovery.ts";

const withAutomaticChecks = DesktopAppSettings.layerTest({
  ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
  automaticUpdateChecks: true,
});

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

it("does not offer a downgrade after a startup failure", () => {
  expect(
    resolveStartupRecoveryOffer(
      updateState({ status: "downloaded", downloadedVersion: "0.1.2" }),
      "generic",
    ),
  ).toEqual({ _tag: "Releases" });
});

it("asks before checking while automatic update checks are off", () => {
  const idle = updateState({ status: "idle" });
  expect(resolveStartupRecoveryOffer(idle, "generic", false)).toEqual({ _tag: "Ask" });
  expect(resolveStartupRecoveryOffer(idle, "generic", true)).toEqual({ _tag: "Checking" });
  expect(
    resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "generic", false),
  ).toEqual({ _tag: "Releases" });
});

it("asks before checking when a managed policy stopped the start, since a newer version can read it", () => {
  expect(
    resolveStartupRecoveryOffer(updateState({ status: "idle" }), "managed-policy", false),
  ).toEqual({ _tag: "Ask" });
  expect(
    resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "managed-policy", false),
  ).toEqual({ _tag: "ManagedPolicy" });
});

it("offers the check again after it failed, only while automatic checks are off", () => {
  const failed = updateState({ status: "error", errorContext: "check" });
  expect(canRetryStartupRecoveryCheck(failed, false)).toBe(true);
  expect(canRetryStartupRecoveryCheck(failed, true)).toBe(false);
  expect(
    canRetryStartupRecoveryCheck(updateState({ status: "error", errorContext: "download" }), false),
  ).toBe(false);
  expect(canRetryStartupRecoveryCheck(updateState({ status: "up-to-date" }), false)).toBe(false);
  expect(
    canRetryStartupRecoveryCheck(
      updateState({ status: "error", errorContext: "check", enabled: false }),
      false,
    ),
  ).toBe(false);
});

it.effect.each([false, true])("shows a refusal after a crash (started: %s)", (started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const mainSeen = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const loaded = yield* Queue.unbounded<string>();
      const main = {
        isDestroyed: () => false,
        isVisible: () => true,
      } as unknown as Electron.BrowserWindow;
      const recovery = {
        isDestroyed: () => false,
        close: () => Deferred.doneUnsafe(closed, Effect.void),
        loadURL: (url: string) => {
          Queue.offerUnsafe(loaded, decodeURIComponent(url));
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Deferred.succeed(mainSeen, undefined).pipe(Effect.as(Option.some(main))),
              create: () => Effect.succeed(recovery),
              reveal: () => Effect.void,
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            withAutomaticChecks,
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "up-to-date" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      if (started) yield* Deferred.await(mainSeen);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "generic",
        output: "Failure details",
      });
      yield* Deferred.await(checked);
      if (!started) expect(yield* Queue.take(loaded)).toContain("Failure details");
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server refused startup",
        kind: "incompatible-database",
        output: "Conflicting migration",
      });
      const html = yield* Queue.take(loaded);
      expect(html).toContain("Conflicting migration");
      expect(html).not.toContain("tries again");
      yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* Deferred.await(closed);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("installs the build the update action downloaded, not the one it offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<string>();
      const shown = yield* Deferred.make<void>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
            Deferred.doneUnsafe(shown, Effect.void);
          },
        },
      } as unknown as Electron.BrowserWindow;
      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            withAutomaticChecks,
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.void,
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) => Deferred.succeed(installed, version),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "incompatible-database",
        output: "Failure details",
      });
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

const showRecoveryWithDefaultSettings = (latest: DesktopUpdateState) =>
  Effect.gen(function* () {
    const checks: Array<string> = [];
    const checked = yield* Deferred.make<void>();
    const rendered = yield* Deferred.make<string>();
    const mainReads = yield* Queue.unbounded<void>();
    let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
    const recovery = {
      isDestroyed: () => false,
      loadURL: (url: string) => {
        Deferred.doneUnsafe(rendered, Effect.succeed(decodeURIComponent(url)));
        return Promise.resolve();
      },
      once: () => {},
      webContents: {
        setWindowOpenHandler: () => {},
        on: (_event: string, listener: typeof navigate) => {
          navigate = listener;
        },
      },
    } as unknown as Electron.BrowserWindow;
    const state = yield* DesktopState.DesktopState;
    yield* listen.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            appVersion: "0.1.3",
            logDir: "/task/logs",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.succeed(ElectronApp.ElectronApp, {
            on: () => Effect.void,
          } as unknown as ElectronApp.ElectronApp["Service"]),
          Layer.succeed(ElectronShell.ElectronShell, {} as ElectronShell.ElectronShell["Service"]),
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(false),
          } as ElectronTheme.ElectronTheme["Service"]),
          Layer.succeed(ElectronWindow.ElectronWindow, {
            main: Queue.offer(mainReads, undefined).pipe(Effect.as(Option.none())),
            create: () => Effect.succeed(recovery),
          } as unknown as ElectronWindow.ElectronWindow["Service"]),
          DesktopAppSettings.layerTest(),
          Layer.succeed(DesktopUpdates.DesktopUpdates, {
            subscribe: Effect.succeed({ latest, changes: Stream.empty }),
            check: (reason: string) =>
              Effect.sync(() => checks.push(reason)).pipe(
                Effect.andThen(Deferred.succeed(checked, undefined)),
                Effect.as({ checked: true, state: latest }),
              ),
          } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
        ),
      ),
    );
    yield* SubscriptionRef.set(state.primaryBackendStartup, {
      _tag: "Failing",
      reason: "Server failed before readiness",
      kind: "generic",
      output: "Failure details",
    });
    const html = yield* Deferred.await(rendered);
    // The listener handles changes in order: once it has read the main window for a later start,
    // it has finished with the failure, and yielding lets any check it forked then run first.
    yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
    yield* Queue.take(mainReads);
    yield* Queue.take(mainReads);
    yield* Effect.yieldNow;
    const press = (action: string) =>
      navigate!({ preventDefault: () => {} }, `https://startup-recovery.invalid/${action}`);
    return { html, checks, checked, press };
  });

it.effect("asks the release feed nothing until the user presses the check button", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const window = yield* showRecoveryWithDefaultSettings(updateState({ status: "idle" }));
      expect(window.html).toContain("Automatic update checks are off.");
      expect(window.html).toContain("https://startup-recovery.invalid/check");
      expect(window.checks).toEqual([]);
      window.press("check");
      yield* Deferred.await(window.checked);
      expect(window.checks).toEqual(["startup-recovery"]);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("offers the check again beside the releases page after a check failed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const window = yield* showRecoveryWithDefaultSettings(
        updateState({ status: "error", errorContext: "check" }),
      );
      expect(window.html).toContain("https://startup-recovery.invalid/releases");
      expect(window.html).toContain("https://startup-recovery.invalid/check");
      expect(window.checks).toEqual([]);
      window.press("check");
      yield* Deferred.await(window.checked);
      expect(window.checks).toEqual(["startup-recovery"]);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
