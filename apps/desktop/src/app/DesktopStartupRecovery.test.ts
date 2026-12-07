import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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

describe("resolveStartupRecoveryOffer", () => {
  it("offers a newer version before going back", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });

  it("asks before checking while automatic update checks are off", () => {
    const idle = updateState({ status: "idle" });
    expect(resolveStartupRecoveryOffer(idle, "0.1.2", false, false)).toEqual({ _tag: "Ask" });
    expect(resolveStartupRecoveryOffer(idle, "0.1.2", false, true)).toEqual({ _tag: "Checking" });
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2", false, false),
    ).toEqual({ _tag: "Reinstall", version: "0.1.2" });
  });

  it("asks before checking when a managed policy stopped the start, since a newer version can read it", () => {
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "idle" }), "0.1.2", true, false),
    ).toEqual({ _tag: "Ask" });
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2", true, false),
    ).toEqual({ _tag: "ManagedPolicy" });
  });

  it("offers the last version that started when no update exists", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2")).toEqual({
      _tag: "Reinstall",
      version: "0.1.2",
    });
  });
});

describe("canRetryStartupRecoveryCheck", () => {
  it("offers the check again after it failed, only while automatic checks are off", () => {
    const failed = updateState({ status: "error", errorContext: "check" });
    expect(canRetryStartupRecoveryCheck(failed, false)).toBe(true);
    expect(canRetryStartupRecoveryCheck(failed, true)).toBe(false);
    expect(
      canRetryStartupRecoveryCheck(
        updateState({ status: "error", errorContext: "download" }),
        false,
      ),
    ).toBe(false);
    expect(canRetryStartupRecoveryCheck(updateState({ status: "up-to-date" }), false)).toBe(false);
    expect(
      canRetryStartupRecoveryCheck(
        updateState({ status: "error", errorContext: "check", enabled: false }),
        false,
      ),
    ).toBe(false);
  });
});

it.effect.each([
  { visible: true, started: false, closeMain: false },
  { visible: true, started: true, closeMain: false },
])("closes recovery safely with closeMain=$closeMain", ({ visible, started, closeMain }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const remembered = yield* Deferred.make<void>();
      const shouldRecover = !visible || !started;
      const closed = Promise.withResolvers<void>();
      const loaded: string[] = [];
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const mainListeners = new Map<string, () => void>();
      let closeCount = 0;
      let mainVisible = visible;
      const main = {
        isDestroyed: () => false,
        isVisible: () => mainVisible,
        on: (event: string, listener: () => void) => mainListeners.set(event, listener),
        once: (event: string, listener: () => void) => mainListeners.set(event, listener),
      } as unknown as Electron.BrowserWindow;
      const mainRef = yield* Ref.make(Option.some(main));
      const recovery = {
        isDestroyed: () => false,
        close: () => {
          closeCount++;
          closed.resolve();
        },
        loadURL: (url: string) => {
          loaded.push(url);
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
            FileSystem.layerNoop({
              readFileString: () => Effect.succeed("0.1.2"),
              writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
            }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: (event: string, listener: (...args: readonly unknown[]) => void) =>
                Effect.sync(() => {
                  appListeners.set(event, listener);
                }),
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Ref.get(mainRef),
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            withAutomaticChecks,
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "disabled" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      appListeners.get("browser-window-created")?.({}, main);
      if (started) yield* Deferred.await(remembered);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        managedPolicy: false,
        output: "Failure details",
      });
      yield* Deferred.await(checked);
      expect(loaded.length).toBe(shouldRecover ? 1 : 0);
      if (shouldRecover) {
        expect(decodeURIComponent(loaded[0]!)).toContain("Failure details");
        if (closeMain) yield* Ref.set(mainRef, Option.none());
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(remembered);
        if (closeMain || !visible) {
          expect(closeCount).toBe(0);
          if (closeMain) {
            yield* Ref.set(mainRef, Option.some(main));
            mainVisible = false;
            appListeners.get("browser-window-created")?.({}, main);
          }
          mainListeners.get("ready-to-show")?.();
          expect(closeCount).toBe(0);
          mainVisible = true;
          const show = mainListeners.get("show");
          expect(show).toBeDefined();
          show!();
        }
        yield* Effect.promise(() => closed.promise);
        expect(closeCount).toBe(1);
      }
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
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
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
        managedPolicy: false,
        output: "Failure details",
      });
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

// A recovery window over the default settings (automatic update checks off) and a stand-in updater.
const showRecoveryWithDefaultSettings = (latest: DesktopUpdateState) =>
  Effect.gen(function* () {
    const checks: string[] = [];
    const checked = yield* Deferred.make<void>();
    const rendered = yield* Deferred.make<string>();
    const remembered = yield* Deferred.make<void>();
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
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed("0.1.2"),
            writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
          }),
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            appVersion: "0.1.3",
            stateDir: "/task/state",
            logDir: "/task/logs",
            path: { join: (...parts: string[]) => parts.join("/") },
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.succeed(ElectronApp.ElectronApp, {
            on: () => Effect.void,
          } as unknown as ElectronApp.ElectronApp["Service"]),
          Layer.succeed(ElectronShell.ElectronShell, {} as ElectronShell.ElectronShell["Service"]),
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(false),
          } as ElectronTheme.ElectronTheme["Service"]),
          Layer.succeed(ElectronWindow.ElectronWindow, {
            main: Effect.succeedNone,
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
      managedPolicy: false,
      output: "Failure details",
    });
    const html = yield* Deferred.await(rendered);
    // The listener handles changes in order: once it has recorded a later start, it has
    // finished with the failure, and yielding lets any check it forked then run first.
    yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
    yield* Deferred.await(remembered);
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

it.effect("offers the check again beside going back after a check failed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const window = yield* showRecoveryWithDefaultSettings(
        updateState({ status: "error", errorContext: "check" }),
      );
      expect(window.html).toContain("https://startup-recovery.invalid/reinstall");
      expect(window.html).toContain("https://startup-recovery.invalid/check");
      expect(window.checks).toEqual([]);
      window.press("check");
      yield* Deferred.await(window.checked);
      expect(window.checks).toEqual(["startup-recovery"]);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
